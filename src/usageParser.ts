import { UsageQuotaInfo } from './types';

export function isValidGeminiAppUrl(rawUrl: string | undefined | null): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.hostname === 'gemini.google.com' &&
      !parsed.pathname.includes('/widget/')
    );
  } catch {
    return false;
  }
}

export function extractChatHash(rawUrl: string | undefined | null): string | null {
  if (!isValidGeminiAppUrl(rawUrl)) return null;
  const match = rawUrl!.match(/gemini\.google\.com\/app\/([a-zA-Z0-9_-]+)/);
  return match ? match[1] : null;
}

export function to24HourTime(rawReset: string | undefined): string | null {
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

export function parseUsageText(rawBody: string): UsageQuotaInfo {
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
