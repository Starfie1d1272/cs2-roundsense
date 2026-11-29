import type { Side } from '@roundsense/shared-types';
import type { EconomyRules } from './rules.js';
import { price } from './rules.js';

export {
  calculateRoundMoney,
  killRewardsTotal,
  type ProjectionInput,
  projectNextRoundMoney,
} from './mechanics/money.js';

/** Cost of a goal for the NEXT round (used by breaksGoal). Side-aware rifle price. */
export function goalTargetCost(
  rules: EconomyRules,
  goal: 'awp' | 'rifle_armor' | 'rifle_util',
  side: Side,
): number {
  const rifle = side === 'T' ? price(rules, 'ak47') : price(rules, 'm4a4');
  switch (goal) {
    case 'awp':
      return price(rules, 'awp') + price(rules, 'kevlar');
    case 'rifle_armor':
      return rifle + price(rules, 'kevlar_helmet');
    case 'rifle_util':
      return rifle + price(rules, 'kevlar') + price(rules, 'smoke') + price(rules, 'flash');
  }
}
