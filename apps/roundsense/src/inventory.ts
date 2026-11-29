import { weaponIdToItem, type InventoryState } from '@roundsense/economy-advisor';
import type { GsiCoverage, GsiPlayerPayload } from '@cs2-toolkit/gsi';
import type { ItemId } from '@roundsense/shared-types';

const GSI_NAME_ALIASES: Record<string, ItemId> = { weapon_m4a4: 'm4a4' };
const PRIMARY_TYPE_HINTS = ['Rifle', 'Submachine Gun', 'Shotgun', 'Machine Gun', 'SniperRifle'];

/**
 * Decode only a complete normal-player inventory observation. GSI payloads
 * are partial. Callers retain a prior complete observation explicitly or
 * expose UNKNOWN. On complete inventory snapshots, CS2 omits `defusekit`
 * when the player has no kit and sends `true` after the kit is acquired.
 */
export function inventoryFrom(
  payload: GsiPlayerPayload,
  coverage?: Pick<GsiCoverage, 'player'>,
): InventoryState | undefined {
  if (coverage?.player === 'degraded') return undefined;
  const state = payload.player?.state;
  const weapons = payload.player?.weapons;
  if (
    state === undefined ||
    weapons === undefined ||
    state.armor === undefined ||
    state.helmet === undefined
  )
    return undefined;
  let primary: ItemId | null = null;
  let secondary: ItemId | undefined;
  const grenades: ItemId[] = [];
  for (const weapon of Object.values(weapons)) {
    const name = weapon?.name;
    if (!name) continue;
    const item = GSI_NAME_ALIASES[name] ?? weaponIdToItem(name);
    if (!item) continue;
    if (['smoke', 'flash', 'he', 'molotov', 'incendiary', 'decoy'].includes(item)) {
      const quantity =
        weapon?.ammo_reserve !== undefined && weapon.ammo_reserve >= 0 ? weapon.ammo_reserve : 1;
      for (let index = 0; index < quantity; index++) grenades.push(item);
      continue;
    }
    if (item === 'kevlar' || item === 'kevlar_helmet') continue;
    const type = weapon?.type ?? '';
    if (PRIMARY_TYPE_HINTS.some((hint) => type.includes(hint))) primary = item;
    else if (type.includes('Pistol')) secondary = item;
  }
  return {
    primary,
    secondary,
    armor: state.armor,
    hasHelmet: state.helmet,
    hasDefuseKit: state.defusekit ?? false,
    grenades,
  };
}
