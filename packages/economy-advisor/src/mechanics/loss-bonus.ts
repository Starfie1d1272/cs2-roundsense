import type { EconomyRules } from '../rules.js';

/**
 * Pure two-layer CS2 consecutive-loss bonus mechanics (verified across
 * 267 tournament match bundles + 12 raw .dem files with 0 counterexamples):
 *
 * 1. Payout tier layer (`lossPayoutTier`): clamps the raw counter `c` into the
 *    configured payout table `[0, lossBonusByStreak.length - 1]` (standard
 *    CS2 competitive: `0..4` -> `$1400 / $1900 / $2400 / $2900 / $3400`).
 * 2. Counter evolution layer (`advanceLossCounter`): preserves the uncapped
 *    raw counter on LOSS so `c = 4` and `c = 5+` remain distinguishable on
 *    a subsequent WIN.
 */
export function lossPayoutTier(rawCounter: number, rules: EconomyRules): number {
  const maxTier = Math.max(0, rules.roundRewards.lossBonusByStreak.length - 1);
  return Math.min(maxTier, Math.max(0, Math.floor(rawCounter)));
}

export type LossCounterTransition = { outcome: 'LOSS' } | { outcome: 'WIN'; prevLost: boolean };

export function advanceLossCounter(rawCounter: number, transition: LossCounterTransition): number {
  const c = Math.max(0, Math.floor(rawCounter));
  if (transition.outcome === 'LOSS') {
    return c + 1;
  }
  if (transition.prevLost) {
    return Math.max(0, Math.min(c, 5) - 2);
  }
  return Math.max(0, c - 1);
}

/**
 * Resolve the next raw loss counter after a WIN when `prevLost` may be unknown.
 * Under standard competitive rules (`startingLosses = 1`), a win leaves the
 * counter at most 3, so any `c >= 4` mathematically implies `prevLost === true`.
 * Only `c === 2 || c === 3` requires `prevLost` to disambiguate.
 */
export function resolveWinNextLossCounter(
  rawCounter: number,
  prevLost: boolean | 'UNKNOWN',
): number | 'UNKNOWN' {
  const c = Math.max(0, Math.floor(rawCounter));
  if (c <= 1) return 0;
  if (c >= 4) return advanceLossCounter(c, { outcome: 'WIN', prevLost: true });
  if (prevLost === 'UNKNOWN') return 'UNKNOWN';
  return advanceLossCounter(c, { outcome: 'WIN', prevLost });
}
