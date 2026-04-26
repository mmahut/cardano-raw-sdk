import axios, { type AxiosInstance } from "axios";
import type { ICardanoProvider } from "../ICardanoProvider.js";
import { AssetInfoCache } from "../AssetInfoCache.js";
import { mapKoiosError, mapKoiosUtxo, decodeHexAssetName, normalizeKoiosMetadata } from "./koios.mappers.js";
import { Networks, RewardType, SdkApiError } from "../../types/index.js";
import type {
  BalanceResponse,
  GroupedBalanceResponse,
  DetailedTxHistoryResponse,
  TransferResponse,
  UtxoIagonResponse,
  GetTransactionHistoryOpts,
  TransactionDetailsResponse,
  StakeAccountRewardsResponse,
  StakeAccountInfoResponse,
  CurrentEpochResponse,
  PoolInfoResponse,
  PoolMetadataResponse,
  PoolDelegatorsResponse,
  PoolDelegatorsListResponse,
  PoolBlocksResponse,
  DelegationHistoryResponse,
  AccountAssetsResponse,
  RegistrationHistoryResponse,
  WithdrawalHistoryResponse,
  PaymentAddressesResponse,
  HealthStatusResponse,
  AssetInfoResponse,
  getBalanceByAddressOpts,
  getBalanceByCredentialOpts,
  getBalanceByStakeKeyOpts,
} from "../../types/index.js";

/**
 * Sentinel values used when Koios does not provide certain fields:
 * - Transaction list: slot_no=0, block_hash="", fee=0, size=0, inputs=[], outputs=[]
 * - UTxO created_at: slot_no=0
 * - pagination.total: -1 (Koios returns total via header but we don't surface it here)
 * - last_updated: slot_no=0, block_hash="", block_time=""
 * - account history: cert_index=0 (not exposed by account_update_history)
 */

const KOIOS_MAINNET = "https://api.koios.rest/api/v1";
const KOIOS_PREPROD = "https://preprod.koios.rest/api/v1";

export class KoiosProvider implements ICardanoProvider {
  private readonly client: AxiosInstance;
  private readonly cache: AssetInfoCache;
  private readonly networkName: string;

  constructor(network: Networks, customUrl?: string, assetCacheTTL?: number) {
    if (network === Networks.PREVIEW) {
      throw new Error("Networks.PREVIEW is not supported by KoiosProvider");
    }

    const baseURL =
      customUrl ?? (network === Networks.MAINNET ? KOIOS_MAINNET : KOIOS_PREPROD);

    this.networkName = network === Networks.MAINNET ? "mainnet" : "preprod";

    this.client = axios.create({
      baseURL,
      timeout: 30_000,
      headers: { "Content-Type": "application/json" },
    });

    this.cache = new AssetInfoCache(assetCacheTTL);
  }

  private async get<T>(path: string, params?: Record<string, string>): Promise<T> {
    const response = await this.client.get<T>(path, { params });
    return response.data;
  }

  private async post<T>(path: string, body: unknown, params?: Record<string, string>): Promise<T> {
    const response = await this.client.post<T>(path, body, { params });
    return response.data;
  }

  /** Exhaust paginated POST endpoint, returning all items. */
  private async postAll<T>(path: string, body: unknown): Promise<T[]> {
    const pageSize = 1000;
    let offset = 0;
    const results: T[] = [];

    while (true) {
      const page = await this.post<T[]>(path, body, {
        offset: String(offset),
        limit: String(pageSize),
      });
      if (!page || page.length === 0) break;
      results.push(...page);
      if (page.length < pageSize) break;
      offset += pageSize;
    }

    return results;
  }

  /** Paginated POST with SDK-level offset/limit (client-side slice). */
  private async postPaged<T>(
    path: string,
    body: unknown,
    offset?: number,
    limit?: number
  ): Promise<T[]> {
    const resolvedOffset = offset ?? 0;
    const resolvedLimit = limit ?? 100;
    return this.post<T[]>(path, body, {
      offset: String(resolvedOffset),
      limit: String(resolvedLimit),
    });
  }

  // ---------------------------------------------------------------------------
  // Health
  // ---------------------------------------------------------------------------

  public checkHealth = async (): Promise<HealthStatusResponse> => {
    try {
      await this.get("/tip");
      return {
        success: true,
        data: { status: "healthy", timestamp: new Date().toISOString() },
      };
    } catch {
      return {
        success: false,
        data: { status: "unhealthy", timestamp: new Date().toISOString() },
      };
    }
  };

