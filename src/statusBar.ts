import * as vscode from 'vscode';
import { UsageQuotaInfo } from './types';

export function setDisconnectedStatus(statusBar: vscode.StatusBarItem, count: number): void {
  statusBar.text = count > 0 ? `$(check) Gemini Bridge (${count})` : '$(plug) Gemini Bridge: Disconnected';
  statusBar.tooltip = 'Click to open Gemini Web Chat and attach bridge';
}

export function setCheckingQuotaStatus(statusBar: vscode.StatusBarItem): void {
  statusBar.text = '$(sync~spin) Gemini Bridge: Checking quota...';
}

export function applyConnectedQuotaStatus(
  statusBar: vscode.StatusBarItem,
  quota: UsageQuotaInfo | null,
  sessionCount: number
): void {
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
