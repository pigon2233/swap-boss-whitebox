// src/debug/frame-control.ts｜除錯播放控制：暫停、單幀前進、整數分頻慢動作（GDD 第 9.2、9.4 節）。
// 硬規則：
// - 只控制「每個畫面要執行幾個固定 60Hz 步數」（完全委派給 src/sim/loop.ts 的整數累加器與單步佇列）。
// - 絕不改變固定步長（1/60 秒）；慢動作一律使用整數分母 speedDivisor（1 | 2 | 4 | 10），零浮點誤差。
// - 不接觸模擬狀態（SimState），不影響確定性模擬。

import { assertSafeInteger } from '../sim/fixed';
import {
  advanceLoopMicroseconds,
  advanceLoopMilliseconds,
  createLoopState,
  DEFAULT_MAX_STEPS_PER_FRAME,
  pauseLoop,
  requestSingleStep,
  resumeLoop,
  setLoopSlowDivisor,
  type LoopState,
} from '../sim/loop';

/** 支援的整數慢動作分母清單：1 = 1x、2 = 0.5x、4 = 0.25x、10 = 0.1x（全整數，避免浮點誤差）。 */
export const SPEED_DIVISORS = [1, 2, 4, 10] as const;

/** 合法的慢動作分母型別。 */
export type SpeedDivisor = (typeof SPEED_DIVISORS)[number];

/** 各整數分母對應的顯示標籤。 */
export const SPEED_LABELS: Readonly<Record<SpeedDivisor, string>> = {
  1: '1x',
  2: '0.5x',
  4: '0.25x',
  10: '0.1x',
};

/** 播放控制不可變狀態（封裝固定 60Hz 累加器 LoopState）。 */
export interface FrameControlState {
  readonly loop: LoopState;
  readonly paused: boolean;
  readonly speedDivisor: SpeedDivisor;
  readonly pendingSingleSteps: number;
}

/** 單次畫面推進結果（僅回報本畫面應執行的固定 60Hz 步數，絕不改變單步步長）。 */
export interface FrameControlAdvanceResult {
  readonly control: FrameControlState;
  readonly stepsToRun: number;
  readonly clamped: boolean;
}

/** 檢查數值是否為支援的整數慢動作分母。 */
export function isSpeedDivisor(value: number): value is SpeedDivisor {
  for (let i = 0; i < SPEED_DIVISORS.length; i++) {
    if (SPEED_DIVISORS[i] === value) {
      return true;
    }
  }
  return false;
}

/** 驗證並回傳合法的慢動作分母。 */
function assertSpeedDivisor(divisor: number): SpeedDivisor {
  const safe = assertSafeInteger(divisor, 'speedDivisor');
  if (!isSpeedDivisor(safe)) {
    throw new Error(
      `speedDivisor 必須為 ${SPEED_DIVISORS.join(' / ')} 之一，實際值：${safe}`,
    );
  }
  return safe;
}

/** 由 LoopState 同步推導 FrameControlState 唯讀快照。 */
function syncControlFromLoop(loop: LoopState, speedDivisor: SpeedDivisor): FrameControlState {
  return {
    loop,
    paused: loop.mode === 'paused',
    speedDivisor,
    pendingSingleSteps: loop.pendingSingleSteps,
  };
}

/** 建立預設播放控制狀態（未暫停、1x 正常速度、固定 60Hz 累加器）。 */
export function createFrameControlState(
  fps: number,
  maxStepsPerFrame: number = DEFAULT_MAX_STEPS_PER_FRAME,
): FrameControlState {
  const loop = createLoopState(fps, maxStepsPerFrame);
  return syncControlFromLoop(loop, 1);
}

/** 暫停模擬推進（清空剩餘時間累加器，避免恢復時瞬間補跑多步）。 */
export function pauseFrameControl(control: FrameControlState): FrameControlState {
  const nextLoop = pauseLoop(control.loop);
  return syncControlFromLoop(nextLoop, control.speedDivisor);
}

/** 恢復模擬推進（保留目前慢動作分頻設定，清除殘餘單步請求）。 */
export function resumeFrameControl(control: FrameControlState): FrameControlState {
  const nextLoop = resumeLoop(control.loop);
  return syncControlFromLoop(nextLoop, control.speedDivisor);
}