  // ---------------------------------------------------------------------------
  // UTxOs
  // ---------------------------------------------------------------------------

  public getUtxosByAddress = async (address: string): Promise<UtxoIagonResponse> => {
    try {
      const data = await this.postAll<Record<string, unknown>>(
        "/address_utxos",
        { _addresses: [address], _extended: true }
      );
      return { success: true, data: data.map((u) => mapKoiosUtxo(u, address)) };
    } catch (error) {
      return mapKoiosError(error, `getUtxosByAddress(${address})`);
    }
  };

  public getUtxosByCredential = async (credential: string): Promise<UtxoIagonResponse[]> => {
    try {
      const data = await this.postAll<Record<string, unknown>>(
        "/credential_utxos",
        { _payment_credentials: [credential], _extended: true }
      );
      return [{ success: true, data: data.map((u) => mapKoiosUtxo(u, "")) }];
    } catch (error) {
      return mapKoiosError(error, `getUtxosByCredential(${credential})`);
    }
  };

  public getUtxosByStakeKey = async (stakeKey: string): Promise<UtxoIagonResponse[]> => {
    try {
      const data = await this.postAll<Record<string, unknown>>(
        "/account_utxos",
        { _stake_addresses: [stakeKey], _extended: true }
      );
      // Group by address so callers get one response per address
      const byAddress = new Map<string, UtxoIagonResponse>();
      for (const u of data) {
        const addr = typeof u["address"] === "string" ? (u["address"] as string) : "";
        if (!byAddress.has(addr)) {
          byAddress.set(addr, { success: true, data: [] });
        }
        byAddress.get(addr)!.data!.push(mapKoiosUtxo(u, addr));
      }
      return Array.from(byAddress.values());
    } catch (error) {
      return mapKoiosError(error, `getUtxosByStakeKey(${stakeKey})`);
    }
  };

  // ---------------------------------------------------------------------------
  // Balance
  // ---------------------------------------------------------------------------

  public getBalanceByAddress = async (
    params: getBalanceByAddressOpts
  ): Promise<BalanceResponse | GroupedBalanceResponse> => {
    try {
      const data = await this.post<Array<Record<string, unknown>>>(
        "/address_info",
        { _addresses: [params.address] }
      );
      const info = data?.[0];
      if (!info) return { success: true, data: { lovelace: 0, assets: {} } };

      const lovelace = parseInt(String(info["balance"] ?? "0"), 10);
      const assets: Record<string, number> = {};

      const utxoSet = info["utxo_set"] as Array<Record<string, unknown>> | undefined;
      if (utxoSet) {
        for (const utxo of utxoSet) {
          const assetList = utxo["asset_list"] as Array<{
            policy_id: string;
            asset_name: string;
            quantity: string;
          }> | undefined;
          if (assetList) {
            for (const a of assetList) {
              const key = `${a.policy_id}.${a.asset_name}`;
              assets[key] = (assets[key] ?? 0) + parseInt(a.quantity, 10);
            }
          }
        }
      }

      return this.buildBalanceResponse(lovelace, assets, params.groupByPolicy);
    } catch (error) {
      return mapKoiosError(error, `getBalanceByAddress(${params.address})`);
    }
  };

  public getBalanceByCredential = async (
    params: getBalanceByCredentialOpts
  ): Promise<BalanceResponse | GroupedBalanceResponse> => {
    try {
      const data = await this.postAll<Record<string, unknown>>(
        "/credential_utxos",
        { _payment_credentials: [params.credential], _extended: true }
      );
      return this.aggregateUtxoBalance(data, params.groupByPolicy);
    } catch (error) {
      return mapKoiosError(error, `getBalanceByCredential(${params.credential})`);
    }
  };

  public getBalanceByStakeKey = async (
    params: getBalanceByStakeKeyOpts
  ): Promise<BalanceResponse | GroupedBalanceResponse> => {
    try {
      const [accountData, assetData] = await Promise.all([
        this.post<Array<Record<string, unknown>>>(
          "/account_info",
          { _stake_addresses: [params.stakeKey] }
        ),
        this.postAll<Record<string, unknown>>(
          "/account_assets",
          { _stake_addresses: [params.stakeKey] }
        ),
      ]);

      const acc = accountData?.[0];
      const lovelace = parseInt(String(acc?.["total_balance"] ?? "0"), 10);
      const assets: Record<string, number> = {};

      for (const a of assetData) {
        const key = `${a["policy_id"]}.${a["asset_name"]}`;
        assets[key] = (assets[key] ?? 0) + parseInt(String(a["quantity"] ?? "0"), 10);
      }

      return this.buildBalanceResponse(lovelace, assets, params.groupByPolicy);
    } catch (error) {
      return mapKoiosError(error, `getBalanceByStakeKey(${params.stakeKey})`);
    }
  };

