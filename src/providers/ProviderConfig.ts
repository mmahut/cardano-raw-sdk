export type ProviderConfig =
  | { type: "iagon"; apiKey: string; assetCacheTTL?: number; disableSslVerification?: boolean }
  | { type: "blockfrost"; projectId: string; assetCacheTTL?: number }
  | { type: "koios"; customUrl?: string; assetCacheTTL?: number };
