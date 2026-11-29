import type { ItemId, Side } from '@roundsense/shared-types';
import {
  type EconomyRules,
  grenadeCarryCap,
  isItemLegalForSide,
  maxGrenadeCarry,
  price,
  weaponClassOf,
} from '../rules.js';
import type { InventoryState, PurchaseItem } from '../types.js';

const GRENADES = ['smoke', 'flash', 'he', 'molotov', 'incendiary', 'decoy'] as const;
export const PAID_PISTOLS = ['p250', 'dual', 'tec9', 'cz75', 'fiveseven', 'deagle', 'r8'] as const;

function isRifle(item: ItemId, rules: EconomyRules): boolean {
  return weaponClassOf(item, rules) === 'rifle';
}

function isSmg(item: ItemId, rules: EconomyRules): boolean {
  return weaponClassOf(item, rules) === 'smg';
}

function isSniper(item: ItemId, rules: EconomyRules): boolean {
  return weaponClassOf(item, rules) === 'sniper';
}

function isPaidPistol(item: ItemId): boolean {
  return (PAID_PISTOLS as readonly string[]).includes(item);
}

function isGrenade(item: ItemId): boolean {
  return (GRENADES as readonly string[]).includes(item);
}

export function isFireGrenade(item: ItemId): boolean {
  return item === 'molotov' || item === 'incendiary';
}

/**
 * Single authoritative grenade carry legality check:
 * - Total carry count <= maxGrenadeCarry(rules)
 * - Per-type carry count <= grenadeCarryCap(item, rules)
 * - Combined fire grenades (molotov + incendiary) <= 1
 */
export function validateGrenadeInventory(
  grenades: readonly ItemId[],
  rules: EconomyRules,
): boolean {
  const totalLimit = maxGrenadeCarry(rules);
  if (grenades.length > totalLimit) return false;

  const counts = new Map<ItemId, number>();
  let fireCount = 0;
  for (const grenade of grenades) {
    const cap = grenadeCarryCap(grenade, rules);
    if (cap === undefined) return false;
    const next = (counts.get(grenade) ?? 0) + 1;
    if (next > cap) return false;
    counts.set(grenade, next);
    if (isFireGrenade(grenade)) {
      fireCount += 1;
      if (fireCount > 1) return false;
    }
  }
  return true;
}

/**
 * Boundary note: `retainedPrimarySatisfies` and paid-pistol substitution in
 * `planPurchases` belong to RoundSense product-planning semantics. If pure
 * CS2 economy mechanics are extracted to `@cs2-toolkit/economy` in the
 * future, extract only pure constraint validation (`validateGrenadeInventory`,
 * side buy legality) and incremental armor pricing (`armorIncrementalUnit`).
 */
function retainedPrimarySatisfies(
  item: ItemId,
  primary: ItemId | null | undefined,
  rules: EconomyRules,
): boolean {
  if (!primary) return false;
  if (isSmg(item, rules))
    return isSmg(primary, rules) || isRifle(primary, rules) || primary === 'awp';
  if (isRifle(item, rules)) return isRifle(primary, rules) || primary === 'awp';
  return item === 'awp' && primary === 'awp';
}

/** Post-purchase loadout = current inventory + planned purchases. */
export interface PostLoadout {
  primary: ItemId | null;
  secondary?: ItemId;
  armor: number;
  hasHelmet: boolean;
  hasDefuseKit: boolean;
  grenades: ItemId[];
}

/**
 * Resulting loadout after applying the purchases to the current inventory.
 * Goal fulfillment is judged on THIS, never on the purchase list alone.
 */
export function resultingLoadout(
  inventory: InventoryState,
  purchases: PurchaseItem[],
  rules: EconomyRules,
): PostLoadout {
  const loadout: PostLoadout = {
    primary: inventory.primary ?? null,
    secondary: inventory.secondary,
    armor: inventory.armor,
    hasHelmet: inventory.hasHelmet,
    hasDefuseKit: inventory.hasDefuseKit,
    grenades: [...inventory.grenades],
  };
  for (const p of purchases) {
    if (isRifle(p.item, rules) || isSmg(p.item, rules) || isSniper(p.item, rules))
      loadout.primary = p.item;
    else if (isPaidPistol(p.item)) loadout.secondary = p.item;
    else if (p.item === 'kevlar' || p.item === 'kevlar_helmet') {
      loadout.armor = 100;
      if (p.item === 'kevlar_helmet') loadout.hasHelmet = true;
    } else if (p.item === 'defuse_kit') {
      loadout.hasDefuseKit = true;
    } else if (isGrenade(p.item)) {
      for (let i = 0; i < p.quantity; i++) loadout.grenades.push(p.item);
    }
  }
  return loadout;
}

