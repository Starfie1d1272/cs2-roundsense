import { describe, expect, it } from 'vitest';
import lossFixtures from '../../test/fixtures/loss-bonus-transitions.json';
import { planPurchases, resultingLoadout } from '../advisor.js';
import { DEFAULT_RULES, lossBonus } from '../rules.js';
import type { InventoryState } from '../types.js';
import {
  advanceLossCounter,
  armorIncrementalUnit,
  isFireGrenade,
  lossPayoutTier,
  projectNextRoundMoney,
  resolveWinNextLossCounter,
  validateGrenadeInventory,
} from './index.js';

function emptyInventory(overrides: Partial<InventoryState> = {}): InventoryState {
  return {
    primary: null,
    armor: 0,
    hasHelmet: false,
    hasDefuseKit: false,
    grenades: [],
    ...overrides,
  };
}

describe('mechanics/loss-bonus', () => {
  it('verifies half-start round transitions (R1 / R13)', () => {
    for (const c of lossFixtures.halfStartTransitions.cases) {
      const next = advanceLossCounter(c.initialCounter, {
        outcome: 'WIN',
        prevLost: c.prevLost,
      });
      expect(next).toBe(c.expectedCounter);
      const tier = lossPayoutTier(next, DEFAULT_RULES);
      expect(tier).toBe(c.expectedNextLossPayoutTier);
      expect(lossBonus(DEFAULT_RULES, tier)).toBe(c.expectedNextLossReward);
    }
  });

  it('distinguishes c=4 -> 2 ($2,400) from c=5..9 -> 3 ($2,900) across L^1..L^8 -> W -> L', () => {
    for (const row of lossFixtures.singleWinAfterLossStreak.cases) {
      let counter = 1;
      for (let i = 0; i < row.lossesFromHalfStart; i++) {
        counter = advanceLossCounter(counter, { outcome: 'LOSS' });
      }
      expect(counter).toBe(row.preWinCounter);

      const postWin = advanceLossCounter(counter, { outcome: 'WIN', prevLost: true });
      expect(postWin).toBe(row.postWinCounter);

      const projected = projectNextRoundMoney({
        money: 0,
        spendNow: 0,
        side: 'CT',
        lossStreak: postWin,
        kills: [],
        rules: DEFAULT_RULES,
      });
      expect(lossPayoutTier(postWin, DEFAULT_RULES)).toBe(row.nextLossPayoutTier);
      expect(projected.loss).toBe(row.nextLossReward);

      const postFinalLoss = advanceLossCounter(postWin, { outcome: 'LOSS' });
      expect(postFinalLoss).toBe(row.postFinalLossCounter);
    }
  });

  it('decays across consecutive wins L^4 -> W^1..W^4 -> L (5 -> 3 -> 2 -> 1 -> 0)', () => {
    const seq = lossFixtures.winStreakDecayFromFourLosses;
    let counter = seq.initialCounter;
    for (let i = 0; i < seq.losses; i++) {
      counter = advanceLossCounter(counter, { outcome: 'LOSS' });
    }
    expect(counter).toBe(seq.counterAfterLosses);

    for (const step of seq.steps) {
      counter = advanceLossCounter(counter, { outcome: 'WIN', prevLost: step.prevLost });
      expect(counter).toBe(step.expectedCounter);
      expect(lossPayoutTier(counter, DEFAULT_RULES)).toBe(step.ifLoseNextPayoutTier);
      const projected = projectNextRoundMoney({
        money: 0,
        spendNow: 0,
        side: 'T',
        lossStreak: counter,
        kills: [],
        rules: DEFAULT_RULES,
      });
      expect(projected.loss).toBe(step.ifLoseNextReward);
    }
  });

  it('resolves c=4/5/9 deterministically without history and keeps only c=2/3 UNKNOWN', () => {
    for (const row of lossFixtures.unresolvedHistoryDeterminism.cases) {
      expect(resolveWinNextLossCounter(row.rawCounter, row.prevLost as boolean | 'UNKNOWN')).toBe(
        row.expected,
      );
    }
  });

  it('clamps negative/fractional counters safely in lossPayoutTier and advanceLossCounter', () => {
    expect(lossPayoutTier(-3, DEFAULT_RULES)).toBe(0);
    expect(lossPayoutTier(99, DEFAULT_RULES)).toBe(4);
    expect(advanceLossCounter(-1, { outcome: 'LOSS' })).toBe(1);
    expect(advanceLossCounter(0, { outcome: 'WIN', prevLost: true })).toBe(0);
    expect(advanceLossCounter(0, { outcome: 'WIN', prevLost: false })).toBe(0);
  });
});

