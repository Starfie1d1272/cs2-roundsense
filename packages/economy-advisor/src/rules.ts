import {
  type GameDataSnapshot,
  getCompetitiveRules,
  getItem,
  getLossBonus,
  type ItemCategory,
  type ResolveSnapshotContext,
  type ResolveSnapshotResult,
  resolveItemId,
  resolveSnapshot,
} from '@cs2-toolkit/game-data';
import type { ItemId, Side, WeaponClass } from '@roundsense/shared-types';
import { z } from 'zod';
import rulesJson from '../rules/cs2-competitive-2026-08.json';

/**
 * Versioned economy rules. Objective game facts (item prices, kill awards,
 * buy-side legality, grenade carry limits, and competitive economy constants)
 * come from `@cs2-toolkit/game-data`. RoundSense's product policy thresholds
 * and verification metadata live in `rules/cs2-competitive-2026-08.json`.
 */

const sourceSchema = z.object({
  name: z.string(),
  url: z.string(),
  revision: z.string(),
  accessed: z.string(),
  notes: z.string().optional(),
});

const roundRewardsSchema = z.object({
  winByElimination: z.number().int().nonnegative(),
  winByTimeCt: z.number().int().nonnegative(),
  winByBombDefusal: z.number().int().nonnegative(),
  winByBombDetonation: z.number().int().nonnegative(),
  lossBonusByStreak: z.array(z.number().int().nonnegative()).length(5),
  plantBonusT: z.number().int().nonnegative(),
  plantBonusPlayer: z.number().int().nonnegative(),
  defuseBonusPlayer: z.number().int().nonnegative(),
  ctTeamKillReward: z.number().int().nonnegative(),
  /** −$300 per teamkill (cash_player_killed_teammate) — single source */
  tkPenalty: z.number().int().nonnegative(),
});

export const policyRulesSchema = z.object({
  ruleSetId: z.string(),
  applicableModes: z.array(z.string()),
  status: z.enum(['provisional', 'verified']),
  verifiedAt: z.string(),
  sources: z.array(sourceSchema),
  roundTypeThresholds: z.object({
    ecoMaxSpend: z.number().int().nonnegative(),
    semiMinSpend: z.number().int().nonnegative(),
    forceMinSpend: z.number().int().nonnegative(),
  }),
  corpusValidation: z
    .object({
      method: z.string(),
      run: z.string(),
      results: z.record(z.string(), z.string()),
    })
    .optional(),
  notes: z.record(z.string(), z.string()).optional(),
  statusScope: z.string().optional(),
});

export const economyRulesSchema = policyRulesSchema.extend({
  snapshotRevision: z.string().optional(),
  maxMoney: z.number().int().positive(),
  startMoney: z.number().int().nonnegative(),
  roundRewards: roundRewardsSchema,
  killRewards: z.record(z.string(), z.number().int().nonnegative()).optional(),
  prices: z.record(z.string(), z.number().int().nonnegative()).optional(),
});

export type PolicyRules = z.infer<typeof policyRulesSchema>;
export type EconomyRules = z.infer<typeof economyRulesSchema>;
export type RulesSource = z.infer<typeof sourceSchema>;

export function resolveEconomySnapshot(
  context: ResolveSnapshotContext = { mode: 'realtime', allowRealtimeFallback: true },
): ResolveSnapshotResult {
  return resolveSnapshot(context);
}

const DEFAULT_SNAPSHOT_RESULT = resolveEconomySnapshot({
  mode: 'realtime',
  allowRealtimeFallback: true,
});

if (!DEFAULT_SNAPSHOT_RESULT.snapshot) {
  throw new Error(
    `Failed to resolve default @cs2-toolkit/game-data snapshot (status=${DEFAULT_SNAPSHOT_RESULT.status})`,
  );
}

export const DEFAULT_GAME_DATA_SNAPSHOT: GameDataSnapshot = DEFAULT_SNAPSHOT_RESULT.snapshot;

function hydrateRulesFromSnapshot(policy: PolicyRules, snapshot: GameDataSnapshot): EconomyRules {
  const { constants } = getCompetitiveRules(snapshot);
  return economyRulesSchema.parse({
    ...policy,
    snapshotRevision: snapshot.manifest.revision,
    maxMoney: constants.maxMoney,
    startMoney: constants.startMoney,
    roundRewards: {
      winByElimination: constants.teamEliminationBombMap,
      winByTimeCt: constants.teamWinByTimeRunningOutBomb,
      winByBombDefusal: constants.teamWinByDefusingBomb,
      winByBombDetonation: constants.teamTerroristWinBomb,
      lossBonusByStreak: [...constants.lossBonusTable],
      plantBonusT: constants.teamPlantedBombButDefused,
      plantBonusPlayer: constants.playerBombPlanted,
      defuseBonusPlayer: constants.playerBombDefused,
      ctTeamKillReward: constants.teamPerDeadEnemy,
      tkPenalty: Math.abs(constants.playerKilledTeammate),
    },
  });
}