/**
 * Incremental unit cost of one purchased item given the current inventory.
 * kevlar_helmet upgrade from FULL armor (armor === 100, no helmet) costs
 * price(helmet) - price(vest) = $350 (Windows build 14174: armor=100,
 * helmet=false -> vesthelm -> money delta -350). Damaged/no armor pays the
 * full $1000 — the observed $350 case must NOT be extended to any armor.
 */
function armorIncrementalUnit(
  rules: EconomyRules,
  inventory: InventoryState,
  item: ItemId,
): number {
  if (item === 'kevlar_helmet' && inventory.armor === 100 && !inventory.hasHelmet) {
    return price(rules, 'kevlar_helmet') - price(rules, 'kevlar');
  }
  return price(rules, item);
}

export interface PurchasePlan {
  /** What must actually be bought given the current inventory. */
  purchases: PurchaseItem[];
  /** Incremental spend (actual money needed now). */
  totalCost: number;
  /** Full target value with an empty inventory (combat value, ranking). */
  targetCost: number;
  /** False means the requested target cannot be represented as a legal buy. */
  isComplete: boolean;
  /** Explicitly surfaced invalid target items; callers must not present it as fulfilled. */
  rejectedItems: readonly ItemId[];
}

/**
 * Plan the purchases from the current inventory to the resolved target
 * loadout. Target items are the bundle template items AFTER side resolution.
 * Item-by-item satisfaction:
 * - rifle family: satisfied by ANY current rifle primary
 * - SMG family: satisfied by ANY current SMG primary
 * - awp: only exact current primary === "awp"
 * - paid pistol: satisfied by ANY current paid pistol secondary (RoundSense semantic)
 * - kevlar/kevlar_helmet: armor/helmet state with incremental upgrade cost
 * - grenades: multiset subtraction (quantity matters, no set dedupe)
 */
