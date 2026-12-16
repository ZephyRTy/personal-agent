function isSubsequence(needle: string, haystack: string): boolean {
  const needleChars = Array.from(needle);
  if (needleChars.length === 0) return true;
  let index = 0;
  for (const ch of haystack) {
    if (ch === needleChars[index]) {
      index += 1;
      if (index === needleChars.length) return true;
    }
  }
  return false;
}

/**
 * Matches a task title against a search query:
 * - Ignores leading/trailing whitespace and English letter case
 * - Supports Chinese, English, multi-keyword tokens, and ordered fuzzy subsequence matching
 */
export function matchesTaskTitleSearch(title: string, rawQuery: string): boolean {
  const normalizedQuery = rawQuery.trim().normalize("NFKC").toLowerCase();
  if (!normalizedQuery) return true;
  const normalizedTitle = title.normalize("NFKC").toLowerCase();
  const tokens = normalizedQuery.split(/\s+/).filter(Boolean);
  return tokens.every(
    (token) => normalizedTitle.includes(token) || isSubsequence(token, normalizedTitle)
  );
}
