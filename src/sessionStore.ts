import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import * as crypto from 'crypto';
import { PersistedBridgeState, SavedSessionEntry } from './types';
import { isValidGeminiAppUrl } from './usageParser';

export class SessionStore {
  private lastSerializedSessions = '';

  public getStateFilePath(): string {
    const configured = vscode.workspace
      .getConfiguration('geminiBridge')
      .get<string>('stateFilePath', '')
      .trim();
    if (configured) return configured;

    const workspaceKey = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || 'global';
    const hash = crypto.createHash('sha1').update(workspaceKey).digest('hex').slice(0, 12);
    return path.join(os.tmpdir(), `gemini-web-bridge-state-${hash}.json`);
  }

  public read(): PersistedBridgeState {
    try {
      const filePath = this.getStateFilePath();
      if (!fs.existsSync(filePath)) return { sessions: [] };
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!Array.isArray(parsed?.sessions)) return { sessions: [] };
      const valid = parsed.sessions.filter((s: any) => isValidGeminiAppUrl(s?.url));
      return { sessions: valid };
    } catch {
      return { sessions: [] };
    }
  }

  public write(entries: SavedSessionEntry[]): void {
    if (entries.length === 0) return;

    const signature = JSON.stringify(
      entries.map((e) => ({ viewColumn: e.viewColumn, chatHash: e.chatHash, url: e.url }))
    );
    if (signature === this.lastSerializedSessions) {
      return;
    }
    this.lastSerializedSessions = signature;
    this.writeRaw({ sessions: entries });
  }

  public clear(): void {
    this.lastSerializedSessions = '';
    this.writeRaw({ sessions: [] });
  }

  private writeRaw(state: PersistedBridgeState): void {
    try {
      const filePath = this.getStateFilePath();
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, JSON.stringify(state, null, 2), 'utf8');
    } catch (err) {
      console.error('[GeminiBridge] Failed to persist state file:', err);
    }
  }
}
