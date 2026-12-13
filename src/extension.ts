import * as vscode from 'vscode';
import * as path from 'path';
import { GeminiCdpBridge, UsageQuotaInfo } from './cdpBridge';

const EXT_MAP: Record<string, string> = {
  typescript: 'ts', ts: 'ts', javascript: 'js', js: 'js',
  python: 'py', py: 'py', bash: 'sh', sh: 'sh', shell: 'sh',
  powershell: 'ps1', json: 'json', html: 'html', css: 'css',
  rust: 'rs', go: 'go', cpp: 'cpp', c: 'c', java: 'java',
  sql: 'sql', yaml: 'yaml', markdown: 'md'
};

export function activate(context: vscode.ExtensionContext) {
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.command = 'geminiBridge.openAndAttach';
  setDisconnectedStatus(statusBar);
  statusBar.show();
  context.subscriptions.push(statusBar);

  let refreshTimer: NodeJS.Timeout | undefined;

  const updateUsageStatus = async () => {
    if (!bridge.isConnected) return;
    const quota = await bridge.fetchUsageQuota();
    if (!bridge.isConnected) return;
    applyConnectedQuotaStatus(statusBar, quota);
  };

  const bridge = new GeminiCdpBridge(
    async (payload) => {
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
    () => {
      if (refreshTimer) {
        clearInterval(refreshTimer);
        refreshTimer = undefined;
      }
      setDisconnectedStatus(statusBar);
    }
  );

  context.subscriptions.push({
    dispose: () => {
      if (refreshTimer) clearInterval(refreshTimer);
    }
  });

  context.subscriptions.push(
    vscode.commands.registerCommand('geminiBridge.openUsageInVSCode', async () => {
      const win = vscode.window as any;
      if (typeof win.openBrowserTab === 'function') {
        const usageTab = await win.openBrowserTab('https://gemini.google.com', {
          viewColumn: vscode.ViewColumn.Beside
        });
        const cdp = await usageTab.startCDPSession();
        let id = 1;
        cdp.onDidReceiveMessage((raw: any) => {
          const msg = typeof raw === 'string' ? JSON.parse(raw) : raw;
          if (msg.id === 1 && msg.result?.targetInfos) {
            const target = msg.result.targetInfos.find((t: any) => t.type === 'page');
            if (target) {
              cdp.sendMessage({
                id: 2,
                method: 'Target.attachToTarget',
                params: { targetId: target.targetId, flatten: true }
              });
            }
          } else if (msg.id === 2 && msg.result?.sessionId) {
            setTimeout(() => {
              cdp.sendMessage({
                id: 3,
                sessionId: msg.result.sessionId,
                method: 'Runtime.evaluate',
                params: {
                  expression: `
                    const link = document.querySelector('a[href*="/usage"]');
                    if (link) { link.click(); }
                    else {
                      window.history.pushState({}, '', '/usage');
                      window.dispatchEvent(new PopStateEvent('popstate'));
                    }
                  `,
                  userGesture: true
                }
              });
            }, 2000);
          }
        });
        cdp.sendMessage({ id: id++, method: 'Target.getTargets', params: {} });
      }
    })
  );

  // 1. Open Gemini in Integrated Browser & attach bridge
  context.subscriptions.push(
    vscode.commands.registerCommand('geminiBridge.openAndAttach', async () => {
      if (bridge.isConnected) {
        await bridge.injectScript();
        statusBar.text = '$(sync~spin) Gemini Bridge: Checking quota...';
        await updateUsageStatus();
        return;
      }

      try {
        await bridge.openAndConnect('https://gemini.google.com/app');
        statusBar.text = '$(sync~spin) Gemini Bridge: Checking quota...';
        await updateUsageStatus();

        if (refreshTimer) clearInterval(refreshTimer);
        refreshTimer = setInterval(() => {
          updateUsageStatus().catch(() => { });
        }, 10 * 60 * 1000);
      } catch (err: any) {
        setDisconnectedStatus(statusBar);
        vscode.window.showErrorMessage(`Gemini Bridge error: ${err.message}`);
      }
    })
  );

  // Manual quota refresh command
  context.subscriptions.push(
    vscode.commands.registerCommand('geminiBridge.refreshUsage', async () => {
      if (!(await ensureConnected(bridge))) return;
      statusBar.text = '$(sync~spin) Gemini Bridge: Refreshing...';
      await updateUsageStatus();
    })
  );

  // 2. Right-click file in Explorer/Editor -> Upload to Gemini Chat
  context.subscriptions.push(
    vscode.commands.registerCommand(
      'geminiBridge.sendFileToChat',
      async (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
        if (!(await ensureConnected(bridge))) return;

        const targets = uris && uris.length > 0 ? uris : uri ? [uri] : [];
        if (targets.length === 0 && vscode.window.activeTextEditor) {
          targets.push(vscode.window.activeTextEditor.document.uri);
        }
        if (targets.length === 0) {
          vscode.window.showWarningMessage('Select a file in Explorer or open an editor first.');
          return;
        }

        const filePaths = targets.map((u) => u.fsPath);
        const uploaded = await bridge.uploadFiles(filePaths);

        if (uploaded) {
          vscode.window.showInformationMessage(`Uploaded ${filePaths.length} file(s) to Gemini chat.`);
        } else {
          for (const u of targets) {
            const bytes = await vscode.workspace.fs.readFile(u);
            const content = Buffer.from(bytes).toString('utf8');
            const name = path.basename(u.fsPath);
            await bridge.insertTextIntoPrompt(`File: \`${name}\`\n\`\`\`\n${content}\n\`\`\``);
          }
          vscode.window.showInformationMessage('Inserted file contents into Gemini prompt box.');
        }
      }
    )
  );

  // 3. Selection in Editor -> Send to Gemini Chat
  context.subscriptions.push(
    vscode.commands.registerCommand('geminiBridge.sendEditorSelectionToChat', async () => {
      if (!(await ensureConnected(bridge))) return;
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;

      const text = editor.document.getText(editor.selection);
      if (!text.trim()) return;

      const fileName = path.basename(editor.document.fileName);
      const lang = editor.document.languageId;
      const formatted = `From \`${fileName}\`:\n\`\`\`${lang}\n${text}\n\`\`\``;

      const ok = await bridge.insertTextIntoPrompt(formatted);
      if (!ok) {
        vscode.window.showErrorMessage('Could not find Gemini chat input box.');
      }
    })
  );

  // 4. Selection in Terminal -> Paste to Gemini Chat
  context.subscriptions.push(
    vscode.commands.registerCommand('geminiBridge.sendTerminalSelectionToChat', async () => {
      if (!(await ensureConnected(bridge))) return;

      const priorClipboard = await vscode.env.clipboard.readText();
      await vscode.commands.executeCommand('workbench.action.terminal.copySelection');
      const terminalOutput = await vscode.env.clipboard.readText();
      await vscode.env.clipboard.writeText(priorClipboard);

      if (!terminalOutput || !terminalOutput.trim()) {
        vscode.window.showWarningMessage('Highlight terminal output before sending to Gemini.');
        return;
      }

      const formatted = `Terminal output:\n\`\`\`text\n${terminalOutput.trim()}\n\`\`\``;
      const ok = await bridge.insertTextIntoPrompt(formatted);
      if (ok) {
        vscode.window.showInformationMessage('Sent terminal output to Gemini chat.');
      } else {
        vscode.window.showErrorMessage('Could not find Gemini chat input box.');
      }
    })
  );
}

function setDisconnectedStatus(statusBar: vscode.StatusBarItem) {
  statusBar.text = '$(plug) Gemini Bridge: Disconnected';
  statusBar.tooltip = 'Click to open Gemini Web Chat and attach bridge';
}

function applyConnectedQuotaStatus(
  statusBar: vscode.StatusBarItem,
  quota: UsageQuotaInfo | null
) {
  if (quota && quota.fiveHourRemainingPct !== null) {
    const resetPart = quota.fiveHourReset24 ? `: ${quota.fiveHourReset24}` : '';
    statusBar.text = `$(check) Gemini Bridge: 5h: ${quota.fiveHourRemainingPct}%${resetPart}`;
  } else {
    statusBar.text = '$(check) Gemini Bridge: Connected';
  }

  const md = new vscode.MarkdownString('', true);
  md.isTrusted = true;
  md.appendMarkdown('**Gemini Web Usage Limits**\n\n');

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
    '\n[$(refresh) Refresh Quota](command:geminiBridge.refreshUsage)  |  [Open Usage Page](command:geminiBridge.openUsageInVSCode)'
  );
  statusBar.tooltip = md;
}

async function ensureConnected(bridge: GeminiCdpBridge): Promise<boolean> {
  if (bridge.isConnected) return true;
  const choice = await vscode.window.showWarningMessage(
    'Gemini Web Bridge is not connected to the Integrated Browser.',
    'Open & Attach Gemini'
  );
  if (choice === 'Open & Attach Gemini') {
    await vscode.commands.executeCommand('geminiBridge.openAndAttach');
  }
  return false;
}

async function handleSaveCodeToWorkspace(
  code: string,
  language: string,
  suggestedFilename?: string
) {
  const folder = vscode.workspace.workspaceFolders?.[0];
  const ext = EXT_MAP[language] || 'txt';
  const targetName = suggestedFilename || `gemini-snippet.${ext}`;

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

export function deactivate() { }