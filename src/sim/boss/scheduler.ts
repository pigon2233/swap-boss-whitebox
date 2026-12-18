// src/sim/boss/scheduler.ts｜木樁 Boss 招式排程器（帶權重整數取餘抽取、不可連出同招、掃擊後固定接收招硬直）。
// 規格依據：GDD 第 10.7 節。只使用狀態內種子 RNG（src/sim/rng.ts），零浮點數、100% 確定性。

import type { TunablesConfig } from '../config';
import { assertSafeInteger } from '../fixed';
import { pickWeightedIndex, type RngState } from '../rng';
import {
  getBossMoveSpec,
  SCHEDULABLE_BOSS_MOVES,
  type BossMoveId,
} from './moves';

/** 排程器選出下一招之純函式結果。 */
export interface BossSchedulePickResult {
  /** 本次排程選出的下一招 ID。 */
  readonly move: BossMoveId;
  /** 更新後的「上一招主招式紀錄」（ultimate_recovery 不覆寫此值）。 */
  readonly nextLastScheduledMove: BossMoveId | null;
  /** 推進後的 RNG 狀態（固定銜接招式不消耗 RNG）。 */
  readonly rng: RngState;
}

/**
 * 依據 config.boss.scheduleWeights 建構排除上一招後的有效整數權重表。
 * 若排除後總權重為 0（例如設定僅單一招有正權重），退回原始權重避免除以 0。
 */
export function buildFilteredScheduleWeights(
  lastScheduledMove: BossMoveId | null,
  config: TunablesConfig,
): readonly number[] {
  const rawWeights = config.boss.scheduleWeights;
  if (rawWeights.length !== SCHEDULABLE_BOSS_MOVES.length) {
    throw new Error(
      `config.boss.scheduleWeights 長度必須為 ${SCHEDULABLE_BOSS_MOVES.length}，實際值：${rawWeights.length}`,
    );
  }

  const baseWeights: number[] = [];
  const filteredWeights: number[] = [];
  let filteredTotal = 0;

  for (let i = 0; i < SCHEDULABLE_BOSS_MOVES.length; i++) {
    const w = assertSafeInteger(rawWeights[i], `config.boss.scheduleWeights[${i}]`);
    if (w < 0) {
      throw new Error(`config.boss.scheduleWeights[${i}] 不可為負數，實際值：${w}`);
    }
    baseWeights.push(w);
    const excluded = lastScheduledMove !== null && SCHEDULABLE_BOSS_MOVES[i] === lastScheduledMove;
    const eff = excluded ? 0 : w;
    filteredWeights.push(eff);
    filteredTotal = assertSafeInteger(filteredTotal + eff, 'filteredTotalWeight');
  }

  return filteredTotal > 0 ? filteredWeights : baseWeights;
}

/**
 * 決定 Boss 下一招（純函式，對應 GDD 第 10.7 節）：
 * 1. 若剛結束的招式有固定銜接招式（floor_sweep → ultimate_recovery）：直接進入該銜接招式、不消耗 RNG，
 *    且不覆寫 lastScheduledMove（因此 ultimate_recovery 結束後仍不會立刻再抽到 floor_sweep）。
 * 2. 否則從前 4 招（floor_sweep / triple_dash / marker_wipe_wave / landing_trap）依設定權重（初值 3:3:2:2）
 *    排除 lastScheduledMove 後以狀態內種子 RNG 整數取餘數抽取。
 */
export function selectNextBossMove(
  completedMove: BossMoveId | null,
  lastScheduledMove: BossMoveId | null,
  rng: RngState,
  config: TunablesConfig,
): BossSchedulePickResult {
  if (completedMove !== null) {
    const completedSpec = getBossMoveSpec(completedMove, config);
    if (completedSpec.followUpMove !== null) {
      const followUpSpec = getBossMoveSpec(completedSpec.followUpMove, config);
      return {
        move: followUpSpec.id,
        nextLastScheduledMove: followUpSpec.countsAsLastMove
          ? followUpSpec.id
          : lastScheduledMove,
        rng: { ...rng },
      };
    }
  }

  const weights = buildFilteredScheduleWeights(lastScheduledMove, config);
  const picked = pickWeightedIndex(rng, weights);
  const chosenMove = SCHEDULABLE_BOSS_MOVES[picked.index];
  const chosenSpec = getBossMoveSpec(chosenMove, config);

  return {
    move: chosenMove,
    nextLastScheduledMove: chosenSpec.countsAsLastMove ? chosenMove : lastScheduledMove,
    rng: picked.rng,
  };
}