/** 切換暫停／繼續狀態。 */
export function togglePauseFrameControl(control: FrameControlState): FrameControlState {
  return control.paused ? resumeFrameControl(control) : pauseFrameControl(control);
}

/**
 * 請求單幀前進（預設 +1 步，方便逐幀觀察 4F 換位 F1–2 / F3–4 受擊框切換）：
 * - 若目前正在執行中，先自動切換為暫停再排入 1 步，避免單步請求被忽略；
 * - 若已暫停，直接排入 count 步（單畫面釋出步數仍受 maxStepsPerFrame 限制）。
 */
export function requestFrameStepOnce(
  control: FrameControlState,
  count = 1,
): FrameControlState {
  const safeCount = assertSafeInteger(count, 'stepOnce.count');
  if (safeCount < 1) {
    throw new Error(`單幀前進步數必須為正整數，實際值：${safeCount}`);
  }
  const baseLoop = control.paused ? control.loop : pauseLoop(control.loop);
  const nextLoop = requestSingleStep(baseLoop, safeCount);
  return syncControlFromLoop(nextLoop, control.speedDivisor);
}

/**
 * 設定慢動作整數分頻（1 | 2 | 4 | 10，對應 1x / 0.5x / 0.25x / 0.1x）：
 * - 只調整累加器釋出每一步所需的時間門檻，絕不改變 1/60s 模擬步長；
 * - 若目前處於暫停狀態，僅更新分頻並維持暫停。
 */
export function setFrameSpeedDivisor(
  control: FrameControlState,
  divisor: SpeedDivisor,
): FrameControlState {
  const safeDivisor = assertSpeedDivisor(divisor);
  const nextLoop = setLoopSlowDivisor(control.loop, safeDivisor);
  return syncControlFromLoop(nextLoop, safeDivisor);
}

/** 依序循環切換慢動作倍率（1x → 0.5x → 0.25x → 0.1x → 1x）。 */
export function cycleFrameSpeedDivisor(control: FrameControlState): FrameControlState {
  const currentIndex = SPEED_DIVISORS.indexOf(control.speedDivisor);
  const nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % SPEED_DIVISORS.length;
  return setFrameSpeedDivisor(control, SPEED_DIVISORS[nextIndex]);
}

/** 以整數微秒推進播放控制器，回傳本畫面應執行的固定 60Hz 模擬步數。 */
export function advanceFrameControlMicroseconds(
  control: FrameControlState,
  deltaUs: number,
): FrameControlAdvanceResult {
  const result = advanceLoopMicroseconds(control.loop, deltaUs);
  return {
    control: syncControlFromLoop(result.loop, control.speedDivisor),
    stepsToRun: result.stepsToRun,
    clamped: result.clamped,
  };
}

/** 以整數毫秒推進播放控制器，回傳本畫面應執行的固定 60Hz 模擬步數。 */
export function advanceFrameControlMilliseconds(
  control: FrameControlState,
  deltaMs: number,
): FrameControlAdvanceResult {
  const result = advanceLoopMilliseconds(control.loop, deltaMs);
  return {
    control: syncControlFromLoop(result.loop, control.speedDivisor),
    stepsToRun: result.stepsToRun,
    clamped: result.clamped,
  };
}

/** 取得目前倍率顯示字串（例如 '1x'、'0.5x'、'0.25x'、'0.1x'）。 */
export function formatSpeedLabel(divisor: SpeedDivisor): string {
  return SPEED_LABELS[divisor];
}

/** 取得目前播放狀態繁體中文摘要（供除錯疊層與收合狀態列顯示）。 */
export function formatPlaybackStatusText(control: FrameControlState): string {
  const speedLabel = formatSpeedLabel(control.speedDivisor);
  if (control.paused) {
    return control.pendingSingleSteps > 0
      ? `暫停（待步進 +${control.pendingSingleSteps}F｜${speedLabel}）`
      : `暫停（${speedLabel}）`;
  }
  return control.speedDivisor === 1 ? '執行中（1x）' : `慢動作（${speedLabel}）`;
}