  private aggregateUtxoBalance(
    utxos: Array<Record<string, unknown>>,
    groupByPolicy: boolean
  ): BalanceResponse | GroupedBalanceResponse {
    let lovelace = 0;
    const assets: Record<string, number> = {};

    for (const u of utxos) {
      lovelace += parseInt(String(u["value"] ?? "0"), 10);
      const assetList = u["asset_list"] as Array<{
        policy_id: string;
        asset_name: string;
        quantity: string;
      }> | undefined;
      if (assetList) {
        for (const a of assetList) {
          const key = `${a.policy_id}.${a.asset_name}`;
          assets[key] = (assets[key] ?? 0) + parseInt(a.quantity, 10);
        }
      }
    }

    return this.buildBalanceResponse(lovelace, assets, groupByPolicy);
  }

  private buildBalanceResponse(
    lovelace: number,
    flatAssets: Record<string, number>,
    groupByPolicy: boolean
  ): BalanceResponse | GroupedBalanceResponse {
    if (!groupByPolicy) {
      return { success: true, data: { lovelace, assets: flatAssets } };
    }

    const grouped: Record<string, Record<string, number>> = {};
    for (const [key, amount] of Object.entries(flatAssets)) {
      const [policyId, assetName] = key.split(".");
      if (!grouped[policyId]) grouped[policyId] = {};
      grouped[policyId][assetName] = amount;
    }

    return { success: true, data: { lovelace, assets: grouped } };
  }

  // ---------------------------------------------------------------------------
  // Transactions
  // ---------------------------------------------------------------------------

  public getTransactionHistory = async (
    params: GetTransactionHistoryOpts
  ): Promise<DetailedTxHistoryResponse> => {
    try {
      const resolvedLimit = params.limit ?? 100;
      const resolvedOffset = params.offset ?? 0;

      // Koios filters by block height. Find the first block at or after fromSlot.
      // Use a bounded range (gte + lt on abs_slot) to avoid a full PostgREST table scan,
      // which can take 20+ seconds unbounded. A 200-slot window is sufficient — Cardano
      // produces ~1 block per 20 slots on average, so the window almost certainly contains
      // a block for any valid historical slot.
      let afterBlockHeight: number | undefined;
      if (params.fromSlot) {
        const blocks = await this.get<Array<Record<string, unknown>>>(
          "/blocks",
          {
            and: `(abs_slot.gte.${params.fromSlot},abs_slot.lt.${params.fromSlot + 200})`,
            order: "abs_slot.asc",
            limit: "1",
          }
        );
        const blockHeight = blocks?.[0]?.["block_height"];
        if (typeof blockHeight === "number") {
          afterBlockHeight = blockHeight;
        } else {
          // No block in the 200-slot window — slot is beyond the chain tip (or in a gap).
          return {
            success: true,
            data: [],
            pagination: { limit: resolvedLimit, offset: resolvedOffset, total: 0, hasMore: false },
            last_updated: { slot_no: 0, block_hash: "", block_time: "" },
          };
        }
      }

      const body: Record<string, unknown> = { _addresses: [params.address] };
      if (afterBlockHeight !== undefined) {
        body["_after_block_height"] = afterBlockHeight;
      }

      const items = await this.postPaged<Record<string, unknown>>(
        "/address_txs",
        body,
        resolvedOffset,
        resolvedLimit
      ) ?? [];

      return {
        success: true,
        data: items.map((tx) => ({
          tx_hash: String(tx["tx_hash"] ?? ""),
          // Sentinel: Koios transaction list does not include block_hash or slot_no
          block_hash: "",
          slot_no: 0,
          block_no: typeof tx["block_height"] === "number" ? (tx["block_height"] as number) : 0,
          block_time: String(tx["block_time"] ?? ""),
          fee: 0,
          size: 0,
          inputs: [],
          outputs: [],
          address: params.address,
        })),
        pagination: {
          limit: resolvedLimit,
          offset: resolvedOffset,
          total: -1,
          hasMore: items.length === resolvedLimit,
        },
        last_updated: { slot_no: 0, block_hash: "", block_time: "" },
      };
    } catch (error) {
      if (error instanceof SdkApiError) throw error;
      return mapKoiosError(error, `getTransactionHistory(${params.address})`);
    }
  };

