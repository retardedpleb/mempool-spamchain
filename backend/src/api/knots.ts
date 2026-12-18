/** The BLAKE2b mainnet branch shares Bitcoin's genesis and network name. */
export const BLAKE2B_FORK_HEIGHT = 961640;

export function validateKnotsChain(info: { chain: string; blocks: number; difficulty_blake2b?: number }): void {
  if (info.chain !== 'main' || info.blocks < BLAKE2B_FORK_HEIGHT
    || !Number.isFinite(info.difficulty_blake2b) || info.difficulty_blake2b! <= 0) {
    throw new Error('Knots BLAKE2b mainnet is required. Check RPC and wait for Knots 29.4.2+ to sync past the fork; refusing SHA256d data.');
  }
}

export function validateKnotsWeightLimit(info: { deployments?: { reduced_data?: { active?: boolean } } }, configured: number): void {
  const active = info.deployments?.reduced_data?.active;
  if (typeof active !== 'boolean') {
    throw new Error('Knots did not report reduced_data deployment status; cannot determine the block weight limit.');
  }
  const expected = active ? 800000 : 4000000;
  if (configured !== expected) {
    throw new Error(`Knots block weight limit is ${expected} WU. Set MEMPOOL_BLOCK_WEIGHT_UNITS (api) and BLOCK_WEIGHT_UNITS (web) to ${expected}, then recreate the containers.`);
  }
}

/** Do not compare targets across the one-off PoW algorithm change. */
export function crossesBlake2bFork(firstHeight: number, secondHeight: number): boolean {
  return Math.min(firstHeight, secondHeight) < BLAKE2B_FORK_HEIGHT
    && Math.max(firstHeight, secondHeight) >= BLAKE2B_FORK_HEIGHT;
}
