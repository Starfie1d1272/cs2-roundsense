import type { ItemId } from '@roundsense/shared-types';
import { type EconomyRules, grenadeCarryCap, maxGrenadeCarry, price } from '../rules.js';
import type { InventoryState } from '../types.js';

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
 * Incremental unit cost of one purchased item given the current inventory.
 * kevlar_helmet upgrade from FULL armor (armor === 100, no helmet) costs
 * price(helmet) - price(vest) = $350 (Windows build 14174: armor=100,
 * helmet=false -> vesthelm -> money delta -350). Damaged/no armor pays the
 * full $1000 — the observed $350 case must NOT be extended to any armor.
 */
export function armorIncrementalUnit(
  rules: EconomyRules,
  inventory: InventoryState,
  item: ItemId,
): number {
  if (item === 'kevlar_helmet' && inventory.armor === 100 && !inventory.hasHelmet) {
    return price(rules, 'kevlar_helmet') - price(rules, 'kevlar');
  }
  return price(rules, item);
}
