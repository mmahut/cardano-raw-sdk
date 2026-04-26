import type { BalanceResponse, GroupedBalanceResponse, AssetInfoResponse } from "../types/iagon/assets.js";
import type {
  getBalanceByAddressOpts,
  getBalanceByCredentialOpts,
  getBalanceByStakeKeyOpts,
  HealthStatusResponse,
} from "../types/iagon/general.js";
import type { CurrentEpochResponse } from "../types/iagon/network.js";
import type {
  PoolInfoResponse,
  PoolMetadataResponse,
  PoolDelegatorsResponse,
  PoolDelegatorsListResponse,
  PoolBlocksResponse,
  DelegationHistoryResponse,
} from "../types/iagon/pools.js";
import type {
  StakeAccountRewardsResponse,
  StakeAccountInfoResponse,
  RegistrationHistoryResponse,
  AccountAssetsResponse,
  WithdrawalHistoryResponse,
  PaymentAddressesResponse,
} from "../types/iagon/staking.js";
import type {
  DetailedTxHistoryResponse,
  TransactionDetailsResponse,
  TransferResponse,
  GetTransactionHistoryOpts,
} from "../types/iagon/transactions.js";
import type { UtxoIagonResponse } from "../types/iagon/UTXOs.js";

export interface ICardanoProvider {
  checkHealth(): Promise<HealthStatusResponse>;
  getUtxosByAddress(address: string): Promise<UtxoIagonResponse>;
  getUtxosByCredential(credential: string): Promise<UtxoIagonResponse[]>;
  getUtxosByStakeKey(stakeKey: string): Promise<UtxoIagonResponse[]>;
  getBalanceByAddress(params: getBalanceByAddressOpts): Promise<BalanceResponse | GroupedBalanceResponse>;
  getBalanceByCredential(params: getBalanceByCredentialOpts): Promise<BalanceResponse | GroupedBalanceResponse>;
  getBalanceByStakeKey(params: getBalanceByStakeKeyOpts): Promise<BalanceResponse | GroupedBalanceResponse>;
  getTransactionHistory(params: GetTransactionHistoryOpts): Promise<DetailedTxHistoryResponse>;
  getDetailedTxHistory(params: GetTransactionHistoryOpts): Promise<DetailedTxHistoryResponse>;
  getTransactionDetails(hash: string): Promise<TransactionDetailsResponse | null>;
  submitTransfer(tx: string, skipValidation?: boolean): Promise<TransferResponse>;
  getStakeAccountRewards(stakeAddress: string, offset?: number, limit?: number, order?: "asc" | "desc"): Promise<StakeAccountRewardsResponse>;
  getStakeAccountInfo(stakeAddress: string): Promise<StakeAccountInfoResponse>;
  getCurrentEpoch(): Promise<CurrentEpochResponse>;
  getPoolInfo(poolId: string): Promise<PoolInfoResponse>;
  getPoolMetadata(poolId: string): Promise<PoolMetadataResponse>;
  getPoolDelegators(poolId: string): Promise<PoolDelegatorsResponse>;
  getPoolDelegatorsList(poolId: string, limit?: number, offset?: number): Promise<PoolDelegatorsListResponse>;
  getPoolBlocks(poolId: string): Promise<PoolBlocksResponse>;
  getDelegationHistory(stakeAddress: string, offset?: number, limit?: number, order?: "asc" | "desc"): Promise<DelegationHistoryResponse>;
  getWithdrawalHistory(stakeAddress: string, offset?: number, limit?: number, order?: "asc" | "desc"): Promise<WithdrawalHistoryResponse>;
  getPaymentAddresses(stakeAddress: string, limit?: number, offset?: number): Promise<PaymentAddressesResponse>;
  getAccountAssets(stakeAddress: string): Promise<AccountAssetsResponse>;
  getRegistrationHistory(stakeAddress: string, limit?: number, offset?: number, order?: "asc" | "desc"): Promise<RegistrationHistoryResponse>;
  getAssetInfo(policyId: string, assetName: string, skipCache?: boolean): Promise<AssetInfoResponse>;
  clearAssetInfoCache(policyId?: string, assetName?: string): void;
  getAssetCacheStats(): object;
}
