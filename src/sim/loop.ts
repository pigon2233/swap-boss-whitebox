// src/sim/loop.ts｜固定步長 60Hz 整數累加器與每畫面步數控制（GDD 第 9.2、9.4、10.9 節）。
// 模擬層嚴禁浮點數與真實時鐘 API：所有時間皆以整數微秒／毫秒傳入，模擬步本身不接觸真實時間。

import { assertSafeInteger, divFloor, minInt, mulInt } from './fixed';

/** 每畫面最多補步上限（GDD 第 10.9 節硬規則）。 */
export const DEFAULT_MAX_STEPS_PER_FRAME = 5;

/** 1 步對應的內部刻度（微秒精度：1 µs = fps ticks，1 step = 1_000_000 ticks）。 */
export const TICKS_PER_STEP = 1_000_000;

/** 1 毫秒對應的微秒數。 */
export const MICROSECONDS_PER_MILLISECOND = 1000;

/** 迴圈執行模式：正常、暫停、慢動作（慢動作只改每畫面步數，不改單步步長）。 */
export type LoopMode = 'normal' | 'paused' | 'slow';

/** 固定步長累加器狀態（全整數、不可變）。 */
export interface LoopState {
  readonly fps: number;
  readonly maxStepsPerFrame: number;
  readonly accumulatorTicks: number;
  readonly mode: LoopMode;
  readonly slowDivisor: number;
  readonly pendingSingleSteps: number;
  readonly totalStepsExecuted: number;
}

/** 單次畫面推進結果。 */
export interface LoopAdvanceResult {
  readonly loop: LoopState;
  readonly stepsToRun: number;
  readonly clamped: boolean;
}

/** 建立固定步長累加器初始狀態。 */
export function createLoopState(
  fps: number,
  maxStepsPerFrame: number = DEFAULT_MAX_STEPS_PER_FRAME,
): LoopState {
  const safeFps = assertSafeInteger(fps, 'fps');
  const safeMaxSteps = assertSafeInteger(maxStepsPerFrame, 'maxStepsPerFrame');
  if (safeFps <= 0) {
    throw new Error(`fps 必須為正整數，實際值：${safeFps}`);
  }
  if (safeMaxSteps <= 0) {
    throw new Error(`maxStepsPerFrame 必須為正整數，實際值：${safeMaxSteps}`);
  }
  return {
    fps: safeFps,
    maxStepsPerFrame: safeMaxSteps,
    accumulatorTicks: 0,
    mode: 'normal',
    slowDivisor: 1,
    pendingSingleSteps: 0,
    totalStepsExecuted: 0,
  };
}

/** 暫停迴圈並清空累積時間，避免恢復時瞬間補跑多步。 */
export function pauseLoop(loop: LoopState): LoopState {
  return {
    ...loop,
    mode: 'paused',
    accumulatorTicks: 0,
  };
}

/** 恢復迴圈（若 slowDivisor > 1 則恢復慢動作，否則恢復正常速）。 */
export function resumeLoop(loop: LoopState): LoopState {
  return {
    ...loop,
    mode: loop.slowDivisor > 1 ? 'slow' : 'normal',
    pendingSingleSteps: 0,
  };
}

/**
 * 設定慢動作分頻（整數 >= 1）：
 * - divisor = 1：正常速度（每 1/fps 秒 1 步）
 * - divisor = 2：半速（每 2/fps 秒 1 步，步長仍固定為 1/fps 秒）
 * 若目前處於暫停狀態，僅更新分頻值，維持暫停。
 */
export function setLoopSlowDivisor(loop: LoopState, divisor: number): LoopState {
  const safeDivisor = assertSafeInteger(divisor, 'slowDivisor');
  if (safeDivisor < 1) {
    throw new Error(`slowDivisor 必須為大於等於 1 的整數，實際值：${safeDivisor}`);
  }
  const nextMode: LoopMode =
    loop.mode === 'paused' ? 'paused' : safeDivisor > 1 ? 'slow' : 'normal';
  return {
    ...loop,
    mode: nextMode,
    slowDivisor: safeDivisor,
    accumulatorTicks: 0,
  };
}

/**
 * 請求逐幀前進指定步數（主要用於暫停時逐幀除錯；每次核發仍受 maxStepsPerFrame 限制）。
 */
