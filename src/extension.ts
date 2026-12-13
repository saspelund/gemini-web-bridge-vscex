import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import * as crypto from 'crypto';
import { GeminiCdpBridge, UsageQuotaInfo } from './cdpBridge';

const EXT_MAP: Record<string, string> = {
  typescript: 'ts', ts: 'ts', javascript: 'js', js: 'js',
  python: 'py', py: 'py', bash: 'sh', sh: 'sh', shell: 'sh',
  powershell: 'ps1', json: 'json', html: 'html', css: 'css',
  rust: 'rs', go: 'go', cpp: 'cpp', c: 'c', java: 'java',
  sql: 'sql', yaml: 'yaml', markdown: 'md'
};

interface SavedSessionEntry {
  id: string;
  viewColumn: number;
  chatHash: string | null;
  url: string;
  updatedAt: number;
}

interface PersistedBridgeState {
  sessions: SavedSessionEntry[];
}

function isCleanGeminiUrl(rawUrl: string | undefined | null): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname === 'gemini.google.com' && !parsed.pathname.includes('/widget/');
  } catch {
    return false;
  }
}

export function activate(context: vscode.ExtensionContext) {
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.command = 'geminiBridge.openAndAttach';
  setDisconnectedStatus(statusBar, 0);
  statusBar.show();
  context.subscriptions.push(statusBar);

  const bridges = new Map<string, GeminiCdpBridge>();
  let activeBridgeId: string | null = null;
  let refreshTimer: NodeJS.Timeout | undefined;
  let isCheckingUsage = false;
  let lastSerializedSessions = '';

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
      const cleanUrl = isCleanGeminiUrl(url) ? url : 'https://gemini.google.com/app';
      const hashMatch = cleanUrl.match(/gemini\.google\.com\/app\/([a-zA-Z0-9_-]+)/);
      entries.push({
        id: b.id,
        viewColumn: b.viewColumn,
        chatHash: hashMatch ? hashMatch[1] : null,
        url: cleanUrl,
        updatedAt: Date.now()
      });
    }

    if (entries.length === 0) {
      return;
    }

    const signature = JSON.stringify(
      entries.map((e) => ({ viewColumn: e.viewColumn, chatHash: e.chatHash, url: e.url }))
    );
    if (signature === lastSerializedSessions) {
      return;
    }
    lastSerializedSessions = signature;
    writeStateFile({ sessions: entries });
  };

  const clearPersistedSessions = () => {
    lastSerializedSessions = '';
    writeStateFile({ sessions: [] });
  };

  const updateUsageStatus = async () => {
    const primary = getPrimaryBridge();
    if (!primary || isCheckingUsage) return;
    isCheckingUsage = true;
    statusBar.text = '$(sync~spin) Gemini Bridge: Checking quota...';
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
          clearPersistedSessions();
          if (refreshTimer) {
            clearInterval(refreshTimer);
            refreshTimer = undefined;
          }
          isCheckingUsage = false;
          setDisconnectedStatus(statusBar, 0);
        } else {
          persistOpenSessions(false).catch(() => {});
          applyConnectedQuotaStatus(statusBar, null, bridges.size);
        }
      },
      () => {
        persistOpenSessions(false).catch(() => {});
      }
    );
    bridges.set(id, instance);
    activeBridgeId = id;
    return instance;
  };

  const ensureRefreshTimer = () => {
    if (refreshTimer) return;
    refreshTimer = setInterval(() => {
      updateUsageStatus().catch(() => {});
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
    restoreSavedSessionsOnStartup(createBridgeInstance, persistOpenSessions, async () => {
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

      const saved = readStateFile().sessions.filter((s) => isCleanGeminiUrl(s.url));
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

function isStandardEditorInput(input: unknown): boolean {
  return (
    input instanceof vscode.TabInputText ||
    input instanceof vscode.TabInputTextDiff ||
    input instanceof vscode.TabInputNotebook ||
    input instanceof vscode.TabInputNotebookDiff
  );
}

function isCandidateBrowserTab(tab: vscode.Tab, savedColumns?: Set<number>): boolean {
  if (tab.input === null) return true;
  if (/gemini/i.test(tab.label)) return true;
  const inputAny = tab.input as any;
  const uriStr = String(inputAny?.uri || inputAny?.url || '');
  if (uriStr.includes('gemini.google.com')) return true;

  if (!isStandardEditorInput(tab.input) && savedColumns) {
    const col = tab.group.viewColumn;
    if (col !== undefined && savedColumns.has(col)) {
      return true;
    }
  }
  return false;
}

function findOldBrowserTabsInColumn(viewColumn: vscode.ViewColumn): vscode.Tab[] {
  const matches: vscode.Tab[] = [];
  for (const group of vscode.window.tabGroups.all) {
    if (group.viewColumn !== viewColumn) continue;
    for (const tab of group.tabs) {
      if (tab.isActive) continue;
      if (tab.input === null || /gemini/i.test(tab.label)) {
        matches.push(tab);
      }
    }
  }
  return matches;
}

async function closeTabsSafely(tabs: vscode.Tab[]): Promise<void> {
  if (tabs.length === 0) return;
  try {
    await vscode.window.tabGroups.close(tabs, true);
  } catch (err) {
    console.error('[GeminiBridge] Failed to close old tab(s):', err);
  }
}

function pickSafeViewColumn(): vscode.ViewColumn {
  const activeGroup = vscode.window.tabGroups.activeTabGroup;
  const activeTab = activeGroup?.activeTab;
  const isDiffTab =
    activeTab?.input instanceof vscode.TabInputTextDiff ||
    activeTab?.input instanceof vscode.TabInputNotebookDiff;

  if (isDiffTab) {
    const nonDiffGroup = vscode.window.tabGroups.all.find((g) => {
      const t = g.activeTab;
      return !(
        t?.input instanceof vscode.TabInputTextDiff ||
        t?.input instanceof vscode.TabInputNotebookDiff
      );
    });
    return nonDiffGroup?.viewColumn || vscode.ViewColumn.One;
  }

  return vscode.ViewColumn.Beside;
}

function getStateFilePath(): string {
  const configured = vscode.workspace
    .getConfiguration('geminiBridge')
    .get<string>('stateFilePath', '')
    .trim();
  if (configured) return configured;

  const workspaceKey = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || 'global';
  const hash = crypto.createHash('sha1').update(workspaceKey).digest('hex').slice(0, 12);
  return path.join(os.tmpdir(), `gemini-web-bridge-state-${hash}.json`);
}

function readStateFile(): PersistedBridgeState {
  try {
    const filePath = getStateFilePath();
    if (!fs.existsSync(filePath)) return { sessions: [] };
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!Array.isArray(parsed?.sessions)) return { sessions: [] };
    const valid = parsed.sessions.filter((s: any) => isCleanGeminiUrl(s?.url));
    return { sessions: valid };
  } catch {
    return { sessions: [] };
  }
}

function writeStateFile(state: PersistedBridgeState): void {
  try {
    const filePath = getStateFilePath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(state, null, 2), 'utf8');
  } catch (err) {
    console.error('[GeminiBridge] Failed to persist state file:', err);
  }
}

async function restoreSavedSessionsOnStartup(
  createBridge: (id: string, viewColumn: vscode.ViewColumn) => GeminiCdpBridge,
  persistOpenSessions: (forceSyncUrl?: boolean) => Promise<void>,
  onComplete: () => Promise<void>
): Promise<void> {
  const saved = readStateFile().sessions;
  if (saved.length === 0) {
    return;
  }

  await new Promise((r) => setTimeout(r, 1200));

  const savedColumns = new Set<number>(saved.map((s) => s.viewColumn));
  const restoredTabs: vscode.Tab[] = [];
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      if (isCandidateBrowserTab(tab, savedColumns)) {
        restoredTabs.push(tab);
      }
    }
  }

  console.log(
    `[GeminiBridge] Startup restore: savedSessions=${saved.length}, restoredTabs=${restoredTabs.length}`
  );

  const targetsToOpen: Array<{ viewColumn: vscode.ViewColumn; url: string }> = [];
  if (restoredTabs.length > 0) {
    const count = Math.min(saved.length, restoredTabs.length);
    for (let i = 0; i < count; i++) {
      const s = saved[i];
      const tab = restoredTabs[i];
      const col = tab.group.viewColumn || s.viewColumn || vscode.ViewColumn.Beside;
      const targetUrl = s.chatHash
        ? `https://gemini.google.com/app/${s.chatHash}`
        : s.url || 'https://gemini.google.com/app';
      targetsToOpen.push({ viewColumn: col, url: targetUrl });
    }
    await closeTabsSafely(restoredTabs.slice(0, count));
  } else {
    for (const s of saved) {
      const targetUrl = s.chatHash
        ? `https://gemini.google.com/app/${s.chatHash}`
        : s.url || 'https://gemini.google.com/app';
      targetsToOpen.push({ viewColumn: s.viewColumn || vscode.ViewColumn.Beside, url: targetUrl });
    }
  }

  for (const target of targetsToOpen) {
    const bridge = createBridge(crypto.randomUUID(), target.viewColumn);
    await bridge.openAndConnect(target.url);
  }

  await persistOpenSessions(false);
  await onComplete();
}

function setDisconnectedStatus(statusBar: vscode.StatusBarItem, count: number) {
  statusBar.text = count > 0 ? `$(check) Gemini Bridge (${count})` : '$(plug) Gemini Bridge: Disconnected';
  statusBar.tooltip = 'Click to open Gemini Web Chat and attach bridge';
}

function applyConnectedQuotaStatus(
  statusBar: vscode.StatusBarItem,
  quota: UsageQuotaInfo | null,
  sessionCount: number
) {
  const countSuffix = sessionCount > 1 ? ` [${sessionCount}]` : '';
  if (quota && quota.fiveHourRemainingPct !== null) {
    const resetPart = quota.fiveHourReset24 ? `: ${quota.fiveHourReset24}` : '';
    statusBar.text = `$(check) Gemini Bridge${countSuffix}: 5h: ${quota.fiveHourRemainingPct}%${resetPart}`;
  } else {
    statusBar.text = `$(check) Gemini Bridge${countSuffix}: Connected`;
  }

  const md = new vscode.MarkdownString('', true);
  md.isTrusted = true;
  md.appendMarkdown(`**Gemini Web Usage Limits** (${sessionCount} active tab${sessionCount === 1 ? '' : 's'})\n\n`);

  if (quota && quota.fiveHourRemainingPct !== null) {
    const fiveReset = quota.fiveHourReset24 ? ` (resets at **${quota.fiveHourReset24}**)` : '';
    md.appendMarkdown(`* **5-hour limit:** **${quota.fiveHourRemainingPct}%** remaining${fiveReset}\n`);
  } else {
    md.appendMarkdown('* **5-hour limit:** Unavailable (sign in or click Refresh)\n');
  }

  if (quota && quota.weeklyRemainingPct !== null) {
    const weekReset = quota.weeklyResetRaw ? ` (resets **${quota.weeklyResetRaw}**)` : '';
    md.appendMarkdown(`* **7-day limit:** **${quota.weeklyRemainingPct}%** remaining${weekReset}\n`);
  }

  md.appendMarkdown(
    '\n[$(refresh) Refresh Quota](command:geminiBridge.refreshUsage)  |  [Check Usage in Background](command:geminiBridge.openUsageInVSCode)'
  );
  statusBar.tooltip = md;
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

function sanitizeRelativeFilename(rawName: string, fallbackExt: string): string {
  const normalized = rawName.replace(/\\/g, '/').replace(/^\/+/, '');
  const safeParts = normalized
    .split('/')
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .map((seg) => seg.replace(/[<>:"|?*]/g, '_'));
  return safeParts.length > 0 ? safeParts.join('/') : `gemini-snippet.${fallbackExt}`;
}

async function handleSaveCodeToWorkspace(
  code: string,
  language: string,
  suggestedFilename?: string
) {
  const folder = vscode.workspace.workspaceFolders?.[0];
  const ext = EXT_MAP[language] || 'txt';
  const targetName = suggestedFilename
    ? sanitizeRelativeFilename(suggestedFilename, ext)
    : `gemini-snippet.${ext}`;

  const defaultUri = folder
    ? vscode.Uri.joinPath(folder.uri, ...targetName.split('/'))
    : undefined;

  const targetUri = await vscode.window.showSaveDialog({
    defaultUri,
    saveLabel: 'Save Gemini Code to Workspace'
  });

  if (!targetUri) return;

  await vscode.workspace.fs.writeFile(targetUri, Buffer.from(code, 'utf8'));
  const doc = await vscode.workspace.openTextDocument(targetUri);
  await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
}

async function handleRunCommandInTerminal(command: string) {
  const cleaned = command.trim();
  if (!cleaned) return;

  const terminal = vscode.window.activeTerminal || vscode.window.createTerminal('Gemini Bridge');
  terminal.show(true);
  terminal.sendText(cleaned, true);
}

export function deactivate() {}
