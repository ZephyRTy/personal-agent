/**
 * CR-08: Pure monotonic request-sequence & key guard for async UI detail fetches.
 * Ensures out-of-order late responses (e.g. task A resolving after user switched to task B)
 * are deterministically discarded.
 */
export interface LatestRequestGuard<TKey = string> {
  begin(key: TKey): { seq: number; key: TKey };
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
