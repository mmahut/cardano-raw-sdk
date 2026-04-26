import { describe, it, expect, beforeAll } from '@jest/globals';
import { KoiosProvider } from '../../providers/koios/KoiosProvider.js';
import { Networks, RewardType } from '../../types/index.js';

// Well-known stable mainnet values
const IOHK1_POOL_ID = 'pool1pu5jlj4q9w9jlxeu370a3c9myx47md5j5m2str0naunn2q3lkdy';
// HOSKY token
const HOSKY_POLICY_ID = 'a0028f350aaabe0545fdcb56b039bfb08e4bb4d8c4d7c3c7d481c235';
const HOSKY_ASSET_NAME = '484f534b59'; // "HOSKY" in ASCII hex

const describeIf = process.env.KOIOS_INTEGRATION === 'true' ? describe : describe.skip;

describeIf('KoiosProvider integration', () => {
  let provider: KoiosProvider;
  let poolRewardAccount: string;

  beforeAll(async () => {
    provider = new KoiosProvider(Networks.MAINNET);

    // Derive a known active stake address from the IOHK1 pool reward account
    const poolInfo = await provider.getPoolInfo(IOHK1_POOL_ID);
    poolRewardAccount = poolInfo.data.reward_account;
  });

  // ---------------------------------------------------------------------------
  // Health & epoch
  // ---------------------------------------------------------------------------

  it('checkHealth returns success', async () => {
    const result = await provider.checkHealth();
    expect(result.success).toBe(true);
    expect(result.data.status).toBe('healthy');
  });

  it('getCurrentEpoch returns correct mainnet structure', async () => {
    const result = await provider.getCurrentEpoch();
    expect(result.success).toBe(true);
    expect(result.data.tip.slot).toBeGreaterThan(0);
    expect(result.data.tip.epoch).toBeGreaterThan(0);
    expect(result.data.params.epoch_length).toBe(432000);
    expect(result.data.params.slot_length).toBe(1);
    expect(result.data.network.name).toBe('mainnet');
  });

  // ---------------------------------------------------------------------------
  // fromSlot filtering — converted to block height server-side
  // ---------------------------------------------------------------------------

  it('getTransactionHistory with fromSlot filters to transactions after that slot', async () => {
    // This address has 2 known transactions: slots ~7907286 and ~14308118.
    // fromSlot=10000000 is an empty slot between them — gte lookup finds next block → 1 result.
    const filtered = await provider.getTransactionHistory({
      address: 'addr1qxqs59lphg8g6qndelq8xwqn60ag3aeyfcp33c2kdp46a09re5df3pzwwmyq946axfcejy5n4x0y99wqpgtp2gd0k09qsgy6pz',
      fromSlot: 10000000,
    });
    expect(filtered.success).toBe(true);
    expect(filtered.data.length).toBe(1);

    // Future slot — no block exists at or after this point yet
    const future = await provider.getTransactionHistory({
      address: 'addr1qxqs59lphg8g6qndelq8xwqn60ag3aeyfcp33c2kdp46a09re5df3pzwwmyq946axfcejy5n4x0y99wqpgtp2gd0k09qsgy6pz',
      fromSlot: 999999999,
    });
    expect(future.success).toBe(true);
    expect(future.data.length).toBe(0);
  });

  // ---------------------------------------------------------------------------
  // Asset info
  // ---------------------------------------------------------------------------

  it('getAssetInfo returns correct fields for HOSKY', async () => {
    const result = await provider.getAssetInfo(HOSKY_POLICY_ID, HOSKY_ASSET_NAME);
    expect(result.success).toBe(true);
    expect(result.data.policy_id).toBe(HOSKY_POLICY_ID);
    expect(typeof result.data.total_supply).toBe('string');
    // Koios provides real counts (not -1 sentinels)
    expect(typeof result.data.mint_count).toBe('number');
    expect(result.data.mint_count).toBeGreaterThanOrEqual(0);
    expect(typeof result.data.burn_count).toBe('number');
    expect(result.data.burn_count).toBeGreaterThanOrEqual(0);
  });

  // ---------------------------------------------------------------------------
  // Balance response shapes
  // ---------------------------------------------------------------------------

  it('getBalanceByAddress returns flat shape when groupByPolicy=false', async () => {
    const result = await provider.getBalanceByAddress({
      address: 'addr1qxqs59lphg8g6qndelq8xwqn60ag3aeyfcp33c2kdp46a09re5df3pzwwmyq946axfcejy5n4x0y99wqpgtp2gd0k09qsgy6pz',
      groupByPolicy: false,
    });
    expect(result.success).toBe(true);
    expect(typeof result.data.lovelace).toBe('number');
    const assets = result.data.assets as Record<string, unknown>;
    for (const v of Object.values(assets)) {
      expect(typeof v).toBe('number');
    }
  });

  it('getBalanceByAddress returns grouped shape when groupByPolicy=true', async () => {
    const result = await provider.getBalanceByAddress({
      address: 'addr1qxqs59lphg8g6qndelq8xwqn60ag3aeyfcp33c2kdp46a09re5df3pzwwmyq946axfcejy5n4x0y99wqpgtp2gd0k09qsgy6pz',
      groupByPolicy: true,
    });
    expect(result.success).toBe(true);
    expect(typeof result.data.lovelace).toBe('number');
    const assets = result.data.assets as Record<string, unknown>;
    for (const v of Object.values(assets)) {
      expect(typeof v).toBe('object');
    }
  });

  // ---------------------------------------------------------------------------
  // Credential UTxOs (Koios supports these natively)
  // ---------------------------------------------------------------------------

  it('getUtxosByCredential returns an array (Koios supports credentials natively)', async () => {
    // Use a dummy credential — Koios may return empty array for unknown credential
    const result = await provider.getUtxosByCredential('deadbeef00000000000000000000000000000000000000000000000000000000');
    expect(Array.isArray(result)).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // Pool info
  // ---------------------------------------------------------------------------

  it('getPoolInfo returns required fields for IOHK1', async () => {
    const result = await provider.getPoolInfo(IOHK1_POOL_ID);
    expect(result.success).toBe(true);
    expect(result.data.pool_id).toBe(IOHK1_POOL_ID);
    expect(typeof result.data.live_delegators).toBe('number');
    expect(typeof result.data.live_stake).toBe('string');
    expect(typeof result.data.active_stake).toBe('string');
    expect(typeof result.data.reward_account).toBe('string');
    expect(result.data.reward_account).toMatch(/^stake1/);
  });

  // ---------------------------------------------------------------------------
  // Stake account — field mapping (P1 fix: rewards_sum/withdrawn_rewards/available_rewards)
  // ---------------------------------------------------------------------------

  it('getStakeAccountInfo returns all required fields with correct types', async () => {
    const result = await provider.getStakeAccountInfo(poolRewardAccount);
    expect(result.success).toBe(true);
    const d = result.data;
    expect(d.stake_address).toBe(poolRewardAccount);
    expect(typeof d.active).toBe('boolean');
    expect(d.active_epoch === null || typeof d.active_epoch === 'number').toBe(true);
    expect(typeof d.active_stake).toBe('string');
    expect(typeof d.rewards_sum).toBe('string');
    expect(typeof d.withdrawn_rewards).toBe('string');
    expect(typeof d.available_rewards).toBe('string');
    expect(d.pool_id === null || typeof d.pool_id === 'string').toBe(true);
    expect(d.drep_id === null || typeof d.drep_id === 'string').toBe(true);
  });

  it('getStakeAccountInfo has distinct fields for rewards_sum, withdrawn_rewards, available_rewards', async () => {
    const result = await provider.getStakeAccountInfo(poolRewardAccount);
    const d = result.data;
    // Verify all three are independently present — the P1 bug caused withdrawn_rewards to equal rewards_sum
    expect(d).toHaveProperty('rewards_sum');
    expect(d).toHaveProperty('withdrawn_rewards');
    expect(d).toHaveProperty('available_rewards');
    // rewards_sum (total ever earned) should be >= available_rewards (currently claimable)
    const earned = BigInt(d.rewards_sum);
    const available = BigInt(d.available_rewards);
    const withdrawn = BigInt(d.withdrawn_rewards);
    // Basic invariant: earned >= available, earned >= withdrawn
    expect(earned).toBeGreaterThanOrEqual(available);
    expect(earned).toBeGreaterThanOrEqual(withdrawn);
  });

  // ---------------------------------------------------------------------------
  // Stake rewards — reward_type sentinel
  // ---------------------------------------------------------------------------

  it('getStakeAccountRewards items have a valid reward_type and correct field types', async () => {
    const result = await provider.getStakeAccountRewards(poolRewardAccount, 0, 10);
    expect(result.success).toBe(true);
    const validTypes = Object.values(RewardType) as string[];
    for (const item of result.data) {
      expect(validTypes).toContain(item.reward_type);
      expect(typeof item.epoch).toBe('number');
      expect(typeof item.amount).toBe('string');
    }
  });

  // ---------------------------------------------------------------------------
  // Pagination — hasMore uses resolvedLimit
  // ---------------------------------------------------------------------------

  it('getStakeAccountRewards with limit=1 sets hasMore correctly', async () => {
    const result = await provider.getStakeAccountRewards(poolRewardAccount, 0, 1);
    expect(result.pagination.limit).toBe(1);
    if (result.data.length === 1) {
      expect(result.pagination.hasMore).toBe(true);
    } else {
      expect(result.pagination.hasMore).toBe(false);
    }
  });

  it('getStakeAccountRewards with no limit defaults to 100', async () => {
    const result = await provider.getStakeAccountRewards(poolRewardAccount);
    expect(result.pagination.limit).toBe(100);
    expect(typeof result.pagination.hasMore).toBe('boolean');
  });

  // ---------------------------------------------------------------------------
  // account_update_history — delegation history
  // ---------------------------------------------------------------------------

  it('getDelegationHistory returns entries with required fields', async () => {
    const result = await provider.getDelegationHistory(poolRewardAccount, 0, 5);
    expect(result.success).toBe(true);
    for (const item of result.data) {
      expect(typeof item.active_epoch).toBe('number');
      // tx_hash is the actual delegation certificate transaction
      expect(typeof item.tx_hash).toBe('string');
      expect(item.tx_hash.length).toBeGreaterThan(0);
      // pool_id is a sentinel ("") — account_update_history does not include it
      expect(item.pool_id).toBe('');
      expect(item.cert_index).toBe(0); // sentinel
    }
  });
});
