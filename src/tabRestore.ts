import * as vscode from 'vscode';
import * as crypto from 'crypto';
import { GeminiCdpBridge } from './cdpBridge';
import { SessionStore } from './sessionStore';

function isStandardEditorInput(input: unknown): boolean {
  return (
    input instanceof vscode.TabInputText ||
    input instanceof vscode.TabInputTextDiff ||
    input instanceof vscode.TabInputNotebook ||
    input instanceof vscode.TabInputNotebookDiff
  );
}

export function isCandidateBrowserTab(tab: vscode.Tab, savedColumns?: Set<number>): boolean {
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

export function findOldBrowserTabsInColumn(viewColumn: vscode.ViewColumn): vscode.Tab[] {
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

export async function closeTabsSafely(tabs: vscode.Tab[]): Promise<void> {
  if (tabs.length === 0) return;
  try {
    await vscode.window.tabGroups.close(tabs, true);
  } catch (err) {
    console.error('[GeminiBridge] Failed to close old tab(s):', err);
  }
}

export function pickSafeViewColumn(): vscode.ViewColumn {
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

export async function restoreSavedSessionsOnStartup(
  store: SessionStore,
  createBridge: (id: string, viewColumn: vscode.ViewColumn) => GeminiCdpBridge,
  persistOpenSessions: (forceSyncUrl?: boolean) => Promise<void>,
  onComplete: () => Promise<void>
): Promise<void> {
  const saved = store.read().sessions;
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
