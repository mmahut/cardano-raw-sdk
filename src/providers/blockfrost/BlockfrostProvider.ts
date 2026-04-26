import { BlockFrostAPI } from "@blockfrost/blockfrost-js";
import type { ICardanoProvider } from "../ICardanoProvider.js";
import { AssetInfoCache } from "../AssetInfoCache.js";
import { mapBlockfrostError, decodeHexAssetName, normalizeBlockfrostMetadata } from "./blockfrost.mappers.js";
import {
  Networks,
  RewardType,
  SdkApiError,
} from "../../types/index.js";
import type {
  BalanceResponse,
  GroupedBalanceResponse,
  DetailedTxHistoryResponse,
  TransferResponse,
  UtxoIagonResponse,
  UtxoData,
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

const DEFAULT_OFFSET = 0;
const DEFAULT_LIMIT = 100;

/**
 * Sentinel values used when Blockfrost does not provide certain fields:
 * - Transaction list: slot_no=0, block_hash="", fee=0, size=0, inputs=[], outputs=[]
 * - UTxO created_at: slot_no=0, header_hash=block_hash_or_empty
 * - Asset mint_count/burn_count: -1 (exact counts require unbounded history scan)
 * - pagination.total: -1 (BF does not return total counts on list endpoints)
 * - last_updated: slot_no=0, block_hash="", block_time=""
 */

export class BlockfrostProvider implements ICardanoProvider {
  private readonly api: BlockFrostAPI;
  private readonly cache: AssetInfoCache;
  private readonly network: Networks;

  constructor(projectId: string, network: Networks, assetCacheTTL?: number) {
    if (network === Networks.PREVIEW) {
      throw new Error("Networks.PREVIEW is not supported by BlockfrostProvider");
    }
    this.network = network;
    this.api = new BlockFrostAPI({
      projectId,
      network: network === Networks.MAINNET ? "mainnet" : "preprod",
    });
    this.cache = new AssetInfoCache(assetCacheTTL);
  }

  // ---------------------------------------------------------------------------
  // Pagination helper
  // ---------------------------------------------------------------------------

  /**
   * Fetch pages covering [offset, offset+limit) and slice out exactly the requested window.
   * Handles non-page-aligned offsets correctly.
   */
  private async paginatedBF<T>(
    fetcher: (page: number, count: number) => Promise<T[]>,
    offset?: number,
    limit?: number
  ): Promise<T[]> {
    const resolvedOffset = offset ?? DEFAULT_OFFSET;
    const resolvedLimit = limit ?? DEFAULT_LIMIT;
    const pageSize = 100;
    const startPage = Math.floor(resolvedOffset / pageSize) + 1;
    const endPage = Math.ceil((resolvedOffset + resolvedLimit) / pageSize);

    const pages = await Promise.all(
      Array.from({ length: endPage - startPage + 1 }, (_, i) =>
        fetcher(startPage + i, pageSize)
      )
    );

    const flat = pages.flat() as T[];
    return flat.slice(resolvedOffset % pageSize, (resolvedOffset % pageSize) + resolvedLimit);
  }

  /**
   * Find the block number of the first block at or after the given slot.
   * Scans forward in batches since most Cardano slots are empty (~5% fill rate).
   * Returns undefined if the slot is beyond the chain tip.
   * Uses the BF SDK's preconfigured got instance to call /blocks/slot/{slot} directly,
   * since BlockFrostAPI has no typed wrapper for slot-based block lookup.
   */
  private async slotToBlockNumber(fromSlot: number): Promise<string | undefined> {
    const BATCH = 20;
    const MAX_SCAN = 200; // ~200 seconds of chain time
    // The BF SDK exposes its configured got instance as `instance` on the class.
    // `got` returns a Response object; parsed JSON is in `.body` (responseType: 'json' is set).
    type GotResponse = { body: { height?: number | null } };
    const httpGet = (this.api as unknown as { instance: (url: string) => Promise<GotResponse> }).instance;
    for (let start = fromSlot; start < fromSlot + MAX_SCAN; start += BATCH) {
      const slots = Array.from({ length: BATCH }, (_, i) => start + i);
      const results = await Promise.allSettled(slots.map((s) => httpGet(`blocks/slot/${s}`)));
      for (const r of results) {
        if (r.status === "fulfilled" && r.value.body?.height != null) {
          return String(r.value.body.height);
        }
      }
    }
    return undefined;
  }

  // ---------------------------------------------------------------------------
  // Health
  // ---------------------------------------------------------------------------

  public checkHealth = async (): Promise<HealthStatusResponse> => {
    try {
      const result = await this.api.health();
      return {
        success: result.is_healthy,
        data: {
          status: result.is_healthy ? "healthy" : "unhealthy",
          timestamp: new Date().toISOString(),
        },
      };
    } catch (error) {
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
      const utxos = await this.api.addressesUtxosAll(address);
      return { success: true, data: utxos.map((u) => this.mapUtxo(u, address)) };
    } catch (error) {
      return mapBlockfrostError(error, `getUtxosByAddress(${address})`);
    }
  };

  public getUtxosByCredential = async (_credential: string): Promise<UtxoIagonResponse[]> => {
    throw new SdkApiError(
      "getUtxosByCredential is not supported by BlockfrostProvider",
      400,
      "NOT_SUPPORTED"
    );
  };

  public getUtxosByStakeKey = async (stakeKey: string): Promise<UtxoIagonResponse[]> => {
    try {
      const addresses = await this.api.accountsAddressesAll(stakeKey);
      const results = await Promise.all(
        addresses.map(async (a) => {
          const utxos = await this.api.addressesUtxosAll(a.address);
          return { success: true, data: utxos.map((u) => this.mapUtxo(u, a.address)) } as UtxoIagonResponse;
        })
      );
      return results;
    } catch (error) {
      return mapBlockfrostError(error, `getUtxosByStakeKey(${stakeKey})`);
    }
  };

  /** Map a Blockfrost UTxO to UtxoData. */
  private mapUtxo(u: {
    tx_hash: string;
    output_index: number;
    address?: string;
    amount: Array<{ unit: string; quantity: string }>;
    data_hash?: string | null;
    reference_script_hash?: string | null;
    block?: string;
  }, fallbackAddress: string): UtxoData {
    let lovelace = 0;
    const assets: Record<string, number> = {};

    for (const a of u.amount) {
      if (a.unit === "lovelace") {
        lovelace = parseInt(a.quantity, 10);
      } else {
        // unit is policyId (56 chars) + assetName hex; normalize to "policyId.assetName"
        const policyId = a.unit.slice(0, 56);
        const assetName = a.unit.slice(56);
        assets[`${policyId}.${assetName}`] = parseInt(a.quantity, 10);
      }
    }

    return {
      transaction_id: u.tx_hash,
      output_index: u.output_index,
      address: u.address ?? fallbackAddress,
      value: { lovelace, assets },
      datum_hash: u.data_hash ?? null,
      script_hash: u.reference_script_hash ?? null,
      // Blockfrost UTxO list endpoint does not return slot; use sentinel 0
      created_at: { slot_no: 0, header_hash: u.block ?? "" },
    };
  }

  // ---------------------------------------------------------------------------
  // Balance
  // ---------------------------------------------------------------------------

  public getBalanceByAddress = async (
    params: getBalanceByAddressOpts
  ): Promise<BalanceResponse | GroupedBalanceResponse> => {
    try {
      const info = await this.api.addresses(params.address);
      return this.buildBalanceResponse(info.amount ?? [], params.groupByPolicy);
    } catch (error) {
      return mapBlockfrostError(error, `getBalanceByAddress(${params.address})`);
    }
  };

  public getBalanceByCredential = async (
    _params: getBalanceByCredentialOpts
  ): Promise<BalanceResponse | GroupedBalanceResponse> => {
    throw new SdkApiError(
      "getBalanceByCredential is not supported by BlockfrostProvider",
      400,
      "NOT_SUPPORTED"
    );
  };

  public getBalanceByStakeKey = async (
    params: getBalanceByStakeKeyOpts
  ): Promise<BalanceResponse | GroupedBalanceResponse> => {
    try {
      const addresses = await this.api.accountsAddressesAll(params.stakeKey);
      const allAmounts: Array<{ unit: string; quantity: string }> = [];

      await Promise.all(
        addresses.map(async (a) => {
          const info = await this.api.addresses(a.address);
          allAmounts.push(...(info.amount ?? []));
        })
      );

      return this.buildBalanceResponse(allAmounts, params.groupByPolicy);
    } catch (error) {
      return mapBlockfrostError(error, `getBalanceByStakeKey(${params.stakeKey})`);
    }
  };

  private buildBalanceResponse(
    amounts: Array<{ unit: string; quantity: string }>,
    groupByPolicy: boolean
  ): BalanceResponse | GroupedBalanceResponse {
    let lovelace = 0;
    const flatAssets: Record<string, number> = {};

    for (const a of amounts) {
      if (a.unit === "lovelace") {
        lovelace += parseInt(a.quantity, 10);
      } else {
        const policyId = a.unit.slice(0, 56);
        const assetName = a.unit.slice(56);
        const key = `${policyId}.${assetName}`;
        flatAssets[key] = (flatAssets[key] ?? 0) + parseInt(a.quantity, 10);
      }
    }

    if (!groupByPolicy) {
      return { success: true, data: { lovelace, assets: flatAssets } };
    }

    // Group by policy (56-char prefix)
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
      const resolvedLimit = params.limit ?? DEFAULT_LIMIT;
      const resolvedOffset = params.offset ?? DEFAULT_OFFSET;

      // Blockfrost filters by block number. Scan forward from fromSlot to find the first block
      // at or after that slot (most Cardano slots are empty; ~5% contain a block).
      let fromBlock: string | undefined;
      if (params.fromSlot) {
        fromBlock = await this.slotToBlockNumber(params.fromSlot);
        if (fromBlock === undefined) {
          // All scanned slots are empty and beyond the chain tip — no transactions can exist.
          return {
            success: true,
            data: [],
            pagination: { limit: resolvedLimit, offset: resolvedOffset, total: 0, hasMore: false },
            last_updated: { slot_no: 0, block_hash: "", block_time: "" },
          };
        }
      }

      const items = await this.paginatedBF(
        (page, count) =>
          this.api.addressesTransactions(params.address, { page, count, order: "desc" }, { from: fromBlock }),
        resolvedOffset,
        resolvedLimit
      );

      return {
        success: true,
        data: items.map((tx) => ({
          tx_hash: tx.tx_hash,
          // Sentinel: BF transaction list does not include block_hash or slot_no
          block_hash: "",
          slot_no: 0,
          block_no: tx.block_height ?? 0,
          block_time: String(tx.block_time),
          fee: 0,
          size: 0,
          inputs: [],
          outputs: [],
          address: params.address,
        })),
        pagination: {
          limit: resolvedLimit,
          offset: resolvedOffset,
          total: -1, // BF does not expose total count
          hasMore: items.length === resolvedLimit,
        },
        last_updated: { slot_no: 0, block_hash: "", block_time: "" },
      };
    } catch (error) {
      if (error instanceof SdkApiError) throw error;
      return mapBlockfrostError(error, `getTransactionHistory(${params.address})`);
    }
  };

  public getDetailedTxHistory = async (
    params: GetTransactionHistoryOpts
  ): Promise<DetailedTxHistoryResponse> => {
    return this.getTransactionHistory(params);
  };

  public getTransactionDetails = async (hash: string): Promise<TransactionDetailsResponse | null> => {
    try {
      const [tx, utxos] = await Promise.all([
        this.api.txs(hash),
        this.api.txsUtxos(hash),
      ]);

      return {
        success: true,
        data: {
          tx_hash: tx.hash,
          block_hash: tx.block,
          slot_no: tx.slot,
          block_no: tx.block_height,
          block_time: String(tx.block_time),
          fee: parseInt(tx.fees, 10),
          size: tx.size,
          inputs: utxos.inputs.map((i) => ({
            tx_hash: i.tx_hash,
            output_index: i.output_index,
            address: i.address,
            value: this.parseAmountArray(i.amount ?? []),
          })),
          outputs: utxos.outputs.map((o) => ({
            output_index: o.output_index,
            address: o.address,
            value: this.parseAmountArray(o.amount ?? []),
          })),
        },
      };
    } catch (error) {
      const e = error as Record<string, unknown>;
      if (e && e["status_code"] === 404) return null;
      return mapBlockfrostError(error, `getTransactionDetails(${hash})`);
    }
  };

  private parseAmountArray(amounts: Array<{ unit: string; quantity: string }>) {
    let lovelace = 0;
    const assets: Record<string, number> = {};
    for (const a of amounts) {
      if (a.unit === "lovelace") {
        lovelace = parseInt(a.quantity, 10);
      } else {
        const policyId = a.unit.slice(0, 56);
        const assetName = a.unit.slice(56);
        assets[`${policyId}.${assetName}`] = parseInt(a.quantity, 10);
      }
    }
    return { lovelace, assets };
  }

  public submitTransfer = async (tx: string, _skipValidation?: boolean): Promise<TransferResponse> => {
    try {
      const txHash = await this.api.txSubmit(Uint8Array.from(Buffer.from(tx, "hex")));
      return { success: true, data: { txHash } };
    } catch (error) {
      return mapBlockfrostError(error, "submitTransfer");
    }
  };

  // ---------------------------------------------------------------------------
  // Epoch
  // ---------------------------------------------------------------------------

  public getCurrentEpoch = async (): Promise<CurrentEpochResponse> => {
    try {
      const [epoch, block, genesis] = await Promise.all([
        this.api.epochsLatest(),
        this.api.blocksLatest(),
        this.api.genesis(),
      ]);

      return {
        success: true,
        data: {
          tip: {
            slot: block.slot ?? 0,
            epoch: epoch.epoch,
            epoch_slot: block.epoch_slot ?? 0,
          },
          network: {
            era: "", // sentinel — BF epochsLatest does not expose era
            name: this.network === Networks.MAINNET ? "mainnet" : "preprod",
            sync_progress: 100, // sentinel — BF does not expose sync progress
          },
          params: {
            epoch_length: genesis.epoch_length,
            slot_length: genesis.slot_length,
          },
        },
      };
    } catch (error) {
      return mapBlockfrostError(error, "getCurrentEpoch");
    }
  };

  // ---------------------------------------------------------------------------
  // Stake account
  // ---------------------------------------------------------------------------

  public getStakeAccountInfo = async (stakeAddress: string): Promise<StakeAccountInfoResponse> => {
    try {
      const acc = await this.api.accounts(stakeAddress);
      return {
        success: true,
        data: {
          stake_address: stakeAddress,
          active: acc.active,
          active_epoch: acc.active_epoch ?? null,
          active_stake: acc.controlled_amount ?? "0",
          rewards_sum: acc.rewards_sum ?? "0",
          withdrawn_rewards: acc.withdrawals_sum ?? "0",
          available_rewards: acc.withdrawable_amount ?? "0",
          pool_id: acc.pool_id ?? null,
          drep_id: null, // BF does not expose drep_id in accounts endpoint
        },
      };
    } catch (error) {
      return mapBlockfrostError(error, `getStakeAccountInfo(${stakeAddress})`);
    }
  };

  public getStakeAccountRewards = async (
    stakeAddress: string,
    offset?: number,
    limit?: number,
    order: "asc" | "desc" = "asc"
  ): Promise<StakeAccountRewardsResponse> => {
    try {
      const resolvedLimit = limit ?? DEFAULT_LIMIT;
      const resolvedOffset = offset ?? DEFAULT_OFFSET;
      const items = await this.paginatedBF(
        (page, count) => this.api.accountsRewards(stakeAddress, { page, count, order }),
        resolvedOffset,
        resolvedLimit
      );

      return {
        success: true,
        data: items.map((r) => ({
          epoch: r.epoch,
          amount: r.amount,
          pool_id: r.pool_id,
          reward_type: RewardType.MEMBER,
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
      return mapBlockfrostError(error, `getStakeAccountRewards(${stakeAddress})`);
    }
  };

  // ---------------------------------------------------------------------------
  // Pools
  // ---------------------------------------------------------------------------

  public getPoolInfo = async (poolId: string): Promise<PoolInfoResponse> => {
    try {
      const p = await this.api.poolsById(poolId);
      return {
        success: true,
        data: {
          pool_id: poolId,
          hex: p.hex ?? "",
          vrf_key: p.vrf_key ?? "",
          blocks_minted: p.blocks_minted ?? 0,
          blocks_epoch: p.blocks_epoch ?? 0,
          live_stake: p.live_stake ?? "0",
          live_size: p.live_size ?? 0,
          live_saturation: p.live_saturation ?? 0,
          live_delegators: p.live_delegators ?? 0,
          active_stake: p.active_stake ?? "0",
          active_size: p.active_size ?? 0,
          declared_pledge: p.declared_pledge ?? "0",
          live_pledge: p.live_pledge ?? "0",
          margin_cost: p.margin_cost ?? 0,
          fixed_cost: p.fixed_cost ?? "0",
          reward_account: p.reward_account ?? "",
          owners: p.owners ?? [],
          registration: p.registration ?? [],
          retirement: p.retirement ?? [],
        },
      };
    } catch (error) {
      return mapBlockfrostError(error, `getPoolInfo(${poolId})`);
    }
  };

  public getPoolMetadata = async (poolId: string): Promise<PoolMetadataResponse> => {
    try {
      const m = await this.api.poolMetadata(poolId) as Record<string, unknown>;
      return {
        success: true,
        data: {
          pool_id: poolId,
          name: typeof m["name"] === "string" ? m["name"] : null,
          ticker: typeof m["ticker"] === "string" ? m["ticker"] : null,
          description: typeof m["description"] === "string" ? m["description"] : null,
          homepage: typeof m["homepage"] === "string" ? m["homepage"] : null,
          extended: null,
        },
      };
    } catch (error) {
      return mapBlockfrostError(error, `getPoolMetadata(${poolId})`);
    }
  };

  public getPoolDelegators = async (poolId: string): Promise<PoolDelegatorsResponse> => {
    try {
      const p = await this.api.poolsById(poolId);
      return {
        success: true,
        data: {
          pool_id: poolId,
          delegator_count: p.live_delegators ?? 0,
          active_stake: p.live_stake ?? "0",
        },
      };
    } catch (error) {
      return mapBlockfrostError(error, `getPoolDelegators(${poolId})`);
    }
  };

  public getPoolDelegatorsList = async (
    poolId: string,
    limit?: number,
    offset?: number
  ): Promise<PoolDelegatorsListResponse> => {
    try {
      const resolvedLimit = limit ?? DEFAULT_LIMIT;
      const resolvedOffset = offset ?? DEFAULT_OFFSET;
      const items = await this.paginatedBF(
        (page, count) => this.api.poolsByIdDelegators(poolId, { page, count }),
        resolvedOffset,
        resolvedLimit
      );

      return {
        success: true,
        data: {
          pool_id: poolId,
          delegators: items.map((d) => ({
            stake_address: d.address,
            amount: d.live_stake ?? "0",
            active_epoch_no: 0, // sentinel — BF delegators endpoint does not include epoch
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
      return mapBlockfrostError(error, `getPoolDelegatorsList(${poolId})`);
    }
  };

  public getPoolBlocks = async (poolId: string): Promise<PoolBlocksResponse> => {
    try {
      const [p, epoch] = await Promise.all([
        this.api.poolsById(poolId),
        this.api.epochsLatest(),
      ]);

      return {
        success: true,
        data: {
          pool_id: poolId,
          blocks_minted: p.blocks_minted ?? 0,
          blocks_epoch: p.blocks_epoch ?? 0,
          current_epoch: epoch.epoch,
        },
      };
    } catch (error) {
      return mapBlockfrostError(error, `getPoolBlocks(${poolId})`);
    }
  };

  // ---------------------------------------------------------------------------
  // Account history
  // ---------------------------------------------------------------------------

  public getDelegationHistory = async (
    stakeAddress: string,
    offset?: number,
    limit?: number,
    order: "asc" | "desc" = "asc"
  ): Promise<DelegationHistoryResponse> => {
    try {
      const resolvedLimit = limit ?? DEFAULT_LIMIT;
      const resolvedOffset = offset ?? DEFAULT_OFFSET;
      const items = await this.paginatedBF(
        (page, count) => this.api.accountsDelegations(stakeAddress, { page, count, order }),
        resolvedOffset,
        resolvedLimit
      );

      return {
        success: true,
        data: items.map((d) => ({
          active_epoch: d.active_epoch,
          pool_id: d.pool_id,
          tx_hash: d.tx_hash,
          cert_index: 0, // sentinel — BF delegation endpoint does not include cert_index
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
      return mapBlockfrostError(error, `getDelegationHistory(${stakeAddress})`);
    }
  };

  public getWithdrawalHistory = async (
    stakeAddress: string,
    offset?: number,
    limit?: number,
    order: "asc" | "desc" = "asc"
  ): Promise<WithdrawalHistoryResponse> => {
    try {
      const resolvedLimit = limit ?? DEFAULT_LIMIT;
      const resolvedOffset = offset ?? DEFAULT_OFFSET;
      const items = await this.paginatedBF(
        (page, count) => this.api.accountsWithdrawals(stakeAddress, { page, count, order }),
        resolvedOffset,
        resolvedLimit
      );

      return {
        success: true,
        data: items.map((w) => ({
          tx_hash: w.tx_hash,
          amount: w.amount,
          block_time: "", // sentinel — BF withdrawals endpoint does not include block_time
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
      return mapBlockfrostError(error, `getWithdrawalHistory(${stakeAddress})`);
    }
  };

  public getPaymentAddresses = async (
    stakeAddress: string,
    limit?: number,
    offset?: number
  ): Promise<PaymentAddressesResponse> => {
    try {
      const resolvedLimit = limit ?? DEFAULT_LIMIT;
      const resolvedOffset = offset ?? DEFAULT_OFFSET;
      const items = await this.paginatedBF(
        (page, count) => this.api.accountsAddresses(stakeAddress, { page, count }),
        resolvedOffset,
        resolvedLimit
      );

      return {
        success: true,
        data: items.map((a) => ({ address: a.address })),
        pagination: {
          limit: resolvedLimit,
          offset: resolvedOffset,
          total: -1,
          hasMore: items.length === resolvedLimit,
        },
        last_updated: { slot_no: 0, block_hash: "", block_time: "" },
      };
    } catch (error) {
      return mapBlockfrostError(error, `getPaymentAddresses(${stakeAddress})`);
    }
  };

  public getAccountAssets = async (stakeAddress: string): Promise<AccountAssetsResponse> => {
    try {
      const items = await this.api.accountsAddressesAssetsAll(stakeAddress);
      return {
        success: true,
        data: items.map((a) => ({ unit: a.unit, quantity: a.quantity })),
        pagination: { limit: items.length, offset: 0, total: items.length, hasMore: false },
        last_updated: { slot_no: 0, block_hash: "", block_time: "" },
      };
    } catch (error) {
      return mapBlockfrostError(error, `getAccountAssets(${stakeAddress})`);
    }
  };

  public getRegistrationHistory = async (
    stakeAddress: string,
    limit?: number,
    offset?: number,
    order: "asc" | "desc" = "asc"
  ): Promise<RegistrationHistoryResponse> => {
    try {
      const resolvedLimit = limit ?? DEFAULT_LIMIT;
      const resolvedOffset = offset ?? DEFAULT_OFFSET;
      const items = await this.paginatedBF(
        (page, count) => this.api.accountsRegistrations(stakeAddress, { page, count, order }),
        resolvedOffset,
        resolvedLimit
      );

      return {
        success: true,
        data: items.map((r) => ({
          tx_hash: r.tx_hash,
          action: r.action === "registered" ? "registered" : "deregistered",
          epoch: 0, // sentinel — BF registrations endpoint does not include epoch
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
      return mapBlockfrostError(error, `getRegistrationHistory(${stakeAddress})`);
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
      const asset = await this.api.assetsById(policyId + assetName);

      const metadata =
        normalizeBlockfrostMetadata(asset.onchain_metadata) ??
        normalizeBlockfrostMetadata(asset.metadata) ??
        null;

      const metadataSource = asset.onchain_metadata
        ? "onchain"
        : asset.metadata
          ? "registry"
          : null;

      const result: AssetInfoResponse = {
        success: true,
        data: {
          policy_id: policyId,
          asset_name: assetName,
          asset_name_ascii: decodeHexAssetName(assetName),
          fingerprint: asset.fingerprint ?? "",
          total_supply: asset.quantity ?? "0",
          // Sentinel: -1 means "not computed" — exact counts require an unbounded
          // history scan via assetsHistoryAll which is costly for high-volume assets.
          mint_count: -1,
          burn_count: -1,
          first_mint_tx: asset.initial_mint_tx_hash ?? "",
          first_mint_slot: 0, // BF does not expose mint slot
          first_mint_time: "", // BF requires separate block/tx lookup
          metadata,
          metadata_source: metadataSource,
        },
      };

      this.cache.set(cacheKey, result);
      return result;
    } catch (error) {
      return mapBlockfrostError(error, `getAssetInfo(${policyId}.${assetName})`);
    }
  };

  public clearAssetInfoCache(policyId?: string, assetName?: string): void {
    this.cache.delete(policyId, assetName);
  }

  public getAssetCacheStats(): object {
    return this.cache.stats();
  }
}
