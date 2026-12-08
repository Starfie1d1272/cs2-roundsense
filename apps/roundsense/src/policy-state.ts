import {
  inferOpponentEconomy,
  type Fact,
  type OpponentEconomyClass,
  type InventoryState,
  type PolicyV3State,
  type RoundContext,
  type RoundHistoryFact,
  type UserPreference,
} from '@roundsense/economy-advisor';
import type { GsiCoverage, GsiPlayerPayload } from '@cs2-toolkit/gsi';
import type { Side } from '@roundsense/shared-types';
import { inventoryFrom } from './inventory.js';

const DEFAULT_PREFERENCE: UserPreference = { source: 'DEFAULT', awpPriority: 'NEUTRAL' };
const R1_SCORE_FALLBACK_SOURCE = 'map.team_*.score fallback for R1';

function observed<T>(value: T | undefined, source: string, seq: number): Fact<T> {
  return value === undefined
    ? { status: 'UNKNOWN', source, asOfSeq: seq, reason: 'missing from normal-player GSI' }
    : { status: 'OBSERVED', value, source, asOfSeq: seq };
}

function tracked<T>(value: T, source: string, seq: number): Fact<T> {
  return { status: 'TRACKED', value, source, asOfSeq: seq };
}

function unknown<T>(source: string, seq: number, reason: string): Fact<T> {
  return { status: 'UNKNOWN', source, asOfSeq: seq, reason };
}

function side(value: string | undefined, seq: number): Fact<Side> {
  return value === 'CT' || value === 'T'
    ? observed<Side>(value, 'player.team', seq)
    : unknown('player.team', seq, 'missing or non-player team');
}

function winner(
  value: string | null | undefined,
  seq: number,
  source = 'round.win_team',
): Fact<Side> {
  return value === 'CT' || value === 'T'
    ? observed<Side>(value, source, seq)
    : unknown(source, seq, 'terminal winner missing');
}

function roundWinsWinner(value: string | undefined, seq: number): Fact<Side> {
  const team = /^(CT|T)_win_(?:elimination|bomb|defuse|time)$/i.exec(value?.trim() ?? '')?.[1];
  return winner(team?.toUpperCase(), seq, 'map.round_wins');
}

function roundContext(round: number | undefined, seq: number): Fact<RoundContext> {
  if (round === undefined) return unknown('map.round', seq, 'round identity unavailable');
  if (round > 24) return observed('OVERTIME', 'map.round', seq);
  const inHalf = round > 12 ? round - 12 : round;
  return observed(
    inHalf === 1 ? 'PISTOL' : inHalf === 2 ? 'POST_PISTOL' : 'NORMAL',
    'map.round',
    seq,
  );
}

/**
 * Normalize CS2 GSI `map.round` (0-based count of completed rounds) to a
 * 1-based match round number:
 * - During `freezetime` / `live`: active match round is `rawRound + 1` (0 -> R1 pistol, 11 -> R12, 12 -> R13 pistol, 24 -> R25 OT1).
 * - During `over`: CS2 increments `map.round` to the completed count, which equals the 1-based round that just ended.
 */
function normalizeGsiMatchRound(
  rawRound: number | undefined,
  phase: string | undefined,
): number | undefined {
  if (rawRound === undefined) return undefined;
  return phase === 'over' ? rawRound : rawRound + 1;
}

/** Session owner for payload sequence, lifecycle, and fact integrity. */
export class PolicyStateTracker {
  private lastSeq: number | null = null;
  private mapName: string | undefined;
  private playerSteamId: string | undefined;
  /** Raw 0-based GSI map.round tracked for lifecycle / terminal transition detection. */
  private rawRound: number | undefined;
  private integrity: PolicyV3State['history']['integrity'] = 'COLD_START';
  private previousRounds: RoundHistoryFact[] = [];
  private roundBaseline = false;
  private sawPlanted = false;
  private terminalRecordedFor: number | undefined;
  private lastCompleteInventory: Fact<InventoryState> | undefined;