const DEFAULT_POLICY: PolicyRules = policyRulesSchema.parse(rulesJson);

export const DEFAULT_RULES: EconomyRules = hydrateRulesFromSnapshot(
  DEFAULT_POLICY,
  DEFAULT_GAME_DATA_SNAPSHOT,
);

/** Load and validate a rules file (policy-only or full EconomyRules), hydrating objective constants from snapshot. */
export function loadRules(
  input: unknown,
  snapshot: GameDataSnapshot = DEFAULT_GAME_DATA_SNAPSHOT,
): EconomyRules {
  const full = economyRulesSchema.safeParse(input);
  if (full.success) {
    return full.data;
  }
  const policy = policyRulesSchema.parse(input);
  return hydrateRulesFromSnapshot(policy, snapshot);
}

function mapCategoryToWeaponClass(category: ItemCategory): string {
  switch (category) {
    case 'sniper_rifle':
      return 'sniper';
    case 'machinegun':
      return 'mg';
    case 'taser':
      return 'zeus';
    default:
      return category;
  }
}

/**
 * Product-level class kill-reward estimation: deterministically derived from
 * the selected `@cs2-toolkit/game-data` snapshot (modal killAward per class).
 */
export function deriveClassAwards(snapshot: GameDataSnapshot): ReadonlyMap<string, number> {
  const byClass = new Map<string, number[]>();
  for (const item of Object.values(snapshot.items.items)) {
    if (item.killAward === null) continue;
    const cls = mapCategoryToWeaponClass(item.category);
    const list = byClass.get(cls) ?? [];
    list.push(item.killAward);
    byClass.set(cls, list);
  }
  const out = new Map<string, number>();
  for (const [cls, awards] of byClass) {
    const counts = new Map<number, number>();
    for (const award of awards) counts.set(award, (counts.get(award) ?? 0) + 1);
    const modal = [...counts.entries()].sort((a, b) =>
      b[1] !== a[1] ? b[1] - a[1] : a[0] - b[0],
    )[0]![0]!;
    out.set(cls, modal);
  }
  return out;
}

/** class → modal kill award derived from the active snapshot (no hand-written class table) */
export const CLASS_AWARD: ReadonlyMap<string, number> = deriveClassAwards(
  DEFAULT_GAME_DATA_SNAPSHOT,
);

/**
 * Kill reward lookup: weapon-specific (via `@cs2-toolkit/game-data` snapshot,
 * id or alias) → class default (derived from snapshot) → throw. NEVER guesses 300.
 */
export function killReward(
  _rules: EconomyRules,
  opts: { weaponId?: string; fallbackClass?: WeaponClass | 'unknown' },
  snapshot: GameDataSnapshot = DEFAULT_GAME_DATA_SNAPSHOT,
): number {
  const classAwards =
    snapshot === DEFAULT_GAME_DATA_SNAPSHOT ? CLASS_AWARD : deriveClassAwards(snapshot);

  if (opts.weaponId) {
    const item = getItem(snapshot, opts.weaponId, 'auto');
    if (item && item.killAward !== null) {
      return item.killAward;
    }
    // CS2 demo kill events emit 'inferno' for Molotov/Incendiary ground fire;
    // toolkit intentionally does not alias it to weapon_incgrenade, so fall back
    // to the snapshot's grenade class award.
    if (opts.weaponId.trim().toLowerCase() === 'inferno') {
      const grenadeAward = classAwards.get('grenade');
      if (grenadeAward !== undefined) return grenadeAward;
    }
  }
  if (opts.fallbackClass && opts.fallbackClass !== 'unknown') {
    const award = classAwards.get(opts.fallbackClass);
    if (award !== undefined) return award;
  }
  throw new Error(
    `no kill reward for weaponId="${opts.weaponId ?? '-'}" class="${opts.fallbackClass ?? '-'}"`,
  );
}

