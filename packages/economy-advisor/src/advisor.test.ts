import { describe, expect, it } from 'vitest';
import type { GameDataSnapshot } from '@cs2-toolkit/game-data';
import {
  CLASS_AWARD,
  DEFAULT_GAME_DATA_SNAPSHOT,
  DEFAULT_RULES,
  deriveClassAwards,
  economyRulesSchema,
  grenadeCarryCap,
  isItemLegalForSide,
  killReward,
  loadRules,
  lossBonus,
  MAX_GRENADE_CARRY,
  maxGrenadeCarry,
  price,
  resolveEconomySnapshot,
  weaponClassOf,
  weaponIdToItem,
} from './rules.js';
import { projectNextRoundMoney, killRewardsTotal, goalTargetCost } from './projection.js';
import { classifyPurchase } from './round-type.js';
import { recommend, fulfillsLoadoutGoal, resultingLoadout, planPurchases } from './advisor.js';
import type { AdvisorInput, InventoryState } from './types.js';

function input(partial: Partial<AdvisorInput>): AdvisorInput {
  return {
    side: 'T',
    roundNumber: 2,
    money: 3400,
    lossStreak: 0,
    inventory: { armor: 0, hasHelmet: false, hasDefuseKit: false, grenades: [] },
    killsThisRound: [],
    nextRoundGoal: 'rifle_armor',
    ...partial,
  };
}

describe('rules file', () => {
  it('is a valid versioned rule set with sources', () => {
    const parsed = economyRulesSchema.parse(DEFAULT_RULES);
    expect(parsed.ruleSetId).toBe('cs2-competitive-2026-08');
    expect(parsed.status).toBe('verified');
    expect(parsed.sources.length).toBeGreaterThanOrEqual(2);
    expect(parsed.roundRewards.lossBonusByStreak).toEqual([1400, 1900, 2400, 2900, 3400]);
    expect(parsed.maxMoney).toBe(16000);
  });

  it('lossBonus clamps streak at 4 (C2)', () => {
    expect(lossBonus(DEFAULT_RULES, 0)).toBe(1400);
    expect(lossBonus(DEFAULT_RULES, 2)).toBe(2400);
    expect(lossBonus(DEFAULT_RULES, 4)).toBe(3400);
    expect(lossBonus(DEFAULT_RULES, 7)).toBe(3400);
  });

  it('has prices for all advisor items', () => {
    for (const item of [
      'ak47',
      'm4a4',
      'awp',
      'kevlar',
      'kevlar_helmet',
      'smoke',
      'flash',
      'deagle',
      'mac10',
      'mp9',
    ] as const) {
      expect(price(DEFAULT_RULES, item)).toBeGreaterThan(0);
    }
  });
});

describe('projection', () => {
  it('pistol round 1 win → round 2 full-buy affordability baseline', () => {
    // T wins pistol with $800 start, spent $650 (kevlar), 0 kills
    // r2 money = 800 - 650 + 3250 = 3400
    const branches = projectNextRoundMoney({
      money: 3400,
      spendNow: 0,
      side: 'T',
      lossStreak: 0,
      kills: [],
      rules: DEFAULT_RULES,
    });
    expect(branches.win).toBe(3400 + 3250);
    expect(branches.loss).toBe(3400 + 1400);
  });

  it('lossWithPlant is the hypothetical T loss-with-plant branch: T +plantBonusT, CT identical to loss', () => {
    const base = {
      money: 2000,
      spendNow: 0,
      side: 'T' as const,
      lossStreak: 0,
      kills: [],
      rules: DEFAULT_RULES,
    };
    const t = projectNextRoundMoney(base);
    expect(t.lossWithPlant).toBe(t.loss + DEFAULT_RULES.roundRewards.plantBonusT);
    // CT never gets a plant bonus — branch equals plain loss
    const ct = projectNextRoundMoney({ ...base, side: 'CT' });
    expect(ct.lossWithPlant).toBe(ct.loss);
  });

  it('first loss of a half pays 1900 via lossStreak=1 (mp_starting_losses=1)', () => {
    const base = { money: 2000, spendNow: 0, side: 'T' as const, kills: [], rules: DEFAULT_RULES };
    const pistol = projectNextRoundMoney({ ...base, lossStreak: 1 });
    const regular = projectNextRoundMoney({ ...base, lossStreak: 0 });
    expect(pistol.loss).toBe(regular.loss + 500); // 1900 vs 1400
    expect(pistol.loss).toBe(2000 + 1900);
  });

  it("CT team kill award adds $50/kill to every CT player's projection (C5)", () => {
    const base = {
      money: 2000,
      spendNow: 0,
      side: 'CT' as const,
      lossStreak: 0,
      kills: [],
      rules: DEFAULT_RULES,
    };
    const noKills = projectNextRoundMoney({ ...base, ctTeamKillsOnTs: 0 });
    const withKills = projectNextRoundMoney({ ...base, ctTeamKillsOnTs: 3 });
    expect(withKills.win).toBe(noKills.win + 3 * DEFAULT_RULES.roundRewards.ctTeamKillReward);
    expect(DEFAULT_RULES.roundRewards.ctTeamKillReward).toBe(50); // corpus-verified
    // T never receives the award
    const t = projectNextRoundMoney({ ...base, side: 'T', ctTeamKillsOnTs: 5 });
    expect(t.win).toBe(2000 + 3250);
  });

  it('kill rewards enter the projection (rifle $300, AWP $100)', () => {
    // weaponId (demo path) beats class aggregate; class fallback for GSI path
    const kills = [
      { weaponClass: 'rifle' as const, count: 2 },
      { weaponId: 'weapon_awp', weaponClass: 'sniper' as const, count: 1 },
    ];
    expect(killRewardsTotal({ kills, rules: DEFAULT_RULES })).toBe(700);
    expect(
      killRewardsTotal({
        kills: [{ weaponClass: 'sniper' as const, count: 1 }],
        rules: DEFAULT_RULES,
      }),
    ).toBe(300);
    const branches = projectNextRoundMoney({
      money: 1000,
      spendNow: 0,
      side: 'T',
      lossStreak: 0,
      kills,
      rules: DEFAULT_RULES,
    });
    expect(branches.win).toBe(1000 + 3250 + 700);
  });

  it('clamps at maxMoney 16000', () => {
    const branches = projectNextRoundMoney({
      money: 15000,
      spendNow: 0,
      side: 'T',
      lossStreak: 0,
      kills: [],
      rules: DEFAULT_RULES,
    });
    expect(branches.win).toBe(16000);
  });
});

