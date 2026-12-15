/**
 * CR-08: Pure monotonic request-sequence & key guard for async UI detail fetches.
 * - `begin(key)` switches activeKey (explicit user navigation).
 * - `beginIfActive(key)` starts a refresh ONLY if `key` is STILL the active key
 *   (so late callbacks from an inactive task NEVER hijack or blank the current task!).
 */
export interface LatestRequestGuard<TKey = string> {
  begin(key: TKey): { seq: number; key: TKey };
  beginIfActive(key: TKey): { seq: number; key: TKey } | null;
  setActiveKey(key: TKey | null): void;
  isCurrent(token: { seq: number; key: TKey }): boolean;
  getActiveKey(): TKey | null;
}

export function createLatestRequestGuard<TKey = string>(): LatestRequestGuard<TKey> {
  let seq = 0;
  let activeKey: TKey | null = null;

  return {
    begin(key: TKey) {
      seq += 1;
      activeKey = key;
      return { seq, key };
    },
    beginIfActive(key: TKey) {
      if (activeKey !== key) return null;
      seq += 1;
      return { seq, key };
    },
    setActiveKey(key: TKey | null) {
      seq += 1;
      activeKey = key;
    },
    isCurrent(token: { seq: number; key: TKey }) {
      return token.seq === seq && activeKey === token.key;
    },
    getActiveKey() {
      return activeKey;
    },
  };
}
