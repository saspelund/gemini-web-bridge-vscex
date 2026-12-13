import * as vscode from 'vscode';
import * as path from 'path';
import { GeminiCdpBridge } from './cdpBridge';

const EXT_MAP: Record<string, string> = {
  typescript: 'ts', ts: 'ts', javascript: 'js', js: 'js',
  python: 'py', py: 'py', bash: 'sh', sh: 'sh', shell: 'sh',
  powershell: 'ps1', json: 'json', html: 'html', css: 'css',
  rust: 'rs', go: 'go', cpp: 'cpp', c: 'c', java: 'java',
  sql: 'sql', yaml: 'yaml', markdown: 'md'
};

export function activate(context: vscode.ExtensionContext) {
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.text = '$(plug) Gemini Bridge: Disconnected';
  statusBar.command = 'geminiBridge.openAndAttach';
  statusBar.show();
  context.subscriptions.push(statusBar);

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
      statusBar.text = '$(plug) Gemini Bridge: Disconnected';
    }
  );


  context.subscriptions.push(
    vscode.commands.registerCommand('geminiBridge.openAndAttach', async () => {
      if (bridge.isConnected) {
        await bridge.injectScript();
        vscode.window.showInformationMessage('Gemini Web Bridge script re-injected.');
        return;
      }

      try {
        await bridge.openAndConnect('https://gemini.google.com/app');
        statusBar.text = '$(check) Gemini Bridge: Connected';
        vscode.window.showInformationMessage('Gemini Web Bridge connected.');
      } catch (err: any) {
        vscode.window.showErrorMessage(`Gemini Bridge error: ${err.message}`);
      }
    })
  );

  // 3. Right-click selection in Editor -> Send to Gemini Chat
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

  // 4. Right-click selection in Terminal -> Paste to Gemini Chat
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

export function deactivate() {}
