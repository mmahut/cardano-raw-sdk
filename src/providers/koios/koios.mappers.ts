import { SdkApiError } from "../../types/index.js";
import type { UtxoData, AssetMetadata } from "../../types/index.js";

export function mapKoiosError(error: unknown, operation: string): never {
  if (error instanceof SdkApiError) throw error;
  const msg = error instanceof Error ? error.message : String(error);
  throw new SdkApiError(`${operation}: ${msg}`, 500);
}

/**
 * Decode a hex asset name string to ASCII, returning null if not valid printable ASCII.
 */
export function decodeHexAssetName(hex: string): string | null {
  try {
    const buf = Buffer.from(hex, "hex");
    const ascii = buf.toString("ascii");
    if (/^[\x20-\x7E]*$/.test(ascii)) return ascii;
    return null;
  } catch {
    return null;
  }
}

/**
 * Map a Koios UTxO entry to UtxoData.
 * Koios UTxOs:
 *   - top-level `value` field (string, lovelace)
 *   - `asset_list: [{policy_id, asset_name, quantity}]` for native assets
 *   - `tx_hash` + `tx_index` (not output_index)
 *   - `_extended: true` is required for asset_list to be populated
 */
export function mapKoiosUtxo(u: Record<string, unknown>, fallbackAddress: string): UtxoData {
  const lovelace = parseInt(String(u["value"] ?? "0"), 10);
  const assets: Record<string, number> = {};

  const assetList = u["asset_list"] as Array<{
    policy_id: string;
    asset_name: string;
    quantity: string;
  }> | undefined;

  if (assetList) {
    for (const a of assetList) {
      assets[`${a.policy_id}.${a.asset_name}`] = parseInt(a.quantity, 10);
    }
  }

  return {
    transaction_id: String(u["tx_hash"] ?? ""),
    output_index: typeof u["tx_index"] === "number" ? (u["tx_index"] as number) : 0,
    address: typeof u["address"] === "string" ? (u["address"] as string) : fallbackAddress,
    value: { lovelace, assets },
    datum_hash: (u["datum_hash"] as string | null) ?? null,
    script_hash: (u["script_hash"] as string | null) ?? null,
    // Koios UTxO list does not include slot; use sentinel 0
    created_at: {
      slot_no: 0,
      header_hash: typeof u["block_hash"] === "string" ? (u["block_hash"] as string) : "",
    },
  };
}

export function normalizeKoiosMetadata(raw: unknown): AssetMetadata | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  return {
    name: typeof m["name"] === "string" ? (m["name"] as string) : "",
    ticker: typeof m["ticker"] === "string" ? (m["ticker"] as string) : "",
    description: typeof m["description"] === "string" ? (m["description"] as string) : "",
    decimals: typeof m["decimals"] === "number" ? (m["decimals"] as number) : 0,
    image: typeof m["logo"] === "string" ? (m["logo"] as string) : "",
    url: typeof m["url"] === "string" ? (m["url"] as string) : "",
    logo: typeof m["logo"] === "string" ? (m["logo"] as string) : "",
  };
}