/** RoundSense ItemId → canonical Valve ID in `@cs2-toolkit/game-data`. */
const ITEM_TO_TOOLKIT_ID: Readonly<Record<ItemId, string>> = {
  ak47: 'weapon_ak47',
  m4a4: 'weapon_m4a1',
  m4a1s: 'weapon_m4a1_silencer',
  galil: 'weapon_galilar',
  famas: 'weapon_famas',
  sg553: 'weapon_sg556',
  aug: 'weapon_aug',
  ssg08: 'weapon_ssg08',
  awp: 'weapon_awp',
  scar20: 'weapon_scar20',
  g3sg1: 'weapon_g3sg1',
  mac10: 'weapon_mac10',
  mp9: 'weapon_mp9',
  mp7: 'weapon_mp7',
  mp5sd: 'weapon_mp5sd',
  ump45: 'weapon_ump45',
  p90: 'weapon_p90',
  bizon: 'weapon_bizon',
  nova: 'weapon_nova',
  sawedoff: 'weapon_sawedoff',
  mag7: 'weapon_mag7',
  xm1014: 'weapon_xm1014',
  m249: 'weapon_m249',
  negev: 'weapon_negev',
  glock: 'weapon_glock',
  usp: 'weapon_usp_silencer',
  p2000: 'weapon_hkp2000',
  p250: 'weapon_p250',
  dual: 'weapon_elite',
  tec9: 'weapon_tec9',
  cz75: 'weapon_cz75a',
  fiveseven: 'weapon_fiveseven',
  deagle: 'weapon_deagle',
  r8: 'weapon_revolver',
  zeus: 'weapon_taser',
  kevlar: 'item_kevlar',
  kevlar_helmet: 'item_assaultsuit',
  defuse_kit: 'item_defuser',
  smoke: 'weapon_smokegrenade',
  flash: 'weapon_flashbang',
  he: 'weapon_hegrenade',
  molotov: 'weapon_molotov',
  incendiary: 'weapon_incgrenade',
  decoy: 'weapon_decoy',
};

/** Canonical Toolkit ID → RoundSense ItemId reverse mapping. */
const TOOLKIT_ID_TO_ITEM: Readonly<Record<string, ItemId>> = (() => {
  const rev: Record<string, ItemId> = {};
  for (const [item, toolkitId] of Object.entries(ITEM_TO_TOOLKIT_ID)) {
    rev[toolkitId] = item as ItemId;
  }
  return rev;
})();

export const MAX_GRENADE_CARRY = getCompetitiveRules(DEFAULT_GAME_DATA_SNAPSHOT).constants
  .grenadeLimitTotal;

export function isItemLegalForSide(
  item: ItemId,
  side: Side,
  snapshot: GameDataSnapshot = DEFAULT_GAME_DATA_SNAPSHOT,
): boolean {
  const toolkitId = ITEM_TO_TOOLKIT_ID[item];
  const def = getItem(snapshot, toolkitId, 'valve');
  if (!def) {
    throw new Error(`unknown item "${item}" in @cs2-toolkit/game-data`);
  }
  return def.buyTeams.includes(side);
}

export function grenadeCarryCap(
  item: ItemId,
  snapshot: GameDataSnapshot = DEFAULT_GAME_DATA_SNAPSHOT,
): number | undefined {
  const toolkitId = ITEM_TO_TOOLKIT_ID[item];
  const def = getItem(snapshot, toolkitId, 'valve');
  if (!def || def.category !== 'grenade') {
    return undefined;
  }
  return def.carryLimit ?? getCompetitiveRules(snapshot).constants.grenadeLimitDefault;
}

/**
 * Resolve a GSI/demo weapon id (e.g. "weapon_sg556") back to the canonical ItemId.
 */
export function weaponIdToItem(
  weaponId: string,
  snapshot: GameDataSnapshot = DEFAULT_GAME_DATA_SNAPSHOT,
): ItemId | undefined {
  const canonicalId = resolveItemId(snapshot, weaponId);
  if (!canonicalId) return undefined;
  return TOOLKIT_ID_TO_ITEM[canonicalId];
}

/**
 * Canonical weapon family from `@cs2-toolkit/game-data`. Policy code must not
 * duplicate a hand-maintained rifle/sniper list.
 */
export function weaponClassOf(
  item: ItemId,
  snapshot: GameDataSnapshot = DEFAULT_GAME_DATA_SNAPSHOT,
): string | undefined {
  const toolkitId = ITEM_TO_TOOLKIT_ID[item];
  const def = getItem(snapshot, toolkitId, 'valve');
  if (!def) return undefined;
  return mapCategoryToWeaponClass(def.category);
}

export function price(
  rules: EconomyRules,
  item: ItemId,
  snapshot: GameDataSnapshot = DEFAULT_GAME_DATA_SNAPSHOT,
): number {
  const customPrice = rules.prices?.[item];
  if (customPrice !== undefined) return customPrice;
  const toolkitId = ITEM_TO_TOOLKIT_ID[item];
  const def = getItem(snapshot, toolkitId, 'valve');
  if (!def || def.price === null) {
    throw new Error(`no price for item "${item}" in ruleSet ${rules.ruleSetId}`);
  }
  return def.price;
}

export function lossBonus(
  rules: EconomyRules,
  lossStreak: number,
  snapshot: GameDataSnapshot = DEFAULT_GAME_DATA_SNAPSHOT,
): number {
  const clamped = Math.min(
    Math.max(0, Math.floor(lossStreak)),
    rules.roundRewards.lossBonusByStreak.length - 1,
  );
  if (rules === DEFAULT_RULES) {
    return getLossBonus(snapshot, clamped);
  }
  return rules.roundRewards.lossBonusByStreak[clamped]!;
}
