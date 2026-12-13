import * as vscode from 'vscode';
import * as path from 'path';
import * as crypto from 'crypto';
import { GeminiCdpBridge } from './cdpBridge';
import { SavedSessionEntry } from './types';
import { SessionStore } from './sessionStore';
import { extractChatHash, isValidGeminiAppUrl } from './usageParser';
import {
  applyConnectedQuotaStatus,
  setCheckingQuotaStatus,
  setDisconnectedStatus
} from './statusBar';
import {
  closeTabsSafely,
  findOldBrowserTabsInColumn,
  pickSafeViewColumn,
  restoreSavedSessionsOnStartup
} from './tabRestore';
import {
  handleRunCommandInTerminal,
  handleSaveCodeToWorkspace
} from './workspaceActions';

export function activate(context: vscode.ExtensionContext) {
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.command = 'geminiBridge.openAndAttach';
  setDisconnectedStatus(statusBar, 0);
  statusBar.show();
  context.subscriptions.push(statusBar);

  const store = new SessionStore();
  const bridges = new Map<string, GeminiCdpBridge>();
  let activeBridgeId: string | null = null;
  let refreshTimer: NodeJS.Timeout | undefined;
  let isCheckingUsage = false;

  const getPrimaryBridge = (): GeminiCdpBridge | undefined => {
    if (activeBridgeId && bridges.get(activeBridgeId)?.isConnected) {
      return bridges.get(activeBridgeId);
    }
    for (const b of bridges.values()) {
      if (b.isConnected) {
        activeBridgeId = b.id;
        return b;
      }
    }
    return undefined;
  };

  const persistOpenSessions = async (forceSyncUrl = false) => {
    const entries: SavedSessionEntry[] = [];
    for (const b of bridges.values()) {
      if (!b.isConnected) continue;
      const url = forceSyncUrl ? await b.syncUrl() : b.currentUrl;
      const cleanUrl = isValidGeminiAppUrl(url) ? url : 'https://gemini.google.com/app';
      entries.push({
        id: b.id,
        viewColumn: b.viewColumn,
        chatHash: extractChatHash(cleanUrl),
        url: cleanUrl,
        updatedAt: Date.now()
      });
    }
    store.write(entries);
  };

  const updateUsageStatus = async () => {
    const primary = getPrimaryBridge();
    if (!primary || isCheckingUsage) return;
    isCheckingUsage = true;
    setCheckingQuotaStatus(statusBar);
    try {
      const quota = await primary.fetchUsageQuota();
      if (!getPrimaryBridge()) return;
      applyConnectedQuotaStatus(statusBar, quota, bridges.size);
    } finally {
      isCheckingUsage = false;
    }
  };

  const createBridgeInstance = (id: string, viewColumn: vscode.ViewColumn): GeminiCdpBridge => {
    const instance = new GeminiCdpBridge(
      id,
      viewColumn,
      async (payload) => {
        activeBridgeId = instance.id;
        if (payload.action === 'saveCode' && payload.code) {
          await handleSaveCodeToWorkspace(
            payload.code,
            payload.language || 'txt',
            payload.suggestedFilename || undefined
          );
        } else if (payload.action === 'runCommand' && payload.command) {
          await handleRunCommandInTerminal(payload.command);
        }
      },
      (closedBridge) => {
        bridges.delete(closedBridge.id);
        if (activeBridgeId === closedBridge.id) {
          activeBridgeId = getPrimaryBridge()?.id || null;
        }
        if (bridges.size === 0) {
          store.clear();
          if (refreshTimer) {
            clearInterval(refreshTimer);
            refreshTimer = undefined;
          }
          isCheckingUsage = false;
          setDisconnectedStatus(statusBar, 0);
        } else {
          persistOpenSessions(false).catch(() => { });
          applyConnectedQuotaStatus(statusBar, null, bridges.size);
        }
      },
      () => {
        persistOpenSessions(false).catch(() => { });
      }
    );
    bridges.set(id, instance);
    activeBridgeId = id;
    return instance;
  };

  const ensureRefreshTimer = () => {
    if (refreshTimer) return;
    refreshTimer = setInterval(() => {
      updateUsageStatus().catch(() => { });
    }, 10 * 60 * 1000);
  };

  context.subscriptions.push({
    dispose: () => {
      if (refreshTimer) clearInterval(refreshTimer);
      for (const b of bridges.values()) {
        b.disconnect();
      }
      bridges.clear();
    }
  });

  const cfg = vscode.workspace.getConfiguration('geminiBridge');
  if (cfg.get<boolean>('autoReattachOnStartup', true)) {
    restoreSavedSessionsOnStartup(store, createBridgeInstance, persistOpenSessions, async () => {
      if (bridges.size > 0) {
        ensureRefreshTimer();
        await updateUsageStatus();
      }
    }).catch((err) => {
      console.error('[GeminiBridge] Startup restore failed:', err);
    });
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('geminiBridge.openUsageInVSCode', async () => {
      const primary = await ensureConnected(getPrimaryBridge());
      if (!primary) return;
      await updateUsageStatus();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('geminiBridge.openAndAttach', async () => {
      const existing = getPrimaryBridge();
      if (existing) {
        try {
          await existing.injectScript();
          await persistOpenSessions(true);
          await updateUsageStatus();
          return;
        } catch {
          existing.disconnect();
          bridges.delete(existing.id);
        }
      }

      const saved = store.read().sessions;
      const latestSaved = saved[saved.length - 1];
      const startUrl = latestSaved?.chatHash
        ? `https://gemini.google.com/app/${latestSaved.chatHash}`
        : latestSaved?.url || 'https://gemini.google.com/app';

      try {
        const targetColumn = latestSaved?.viewColumn || pickSafeViewColumn();
        const oldTabsInColumn = findOldBrowserTabsInColumn(targetColumn);

        const id = crypto.randomUUID();
        const bridge = createBridgeInstance(id, targetColumn);
        await bridge.openAndConnect(startUrl);

        if (oldTabsInColumn.length > 0) {
          await closeTabsSafely(oldTabsInColumn);
        }

        await persistOpenSessions(true);
        ensureRefreshTimer();
        await updateUsageStatus();
      } catch (err: any) {
        if (bridges.size === 0) {
          setDisconnectedStatus(statusBar, 0);
        }
        vscode.window.showErrorMessage(`Gemini Bridge error: ${err.message}`);
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('geminiBridge.refreshUsage', async () => {
      const primary = await ensureConnected(getPrimaryBridge());
      if (!primary) return;
      await updateUsageStatus();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      'geminiBridge.sendFileToChat',
      async (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
        const primary = await ensureConnected(getPrimaryBridge());
        if (!primary) return;

        const targets = uris && uris.length > 0 ? uris : uri ? [uri] : [];
        if (targets.length === 0 && vscode.window.activeTextEditor) {
          targets.push(vscode.window.activeTextEditor.document.uri);
        }
        if (targets.length === 0) {
          vscode.window.showWarningMessage('Select a file in Explorer or open an editor first.');
          return;
        }

        const filePaths = targets.map((u) => u.fsPath);
        const uploaded = await primary.uploadFiles(filePaths);

        if (uploaded) {
          vscode.window.showInformationMessage(`Uploaded ${filePaths.length} file(s) to Gemini chat.`);
        } else {
          for (const u of targets) {
            const bytes = await vscode.workspace.fs.readFile(u);
            const content = Buffer.from(bytes).toString('utf8');
            const name = path.basename(u.fsPath);
            await primary.insertTextIntoPrompt(`File: \`${name}\`\n\`\`\`\n${content}\n\`\`\``);
          }
          vscode.window.showInformationMessage('Inserted file contents into Gemini prompt box.');
        }
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('geminiBridge.sendEditorSelectionToChat', async () => {
      const primary = await ensureConnected(getPrimaryBridge());
      if (!primary) return;
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;

      const text = editor.document.getText(editor.selection);
      if (!text.trim()) return;

      const fileName = path.basename(editor.document.fileName);
      const lang = editor.document.languageId;
      const formatted = `From \`${fileName}\`:\n\`\`\`${lang}\n${text}\n\`\`\``;

      const ok = await primary.insertTextIntoPrompt(formatted);
      if (!ok) {
        vscode.window.showErrorMessage('Could not find Gemini chat input box.');
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('geminiBridge.sendTerminalSelectionToChat', async () => {
      const primary = await ensureConnected(getPrimaryBridge());
      if (!primary) return;

      const priorClipboard = await vscode.env.clipboard.readText();
      await vscode.commands.executeCommand('workbench.action.terminal.copySelection');
      const terminalOutput = await vscode.env.clipboard.readText();
      await vscode.env.clipboard.writeText(priorClipboard);

      if (!terminalOutput || !terminalOutput.trim()) {
        vscode.window.showWarningMessage('Highlight terminal output before sending to Gemini.');
        return;
      }

      const formatted = `Terminal output:\n\`\`\`text\n${terminalOutput.trim()}\n\`\`\``;
      const ok = await primary.insertTextIntoPrompt(formatted);
      if (ok) {
        vscode.window.showInformationMessage('Sent terminal output to Gemini chat.');
      } else {
        vscode.window.showErrorMessage('Could not find Gemini chat input box.');
      }
    })
  );
}

async function ensureConnected(primary?: GeminiCdpBridge): Promise<GeminiCdpBridge | undefined> {
  if (primary && primary.isConnected) return primary;
  const choice = await vscode.window.showWarningMessage(
    'Gemini Web Bridge is not connected to the Integrated Browser.',
    'Open & Attach Gemini'
  );
  if (choice === 'Open & Attach Gemini') {
    await vscode.commands.executeCommand('geminiBridge.openAndAttach');
  }
  return undefined;
}

export function deactivate() { }