describe('mechanics/purchase', () => {
  it('detects fire grenades and enforces total, per-type, and fire-slot limits', () => {
    expect(isFireGrenade('molotov')).toBe(true);
    expect(isFireGrenade('incendiary')).toBe(true);
    expect(isFireGrenade('smoke')).toBe(false);

    expect(validateGrenadeInventory(['smoke', 'flash', 'flash', 'he'], DEFAULT_RULES)).toBe(true);
    expect(validateGrenadeInventory(['smoke', 'flash', 'he', 'molotov'], DEFAULT_RULES)).toBe(true);
    // > total limit (4)
    expect(
      validateGrenadeInventory(['smoke', 'flash', 'flash', 'he', 'decoy'], DEFAULT_RULES),
    ).toBe(false);
    // > per-type limit (2 smokes)
    expect(validateGrenadeInventory(['smoke', 'smoke'], DEFAULT_RULES)).toBe(false);
    // > 1 fire grenade (cross-side molotov + incendiary)
    expect(validateGrenadeInventory(['molotov', 'incendiary'], DEFAULT_RULES)).toBe(false);
    // non-grenade item rejected
    expect(validateGrenadeInventory(['ak47'], DEFAULT_RULES)).toBe(false);
  });

  it('rejects invalid grenade inventory or target requests in planPurchases', () => {
    const invalidOwned = emptyInventory({ grenades: ['molotov', 'incendiary'] });
    expect(
      planPurchases(invalidOwned, [{ item: 'smoke', quantity: 1 }], DEFAULT_RULES, 'T'),
    ).toMatchObject({ isComplete: false, totalCost: 0 });

    const twoSmokes = planPurchases(
      emptyInventory(),
      [{ item: 'smoke', quantity: 2 }],
      DEFAULT_RULES,
      'CT',
    );
    expect(twoSmokes.isComplete).toBe(false);

    const crossFireTarget = planPurchases(
      emptyInventory(),
      [
        { item: 'molotov', quantity: 1 },
        { item: 'incendiary', quantity: 1 },
      ],
      DEFAULT_RULES,
      'T',
    );
    expect(crossFireTarget.isComplete).toBe(false);
  });

  it('computes incremental armor upgrade via armorIncrementalUnit and resultingLoadout', () => {
    const fullKevlar = emptyInventory({ armor: 100, hasHelmet: false });
    expect(armorIncrementalUnit(DEFAULT_RULES, fullKevlar, 'kevlar_helmet')).toBe(350);
    expect(
      armorIncrementalUnit(DEFAULT_RULES, emptyInventory({ armor: 80 }), 'kevlar_helmet'),
    ).toBe(1000);

    const plan = planPurchases(
      fullKevlar,
      [{ item: 'kevlar_helmet', quantity: 1 }],
      DEFAULT_RULES,
      'T',
    );
    expect(plan.isComplete).toBe(true);
    expect(plan.totalCost).toBe(350);
    const post = resultingLoadout(fullKevlar, plan.purchases, DEFAULT_RULES);
    expect(post.armor).toBe(100);
    expect(post.hasHelmet).toBe(true);
  });
});