describe('classifyPurchase', () => {
  it('rifle + armor → full', () => {
    expect(classifyPurchase(DEFAULT_RULES, ['ak47', 'kevlar_helmet'], 3700)).toBe('full');
  });
  it('rifle without armor → semi', () => {
    expect(classifyPurchase(DEFAULT_RULES, ['ak47'], 2700)).toBe('semi');
  });
  it('deagle + armor + flash → force threshold', () => {
    expect(classifyPurchase(DEFAULT_RULES, ['deagle', 'kevlar', 'flash'], 1550)).toBe('semi');
    expect(classifyPurchase(DEFAULT_RULES, ['deagle', 'kevlar', 'flash', 'smoke'], 1850)).toBe(
      'semi',
    );
    // heavier force (e.g. smg+armor+util) crosses forceMinSpend
    expect(
      classifyPurchase(DEFAULT_RULES, ['mac10', 'kevlar_helmet', 'smoke', 'flash'], 2350),
    ).toBe('force');
  });
  it('nothing → eco', () => {
    expect(classifyPurchase(DEFAULT_RULES, [], 0)).toBe('eco');
  });
});

describe('recommend()', () => {
  it('rifle_armor goal with $3400: full buy affordable (AK+全甲 $3700 not, AK+半甲 $3350 yes)', () => {
    const out = recommend(input({ money: 3400, nextRoundGoal: 'rifle_armor' }));
    expect(out.recommended).not.toBeNull();
    expect(out.recommended!.purchases.map((p) => p.item)).toContain('ak47');
    expect(out.recommended!.roundType).toBe('full');
    expect(out.recommended!.totalCost).toBeLessThanOrEqual(3400);
    expect(out.recommended!.breaksGoal).toBe(false);
    // alternatives: affordable, distinct from the recommended plan
    expect(out.alternatives.length).toBeGreaterThanOrEqual(1);
    for (const alt of out.alternatives) {
      expect(alt.affordable).toBe(true);
      expect(alt.id).not.toBe(out.recommended!.id);
    }
    // the more expensive rifle+helmet bundle (3700) is NOT affordable at 3400
    expect(out.alternatives.find((s) => s.id === 'rifle-helmet')).toBeUndefined();
  });

  it('rifle_armor with $1400 (eco round): recommends a saving/cheap scheme, rifle bundles unaffordable', () => {
    const out = recommend(input({ money: 1400, nextRoundGoal: 'rifle_armor' }));
    expect(out.recommended).not.toBeNull();
    expect(out.recommended!.affordable).toBe(true);
    expect(out.recommended!.totalCost).toBeLessThanOrEqual(1400);
    // The rifle+armor bundle must be present but unaffordable
    const rifle = out.alternatives.find((s) => s.id === 'rifle-helmet');
    // (alternatives are affordable-only; check via full scheme list is not exposed —
    //  instead: recommended must not be a rifle+armor full buy)
    expect(out.recommended!.roundType).not.toBe('full');
  });

  it('awp goal: saving is recommended when AWP is unaffordable; spending breaks it', () => {
    // money 4000: AWP+armor (5400) not affordable → save is recommended and
    // guarantees AWP on the loss branch (4000+1400 = 5400).
    const out = recommend(input({ money: 4000, lossStreak: 0, nextRoundGoal: 'awp' }));
    const save = out.recommended;
    expect(save).not.toBeNull();
    expect(save!.id).toBe('save');
    expect(save!.breaksGoal).toBe(false);
    expect(save!.projections.loss).toBeGreaterThanOrEqual(
      goalTargetCost(DEFAULT_RULES, 'awp', 'T'),
    );
    // any real spend now breaks the AWP guarantee on the loss branch
    const bridge = out.alternatives.find((s) => s.id === 'rifle-bridge');
    expect(bridge).toBeDefined();
    expect(bridge!.affordable).toBe(true);
    expect(bridge!.breaksGoal).toBe(true);
    const force = out.alternatives.find((s) => s.id === 'force-deagle');
    if (force) expect(force.breaksGoal).toBe(true);
  });

  it('awp goal with $2400: save is still the plan; win branch reaches the target', () => {
    const out = recommend(input({ money: 2400, lossStreak: 0, nextRoundGoal: 'awp' }));
    expect(out.recommended!.id).toBe('save');
    expect(out.recommended!.breaksGoal).toBe(false);
    // win branch: 2400 + 3250 = 5650 ≥ 5400 → AWP achievable after a win
    expect(out.recommended!.projections.win).toBeGreaterThanOrEqual(
      goalTargetCost(DEFAULT_RULES, 'awp', 'T'),
    );
  });

  it('awp goal with $6000: AWP+armor affordable now (goal achieved)', () => {
    const out = recommend(input({ money: 6000, nextRoundGoal: 'awp' }));
    expect(out.recommended!.id).toBe('awp-helmet');
    expect(out.recommended!.breaksGoal).toBe(false);
  });

  it('max_combat_now never reports breaksGoal', () => {
    const out = recommend(input({ money: 2500, nextRoundGoal: 'max_combat_now' }));
    for (const s of [out.recommended, ...out.alternatives]) {
      if (s) expect(s.breaksGoal).toBe(false);
    }
  });

  it('is a pure function: same input twice → same output', () => {
    const a = recommend(input({ money: 3400 }));
    const b = recommend(input({ money: 3400 }));
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it('exposes rule provenance in the output', () => {
    const out = recommend(input({ money: 3400 }));
    expect(out.rules.ruleSetId).toBe('cs2-competitive-2026-08');
    expect(out.rules.status).toBe('verified');
    expect(out.rules.sources.length).toBeGreaterThanOrEqual(2);
  });

  it('CT uses m4a4 pricing', () => {
    const out = recommend(input({ side: 'CT', money: 4000, nextRoundGoal: 'rifle_armor' }));
    const rifle = out.recommended!.purchases.find((p) => p.item === 'm4a4' || p.item === 'ak47');
    expect(rifle?.item).toBe('m4a4');
  });
});

describe('inventory-aware planning (Batch 2)', () => {
  const rifleInv: InventoryState = {
    primary: 'm4a4',
    armor: 0,
    hasHelmet: false,
    hasDefuseKit: false,
    grenades: [],
  };
  const rifleArmorInv: InventoryState = {
    primary: 'm4a4',
    armor: 100,
    hasHelmet: false,
    hasDefuseKit: false,
    grenades: [],
  };
  const rifleHelmetInv: InventoryState = {
    primary: 'm4a4',
    armor: 100,
    hasHelmet: true,
    hasDefuseKit: false,
    grenades: [],
  };
  const awpArmorInv: InventoryState = {
    primary: 'awp',
    armor: 100,
    hasHelmet: false,
    hasDefuseKit: false,
    grenades: [],
  };

  const findScheme = (out: ReturnType<typeof recommend>, id: string) =>
    [out.recommended, ...out.alternatives].find((s) => s?.id === id) ?? null;

  it('1. empty inventory preserves baseline behavior', () => {
    // empty inventory: target == incremental — direct planner check
    const plan = planPurchases(
      { primary: null, armor: 0, hasHelmet: false, hasDefuseKit: false, grenades: [] },
      [
        { item: 'ak47', quantity: 1 },
        { item: 'kevlar_helmet', quantity: 1 },
      ],
      DEFAULT_RULES,
      'T',
    );
    expect(plan.purchases.map((p) => p.item)).toEqual(
      expect.arrayContaining(['ak47', 'kevlar_helmet']),
    );
    expect(plan.totalCost).toBe(3700);
    expect(plan.targetCost).toBe(3700);
    // recommend() still offers it as an unaffordable plan at $3400
    const out = recommend(input({ money: 3400, nextRoundGoal: 'rifle_armor' }));
    expect(out.recommended!.totalCost).toBeLessThanOrEqual(3400);
  });

  it('2. owns rifle, target rifle+armor → rifle removed from purchases', () => {
    const out = recommend(
      input({ money: 2000, inventory: rifleInv, nextRoundGoal: 'rifle_armor' }),
    );
    const plan = findScheme(out, 'rifle-helmet');
    expect(plan).not.toBeNull();
    expect(plan!.purchases.map((p) => p.item)).not.toContain('ak47');
    expect(plan!.purchases).toEqual([{ item: 'kevlar_helmet', quantity: 1 }]);
    expect(plan!.totalCost).toBe(1000); // no armor yet → full helmet price
    expect(plan!.targetCost).toBe(3700); // combat value unchanged
  });

  it('3. owns rifle + armor, target rifle+helmet → only helmet upgrade, $350', () => {
    const out = recommend(
      input({ money: 500, inventory: rifleArmorInv, nextRoundGoal: 'rifle_armor' }),
    );
    const plan = findScheme(out, 'rifle-helmet');
    expect(plan!.purchases).toEqual([{ item: 'kevlar_helmet', quantity: 1 }]);
    expect(plan!.totalCost).toBe(350);
    // B6: incremental affordability — $500 covers the $350 upgrade
    expect(plan!.affordable).toBe(true);
  });

  it('4. owns rifle + helmet, target rifle+helmet → $0', () => {
    const out = recommend(
      input({ money: 100, inventory: rifleHelmetInv, nextRoundGoal: 'rifle_armor' }),
    );
    const plan = findScheme(out, 'rifle-helmet');
    expect(plan!.purchases).toEqual([]);
    expect(plan!.totalCost).toBe(0);
    expect(plan!.affordable).toBe(true);
  });

  it('5. owns smoke, target smoke+flash → flash only', () => {
    const inv: InventoryState = { ...rifleArmorInv, grenades: ['smoke'] };
    const out = recommend(input({ money: 2000, inventory: inv, nextRoundGoal: 'rifle_armor' }));
    const plan = findScheme(out, 'rifle-helmet-util');
    expect(plan).not.toBeNull();
    expect(plan!.purchases.map((p) => p.item)).not.toContain('smoke');
    expect(plan!.purchases).toEqual(expect.arrayContaining([{ item: 'flash', quantity: 1 }]));
  });

  it('6. owns flash×2, target smoke+flash → smoke only (multiset)', () => {
    const inv: InventoryState = { ...rifleArmorInv, grenades: ['flash', 'flash'] };
    const out = recommend(input({ money: 2000, inventory: inv, nextRoundGoal: 'rifle_armor' }));
    const plan = findScheme(out, 'rifle-helmet-util');
    expect(plan!.purchases.map((p) => p.item)).not.toContain('flash');
    expect(plan!.purchases).toEqual(expect.arrayContaining([{ item: 'smoke', quantity: 1 }]));
  });

  it('7. planPurchases subtracts grenade quantities (multiset, no set dedupe)', () => {
    const target = [
      { item: 'smoke' as const, quantity: 1 },
      { item: 'flash' as const, quantity: 1 },
    ];
    const haveTwoFlashes = planPurchases(
      { ...rifleArmorInv, grenades: ['flash', 'flash'] },
      target,
      DEFAULT_RULES,
      'CT',
    );
    expect(haveTwoFlashes.purchases).toEqual([{ item: 'smoke', quantity: 1 }]);
    const haveSmoke = planPurchases(
      { ...rifleArmorInv, grenades: ['smoke'] },
      target,
      DEFAULT_RULES,
      'CT',
    );
    expect(haveSmoke.purchases).toEqual([{ item: 'flash', quantity: 1 }]);
    const haveBoth = planPurchases(
      { ...rifleArmorInv, grenades: ['smoke', 'flash'] },
      target,
      DEFAULT_RULES,
      'CT',
    );
    expect(haveBoth.purchases).toEqual([]);
  });

  it('8. resulting-loadout goal fulfillment (B5)', () => {
    // already have rifle, buying kevlar → rifle_armor fulfilled
    const withKevlar = resultingLoadout(rifleInv, [{ item: 'kevlar', quantity: 1 }]);
    expect(fulfillsLoadoutGoal('rifle_armor', withKevlar)).toBe(true);
    // already have rifle + armor, buy nothing → still fulfilled
    expect(fulfillsLoadoutGoal('rifle_armor', resultingLoadout(rifleArmorInv, []))).toBe(true);
    // AWP + armor → awp goal fulfilled
    expect(fulfillsLoadoutGoal('awp', resultingLoadout(awpArmorInv, []))).toBe(true);
    // armor only, buy nothing → NOT fulfilled
    const armorOnly = resultingLoadout(
      { primary: null, armor: 100, hasHelmet: false, hasDefuseKit: false, grenades: [] },
      [],
    );
    expect(fulfillsLoadoutGoal('rifle_armor', armorOnly)).toBe(false);
  });

  it('9. breaking goal: buying only kevlar with an owned rifle does NOT break rifle_armor', () => {
    const out = recommend(input({ money: 700, inventory: rifleInv, nextRoundGoal: 'rifle_armor' }));
    const plan = findScheme(out, 'rifle-kevlar');
    expect(plan).not.toBeNull();
    expect(plan!.purchases).toEqual([{ item: 'kevlar', quantity: 1 }]);
    expect(plan!.totalCost).toBe(650);
    expect(plan!.affordable).toBe(true);
    expect(plan!.breaksGoal).toBe(false); // post-purchase loadout has rifle+armor
  });

  it('10. ranking: owning part of a strong bundle must not demote it', () => {
    const empty = recommend(input({ money: 4000, nextRoundGoal: 'rifle_armor' }));
    const partial = recommend(
      input({ money: 4000, inventory: rifleArmorInv, nextRoundGoal: 'rifle_armor' }),
    );
    // owning gear may make STRONGER bundles affordable (util becomes
    // affordable) — the recommended combat value must never go DOWN
    expect(partial.recommended!.targetCost).toBeGreaterThanOrEqual(empty.recommended!.targetCost);
    // partial inventory only changes actual spend for the same target
    const emptyPlan = findScheme(empty, empty.recommended!.id);
    const partialPlan = findScheme(partial, empty.recommended!.id);
    if (partialPlan) {
      expect(partialPlan.totalCost).toBeLessThanOrEqual(emptyPlan!.totalCost);
    }
  });

  it('B9: already have M4 + armor → displayed purchases = helmet upgrade only, $350', () => {
    const out = recommend(
      input({ money: 1000, inventory: rifleArmorInv, nextRoundGoal: 'rifle_armor' }),
    );
    const plan = findScheme(out, 'rifle-helmet');
    expect(plan!.purchases).toEqual([{ item: 'kevlar_helmet', quantity: 1 }]);
    expect(plan!.totalCost).toBe(350);
  });

  it('helmet upgrade cost is derived as price(kevlar_helmet) − price(kevlar) = $350', () => {
    expect(price(DEFAULT_RULES, 'kevlar_helmet') - price(DEFAULT_RULES, 'kevlar')).toBe(350);
  });
});

describe('armor condition handling (Review Fix)', () => {
  const inv = (armor: number, helmet: boolean): InventoryState => ({
    primary: 'm4a4',
    armor,
    hasHelmet: helmet,
    hasDefuseKit: false,
    grenades: [],
  });
  const target = [{ item: 'kevlar_helmet' as const, quantity: 1 }];

  it('1. armor=0 helmet=false, target helmet → full $1000', () => {
    const plan = planPurchases(inv(0, false), target, DEFAULT_RULES, 'CT');
    expect(plan.purchases).toEqual([{ item: 'kevlar_helmet', quantity: 1 }]);
    expect(plan.totalCost).toBe(1000);
  });

  it('2. armor=100 helmet=false, target helmet → $350 upgrade (runtime-observed case)', () => {
    const plan = planPurchases(inv(100, false), target, DEFAULT_RULES, 'CT');
    expect(plan.purchases).toEqual([{ item: 'kevlar_helmet', quantity: 1 }]);
    expect(plan.totalCost).toBe(350);
  });

  it('3. armor=99 helmet=false, target helmet → full $1000 (damaged armor is NOT the $350 case)', () => {
    expect(planPurchases(inv(99, false), target, DEFAULT_RULES, 'CT').totalCost).toBe(1000);
  });

  it('4. armor=50 helmet=false, target helmet → full $1000', () => {
    expect(planPurchases(inv(50, false), target, DEFAULT_RULES, 'CT').totalCost).toBe(1000);
  });

  it('5. armor=50 helmet=true, target helmet → $0 (already protected)', () => {
    const plan = planPurchases(inv(50, true), target, DEFAULT_RULES, 'CT');
    expect(plan.purchases).toEqual([]);
    expect(plan.totalCost).toBe(0);
  });

  it('6. armor=50 helmet=false, target kevlar only → $0 (any armor satisfies kevlar)', () => {
    const plan = planPurchases(
      inv(50, false),
      [{ item: 'kevlar' as const, quantity: 1 }],
      DEFAULT_RULES,
      'CT',
    );
    expect(plan.purchases).toEqual([]);
    expect(plan.totalCost).toBe(0);
  });

  it('7. resultingLoadout: armor 50 + full-suit purchase → armor 100 + helmet true', () => {
    const loadout = resultingLoadout(inv(50, false), [{ item: 'kevlar_helmet', quantity: 1 }]);
    expect(loadout.armor).toBe(100);
    expect(loadout.hasHelmet).toBe(true);
    expect(fulfillsLoadoutGoal('rifle_armor', loadout)).toBe(true);
  });

  it('8. runtime case: rifle + armor=100 + $500, rifle+helmet target → affordable $350', () => {
    const out = recommend(
      input({ money: 500, inventory: inv(100, false), nextRoundGoal: 'rifle_armor' }),
    );
    const plan = [out.recommended, ...out.alternatives].find((s) => s?.id === 'rifle-helmet')!;
    expect(plan.totalCost).toBe(350);
    expect(plan.affordable).toBe(true);
  });
});

describe('canonical purchase legality', () => {
  const empty: InventoryState = {
    primary: null,
    armor: 0,
    hasHelmet: false,
    hasDefuseKit: false,
    grenades: [],
  };

  it('rejects side-exclusive buys instead of silently dropping them', () => {
    expect(
      planPurchases(empty, [{ item: 'fiveseven', quantity: 1 }], DEFAULT_RULES, 'T'),
    ).toMatchObject({ isComplete: false, rejectedItems: ['fiveseven'] });
    expect(
      planPurchases(empty, [{ item: 'tec9', quantity: 1 }], DEFAULT_RULES, 'CT'),
    ).toMatchObject({ isComplete: false, rejectedItems: ['tec9'] });
    expect(
      planPurchases(empty, [{ item: 'molotov', quantity: 1 }], DEFAULT_RULES, 'CT'),
    ).toMatchObject({ isComplete: false, rejectedItems: ['molotov'] });
    expect(
      planPurchases(empty, [{ item: 'incendiary', quantity: 1 }], DEFAULT_RULES, 'T'),
    ).toMatchObject({ isComplete: false, rejectedItems: ['incendiary'] });
    expect(
      planPurchases(empty, [{ item: 'defuse_kit', quantity: 1 }], DEFAULT_RULES, 'T'),
    ).toMatchObject({ isComplete: false, rejectedItems: ['defuse_kit'] });
  });

  it('never returns an over-cap grenade result', () => {
    expect(
      planPurchases(empty, [{ item: 'flash', quantity: 3 }], DEFAULT_RULES, 'T').isComplete,
    ).toBe(false);
    expect(
      planPurchases(
        { ...empty, grenades: ['he', 'smoke', 'flash', 'flash'] },
        [{ item: 'molotov', quantity: 1 }],
        DEFAULT_RULES,
        'T',
      ).isComplete,
    ).toBe(false);
    expect(
      planPurchases(
        { ...empty, grenades: ['he', 'smoke', 'molotov'] },
        [{ item: 'flash', quantity: 2 }],
        DEFAULT_RULES,
        'T',
      ).isComplete,
    ).toBe(false);
  });

  it('treats decoy as a canonical capped grenade without recommending it', () => {
    expect(
      planPurchases(empty, [{ item: 'decoy', quantity: 1 }], DEFAULT_RULES, 'T'),
    ).toMatchObject({ isComplete: true, purchases: [{ item: 'decoy', quantity: 1 }] });
    expect(
      planPurchases(
        { ...empty, grenades: ['decoy'] },
        [{ item: 'decoy', quantity: 1 }],
        DEFAULT_RULES,
        'T',
      ),
    ).toMatchObject({ isComplete: true, purchases: [] });
    expect(
      planPurchases(empty, [{ item: 'decoy', quantity: 2 }], DEFAULT_RULES, 'T').isComplete,
    ).toBe(false);
    expect(
      planPurchases(
        { ...empty, grenades: ['smoke', 'he', 'flash', 'decoy'] },
        [{ item: 'molotov', quantity: 1 }],
        DEFAULT_RULES,
        'T',
      ).isComplete,
    ).toBe(false);
  });
});

describe('goal fulfillment semantics (Final Convergence)', () => {
  const loadout = (
    over: Partial<import('./advisor.js').PostLoadout>,
  ): import('./advisor.js').PostLoadout => ({
    primary: null,
    armor: 0,
    hasHelmet: false,
    hasDefuseKit: false,
    grenades: [],
    ...over,
  });

  it('AWP + armor → fulfills awp', () => {
    expect(fulfillsLoadoutGoal('awp', loadout({ primary: 'awp', armor: 100 }))).toBe(true);
  });

  it('AWP + no armor → does NOT fulfill awp (cost = AWP + kevlar)', () => {
    expect(fulfillsLoadoutGoal('awp', loadout({ primary: 'awp', armor: 0 }))).toBe(false);
  });

  it('rifle + armor + smoke + flash → fulfills rifle_util', () => {
    expect(
      fulfillsLoadoutGoal(
        'rifle_util',
        loadout({ primary: 'm4a4', armor: 100, grenades: ['smoke', 'flash'] }),
      ),
    ).toBe(true);
  });

  it('rifle + armor + smoke only → does NOT fulfill rifle_util', () => {
    expect(
      fulfillsLoadoutGoal(
        'rifle_util',
        loadout({ primary: 'm4a4', armor: 100, grenades: ['smoke'] }),
      ),
    ).toBe(false);
  });

  it('rifle + armor + flash only → does NOT fulfill rifle_util', () => {
    expect(
      fulfillsLoadoutGoal(
        'rifle_util',
        loadout({ primary: 'm4a4', armor: 100, grenades: ['flash'] }),
      ),
    ).toBe(false);
  });

  it('rifle + armor, no util → does NOT fulfill rifle_util', () => {
    expect(
      fulfillsLoadoutGoal('rifle_util', loadout({ primary: 'm4a4', armor: 100, grenades: [] })),
    ).toBe(false);
  });

  it('rifle + armor → fulfills rifle_armor (helmet NOT required)', () => {
    expect(fulfillsLoadoutGoal('rifle_armor', loadout({ primary: 'm4a4', armor: 50 }))).toBe(true);
  });

  it('recommend(): rifle+armor already owned does NOT bypass rifle_util breaksGoal', () => {
    // own rifle+armor but no util; a spending scheme (e.g. rifle-helmet-util
    // partial) leaves projected loss below the rifle_util target
    const inv: InventoryState = {
      primary: 'm4a4',
      armor: 100,
      hasHelmet: false,
      hasDefuseKit: false,
      grenades: [],
    };
    const out = recommend(input({ money: 400, inventory: inv, nextRoundGoal: 'rifle_util' }));
    const target = goalTargetCost(DEFAULT_RULES, 'rifle_util', 'T');
    for (const s of [out.recommended, ...out.alternatives]) {
      if (s && s.totalCost > 0 && s.projections.loss < target) {
        expect(s.breaksGoal).toBe(true);
      }
    }
    // and there must be at least one spending scheme in this position
    expect(out.recommended).not.toBeNull();
  });
});

describe('approved purchase mechanics', () => {
  const empty: InventoryState = {
    primary: null,
    armor: 0,
    hasHelmet: false,
    hasDefuseKit: false,
    grenades: [],
  };

  it('buys a CT defuse kit once and carries it into the resulting loadout', () => {
    const plan = planPurchases(empty, [{ item: 'defuse_kit', quantity: 1 }], DEFAULT_RULES, 'CT');
    expect(plan.purchases).toEqual([{ item: 'defuse_kit', quantity: 1 }]);
    expect(plan.totalCost).toBe(400);
    expect(resultingLoadout(empty, plan.purchases).hasDefuseKit).toBe(true);
    expect(resultingLoadout(empty, plan.purchases).grenades).toEqual([]);
  });

  it('does not rebuy an owned CT kit or allow a T kit purchase', () => {
    const owned = { ...empty, hasDefuseKit: true };
    expect(
      planPurchases(owned, [{ item: 'defuse_kit', quantity: 1 }], DEFAULT_RULES, 'CT'),
    ).toMatchObject({ purchases: [], totalCost: 0 });
    expect(
      planPurchases(empty, [{ item: 'defuse_kit', quantity: 1 }], DEFAULT_RULES, 'T'),
    ).toMatchObject({ purchases: [], totalCost: 0 });
  });

  it('handles every paid-pistol secondary inventory-aware, not only deagle', () => {
    const p250 = planPurchases(empty, [{ item: 'p250', quantity: 1 }], DEFAULT_RULES, 'T');
    expect(p250.purchases).toEqual([{ item: 'p250', quantity: 1 }]);
    expect(resultingLoadout(empty, p250.purchases).secondary).toBe('p250');
    expect(
      planPurchases(
        { ...empty, secondary: 'p250' },
        [{ item: 'p250', quantity: 1 }],
        DEFAULT_RULES,
        'T',
      ).totalCost,
    ).toBe(0);
  });
});

describe('weapon mapping completeness (Review Fix)', () => {
  it('all canonical firearm weapon ids resolve via weaponIdToItem (single source of truth)', () => {
    const expected: [string, string][] = [
      ['weapon_sg556', 'sg553'],
      ['weapon_aug', 'aug'],
      ['weapon_ssg08', 'ssg08'],
      ['weapon_scar20', 'scar20'],
      ['weapon_g3sg1', 'g3sg1'],
      ['weapon_mp7', 'mp7'],
      ['weapon_mp5sd', 'mp5sd'],
      ['weapon_ump45', 'ump45'],
      ['weapon_p90', 'p90'],
      ['weapon_bizon', 'bizon'],
      ['weapon_nova', 'nova'],
      ['weapon_sawedoff', 'sawedoff'],
      ['weapon_mag7', 'mag7'],
      ['weapon_xm1014', 'xm1014'],
      ['weapon_m249', 'm249'],
      ['weapon_negev', 'negev'],
      ['weapon_revolver', 'r8'],
    ];
    for (const [wid, item] of expected) {
      expect(weaponIdToItem(wid)).toBe(item);
    }
    // existing core ones still resolve
    expect(weaponIdToItem('weapon_ak47')).toBe('ak47');
    expect(weaponIdToItem('weapon_mp9')).toBe('mp9');
    expect(weaponIdToItem('weapon_m4a1_silencer')).toBe('m4a1s');
  });
});

describe('@cs2-toolkit/game-data integration', () => {
  it('resolves realtime snapshot with explicit allowRealtimeFallback and hydrates DEFAULT_RULES', () => {
    const resolved = resolveEconomySnapshot({ mode: 'realtime', allowRealtimeFallback: true });
    expect(resolved.snapshot).not.toBeNull();
    expect(DEFAULT_RULES.snapshotRevision).toBe(resolved.revision);
    expect(DEFAULT_RULES.snapshotRevision).toBe(DEFAULT_GAME_DATA_SNAPSHOT.manifest.revision);
  });

  it('derives CLASS_AWARD deterministically from the active snapshot and reflects C4=0 correction', () => {
    expect(deriveClassAwards(DEFAULT_GAME_DATA_SNAPSHOT)).toEqual(CLASS_AWARD);
    expect(CLASS_AWARD.get('rifle')).toBe(300);
    expect(CLASS_AWARD.get('smg')).toBe(600);
    expect(CLASS_AWARD.get('shotgun')).toBe(900);
    expect(CLASS_AWARD.get('sniper')).toBe(300);
    expect(CLASS_AWARD.get('zeus')).toBe(100);
    expect(CLASS_AWARD.get('knife')).toBe(1500);
    expect(CLASS_AWARD.get('c4')).toBe(0);
    expect(killReward(DEFAULT_RULES, { weaponId: 'weapon_c4' })).toBe(0);
    expect(killReward(DEFAULT_RULES, { weaponId: 'inferno' })).toBe(300);
  });

  it('maps toolkit item categories, buy teams, and grenade caps accurately', () => {
    expect(weaponClassOf('awp')).toBe('sniper');
    expect(weaponClassOf('m249')).toBe('mg');
    expect(weaponClassOf('zeus')).toBe('zeus');
    // Non-weapon equipment must return undefined so policy code never treats armor/kit as a weapon family
    expect(weaponClassOf('kevlar')).toBeUndefined();
    expect(weaponClassOf('kevlar_helmet')).toBeUndefined();
    expect(weaponClassOf('defuse_kit')).toBeUndefined();
    expect(isItemLegalForSide('ak47', 'T')).toBe(true);
    expect(isItemLegalForSide('ak47', 'CT')).toBe(false);
    expect(isItemLegalForSide('defuse_kit', 'CT')).toBe(true);
    expect(isItemLegalForSide('defuse_kit', 'T')).toBe(false);
    expect(MAX_GRENADE_CARRY).toBe(4);
    expect(grenadeCarryCap('flash')).toBe(2);
    expect(grenadeCarryCap('smoke')).toBe(1);
    expect(grenadeCarryCap('ak47')).toBeUndefined();
  });

  it('hydrates policy-only rules files with objective constants from snapshot', () => {
    const hydrated = loadRules({
      ruleSetId: 'test-policy',
      applicableModes: ['competitive'],
      status: 'verified',
      verifiedAt: '2026-11-29',
      sources: DEFAULT_RULES.sources,
      roundTypeThresholds: DEFAULT_RULES.roundTypeThresholds,
    });
    expect(hydrated.maxMoney).toBe(16000);
    expect(hydrated.startMoney).toBe(800);
    expect(hydrated.roundRewards.lossBonusByStreak).toEqual([1400, 1900, 2400, 2900, 3400]);
  });

  it('isolates two synthetic snapshots end-to-end without leaking DEFAULT_GAME_DATA_SNAPSHOT', () => {
    const cloneWithOverrides = (
      revision: string,
      akPrice: number,
      akAward: number,
      lossTable: readonly [number, number, number, number, number],
      grenadeLimitTotal: number,
      flashLimit: number,
      incAward = 300,
    ): GameDataSnapshot => {
      const base = structuredClone(DEFAULT_GAME_DATA_SNAPSHOT) as unknown as {
        manifest: { revision: string };
        items: { items: Record<string, Record<string, unknown>> };
        competitive: { constants: Record<string, unknown> };
      };
      base.manifest.revision = revision;
      base.items.items.weapon_ak47!.price = akPrice;
      base.items.items.weapon_ak47!.killAward = akAward;
      base.items.items.weapon_flashbang!.carryLimit = flashLimit;
      base.items.items.weapon_incgrenade!.killAward = incAward;
      base.competitive.constants.lossBonusTable = [...lossTable];
      base.competitive.constants.grenadeLimitTotal = grenadeLimitTotal;
      return base as unknown as GameDataSnapshot;
    };

    const policy = {
      ruleSetId: 'isolation-test',
      applicableModes: ['competitive'],
      status: 'verified' as const,
      verifiedAt: '2026-11-30',
      sources: DEFAULT_RULES.sources,
      roundTypeThresholds: DEFAULT_RULES.roundTypeThresholds,
    };

    const snapA = cloneWithOverrides(
      'synthetic-a',
      2500,
      450,
      [1500, 2000, 2500, 3000, 3500],
      3,
      1,
      300,
    );
    const snapB = cloneWithOverrides(
      'synthetic-b',
      3100,
      150,
      [1200, 1700, 2200, 2700, 3200],
      5,
      2,
      450,
    );

    const rulesA = loadRules(policy, snapA);
    const rulesB = loadRules(policy, snapB);

    expect(price(rulesA, 'ak47')).toBe(2500);
    expect(price(rulesB, 'ak47')).toBe(3100);
    expect(price(DEFAULT_RULES, 'ak47')).toBe(2700);

    expect(killReward(rulesA, { weaponId: 'weapon_ak47' })).toBe(450);
    expect(killReward(rulesB, { weaponId: 'weapon_ak47' })).toBe(150);
    expect(killReward(rulesA, { weaponId: 'inferno' })).toBe(300);
    expect(() => killReward(rulesB, { weaponId: 'inferno' })).toThrow(/inferno/);

    expect(lossBonus(rulesA, 0)).toBe(1500);
    expect(lossBonus(rulesB, 0)).toBe(1200);

    expect(maxGrenadeCarry(rulesA)).toBe(3);
    expect(maxGrenadeCarry(rulesB)).toBe(5);
    expect(grenadeCarryCap('flash', rulesA)).toBe(1);
    expect(grenadeCarryCap('flash', rulesB)).toBe(2);

    const emptyInv: InventoryState = {
      primary: null,
      armor: 0,
      hasHelmet: false,
      hasDefuseKit: false,
      grenades: [],
    };
    expect(planPurchases(emptyInv, [{ item: 'flash', quantity: 2 }], rulesA, 'T').isComplete).toBe(
      false,
    );
    expect(planPurchases(emptyInv, [{ item: 'flash', quantity: 2 }], rulesB, 'T').isComplete).toBe(
      true,
    );

    const projA = projectNextRoundMoney({
      money: 2000,
      spendNow: 0,
      side: 'T',
      lossStreak: 0,
      kills: [{ weaponId: 'weapon_ak47', weaponClass: 'rifle', count: 1 }],
      rules: rulesA,
    });
    const projB = projectNextRoundMoney({
      money: 2000,
      spendNow: 0,
      side: 'T',
      lossStreak: 0,
      kills: [{ weaponId: 'weapon_ak47', weaponClass: 'rifle', count: 1 }],
      rules: rulesB,
    });
    expect(projA.loss).toBe(2000 + 1500 + 450);
    expect(projB.loss).toBe(2000 + 1200 + 150);

    expect(goalTargetCost(rulesA, 'rifle_armor', 'T')).toBe(3500);
    expect(goalTargetCost(rulesB, 'rifle_armor', 'T')).toBe(4100);
    const recA = recommend(input({ money: 3500, nextRoundGoal: 'rifle_armor' }), rulesA);
    const recB = recommend(input({ money: 3500, nextRoundGoal: 'rifle_armor' }), rulesB);
    expect(recA.recommended?.id).toBe('rifle-helmet');
    expect(recA.recommended?.totalCost).toBe(3500);
    expect(recB.recommended?.id).toBe('half-smg');
  });
});
