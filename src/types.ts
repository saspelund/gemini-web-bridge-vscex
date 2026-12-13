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

export interface SavedSessionEntry {
  id: string;
  viewColumn: number;
  chatHash: string | null;
  url: string;
  updatedAt: number;
}

export interface PersistedBridgeState {
  sessions: SavedSessionEntry[];
}
