import * as vscode from 'vscode';

const EXT_MAP: Record<string, string> = {
  typescript: 'ts', ts: 'ts', javascript: 'js', js: 'js',
  python: 'py', py: 'py', bash: 'sh', sh: 'sh', shell: 'sh',
  powershell: 'ps1', json: 'json', html: 'html', css: 'css',
  rust: 'rs', go: 'go', cpp: 'cpp', c: 'c', java: 'java',
  sql: 'sql', yaml: 'yaml', markdown: 'md', ahk: 'ahk',
  autohotkey: 'ahk'
};

export function sanitizeRelativeFilename(rawName: string, fallbackExt: string): string {
  const normalized = rawName.replace(/\\/g, '/').replace(/^\/+/, '');
  const safeParts = normalized
    .split('/')
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .map((seg) => seg.replace(/[<>:"|?*]/g, '_'));
  return safeParts.length > 0 ? safeParts.join('/') : `gemini-snippet.${fallbackExt}`;
}

export async function handleSaveCodeToWorkspace(
  code: string,
  language: string,
  suggestedFilename?: string
): Promise<void> {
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

export async function handleRunCommandInTerminal(command: string): Promise<void> {
  const cleaned = command.trim();
  if (!cleaned) return;

  const terminal = vscode.window.activeTerminal || vscode.window.createTerminal('Gemini Bridge');
  terminal.show(true);
  terminal.sendText(cleaned, true);
}
