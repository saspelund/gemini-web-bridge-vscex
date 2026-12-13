import * as vscode from 'vscode';
import { INJECTED_CLIENT_SCRIPT } from './injectedScript';

export type BridgeEventHandler = (payload: {
  action: 'saveCode' | 'runCommand';
  code?: string;
  language?: string;
  suggestedFilename?: string | null;
  command?: string;
}) => void;

export interface UsageQuotaInfo {
  fiveHourRemainingPct: number | null;
  fiveHourReset24: string | null;
  weeklyRemainingPct: number | null;
  weeklyResetRaw: string | null;
  rawSnippet: string;
}

export class GeminiCdpBridge {
  private tab: any = null;
  private cdpSession: any = null;
  private pageSessionId: string | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (val: any) => void; reject: (err: any) => void }>();
  private onEvent: BridgeEventHandler;
  private onDisconnect: () => void;
  private suppressAutoInject = false;
  private usageCheckInFlight: Promise<UsageQuotaInfo | null> | null = null;

  constructor(onEvent: BridgeEventHandler, onDisconnect: () => void) {
    this.onEvent = onEvent;
    this.onDisconnect = onDisconnect;
  }

  public get isConnected(): boolean {
    return this.cdpSession !== null && this.pageSessionId !== null;
  }

  public async openAndConnect(url = 'https://gemini.google.com'): Promise<void> {
    this.disconnect();

    const win = vscode.window as any;
    if (typeof win.openBrowserTab !== 'function') {
      throw new Error(
        'Proposed API not enabled. Add "enable-proposed-api": ["local-dev.gemini-web-bridge"] to argv.json and restart VS Code.'
      );
    }

    const tab = await win.openBrowserTab(url, {
      viewColumn: vscode.ViewColumn.Beside
    });
    this.tab = tab;

    const cdp = await tab.startCDPSession();
    this.cdpSession = cdp;

    cdp.onDidReceiveMessage((raw: any) => {
      const msg = typeof raw === 'string' ? JSON.parse(raw) : raw;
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
          this.onEvent(payload);
        } catch (e) {
          console.error('Failed to parse bridge payload', e);
        }
      } else if (
        !this.suppressAutoInject &&
        msg.sessionId === this.pageSessionId &&
        (msg.method === 'Page.frameNavigated' || msg.method === 'Page.loadEventFired')
      ) {
        this.injectScript().catch(() => { });
      }
    });

    if (typeof cdp.onDidClose === 'function') {
      cdp.onDidClose(() => {
        this.disconnect();
        this.onDisconnect();
      });
    }
    if (typeof tab.onDidClose === 'function') {
      tab.onDidClose(() => {
        this.disconnect();
        this.onDisconnect();
      });
    }

    await this.attachToPageTarget();
    await this.setupPageSession();
  }

  public disconnect(): void {
    try {
      this.cdpSession?.close?.();
    } catch { }
    this.cdpSession = null;
    this.tab = null;
    this.pageSessionId = null;
    this.suppressAutoInject = false;
    this.usageCheckInFlight = null;
    for (const { reject } of this.pending.values()) {
      reject(new Error('CDP session closed'));
    }
    this.pending.clear();
  }

  public sendCommand(
    method: string,
    params: Record<string, any> = {},
    sessionId?: string
  ): Promise<any> {
    if (!this.cdpSession) {
      return Promise.reject(new Error('Not connected to Gemini Integrated Browser tab.'));
    }
    const id = this.nextId++;
    const packet: Record<string, any> = { id, method, params };
    const targetSession = sessionId !== undefined ? sessionId : this.pageSessionId;
    if (targetSession) {
      packet.sessionId = targetSession;
    }

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.cdpSession.sendMessage(packet);
    });
  }

  private async attachToPageTarget(): Promise<void> {
    const { targetInfos } = await this.sendCommand('Target.getTargets', {}, '');
    const pageTarget =
      targetInfos.find((t: any) => t.type === 'page' && t.url?.includes('gemini.google.com')) ||
      targetInfos.find((t: any) => t.type === 'page');

    if (!pageTarget) {
      throw new Error('Could not find an active page target in the Integrated Browser.');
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
    await this.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
      source: INJECTED_CLIENT_SCRIPT
    });
    await this.injectScript();
  }

  public async injectScript(): Promise<void> {
    if (!this.isConnected) return;
    await this.sendCommand('Runtime.evaluate', {
      expression: INJECTED_CLIENT_SCRIPT,
      userGesture: true
    });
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
    let previousHref = '';

    try {
      const locRes = await this.sendCommand('Runtime.evaluate', {
        expression: 'location.href',
        returnByValue: true
      });
      previousHref = String(locRes?.result?.value || '');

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
          if (previousHref && previousHref.includes('gemini.google.com') && !previousHref.endsWith('/usage')) {
            const targetPath = new URL(previousHref).pathname + new URL(previousHref).search;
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
        } catch { }
      }
      this.suppressAutoInject = false;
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
            document.execCommand('insertText', false, (box.innerText.trim() ? '\\n\\n' : '') + formatted);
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

function to24HourTime(rawReset: string | undefined): string | null {
  if (!rawReset) return null;
  const match = rawReset.match(/(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?/i);
  if (!match) return null;

  let hours = parseInt(match[1], 10);
  const minutes = match[2];
  const meridiem = match[3]?.toUpperCase();

  if (meridiem === 'PM' && hours < 12) hours += 12;
  if (meridiem === 'AM' && hours === 12) hours = 0;

  return `${String(hours).padStart(2, '0')}:${minutes}`;
}

function parseUsageText(rawBody: string): UsageQuotaInfo {
  const clean = rawBody.replace(/\s+/g, ' ').trim();

  const currentSection = clean.match(/Current usage(.*?)(?=Weekly limit|$)/i)?.[1] || clean;
  const currentPctMatch = currentSection.match(/(\d+)\s*%\s*used/i);
  const currentResetMatch = currentSection.match(/Resets?\s+(?:at\s+)?(\d{1,2}:\d{2}\s*(?:AM|PM)?)/i);

  const fiveHourRemainingPct = currentPctMatch
    ? Math.max(0, 100 - parseInt(currentPctMatch[1], 10))
    : null;
  const fiveHourReset24 = currentResetMatch ? to24HourTime(currentResetMatch[1]) : null;

  const weeklySection = clean.match(/Weekly limit(.*)$/i)?.[1] || '';
  const weeklyPctMatch = weeklySection.match(/(\d+)\s*%\s*used/i);
  const weeklyResetMatch = weeklySection.match(
    /Resets?\s+([A-Za-z]+\s+\d{1,2}\s+at\s+\d{1,2}:\d{2}\s*(?:AM|PM)?|\d{1,2}:\d{2}\s*(?:AM|PM)?)/i
  );

  const weeklyRemainingPct = weeklyPctMatch
    ? Math.max(0, 100 - parseInt(weeklyPctMatch[1], 10))
    : null;
  const weeklyResetRaw = weeklyResetMatch ? weeklyResetMatch[1].trim() : null;

  return {
    fiveHourRemainingPct,
    fiveHourReset24,
    weeklyRemainingPct,
    weeklyResetRaw,
    rawSnippet: clean.slice(0, 300)
  };
}
