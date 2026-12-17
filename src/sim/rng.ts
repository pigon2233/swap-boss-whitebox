// src/sim/rng.ts｜可重現種子隨機數產生器（MINSTD Lehmer LCG，純整數、狀態置於模擬狀態內）。
// 規格依據：GDD 第 9.2、10.7、10.9 節。

import { assertSafeInteger, modFloor, mulInt } from './fixed';

// MINSTD (Park-Miller 1993) 質數模數常數：
// 最大乘積 48271 * 2147483646 ≈ 1.036e14 < 2^53 - 1，全程安全整數且跨引擎一致。
const RNG_MODULUS = 2147483647; // 2^31 - 1
const RNG_MULTIPLIER = 48271;
const RNG_WARMUP_STEPS = 3;

/** 存於模擬狀態內的不可變 RNG 內部狀態。 */
export interface RngState {
  readonly seed: number;
  readonly state: number;
}

export interface RngNextResult {
  readonly rng: RngState;
  readonly value: number;
}

export interface WeightedPickResult {
  readonly rng: RngState;
  readonly index: number;
}

/** 單步純整數遞推：state' = (state * A) mod M，結果落於 [1, M - 1]。 */
function stepRawState(current: number): number {
  const safe = assertSafeInteger(current, 'rng.state');
  if (safe <= 0 || safe >= RNG_MODULUS) {
    throw new Error(`RNG 內部狀態超出合法範圍 [1, ${RNG_MODULUS - 1}]：${safe}`);
  }
  return modFloor(mulInt(safe, RNG_MULTIPLIER), RNG_MODULUS);
}

/**
 * 由整數種子建立初始 RNG 狀態。
 * 任何安全整數種子（含 0 與負數）皆確定性映射至 [1, M - 1]，並暖機分散相鄰種子。
 */
export function createRngState(seed: number): RngState {
  const safeSeed = assertSafeInteger(seed, 'seed');
  let raw = modFloor(safeSeed, RNG_MODULUS - 1) + 1;
  for (let i = 0; i < RNG_WARMUP_STEPS; i++) {
    raw = stepRawState(raw);
  }
  return {
    seed: safeSeed,
    state: raw,
  };
}

/**
 * 推進 RNG 一步，回傳新狀態與非負整數 value（範圍 [0, RNG_MODULUS - 2]）。
 * 純函式，不修改傳入的 rng。
 */
export function nextRng(rng: RngState): RngNextResult {
  const nextState = stepRawState(rng.state);
  return {
    rng: {
      seed: rng.seed,
      state: nextState,
    },
    value: nextState - 1,
  };
}

/**
 * 產生 [0, maxExclusive - 1] 的整數（使用整數取餘數）。
 */
export function nextRngInt(rng: RngState, maxExclusive: number): RngNextResult {
  const bound = assertSafeInteger(maxExclusive, 'maxExclusive');
  if (bound <= 0) {
    throw new Error(`maxExclusive 必須為正整數，實際值：${bound}`);
  }
  const stepped = nextRng(rng);
  return {
    rng: stepped.rng,
    value: modFloor(stepped.value, bound),
  };
}

/**
 * 依非負整數權重陣列進行加權抽取，全程以整數取餘數決定落點（GDD 第 10.7 節）。
 * 回傳新 RNG 狀態與抽中的索引。
 */
export function pickWeightedIndex(
  rng: RngState,
  weights: readonly number[],
): WeightedPickResult {
  if (weights.length === 0) {
    throw new Error('加權抽取的權重陣列不可為空');
  }
  let totalWeight = 0;
  for (let i = 0; i < weights.length; i++) {
    const w = assertSafeInteger(weights[i], `weights[${i}]`);
    if (w < 0) {
      throw new Error(`權重不可為負數：weights[${i}] = ${w}`);
    }
    totalWeight = assertSafeInteger(totalWeight + w, 'totalWeight');
  }
  if (totalWeight <= 0) {
    throw new Error('加權抽取的總權重必須大於 0');
  }

  const stepped = nextRng(rng);
  const roll = modFloor(stepped.value, totalWeight);

  let cumulative = 0;
  for (let i = 0; i < weights.length; i++) {
    cumulative += weights[i];
    if (roll < cumulative) {
      return {
        rng: stepped.rng,
        index: i,
      };
    }
  }

  // 理論上必在迴圈內回傳；此處作為防禦性保底。
  return {
    rng: stepped.rng,
    index: weights.length - 1,
  };
}
