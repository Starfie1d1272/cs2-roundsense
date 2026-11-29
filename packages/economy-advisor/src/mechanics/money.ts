import type { Side } from '@roundsense/shared-types';
import { type EconomyRules, killReward, lossBonus } from '../rules.js';
import type { KillAttribution, ProjectionBranches } from '../types.js';
import { lossPayoutTier } from './loss-bonus.js';

/**
 * Pure next-round money projection (C1-C3, C5, C8-C10).
 *
 * nextStartMoney(outcome) = clamp(money - spendNow + outcomeReward + kills, 0, maxMoney)
 *
 * Semantics:
 * - `lossStreak` is the team's raw consecutive loss counter BEFORE this round
 *   (GSI `consecutive_round_losses`); payout lookup clamps it via
 *   `lossPayoutTier(lossStreak, rules)` into `[0, 4]`. With
 *   `mp_starting_losses=1`, the first loss of a half has `lossStreak=1`
 *   and naturally pays $1900 — no pistol-round special case.
 * - `lossWithPlant` is a HYPOTHETICAL branch: "if T loses this round but
 *   still plants the bomb". It is not an observation of a current plant —
 *   live advice only runs during freezetime, so no plant can be known yet.
 *   T: loss + plantBonusT (corpus-approximate $600); CT: loss.
 * - The projection does NOT model: T surviving a time-out loss (no reward,
 *   C9), short-handed bonus, team-kill penalty, plant/defuse player bonus
 *   (+$300, C8) — these are recorded as assumptions in each scheme.
 */
export interface ProjectionInput {
  money: number;
  spendNow: number;
  side: Side;
  /** live raw loss counter from map.team_*.consecutive_round_losses */
  lossStreak: number;
  kills: KillAttribution[];
  /** CT team kills of T this round — every CT player gets +$50 each (C5,
   *  corpus-verified 2026-08-06; server-config dependent, see rules notes) */
  ctTeamKillsOnTs?: number;
  rules: EconomyRules;
}

export function projectNextRoundMoney(input: ProjectionInput): ProjectionBranches {
  const { rules } = input;
  const teamAward =
    input.side === 'CT' ? rules.roundRewards.ctTeamKillReward * (input.ctTeamKillsOnTs ?? 0) : 0;
  const base = (reward: number) =>
    Math.min(
      rules.maxMoney,
      Math.max(0, input.money - input.spendNow + reward + teamAward + killRewardsTotal(input)),
    );
  const lossReward = lossBonus(rules, lossPayoutTier(input.lossStreak, rules));
  const loss = base(lossReward);
  // hypothetical T loss-with-plant branch — always available to T, whether or
  // not a plant is actually in progress (freezetime advice has no bomb yet)
  const lossWithPlant =
    input.side === 'T' ? base(lossReward + rules.roundRewards.plantBonusT) : loss;
  return {
    win: base(rules.roundRewards.winByElimination),
    winBomb: base(rules.roundRewards.winByBombDetonation),
    loss,
    lossWithPlant,
  };
}

export const calculateRoundMoney = projectNextRoundMoney;

export function killRewardsTotal(input: Pick<ProjectionInput, 'kills' | 'rules'>): number {
  return input.kills.reduce((sum, k) => {
    try {
      return (
        sum +
        killReward(input.rules, { weaponId: k.weaponId, fallbackClass: k.weaponClass }) * k.count
      );
    } catch {
      // GSI path: weapon class is unknown (assumption A10) — reward unknown,
      // do NOT guess; project 0 (conservative)
      return sum;
    }
  }, 0);
}
