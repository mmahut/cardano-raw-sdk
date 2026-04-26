import { SdkApiError } from "../../types/index.js";
import type { AssetMetadata } from "../../types/index.js";

export function mapBlockfrostError(error: unknown, operation: string): never {
  if (error && typeof error === "object") {
    const e = error as Record<string, unknown>;
    const status = typeof e["status_code"] === "number" ? (e["status_code"] as number) : 500;
    const errType = typeof e["error"] === "string" ? (e["error"] as string) : undefined;
    const msg = typeof e["message"] === "string" ? (e["message"] as string) : String(error);
    throw new SdkApiError(`${operation}: ${msg}`, status, errType);
  }
  throw new SdkApiError(`${operation}: ${String(error)}`, 500);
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
 * Normalize Blockfrost onchain_metadata or metadata into our AssetMetadata shape.
 */
export function normalizeBlockfrostMetadata(raw: unknown): AssetMetadata | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  return {
    name: typeof m["name"] === "string" ? (m["name"] as string) : "",
    ticker: typeof m["ticker"] === "string" ? (m["ticker"] as string) : "",
    description: typeof m["description"] === "string" ? (m["description"] as string) : "",
    decimals: typeof m["decimals"] === "number" ? (m["decimals"] as number) : 0,
    image: typeof m["image"] === "string" ? (m["image"] as string) : "",
    url: typeof m["url"] === "string" ? (m["url"] as string) : "",
    logo: typeof m["logo"] === "string" ? (m["logo"] as string) : "",
  };
}