export function planPurchases(
  inventory: InventoryState,
  targetItems: PurchaseItem[],
  rules: EconomyRules,
  side: Side,
): PurchasePlan {
  const rejectedItems: ItemId[] = [];
  const inventoryGrenadesValid = validateGrenadeInventory(inventory.grenades, rules);

  const grenadeTotalLimit = maxGrenadeCarry(rules);
  const targetGrenades: ItemId[] = [];
  const targetGrenadeCounts = new Map<ItemId, number>();
  let requestedFireCount = 0;

  for (const target of targetItems) {
    if (target.quantity <= 0 || !Number.isInteger(target.quantity)) {
      rejectedItems.push(target.item);
      continue;
    }
    const cap = grenadeCarryCap(target.item, rules);
    if (cap !== undefined) {
      const requested = (targetGrenadeCounts.get(target.item) ?? 0) + target.quantity;
      targetGrenadeCounts.set(target.item, requested);
      if (requested > cap) rejectedItems.push(target.item);
      if (isFireGrenade(target.item)) {
        requestedFireCount += target.quantity;
        if (requestedFireCount > 1) rejectedItems.push(target.item);
      }
      if (targetGrenades.length + target.quantity <= grenadeTotalLimit) {
        for (let i = 0; i < target.quantity; i++) targetGrenades.push(target.item);
      } else {
        // Exceeds total carry limit; push enough to ensure validateGrenadeInventory fails
        for (let i = targetGrenades.length; i <= grenadeTotalLimit; i++) {
          targetGrenades.push(target.item);
        }
      }
    }
  }

  const targetGrenadesValid = validateGrenadeInventory(targetGrenades, rules);
  if (!inventoryGrenadesValid || !targetGrenadesValid || rejectedItems.length > 0) {
    return {
      purchases: [],
      totalCost: 0,
      targetCost: 0,
      isComplete: false,
      rejectedItems: [...new Set(rejectedItems)],
    };
  }

  const purchases = new Map<ItemId, number>();
  let targetCost = 0;
  const add = (item: ItemId, qty = 1) => purchases.set(item, (purchases.get(item) ?? 0) + qty);

  const hasArmor = inventory.armor > 0; // local derived value, not stored

  const ownedGrenades = new Map<ItemId, number>();
  for (const g of inventory.grenades) ownedGrenades.set(g, (ownedGrenades.get(g) ?? 0) + 1);

  const consume = (item: ItemId) => {
    if (isRifle(item, rules)) {
      if (!retainedPrimarySatisfies(item, inventory.primary, rules)) add(item);
      targetCost += price(rules, item);
    } else if (isSmg(item, rules)) {
      if (!retainedPrimarySatisfies(item, inventory.primary, rules)) add(item);
      targetCost += price(rules, item);
    } else if (item === 'awp') {
      if (inventory.primary !== 'awp') add('awp');
      targetCost += price(rules, 'awp');
    } else if (isSniper(item, rules)) {
      const hasSniper =
        inventory.primary !== null &&
        inventory.primary !== undefined &&
        isSniper(inventory.primary, rules);
      if (!hasSniper) add(item);
      targetCost += price(rules, item);
    } else if (isPaidPistol(item)) {
      if (!isPaidPistol(inventory.secondary ?? 'zeus')) add(item);
      targetCost += price(rules, item);
    } else if (item === 'kevlar') {
      // "具有护甲" — not a forced 100-armor refill; any armor satisfies it
      if (!hasArmor) add('kevlar');
      targetCost += price(rules, 'kevlar');
    } else if (item === 'kevlar_helmet') {
      if (!(inventory.armor > 0 && inventory.hasHelmet)) add('kevlar_helmet');
      targetCost += price(rules, 'kevlar_helmet');
    } else if (item === 'defuse_kit') {
      if (!inventory.hasDefuseKit) add(item);
      targetCost += price(rules, item);
    } else if (isGrenade(item)) {
      const owned = ownedGrenades.get(item) ?? 0;
      if (owned > 0) {
        ownedGrenades.set(item, owned - 1);
      } else if (isFireGrenade(item)) {
        // CS2 shares a single fire-grenade slot between molotov and incendiary;
        // an already-carried cross-side fire grenade satisfies the fire slot.
        const altFire: ItemId = item === 'molotov' ? 'incendiary' : 'molotov';
        const altOwned = ownedGrenades.get(altFire) ?? 0;
        if (altOwned > 0) ownedGrenades.set(altFire, altOwned - 1);
        else add(item);
      } else {
        add(item);
      }
      targetCost += price(rules, item);
    }
    // unknown target item -> no guessing, buy nothing, count nothing
  };

  for (const t of targetItems) {
    for (let i = 0; i < t.quantity; i++) consume(t.item);
  }

  // Enforce side buy legality only on actual net new purchases, not already-owned gear.
  for (const [item] of purchases) {
    if (!isItemLegalForSide(item, side, rules)) rejectedItems.push(item);
  }
  if (rejectedItems.length > 0) {
    return {
      purchases: [],
      totalCost: 0,
      targetCost: 0,
      isComplete: false,
      rejectedItems: [...new Set(rejectedItems)],
    };
  }

  let totalCost = 0;
  for (const [item, qty] of purchases) {
    totalCost += armorIncrementalUnit(rules, inventory, item) * qty;
  }

  const resulting = resultingLoadout(
    inventory,
    [...purchases.entries()].map(([item, quantity]) => ({ item, quantity })),
    rules,
  );
  if (!validateGrenadeInventory(resulting.grenades, rules)) {
    return {
      purchases: [],
      totalCost: 0,
      targetCost: 0,
      isComplete: false,
      rejectedItems: [],
    };
  }
  return {
    purchases: [...purchases.entries()].map(([item, quantity]) => ({
      item,
      quantity,
    })),
    totalCost,
    targetCost,
    isComplete: true,
    rejectedItems: [],
  };
}