  private recordPreviousRound(record: RoundHistoryFact): void {
    const existingIndex = this.previousRounds.findIndex(
      (previous) => previous.roundNumber === record.roundNumber,
    );
    if (existingIndex === -1) {
      this.previousRounds = [...this.previousRounds.slice(-5), record];
      return;
    }

    const existing = this.previousRounds[existingIndex]!;
    const existingWinnerIsAuthoritative =
      existing.winner.status !== 'UNKNOWN' && existing.winner.source !== R1_SCORE_FALLBACK_SOURCE;
    this.previousRounds = this.previousRounds.map((previous, index) =>
      index === existingIndex
        ? {
            ...record,
            winner:
              existing.winner.status !== 'UNKNOWN' &&
              (record.winner.status === 'UNKNOWN' ||
                (record.winner.source === R1_SCORE_FALLBACK_SOURCE &&
                  existingWinnerIsAuthoritative))
                ? existing.winner
                : record.winner,
            planted:
              record.planted.status === 'UNKNOWN' && existing.planted.status !== 'UNKNOWN'
                ? existing.planted
                : record.planted,
          }
        : previous,
    );
  }

  observe(
    payload: GsiPlayerPayload,
    seq: number,
    preference: UserPreference = DEFAULT_PREFERENCE,
    coverage?: Pick<GsiCoverage, 'player'>,
  ): PolicyV3State {
    const map = payload.map;
    const round = payload.round;
    const rawCurrent = map?.round;
    const currentPlayerId = payload.player?.steamid;
    const identityChanged =
      currentPlayerId !== undefined &&
      this.playerSteamId !== undefined &&
      currentPlayerId !== this.playerSteamId;
    const roundChanged =
      rawCurrent !== undefined && this.rawRound !== undefined && rawCurrent !== this.rawRound;
    const mapChanged = this.mapName !== undefined && map?.name !== this.mapName;
    const sequenceGap = this.lastSeq !== null && seq !== this.lastSeq + 1;
    const restart =
      rawCurrent !== undefined && this.rawRound !== undefined && rawCurrent < this.rawRound;
    if (mapChanged || restart || sequenceGap || identityChanged || roundChanged) {
      this.lastCompleteInventory = undefined;
    }
    if (mapChanged || restart || sequenceGap) {
      this.roundBaseline = false;
      this.sawPlanted = false;
      this.terminalRecordedFor = undefined;
      if (mapChanged || restart) {
        this.previousRounds = [];
        this.integrity = 'COLD_START';
      } else {
        this.integrity = 'PARTIAL';
      }
    }

    // Terminal `over` increments raw map.round (completed rounds). Record the
    // 1-based match round (`this.rawRound + 1`) whose freezetime baseline was seen.
    if (
      round?.phase === 'over' &&
      this.rawRound !== undefined &&
      rawCurrent !== undefined &&
      rawCurrent === this.rawRound + 1 &&
      this.roundBaseline &&
      this.terminalRecordedFor !== this.rawRound &&
      !sequenceGap
    ) {
      const terminalWinner = winner(round.win_team, seq);
      const planted = tracked(this.sawPlanted, 'continuous normal-player GSI round.bomb', seq);
      this.recordPreviousRound({ roundNumber: this.rawRound + 1, winner: terminalWinner, planted });
      this.terminalRecordedFor = this.rawRound;
      if (terminalWinner.status !== 'UNKNOWN' && this.integrity === 'COLD_START') {
        this.integrity = 'COMPLETE';
      }
    }

    if (rawCurrent !== undefined && round?.phase !== 'over') {
      if (this.rawRound !== rawCurrent) {
        this.roundBaseline = false;
        this.sawPlanted = false;
        this.terminalRecordedFor = undefined;
      }
      this.rawRound = rawCurrent;
      if (round?.phase === 'freezetime') this.roundBaseline = true;
      if (round?.bomb === 'planted') this.sawPlanted = true;
    }

    const currentRound = normalizeGsiMatchRound(rawCurrent, round?.phase);
    const pistolRoundNumber = currentRound === 2 ? 1 : currentRound === 14 ? 13 : undefined;
    if (pistolRoundNumber !== undefined && round?.phase !== 'over') {
      let pistolWinner = roundWinsWinner(map?.round_wins?.[String(pistolRoundNumber)], seq);
      if (pistolWinner.status === 'UNKNOWN' && pistolRoundNumber === 1) {
        const ctScore = map?.team_ct?.score;
        const tScore = map?.team_t?.score;
        const fallbackSide =
          ctScore === 1 && tScore === 0 ? 'CT' : ctScore === 0 && tScore === 1 ? 'T' : undefined;
        if (fallbackSide) {
          pistolWinner = observed<Side>(fallbackSide, R1_SCORE_FALLBACK_SOURCE, seq);
        }
      }
      if (pistolWinner.status !== 'UNKNOWN') {
        this.recordPreviousRound({
          roundNumber: pistolRoundNumber,
          winner: pistolWinner,
          planted: unknown('pistol round plant', seq, 'not available in map.round_wins or score'),
        });
      }
    }

    const playerSide = side(payload.player?.team, seq);
    const score =
      map?.team_ct?.score !== undefined && map.team_t?.score !== undefined
        ? observed({ ct: map.team_ct.score, t: map.team_t.score }, 'map.team_*.score', seq)
        : unknown<{ ct: number; t: number }>('map.team_*.score', seq, 'one or both scores missing');
    const ctLoss = observed(
      map?.team_ct?.consecutive_round_losses,
      'map.team_ct.consecutive_round_losses',
      seq,
    );
    const tLoss = observed(
      map?.team_t?.consecutive_round_losses,
      'map.team_t.consecutive_round_losses',
      seq,
    );
    const ownLoss =
      playerSide.value === 'CT'
        ? ctLoss
        : playerSide.value === 'T'
          ? tLoss
          : unknown<number>('own loss index', seq, 'player side unknown');
    const opponentSide: Fact<Side> =
      playerSide.value === 'CT'
        ? observed('T', 'opponent side inferred from player.team', seq)
        : playerSide.value === 'T'
          ? observed('CT', 'opponent side inferred from player.team', seq)
          : unknown('opponent side', seq, 'player side unknown');
    const opponentLoss =
      playerSide.value === 'CT'
        ? tLoss
        : playerSide.value === 'T'
          ? ctLoss
          : unknown<number>('opponent loss index', seq, 'player side unknown');
    const context = roundContext(currentRound, seq);

    const directInventory = inventoryFrom(payload, coverage);
    const inventory =
      directInventory !== undefined
        ? (() => {
            const fact = observed(directInventory, 'player.state + player.weapons', seq);
            this.lastCompleteInventory = fact;
            return fact;
          })()
        : this.lastCompleteInventory !== undefined && !sequenceGap && !mapChanged && !restart
          ? tracked(
              this.lastCompleteInventory.value!,
              'last complete normal-player inventory observation',
              this.lastCompleteInventory.asOfSeq,
            )
          : unknown<NonNullable<ReturnType<typeof inventoryFrom>>>(
              'player.state + player.weapons',
              seq,
              'partial inventory payload without a safe tracked observation',
            );

    const opponent = inferOpponentEconomy({
      asOfSeq: seq,
      opponentSide,
      roundNumber: observed(currentRound, 'map.round', seq),
      score,
      opponentLossIndex: opponentLoss,
    });

    this.lastSeq = seq;
    this.mapName = map?.name;
    if (currentPlayerId !== undefined) this.playerSteamId = currentPlayerId;
    return {
      round: {
        number: observed(currentRound, 'map.round', seq),
        phase: observed(round?.phase, 'round.phase', seq),
        side: playerSide,
        score,
        context,
      },
      player: {
        money: observed(payload.player?.state?.money, 'player.state.money', seq),
        lossIndex: ownLoss,
        inventory,
      },
      teamLoss: { ct: ctLoss, t: tLoss },
      history: { integrity: this.integrity, previousRounds: this.previousRounds },
      opponent,
      preference,
    };
  }
}

export type { OpponentEconomyClass };