  public getDetailedTxHistory = async (
    params: GetTransactionHistoryOpts
  ): Promise<DetailedTxHistoryResponse> => {
    return this.getTransactionHistory(params);
  };

  public getTransactionDetails = async (hash: string): Promise<TransactionDetailsResponse | null> => {
    try {
      const data = await this.post<Array<Record<string, unknown>>>(
        "/tx_info",
        { _tx_hashes: [hash] }
      );
      const tx = data?.[0];
      if (!tx) return null;

      return {
        success: true,
        data: {
          tx_hash: String(tx["tx_hash"] ?? ""),
          block_hash: String(tx["block_hash"] ?? ""),
          slot_no: typeof tx["absolute_slot"] === "number" ? (tx["absolute_slot"] as number) : 0,
          block_no: typeof tx["block_height"] === "number" ? (tx["block_height"] as number) : 0,
          block_time: String(tx["tx_timestamp"] ?? ""),
          fee: parseInt(String(tx["fee"] ?? "0"), 10),
          size: typeof tx["tx_size"] === "number" ? (tx["tx_size"] as number) : 0,
          inputs: this.mapKoiosIOSet(tx["inputs"] as unknown[]),
          outputs: this.mapKoiosIOSet(tx["outputs"] as unknown[]),
        },
      };
    } catch (error) {
      return mapKoiosError(error, `getTransactionDetails(${hash})`);
    }
  };

  private mapKoiosIOSet(items: unknown[] | undefined) {
    if (!Array.isArray(items)) return [];
    return items.map((item, idx) => {
      const i = item as Record<string, unknown>;
      const lovelace = parseInt(String(i["value"] ?? "0"), 10);
      const assets: Record<string, number> = {};
      const assetList = i["asset_list"] as Array<{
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
        tx_hash: String(i["tx_hash"] ?? ""),
        output_index: typeof i["tx_index"] === "number" ? (i["tx_index"] as number) : idx,
        address: String((i["payment_addr"] as Record<string, unknown>)?.["bech32"] ?? i["address"] ?? ""),
        value: { lovelace, assets },
      };
    });
  }

