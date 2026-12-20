/**
 * A replay's WALL-CLOCK BUDGET, and the checkpoints that enforce it.
 *
 * WHY A BUDGET AND NOT ONLY THE ROUND BOUND. `DEFAULT_MAX_ROUNDS` (64) bounds how many hydration
 * rounds a replay may take, not how long. A round costs 6–30 s (measured on aztec mainnet,
 * 2026-12-19: a fresh instance plus simulation, then 1–3 s answering queries), so 64 rounds is about
 * 6–32 minutes, and a node that answers slowly makes a round longer still. A caller that runs
 * replays one after another (blocktracer's chain follower does) or on a visitor's behalf needs a
 * bound in TIME. This is it.
 *
 * WHY 1200 s. The slowest replay measured that still converged took 902 s (aztec mainnet, rows at
 * blocks 89,250–89,321, 22 rounds each, 317–902 s; recorded with the 12 -> 64 change to
 * `DEFAULT_MAX_ROUNDS`). 1200 s is about 1.3x that, so every measured converging replay finishes
 * inside it, and a run that would otherwise take 64 slow rounds (up to ~32 min) is stopped at 20.
 * A caller that serves a person waiting (on-demand replay) should pass a smaller budget; none
 * exists yet.
 *
 * HOW IT IS ENFORCED, AND ITS ONE LIMIT. The hydration loop calls `checkReplayBudget` at fixed
 * checkpoints: before a round starts, after the round's simulation, and after its asynchronous
 * steps (answering queries, discovering callees, confirming L1->L2 reads). Over budget, the check
 * throws `ReplayBudgetExceeded`, and no outcome exists. `simulate()` is SYNCHRONOUS, so nothing in
 * this process can stop a step that is already executing: the overrun past the budget is at most
 * the ONE STEP IN FLIGHT between two checkpoints, which is either one simulation (6–30 s measured;
 * the recording pass's simulation included) or one round's asynchronous steps, a sequence of node
 * calls each bounded by the client's 60 s timeout (`bounded_rpc_fetch.ts`), so not by a fixed
 * total. It is NOT "at most one round": a round spans three checkpoints. A caller that must bound
 * that too runs the replay as a child process and kills it at budget + grace.
 *
 * BROWSER-SAFE. Time comes from `performance.now()`, which browsers and Node both have; CPU time is
 * read from `process.cpuUsage` only where it exists, and is otherwise reported as unknown.
 */
import { ReplayBudgetExceeded } from './historical_state.ts';

/** The default budget, in milliseconds: 1200 s. See the header for the measurement behind it. */
export const DEFAULT_REPLAY_BUDGET_MS = 1_200_000;

/** THE BUDGET OF ONE BLOCK'S REPLAYS TOGETHER: 3600 s, three full per-transaction budgets. A
 *  block's transactions are replayed one after another, so without it a block of N slow ones
 *  would take N x 1200 s. Each replay gets its own budget or what is left of the block's,
 *  whichever is less, and a transaction reached after the block's is spent is refused
 *  (`ReplayBudgetExceeded`) without a replay. blocktracer's producers apply the same default. */
export const DEFAULT_BLOCK_BUDGET_MS = 3_600_000;

/** Parse a command-line BLOCK budget in whole seconds (`--block-budget-s`), as
 *  `parseBudgetSeconds` parses the per-transaction one. `undefined` means the default. */
export function parseBlockBudgetSeconds(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_BLOCK_BUDGET_MS;
  if (!/^[0-9]+$/.test(raw) || Number(raw) <= 0 || !Number.isSafeInteger(Number(raw) * 1000)) {
    throw new RangeError(`--block-budget-s must be a positive whole number of seconds, got '${raw}'. `
      + `The default is ${DEFAULT_BLOCK_BUDGET_MS / 1000} s.`);
  }
  return Number(raw) * 1000;
}

/** The slowest converging replay measured (aztec mainnet, 2026-12-19), in milliseconds. */
export const DEEPEST_MEASURED_REPLAY_MS = 902_000;

/** A started budget. One budget may span several replays of one invocation (a driver that also
 *  runs a control pass passes the same object to both), so it is created by the caller. */
export type ReplayBudget = {
  readonly budgetMs: number;
  readonly startedAtMs: number;
  /** The clock, in milliseconds. Injected by tests; `performance.now()` otherwise. */
  readonly now: () => number;
  /** CPU time used by this process so far, in milliseconds, or `null` where the host has none. */
  readonly cpuNowMs: () => number | null;
  readonly cpuStartedMs: number | null;
};

const hostCpuMs = (): number | null => {
  const proc = (globalThis as { process?: { cpuUsage?: () => { user: number; system: number } } }).process;
  if (typeof proc?.cpuUsage !== 'function') return null;
  const u = proc.cpuUsage();
  return (u.user + u.system) / 1000;
};

/**
 * Start a budget of `budgetMs` milliseconds now. Refuses a budget that is not a positive, finite
 * number: a zero or negative budget would refuse every replay, and NaN would refuse none, since
 * every comparison with it is false.
 */
export function startReplayBudget(
  budgetMs: number = DEFAULT_REPLAY_BUDGET_MS,
  clock: { now?: () => number; cpuNowMs?: () => number | null } = {},
): ReplayBudget {
  if (typeof budgetMs !== 'number' || !Number.isFinite(budgetMs) || budgetMs <= 0) {
    throw new RangeError(`a replay budget must be a positive, finite number of milliseconds, got ${String(budgetMs)}`);
  }
  const now = clock.now ?? (() => performance.now());
  const cpuNowMs = clock.cpuNowMs ?? hostCpuMs;
  return { budgetMs, startedAtMs: now(), now, cpuNowMs, cpuStartedMs: cpuNowMs() };
}

/** Milliseconds spent since the budget started. */
export function replayBudgetElapsedMs(budget: ReplayBudget): number {
  return budget.now() - budget.startedAtMs;
}

/**
 * Throw `ReplayBudgetExceeded` if the budget is spent. `phase` names the checkpoint, and `rounds`
 * how many rounds had completed, so the refusal says where the time went.
 */
export function checkReplayBudget(budget: ReplayBudget, txHash: string, rounds: number, phase: string): void {
  const elapsedMs = replayBudgetElapsedMs(budget);
  if (elapsedMs < budget.budgetMs) return;
  const cpuNow = budget.cpuNowMs();
  const cpuMs = cpuNow === null || budget.cpuStartedMs === null ? null : cpuNow - budget.cpuStartedMs;
  throw new ReplayBudgetExceeded(txHash, budget.budgetMs, elapsedMs, rounds, phase, cpuMs);
}

/**
 * Parse a command-line budget in whole SECONDS (`--budget-s`). `undefined` means the default.
 * Returns milliseconds, or throws a RangeError naming what was wrong: a budget is a positive
 * integer, and a typo must not silently mean "the default" or "no budget".
 */
export function parseBudgetSeconds(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_REPLAY_BUDGET_MS;
  if (!/^[0-9]+$/.test(raw) || Number(raw) <= 0 || !Number.isSafeInteger(Number(raw) * 1000)) {
    throw new RangeError(`--budget-s must be a positive whole number of seconds, got '${raw}'. `
      + `The default is ${DEFAULT_REPLAY_BUDGET_MS / 1000} s.`);
  }
  return Number(raw) * 1000;
}