export function requestSingleStep(loop: LoopState, count = 1): LoopState {
  const safeCount = assertSafeInteger(count, 'count');
  if (safeCount < 1) {
    throw new Error(`逐幀步數必須為正整數，實際值：${safeCount}`);
  }
  return {
    ...loop,
    pendingSingleSteps: assertSafeInteger(loop.pendingSingleSteps + safeCount, 'pendingSingleSteps'),
  };
}

/**
 * 以整數微秒推進累加器，回傳本畫面應執行的固定模擬步數（stepsToRun）。
 * - 正常／慢動作模式：將 deltaUs * fps 加入 accumulatorTicks；每累積滿 TICKS_PER_STEP * divisor 釋出 1 步。
 * - 若單畫面需求超過 maxStepsPerFrame（預設 5），截斷為 maxStepsPerFrame 並清空超額累積以防死亡螺旋。
 * - 暫停模式：不消耗真實時間，只消化 pendingSingleSteps（同樣受 maxStepsPerFrame 上限限制）。
 */
export function advanceLoopMicroseconds(loop: LoopState, deltaUs: number): LoopAdvanceResult {
  const safeDeltaUs = assertSafeInteger(deltaUs, 'deltaUs');
  if (safeDeltaUs < 0) {
    throw new Error(`deltaUs 不可為負數，實際值：${safeDeltaUs}`);
  }

  if (loop.mode === 'paused') {
    const stepsToRun = minInt(loop.pendingSingleSteps, loop.maxStepsPerFrame);
    const clamped = loop.pendingSingleSteps > loop.maxStepsPerFrame;
    return {
      loop: {
        ...loop,
        accumulatorTicks: 0,
        pendingSingleSteps: loop.pendingSingleSteps - stepsToRun,
        totalStepsExecuted: assertSafeInteger(
          loop.totalStepsExecuted + stepsToRun,
          'totalStepsExecuted',
        ),
      },
      stepsToRun,
      clamped,
    };
  }

  const divisor = loop.mode === 'slow' ? loop.slowDivisor : 1;
  const ticksNeededPerStep = mulInt(TICKS_PER_STEP, divisor);
  const deltaTicks = mulInt(safeDeltaUs, loop.fps);
  const totalTicks = assertSafeInteger(loop.accumulatorTicks + deltaTicks, 'totalTicks');

  const rawSteps = divFloor(totalTicks, ticksNeededPerStep);
  let stepsToRun: number;
  let nextAccumulatorTicks: number;
  let clamped: boolean;

  if (rawSteps > loop.maxStepsPerFrame) {
    stepsToRun = loop.maxStepsPerFrame;
    nextAccumulatorTicks = 0;
    clamped = true;
  } else {
    stepsToRun = rawSteps;
    nextAccumulatorTicks = totalTicks - mulInt(stepsToRun, ticksNeededPerStep);
    clamped = false;
  }

  return {
    loop: {
      ...loop,
      accumulatorTicks: nextAccumulatorTicks,
      totalStepsExecuted: assertSafeInteger(
        loop.totalStepsExecuted + stepsToRun,
        'totalStepsExecuted',
      ),
    },
    stepsToRun,
    clamped,
  };
}

/**
 * 以整數毫秒推進累加器（轉換為整數微秒後委派給 advanceLoopMicroseconds）。
 */
export function advanceLoopMilliseconds(loop: LoopState, deltaMs: number): LoopAdvanceResult {
  const safeDeltaMs = assertSafeInteger(deltaMs, 'deltaMs');
  if (safeDeltaMs < 0) {
    throw new Error(`deltaMs 不可為負數，實際值：${safeDeltaMs}`);
  }
  return advanceLoopMicroseconds(loop, mulInt(safeDeltaMs, MICROSECONDS_PER_MILLISECOND));
}

/**
 * 依 stepsToRun 連續呼叫純模擬步函式，確保模擬步本身完全不接觸真實時間。
 */
export function runFixedSteps<TState>(
  initialState: TState,
  stepsToRun: number,
  stepFn: (state: TState) => TState,
): TState {
  const safeSteps = assertSafeInteger(stepsToRun, 'stepsToRun');
  if (safeSteps < 0) {
    throw new Error(`stepsToRun 不可為負數，實際值：${safeSteps}`);
  }
  let current = initialState;
  for (let i = 0; i < safeSteps; i++) {
    current = stepFn(current);
  }
  return current;
}