  public submitTransfer = async (tx: string, _skipValidation?: boolean): Promise<TransferResponse> => {
    try {
      const response = await this.client.post<string>("/submit_tx", Buffer.from(tx, "hex"), {
        headers: { "Content-Type": "application/cbor" },
      });
      const txHash = typeof response.data === "string" ? response.data.replace(/"/g, "").trim() : "";
      return { success: true, data: { txHash } };
    } catch (error) {
      return mapKoiosError(error, "submitTransfer");
    }
  };

  // ---------------------------------------------------------------------------
  // Epoch
  // ---------------------------------------------------------------------------

  public getCurrentEpoch = async (): Promise<CurrentEpochResponse> => {
    try {
      const [tipData, genesisData] = await Promise.all([
        this.get<Array<Record<string, unknown>>>("/tip"),
        this.get<Array<Record<string, unknown>>>("/genesis"),
      ]);

      const tip = tipData?.[0] ?? {};
      const genesis = genesisData?.[0] ?? {};

      return {
        success: true,
        data: {
          tip: {
            slot: typeof tip["abs_slot"] === "number" ? (tip["abs_slot"] as number) : 0,
            epoch: typeof tip["epoch_no"] === "number" ? (tip["epoch_no"] as number) : 0,
            epoch_slot: typeof tip["epoch_slot"] === "number" ? (tip["epoch_slot"] as number) : 0,
          },
          network: {
            era: "",
            name: this.networkName,
            sync_progress: 100, // sentinel
          },
          params: {
            // Koios genesis uses epochlength and slotlength (no underscores)
            epoch_length: typeof genesis["epochlength"] === "number"
              ? (genesis["epochlength"] as number)
              : 432000,
            slot_length: typeof genesis["slotlength"] === "number"
              ? (genesis["slotlength"] as number)
              : 1,
          },
        },
      };
    } catch (error) {
      return mapKoiosError(error, "getCurrentEpoch");
    }
  };

  // ---------------------------------------------------------------------------
  // Stake account
  // ---------------------------------------------------------------------------

  public getStakeAccountInfo = async (stakeAddress: string): Promise<StakeAccountInfoResponse> => {
    try {
      const data = await this.post<Array<Record<string, unknown>>>(
        "/account_info",
        { _stake_addresses: [stakeAddress] }
      );
      const acc = data?.[0] ?? {};

      return {
        success: true,
        data: {
          stake_address: stakeAddress,
          active: acc["status"] === "registered",
          active_epoch: null, // Koios account_info does not expose active_epoch
          active_stake: String(acc["active_stake"] ?? "0"),
          rewards_sum: String(acc["rewards"] ?? "0"),
          withdrawn_rewards: String(acc["withdrawals"] ?? "0"),
          available_rewards: String(acc["rewards_available"] ?? "0"),
          pool_id: typeof acc["delegated_pool"] === "string" ? (acc["delegated_pool"] as string) : null,
          drep_id: typeof acc["delegated_drep"] === "string" ? (acc["delegated_drep"] as string) : null,
        },
      };
    } catch (error) {
      return mapKoiosError(error, `getStakeAccountInfo(${stakeAddress})`);
    }
  };

  public getStakeAccountRewards = async (
    stakeAddress: string,
    offset?: number,
    limit?: number,
    order: "asc" | "desc" = "asc"
  ): Promise<StakeAccountRewardsResponse> => {
    try {
      // Use account_reward_history (not deprecated account_rewards)
      const all = await this.postAll<Record<string, unknown>>(
        "/account_reward_history",
        { _stake_addresses: [stakeAddress] }
      );

      const sorted = [...all].sort((a, b) => {
        const ea = typeof a["earned_epoch"] === "number" ? (a["earned_epoch"] as number) : 0;
        const eb = typeof b["earned_epoch"] === "number" ? (b["earned_epoch"] as number) : 0;
        return order === "desc" ? eb - ea : ea - eb;
      });

      const resolvedOffset = offset ?? 0;
      const resolvedLimit = limit ?? 100;
      const sliced = sorted.slice(resolvedOffset, resolvedOffset + resolvedLimit);

      return {
        success: true,
        data: sliced.map((r) => {
          const typeStr = String(r["type"] ?? "");
          const reward_type = (Object.values(RewardType) as string[]).includes(typeStr)
            ? (typeStr as RewardType)
            : RewardType.MEMBER;
          return {
            epoch: typeof r["earned_epoch"] === "number" ? (r["earned_epoch"] as number) : 0,
            amount: String(r["amount"] ?? "0"),
            pool_id: String(r["pool_id_bech32"] ?? ""),
            reward_type,
          };
        }),
        pagination: {
          limit: resolvedLimit,
          offset: resolvedOffset,
          total: all.length,
          hasMore: resolvedOffset + resolvedLimit < all.length,
        },
        last_updated: { slot_no: 0, block_hash: "", block_time: "" },
      };
    } catch (error) {
      return mapKoiosError(error, `getStakeAccountRewards(${stakeAddress})`);
    }
  };

  // ---------------------------------------------------------------------------
  // Pools
  // ---------------------------------------------------------------------------

  public getPoolInfo = async (poolId: string): Promise<PoolInfoResponse> => {
    try {
      const data = await this.post<Array<Record<string, unknown>>>(
        "/pool_info",
        { _pool_bech32_ids: [poolId] }
      );
      const p = data?.[0] ?? {};

      return {
        success: true,
        data: {
          pool_id: poolId,
          hex: String(p["pool_id_hex"] ?? ""),
          vrf_key: String(p["vrf_key_hash"] ?? ""),
          blocks_minted: typeof p["block_count"] === "number" ? (p["block_count"] as number) : 0,
          blocks_epoch: typeof p["epoch_block_count"] === "number" ? (p["epoch_block_count"] as number) : 0,
          live_stake: String(p["live_stake"] ?? "0"),
          live_size: typeof p["live_size"] === "number" ? (p["live_size"] as number) : 0,
          live_saturation: typeof p["live_saturation"] === "number" ? (p["live_saturation"] as number) : 0,
          live_delegators: typeof p["live_delegators"] === "number" ? (p["live_delegators"] as number) : 0,
          active_stake: String(p["active_stake"] ?? "0"),
          active_size: typeof p["active_size"] === "number" ? (p["active_size"] as number) : 0,
          declared_pledge: String(p["pledge"] ?? "0"),
          live_pledge: String(p["live_pledge"] ?? "0"),
          margin_cost: typeof p["margin"] === "number" ? (p["margin"] as number) : 0,
          fixed_cost: String(p["fixed_cost"] ?? "0"),
          reward_account: String(p["reward_addr"] ?? ""),
          owners: Array.isArray(p["owners"]) ? (p["owners"] as string[]) : [],
          registration: [],
          retirement: [],
        },
      };
    } catch (error) {
      return mapKoiosError(error, `getPoolInfo(${poolId})`);
    }
  };

  public getPoolMetadata = async (poolId: string): Promise<PoolMetadataResponse> => {
    try {
      const data = await this.post<Array<Record<string, unknown>>>(
        "/pool_metadata",
        { _pool_bech32_ids: [poolId] }
      );
      const m = data?.[0] ?? {};

      return {
        success: true,
        data: {
          pool_id: poolId,
          name: typeof m["name"] === "string" ? (m["name"] as string) : null,
          ticker: typeof m["ticker"] === "string" ? (m["ticker"] as string) : null,
          description: typeof m["description"] === "string" ? (m["description"] as string) : null,
          homepage: typeof m["homepage"] === "string" ? (m["homepage"] as string) : null,
          extended: null,
        },
      };
    } catch (error) {
      return mapKoiosError(error, `getPoolMetadata(${poolId})`);
    }
  };

  public getPoolDelegators = async (poolId: string): Promise<PoolDelegatorsResponse> => {
    try {
      // Use pool_info aggregate to avoid full delegator list fan-out
      const data = await this.post<Array<Record<string, unknown>>>(
        "/pool_info",
        { _pool_bech32_ids: [poolId] }
      );
      const p = data?.[0] ?? {};

      return {
        success: true,
        data: {
          pool_id: poolId,
          delegator_count: typeof p["live_delegators"] === "number" ? (p["live_delegators"] as number) : 0,
          active_stake: String(p["live_stake"] ?? "0"),
        },
      };
    } catch (error) {
      return mapKoiosError(error, `getPoolDelegators(${poolId})`);
    }
  };

  public getPoolDelegatorsList = async (
    poolId: string,
    limit?: number,
    offset?: number
  ): Promise<PoolDelegatorsListResponse> => {
    try {
      const resolvedLimit = limit ?? 100;
      const resolvedOffset = offset ?? 0;
      const items = await this.postPaged<Record<string, unknown>>(
        "/pool_delegators",
        { _pool_bech32_id: poolId },
        resolvedOffset,
        resolvedLimit
      ) ?? [];

      return {
        success: true,
        data: {
          pool_id: poolId,
          delegators: items.map((d) => ({
            stake_address: String(d["stake_address"] ?? ""),
            amount: String(d["amount"] ?? "0"),
            active_epoch_no: typeof d["active_epoch_no"] === "number" ? (d["active_epoch_no"] as number) : 0,
          })),
        },
        pagination: {
          limit: resolvedLimit,
          offset: resolvedOffset,
          total: -1,
          hasMore: items.length === resolvedLimit,
        },
      };
    } catch (error) {
      return mapKoiosError(error, `getPoolDelegatorsList(${poolId})`);
    }
  };

  public getPoolBlocks = async (poolId: string): Promise<PoolBlocksResponse> => {
    try {
      const [blocksData, tipData] = await Promise.all([
        this.postAll<Record<string, unknown>>("/pool_blocks", { _pool_bech32_id: poolId }),
        this.get<Array<Record<string, unknown>>>("/tip"),
      ]);

      const tip = tipData?.[0] ?? {};
      const currentEpoch = typeof tip["epoch_no"] === "number" ? (tip["epoch_no"] as number) : 0;

      const blocksMinted = blocksData.length;
      const blocksThisEpoch = blocksData.filter(
        (b) => b["epoch_no"] === currentEpoch
      ).length;

      return {
        success: true,
        data: {
          pool_id: poolId,
          blocks_minted: blocksMinted,
          blocks_epoch: blocksThisEpoch,
          current_epoch: currentEpoch,
        },
      };
    } catch (error) {
      return mapKoiosError(error, `getPoolBlocks(${poolId})`);
    }
  };

  // ---------------------------------------------------------------------------
  // Account history (via account_update_history)
  // ---------------------------------------------------------------------------

  /**
   * Fetch all account update history and filter by action_type.
   * action_type values: "registration", "deregistration", "delegation_pool",
   *                     "delegation_drep", "withdrawal"
   */
  private async getAccountUpdateHistory(stakeAddress: string): Promise<Array<Record<string, unknown>>> {
    return this.postAll<Record<string, unknown>>(
      "/account_update_history",
      { _stake_addresses: [stakeAddress] }
    );
  }

  public getDelegationHistory = async (
    stakeAddress: string,
    offset?: number,
    limit?: number,
    order: "asc" | "desc" = "asc"
  ): Promise<DelegationHistoryResponse> => {
    try {
      // account_update_history delegation_pool events are the actual on-chain certificate
      // records. pool_id is not included in those entries — "" is the sentinel.
      const all = await this.getAccountUpdateHistory(stakeAddress);
      const filtered = all.filter((e) => e["action_type"] === "delegation_pool");
      const sorted = [...filtered].sort((a, b) => {
        const ea = typeof a["epoch_no"] === "number" ? (a["epoch_no"] as number) : 0;
        const eb = typeof b["epoch_no"] === "number" ? (b["epoch_no"] as number) : 0;
        return order === "desc" ? eb - ea : ea - eb;
      });

      const resolvedOffset = offset ?? 0;
      const resolvedLimit = limit ?? 100;
      const sliced = sorted.slice(resolvedOffset, resolvedOffset + resolvedLimit);

      return {
        success: true,
        data: sliced.map((e) => ({
          active_epoch: typeof e["epoch_no"] === "number" ? (e["epoch_no"] as number) : 0,
          pool_id: "", // sentinel — account_update_history delegation events omit pool_id
          tx_hash: String(e["tx_hash"] ?? ""),
          cert_index: 0, // sentinel
        })),
        pagination: {
          limit: resolvedLimit,
          offset: resolvedOffset,
          total: filtered.length,
          hasMore: resolvedOffset + resolvedLimit < filtered.length,
        },
        last_updated: { slot_no: 0, block_hash: "", block_time: "" },
      };
    } catch (error) {
      return mapKoiosError(error, `getDelegationHistory(${stakeAddress})`);
    }
  };

  public getWithdrawalHistory = async (
    stakeAddress: string,
    offset?: number,
    limit?: number,
    order: "asc" | "desc" = "asc"
  ): Promise<WithdrawalHistoryResponse> => {
    try {
      const all = await this.getAccountUpdateHistory(stakeAddress);
      const filtered = all.filter((e) => e["action_type"] === "withdrawal");
      const sorted = [...filtered].sort((a, b) => {
        const ea = typeof a["epoch_no"] === "number" ? (a["epoch_no"] as number) : 0;
        const eb = typeof b["epoch_no"] === "number" ? (b["epoch_no"] as number) : 0;
        return order === "desc" ? eb - ea : ea - eb;
      });

      const resolvedOffset = offset ?? 0;
      const resolvedLimit = limit ?? 100;
      const sliced = sorted.slice(resolvedOffset, resolvedOffset + resolvedLimit);

      return {
        success: true,
        data: sliced.map((e) => ({
          tx_hash: String(e["tx_hash"] ?? ""),
          amount: String(e["withdrawal_amount"] ?? "0"),
          block_time: "", // sentinel — account_update_history does not include block_time
        })),
        pagination: {
          limit: resolvedLimit,
          offset: resolvedOffset,
          total: filtered.length,
          hasMore: resolvedOffset + resolvedLimit < filtered.length,
        },
        last_updated: { slot_no: 0, block_hash: "", block_time: "" },
      };
    } catch (error) {
      return mapKoiosError(error, `getWithdrawalHistory(${stakeAddress})`);
    }
  };

  public getPaymentAddresses = async (
    stakeAddress: string,
    limit?: number,
    offset?: number
  ): Promise<PaymentAddressesResponse> => {
    try {
      const resolvedLimit = limit ?? 100;
      const resolvedOffset = offset ?? 0;
      const items = await this.postPaged<Record<string, unknown>>(
        "/account_addresses",
        { _stake_addresses: [stakeAddress] },
        resolvedOffset,
        resolvedLimit
      ) ?? [];

      return {
        success: true,
        data: items.map((a) => ({ address: String(a["address"] ?? "") })),
        pagination: {
          limit: resolvedLimit,
          offset: resolvedOffset,
          total: -1,
          hasMore: items.length === resolvedLimit,
        },
        last_updated: { slot_no: 0, block_hash: "", block_time: "" },
      };
    } catch (error) {
      return mapKoiosError(error, `getPaymentAddresses(${stakeAddress})`);
    }
  };

  public getAccountAssets = async (stakeAddress: string): Promise<AccountAssetsResponse> => {
    try {
      const items = await this.postAll<Record<string, unknown>>(
        "/account_assets",
        { _stake_addresses: [stakeAddress] }
      );

      return {
        success: true,
        data: items.map((a) => ({
          unit: `${a["policy_id"]}.${a["asset_name"]}`,
          quantity: String(a["quantity"] ?? "0"),
        })),
        pagination: { limit: items.length, offset: 0, total: items.length, hasMore: false },
        last_updated: { slot_no: 0, block_hash: "", block_time: "" },
      };
    } catch (error) {
      return mapKoiosError(error, `getAccountAssets(${stakeAddress})`);
    }
  };

  public getRegistrationHistory = async (
    stakeAddress: string,
    limit?: number,
    offset?: number,
    order: "asc" | "desc" = "asc"
  ): Promise<RegistrationHistoryResponse> => {
    try {
      const all = await this.getAccountUpdateHistory(stakeAddress);
      const filtered = all.filter(
        (e) => e["action_type"] === "registration" || e["action_type"] === "deregistration"
      );
      const sorted = [...filtered].sort((a, b) => {
        const ea = typeof a["epoch_no"] === "number" ? (a["epoch_no"] as number) : 0;
        const eb = typeof b["epoch_no"] === "number" ? (b["epoch_no"] as number) : 0;
        return order === "desc" ? eb - ea : ea - eb;
      });

      const resolvedOffset = offset ?? 0;
      const resolvedLimit = limit ?? 100;
      const sliced = sorted.slice(resolvedOffset, resolvedOffset + resolvedLimit);

      return {
        success: true,
        data: sliced.map((e) => ({
          tx_hash: String(e["tx_hash"] ?? ""),
          action: e["action_type"] === "registration" ? "registered" : "deregistered",
          epoch: typeof e["epoch_no"] === "number" ? (e["epoch_no"] as number) : 0,
        })),
        pagination: {
          limit: resolvedLimit,
          offset: resolvedOffset,
          total: filtered.length,
          hasMore: resolvedOffset + resolvedLimit < filtered.length,
        },
        last_updated: { slot_no: 0, block_hash: "", block_time: "" },
      };
    } catch (error) {
      return mapKoiosError(error, `getRegistrationHistory(${stakeAddress})`);
    }
  };

  // ---------------------------------------------------------------------------
  // Asset info
  // ---------------------------------------------------------------------------

  public getAssetInfo = async (
    policyId: string,
    assetName: string,
    skipCache = false
  ): Promise<AssetInfoResponse> => {
    const cacheKey = `${policyId}.${assetName}`;

    if (!skipCache) {
      const cached = this.cache.get(cacheKey);
      if (cached) return cached;
    }

    try {
      const data = await this.post<Array<Record<string, unknown>>>(
        "/asset_info",
        { _asset_list: [[policyId, assetName]] }
      );
      const a = data?.[0] ?? {};

      const registryMeta = a["token_registry_metadata"];
      const metadata = normalizeKoiosMetadata(registryMeta);
      const metadataSource = registryMeta ? "registry" : null;

      const result: AssetInfoResponse = {
        success: true,
        data: {
          policy_id: policyId,
          asset_name: assetName,
          asset_name_ascii: decodeHexAssetName(assetName),
          fingerprint: String(a["fingerprint"] ?? ""),
          total_supply: String(a["total_supply"] ?? "0"),
          mint_count: typeof a["minting_tx_count"] === "number" ? (a["minting_tx_count"] as number) : 0,
          burn_count: typeof a["burn_cnt"] === "number" ? (a["burn_cnt"] as number) : 0,
          first_mint_tx: "",
          first_mint_slot: 0,
          first_mint_time: typeof a["creation_time"] === "string" ? (a["creation_time"] as string) : "",
          metadata,
          metadata_source: metadataSource,
        },
      };

      this.cache.set(cacheKey, result);
      return result;
    } catch (error) {
      return mapKoiosError(error, `getAssetInfo(${policyId}.${assetName})`);
    }
  };

  public clearAssetInfoCache(policyId?: string, assetName?: string): void {
    this.cache.delete(policyId, assetName);
  }

  public getAssetCacheStats(): object {
    return this.cache.stats();
  }
}
