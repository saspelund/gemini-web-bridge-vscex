import * as vscode from 'vscode';
import { INJECTED_CLIENT_SCRIPT } from './injectedScript';
import { BridgeEventHandler, UsageQuotaInfo } from './types';
import { extractChatHash, isValidGeminiAppUrl, parseUsageText } from './usageParser';

export class GeminiCdpBridge {
  public readonly id: string;
  public viewColumn: vscode.ViewColumn;
  public currentUrl: string;
  private tab: any = null;
  private cdpSession: any = null;
  private pageSessionId: string | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (val: any) => void; reject: (err: any) => void }>();
  private listeners: Array<{ dispose?: () => void }> = [];
  private onEvent: BridgeEventHandler;
  private onDisconnect: (bridge: GeminiCdpBridge) => void;
  private onUrlChange?: (bridge: GeminiCdpBridge, url: string) => void;
  private suppressAutoInject = false;
  private suppressUrlNotify = false;
  private usageCheckInFlight: Promise<UsageQuotaInfo | null> | null = null;
  private disconnectedNotified = false;
  private generation = 0;

  constructor(
    id: string,
    viewColumn: vscode.ViewColumn,
    onEvent: BridgeEventHandler,
    onDisconnect: (bridge: GeminiCdpBridge) => void,
    onUrlChange?: (bridge: GeminiCdpBridge, url: string) => void
  ) {
    this.id = id;
    this.viewColumn = viewColumn;
    this.currentUrl = 'https://gemini.google.com/app';
    this.onEvent = onEvent;
    this.onDisconnect = onDisconnect;
    this.onUrlChange = onUrlChange;
  }

  public get isConnected(): boolean {
    return this.cdpSession !== null && this.pageSessionId !== null;
  }

  public get chatHash(): string | null {
    return extractChatHash(this.currentUrl);
  }

  public async openAndConnect(url = 'https://gemini.google.com/app'): Promise<void> {
    await this.teardownInternal('Reconnecting browser tab');
    this.disconnectedNotified = false;
    this.currentUrl = isValidGeminiAppUrl(url) ? url : 'https://gemini.google.com/app';

    const win = vscode.window as any;
    if (typeof win.openBrowserTab !== 'function') {
      throw new Error(
        'Proposed API not enabled. Add "enable-proposed-api": ["local-dev.gemini-web-bridge"] to argv.json and restart VS Code.'
      );
    }

    const tab = await win.openBrowserTab(this.currentUrl, {
      viewColumn: this.viewColumn,
      preserveFocus: true
    });
    await this.attachToTab(tab, this.currentUrl);
  }

  public async attachToTab(tab: any, fallbackUrl = 'https://gemini.google.com/app'): Promise<void> {
    await this.teardownInternal('Attaching to new browser tab');
    this.disconnectedNotified = false;
    this.currentUrl = isValidGeminiAppUrl(fallbackUrl) ? fallbackUrl : 'https://gemini.google.com/app';
    this.tab = tab;
    const attachGen = this.generation;

    if (!tab || typeof tab.startCDPSession !== 'function') {
      throw new Error('Target tab does not support CDP sessions.');
    }

    const cdp = await tab.startCDPSession();
    this.cdpSession = cdp;

    const msgSub = cdp.onDidReceiveMessage((raw: any) => {
      let msg: any;
      try {
        msg = typeof raw === 'string' ? JSON.parse(raw) : raw;
      } catch (e) {
        console.error('Failed to parse CDP message', e);
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (
        msg.sessionId === this.pageSessionId &&
        msg.method === 'Runtime.bindingCalled' &&
        msg.params?.name === '__geminiBridgeSend'
      ) {
        try {
          const payload = JSON.parse(msg.params.payload);
          if (payload.action === 'urlChanged' && typeof payload.url === 'string') {
            if (isValidGeminiAppUrl(payload.url) && payload.url !== this.currentUrl) {
              this.currentUrl = payload.url;
              if (!this.suppressUrlNotify) {
                this.onUrlChange?.(this, payload.url);
              }
            }
            return;
          }
          this.onEvent(payload);
        } catch (e) {
          console.error('Failed to parse bridge payload', e);
        }
      } else if (
        msg.sessionId === this.pageSessionId &&
        (msg.method === 'Page.frameNavigated' ||
          msg.method === 'Page.navigatedWithinDocument' ||
          msg.method === 'Page.loadEventFired')
      ) {
        const isMainFrame = msg.method === 'Page.navigatedWithinDocument' || !msg.params?.frame?.parentId;
        const navUrl = msg.params?.frame?.url || msg.params?.url;
        if (isMainFrame && isValidGeminiAppUrl(navUrl) && navUrl !== this.currentUrl) {
          this.currentUrl = navUrl;
          if (!this.suppressUrlNotify) {
            this.onUrlChange?.(this, navUrl);
          }
        }
        if (!this.suppressAutoInject) {
          this.injectScript(attachGen).catch(() => {});
        }
      }
    });
    this.listeners.push(msgSub);

    if (typeof cdp.onDidClose === 'function') {
      this.listeners.push(
        cdp.onDidClose(() => {
          this.handleSessionClosed();
        })
      );
    }
    if (typeof tab.onDidClose === 'function') {
      this.listeners.push(
        tab.onDidClose(() => {
          this.handleSessionClosed();
        })
      );
    }

    try {
      await this.attachToPageTarget();
      await this.setupPageSession();
      await this.syncUrl();
    } catch (err) {
      await this.teardownInternal('Attach failed');
      throw err;
    }
  }

  private async teardownInternal(reason: string): Promise<void> {
    this.generation++;
    for (const sub of this.listeners.splice(0)) {
      try {
        sub?.dispose?.();
      } catch {}
    }
    const cdp = this.cdpSession;
    this.cdpSession = null;
    this.tab = null;
    this.pageSessionId = null;
    this.suppressAutoInject = false;
    this.suppressUrlNotify = false;
    this.usageCheckInFlight = null;

    if (cdp && typeof cdp.close === 'function') {
      try {
        await cdp.close();
      } catch {}
    }
    for (const { reject } of this.pending.values()) {
      reject(new Error(`CDP session closed: ${reason}`));
    }
    this.pending.clear();
  }

  private handleSessionClosed(): void {
    void this.teardownInternal('Remote session closed');
    if (!this.disconnectedNotified) {
      this.disconnectedNotified = true;
      this.onDisconnect(this);
    }
  }

  public disconnect(): void {
    this.disconnectedNotified = true;
    void this.teardownInternal('Disconnected by caller');
  }

  public async sendCommand(
    method: string,
    params: Record<string, any> = {},
    sessionId?: string
  ): Promise<any> {
    if (!this.cdpSession) {
      throw new Error('Not connected to Gemini Integrated Browser tab.');
    }
    const id = this.nextId++;
    const packet: Record<string, any> = { id, method, params };
    const targetSession = sessionId !== undefined ? sessionId : this.pageSessionId;
    if (targetSession) {
      packet.sessionId = targetSession;
    }

    try {
      return await new Promise((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        this.cdpSession.sendMessage(packet);
      });
    } catch (err: any) {
      const msg = String(err?.message || err || '');
      if (/session not found|target closed|cdp session closed|detached/i.test(msg)) {
        this.handleSessionClosed();
      }
      throw err;
    }
  }

  private async attachToPageTarget(): Promise<void> {
    const { targetInfos } = await this.sendCommand('Target.getTargets', {}, '');
    const expectedHash = this.chatHash;
    const pageTarget =
      (expectedHash &&
        targetInfos.find(
          (t: any) => t.type === 'page' && isValidGeminiAppUrl(t.url) && extractChatHash(t.url) === expectedHash
        )) ||
      targetInfos.find((t: any) => t.type === 'page' && isValidGeminiAppUrl(t.url)) ||
      targetInfos.find((t: any) => t.type === 'page' && !t.url?.includes('ogs.google.com'));

    if (!pageTarget) {
      throw new Error('Could not find an active Gemini page target in the Integrated Browser.');
    }

    if (isValidGeminiAppUrl(pageTarget.url)) {
      this.currentUrl = pageTarget.url;
    }

    const { sessionId } = await this.sendCommand(
      'Target.attachToTarget',
      { targetId: pageTarget.targetId, flatten: true },
      ''
    );
    this.pageSessionId = sessionId;
  }

  private async setupPageSession(): Promise<void> {
    await this.sendCommand('Page.enable');
    await this.sendCommand('Runtime.enable');
    await this.sendCommand('DOM.enable');
    await this.sendCommand('Runtime.addBinding', { name: '__geminiBridgeSend' });

    const urlWatcherScript = `
      (() => {
        if (window.__geminiUrlWatcherInstalled) return;
        window.__geminiUrlWatcherInstalled = true;
        if (window.top !== window.self) return;
        let lastUrl = location.href;
        const notifyUrl = () => {
          if (location.href === lastUrl) return;
          lastUrl = location.href;
          if (!lastUrl.includes('gemini.google.com')) return;
          if (typeof window.__geminiBridgeSend === 'function') {
            window.__geminiBridgeSend(JSON.stringify({ action: 'urlChanged', url: lastUrl }));
          }
        };
        const origPush = history.pushState.bind(history);
        const origReplace = history.replaceState.bind(history);
        history.pushState = function(...args) {
          const ret = origPush(...args);
          notifyUrl();
          return ret;
        };
        history.replaceState = function(...args) {
          const ret = origReplace(...args);
          notifyUrl();
          return ret;
        };
        window.addEventListener('popstate', notifyUrl);
        window.addEventListener('hashchange', notifyUrl);
        if (lastUrl.includes('gemini.google.com') && typeof window.__geminiBridgeSend === 'function') {
          window.__geminiBridgeSend(JSON.stringify({ action: 'urlChanged', url: lastUrl }));
        }
      })();
    `;

    await this.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
      source: urlWatcherScript + '\n' + INJECTED_CLIENT_SCRIPT
    });
    await this.sendCommand('Runtime.evaluate', {
      expression: urlWatcherScript,
      userGesture: true
    });
    await this.injectScript(this.generation);
  }

  public async injectScript(expectedGen = this.generation): Promise<void> {
    if (!this.isConnected || this.suppressAutoInject || expectedGen !== this.generation) return;
    try {
      const res = await this.sendCommand('Runtime.evaluate', {
        expression: INJECTED_CLIENT_SCRIPT,
        userGesture: true
      });
      if (res?.exceptionDetails) {
        console.error('[GeminiBridge] injectScript exception:', res.exceptionDetails.text || res.exceptionDetails);
      }
    } catch (err) {
      console.error('[GeminiBridge] injectScript failed:', err);
    }
  }

  public async syncUrl(): Promise<string> {
    if (!this.isConnected) return this.currentUrl;
    try {
      const res = await this.sendCommand('Runtime.evaluate', {
        expression: 'window.top === window.self ? location.href : ""',
        returnByValue: true
      });
      const href = String(res?.result?.value || '');
      if (isValidGeminiAppUrl(href)) {
        this.currentUrl = href;
      }
    } catch {}
    return this.currentUrl;
  }

  public async fetchUsageQuota(): Promise<UsageQuotaInfo | null> {
    if (!this.isConnected) return null;
    if (this.usageCheckInFlight) return this.usageCheckInFlight;

    this.usageCheckInFlight = this.runBackgroundUsageCheck().finally(() => {
      this.usageCheckInFlight = null;
    });
    return this.usageCheckInFlight;
  }

  private async runBackgroundUsageCheck(): Promise<UsageQuotaInfo | null> {
    this.suppressAutoInject = true;
    this.suppressUrlNotify = true;
    let previousHref = '';

    try {
      previousHref = await this.syncUrl();

      await this.sendCommand('Runtime.evaluate', {
        expression: `
          (() => {
            window.__geminiBridgeSuppressDecorate = true;
            const link = document.querySelector('a[href*="/usage"]');
            if (link) {
              link.click();
            } else {
              history.pushState({}, '', '/usage');
              window.dispatchEvent(new PopStateEvent('popstate'));
            }
          })();
        `,
        userGesture: true
      });

      let bodyText = '';
      for (let i = 0; i < 16; i++) {
        await new Promise((r) => setTimeout(r, 350));
        if (!this.isConnected) return null;

        const evalRes = await this.sendCommand('Runtime.evaluate', {
          expression: 'document.body ? document.body.innerText : ""',
          returnByValue: true
        });
        bodyText = String(evalRes?.result?.value || '');
        if (/Current usage/i.test(bodyText) && /\d+\s*%\s*used/i.test(bodyText)) {
          break;
        }
      }

      return parseUsageText(bodyText);
    } catch (err) {
      console.error('[GeminiBridge] Background usage check failed:', err);
      return null;
    } finally {
      if (this.isConnected) {
        try {
          if (isValidGeminiAppUrl(previousHref) && !previousHref.endsWith('/usage')) {
            const targetPath = new URL(previousHref).pathname + new URL(previousHref).search;
            this.currentUrl = previousHref;
            await this.sendCommand('Runtime.evaluate', {
              expression: `
                (() => {
                  history.pushState({}, '', ${JSON.stringify(targetPath)});
                  window.dispatchEvent(new PopStateEvent('popstate'));
                  window.__geminiBridgeSuppressDecorate = false;
                })();
              `,
              userGesture: true
            });
          } else {
            await this.sendCommand('Runtime.evaluate', {
              expression: 'window.__geminiBridgeSuppressDecorate = false;',
              returnByValue: true
            });
          }
        } catch {}
      }
      this.suppressAutoInject = false;
      this.suppressUrlNotify = false;
    }
  }

  public async uploadFiles(filePaths: string[]): Promise<boolean> {
    await this.sendCommand('Runtime.evaluate', {
      expression: `
        (() => {
          if (!document.querySelector('input[type="file"]')) {
            const addBtn = document.querySelector('button[aria-label*="Upload"], button[aria-label*="Add files"], button[mattooltip*="Upload"]');
            if (addBtn) addBtn.click();
          }
        })();
      `,
      userGesture: true
    });

    await new Promise((r) => setTimeout(r, 300));

    const { root } = await this.sendCommand('DOM.getDocument', { depth: -1 });
    const { nodeId } = await this.sendCommand('DOM.querySelector', {
      nodeId: root.nodeId,
      selector: 'input[type="file"]'
    });

    if (!nodeId) return false;

    await this.sendCommand('DOM.setFileInputFiles', {
      nodeId,
      files: filePaths
    });
    return true;
  }

  public async insertTextIntoPrompt(text: string): Promise<boolean> {
    const serialized = JSON.stringify(text);
    const res = await this.sendCommand('Runtime.evaluate', {
      expression: `
        (() => {
          const box = document.querySelector('div[contenteditable="true"][role="textbox"], rich-textarea div[contenteditable="true"], textarea');
          if (!box) return false;
          box.focus();
          const formatted = ${serialized};
          if (box.tagName === 'TEXTAREA') {
            box.value += (box.value ? '\\n\\n' : '') + formatted;
          } else {
            const existing = typeof box.innerText === 'string' ? box.innerText : (box.textContent || '');
            const prefix = existing.trim() ? '\\n\\n' : '';
            if (typeof document.execCommand === 'function') {
              document.execCommand('insertText', false, prefix + formatted);
            } else {
              box.textContent = existing + prefix + formatted;
            }
          }
          box.dispatchEvent(new Event('input', { bubbles: true }));
          return true;
        })();
      `,
      returnByValue: true,
      userGesture: true
    });
    return Boolean(res?.result?.value);
  }
}