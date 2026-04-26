import type { AssetInfoResponse } from "../types/index.js";

interface CachedEntry {
  data: AssetInfoResponse;
  timestamp: number;
}

export class AssetInfoCache {
  private readonly cache = new Map<string, CachedEntry>();
  private readonly ttl: number;

  constructor(ttl: number = 1000 * 60 * 60 * 24) {
    this.ttl = ttl;
  }

  get(key: string): AssetInfoResponse | null {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.timestamp >= this.ttl) {
      this.cache.delete(key);
      return null;
    }
    return entry.data;
  }

  set(key: string, data: AssetInfoResponse): void {
    this.cache.set(key, { data, timestamp: Date.now() });
  }

  delete(policyId?: string, assetName?: string): void {
    if (policyId && assetName) {
      this.cache.delete(`${policyId}.${assetName}`);
    } else if (policyId) {
      for (const key of this.cache.keys()) {
        if (key.startsWith(policyId)) this.cache.delete(key);
      }
    } else {
      this.cache.clear();
    }
  }

  stats(): object {
    return {
      size: this.cache.size,
      ttl: this.ttl,
      entries: Array.from(this.cache.entries()).map(([key, entry]) => ({
        asset: key,
        age: Date.now() - entry.timestamp,
        expiresIn: Math.max(0, this.ttl - (Date.now() - entry.timestamp)),
      })),
    };
  }
}
