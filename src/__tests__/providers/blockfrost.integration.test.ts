import { describe, it, expect, beforeAll } from '@jest/globals';
import { BlockfrostProvider } from '../../providers/blockfrost/BlockfrostProvider.js';
import { Networks, SdkApiError, RewardType } from '../../types/index.js';

const PROJECT_ID = process.env.BLOCKFROST_PROJECT_ID ?? '';

// Well-known stable mainnet values
const IOHK1_POOL_ID = 'pool1pu5jlj4q9w9jlxeu370a3c9myx47md5j5m2str0naunn2q3lkdy';
// HOSKY token: well-established Cardano meme token with stable on-chain metadata
const HOSKY_POLICY_ID = 'a0028f350aaabe0545fdcb56b039bfb08e4bb4d8c4d7c3c7d481c235';
const HOSKY_ASSET_NAME = '484f534b59'; // "HOSKY" in ASCII hex

const describeIf = PROJECT_ID ? describe : describe.skip;

describeIf('BlockfrostProvider integration', () => {
  let provider: BlockfrostProvider;
  let poolRewardAccount: string;

  beforeAll(async () => {
    provider = new BlockfrostProvider(PROJECT_ID, Networks.MAINNET);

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
  // fromSlot filtering — converted to block number server-side
  // ---------------------------------------------------------------------------

  it('getTransactionHistory with fromSlot filters to transactions after that slot', async () => {
    // This address has 2 known transactions: slots ~7907286 and ~14308118.
    // fromSlot=10000000 falls between them (and is an empty slot) — should return exactly 1.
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

  it('getUtxosByCredential throws NOT_SUPPORTED', async () => {
    await expect(provider.getUtxosByCredential('deadbeef')).rejects.toThrow(SdkApiError);
    await expect(provider.getUtxosByCredential('deadbeef')).rejects.toMatchObject({ errorType: 'NOT_SUPPORTED' });
  });

  it('getBalanceByCredential throws NOT_SUPPORTED', async () => {
    await expect(
      provider.getBalanceByCredential({ credential: 'deadbeef', groupByPolicy: false })
    ).rejects.toThrow(SdkApiError);
    await expect(
      provider.getBalanceByCredential({ credential: 'deadbeef', groupByPolicy: false })
    ).rejects.toMatchObject({ errorType: 'NOT_SUPPORTED' });
  });

  // ---------------------------------------------------------------------------
  // Asset info sentinels
  // ---------------------------------------------------------------------------

  it('getAssetInfo returns -1 sentinels for mint_count and burn_count', async () => {
    const result = await provider.getAssetInfo(HOSKY_POLICY_ID, HOSKY_ASSET_NAME);
    expect(result.success).toBe(true);
    expect(result.data.policy_id).toBe(HOSKY_POLICY_ID);
    expect(result.data.mint_count).toBe(-1);
    expect(result.data.burn_count).toBe(-1);
    expect(typeof result.data.total_supply).toBe('string');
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
    // In flat shape, asset values are numbers (not nested objects)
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
    // In grouped shape, asset values are objects keyed by asset name
    const assets = result.data.assets as Record<string, unknown>;
    for (const v of Object.values(assets)) {
      expect(typeof v).toBe('object');
    }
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
  // Stake account — field mapping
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
    expect(d.drep_id).toBeNull(); // Blockfrost sentinel
  });

  it('getStakeAccountInfo rewards_sum and withdrawn_rewards are different fields', async () => {
    const result = await provider.getStakeAccountInfo(poolRewardAccount);
    // rewards_sum is total earned; withdrawn_rewards is total withdrawn; they can differ
    expect(result.data).toHaveProperty('rewards_sum');
    expect(result.data).toHaveProperty('withdrawn_rewards');
    expect(result.data).toHaveProperty('available_rewards');
  });

  // ---------------------------------------------------------------------------
  // Stake rewards — reward_type sentinel
  // ---------------------------------------------------------------------------

  it('getStakeAccountRewards items all have reward_type === MEMBER', async () => {
    const result = await provider.getStakeAccountRewards(poolRewardAccount, 0, 10);
    expect(result.success).toBe(true);
    // Pool reward accounts may have no rewards yet; if so, data is empty — that's fine
    for (const item of result.data) {
      expect(item.reward_type).toBe(RewardType.MEMBER);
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
    // If there's at least 1 reward item, hasMore reflects whether there could be more
    if (result.data.length === 1) {
      expect(result.pagination.hasMore).toBe(true);
    } else {
      expect(result.pagination.hasMore).toBe(false);
    }
  });

  it('getStakeAccountRewards with no limit defaults to 100 and hasMore uses resolved default', async () => {
    const result = await provider.getStakeAccountRewards(poolRewardAccount);
    expect(result.pagination.limit).toBe(100);
    expect(typeof result.pagination.hasMore).toBe('boolean');
  });
});
