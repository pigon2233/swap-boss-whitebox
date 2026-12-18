// src/sim/buffer.ts｜單格輸入緩衝（GDD v0.12 第 2.2、10.6 節）。
// 規則：
// - 僅對「換位 #1、換位 #2、衝刺、跳、平 A」五個動作生效；緩衝只存一個動作，新輸入覆蓋舊的。
// - 同幀同時按下時優先序：換位 #1（swap1）> 換位 #2（swap2）> 衝刺（dash）> 跳（jump）> 平 A（attack）。
// - 有效幀數從 config.input.bufferFrames 讀取（初值 6）：
//   按下當幀 TTL = bufferFrames；每幀先嘗試消耗，未消耗則在幀末 TTL - 1；TTL 歸零失效。

import { assertSafeInteger } from './fixed';
import { assertInputMask, INPUT_BITS, type InputBit, type InputMask } from './input';

/** 可寫入單格輸入緩衝的動作種類（GDD v0.12 第 2.2 節）。 */
export type BufferedAction = 'swap1' | 'swap2' | 'dash' | 'jump' | 'attack';

/** 同幀優先序：換位 #1 > 換位 #2 > 衝刺 > 跳 > 平 A（GDD v0.12 第 2.2 節）。 */
export const BUFFER_ACTION_PRIORITY: readonly BufferedAction[] = [
  'swap1',
  'swap2',
  'dash',
  'jump',
  'attack',
];

/** 緩衝動作整數代碼（保留給雜湊與序列化使用）。 */
export const BUFFERED_ACTION_IDS: Readonly<Record<BufferedAction, number>> = {
  swap1: 1,
  swap2: 2,
  dash: 3,
  jump: 4,
  attack: 5,
};

const BUFFER_ACTION_BITS: Readonly<Record<BufferedAction, InputBit>> = {
  swap1: INPUT_BITS.SWAP_1,
  swap2: INPUT_BITS.SWAP_2,
  dash: INPUT_BITS.DASH,
  jump: INPUT_BITS.JUMP,
  attack: INPUT_BITS.ATTACK,
};

/** 無緩衝紀錄時的幀號標記（整數結構常數）。 */
export const NO_BUFFERED_FRAME = -1;

/** 單格輸入緩衝不可變狀態（全部數值欄位皆為安全整數）。 */
export interface InputBufferState {
  readonly action: BufferedAction | null;
  readonly ttl: number;
  readonly pressedFrame: number;
}

/** 嘗試消耗輸入緩衝的回傳結果。 */
export interface ConsumeBufferResult {
  readonly buffer: InputBufferState;
  readonly consumed: BufferedAction | null;
}

/** 建立空的單格輸入緩衝。 */
export function createEmptyInputBuffer(): InputBufferState {
  return {
    action: null,
    ttl: 0,
    pressedFrame: NO_BUFFERED_FRAME,
  };
}

/** 驗證輸入緩衝狀態所有數值欄位與語意合法性。 */
export function assertInputBufferState(buffer: InputBufferState): InputBufferState {
  const ttl = assertSafeInteger(buffer.ttl, 'inputBuffer.ttl');
  const pressedFrame = assertSafeInteger(buffer.pressedFrame, 'inputBuffer.pressedFrame');
  if (ttl < 0) {
    throw new Error(`inputBuffer.ttl 不可為負數，實際值：${ttl}`);
  }
  if (buffer.action === null && ttl !== 0) {
    throw new Error(`空的輸入緩衝 ttl 必須為 0，實際值：${ttl}`);
  }
  if (buffer.action !== null && pressedFrame < 0) {
    throw new Error(`有效輸入緩衝的 pressedFrame 不可為負數，實際值：${pressedFrame}`);
  }
  return buffer;
}

/**
 * 依同幀優先序（換位 #1 > 換位 #2 > 衝刺 > 跳 > 平 A）從按下邊緣遮罩挑出單一可緩衝動作。
 * 若按下邊緣不包含任何可緩衝動作，回傳 null。
 */
export function pickBufferedAction(pressedMask: InputMask): BufferedAction | null {
  const pressed = assertInputMask(pressedMask, 'pressedMask');
  for (let i = 0; i < BUFFER_ACTION_PRIORITY.length; i++) {
    const action = BUFFER_ACTION_PRIORITY[i];
    if ((pressed & BUFFER_ACTION_BITS[action]) !== 0) {
      return action;
    }
  }
  return null;
}

/**
 * 階段 2「輸入緩衝」更新：
 * - 若本幀按下邊緣含可緩衝動作，依優先序挑出最高優先者並覆蓋原緩衝，設定 ttl = bufferFrames。
 * - 若本幀無新的可緩衝按下邊緣，保留原有緩衝內容（不在此階段扣減 ttl）。
 * 純函式，不修改傳入的 buffer。
 */
export function writeInputBuffer(
  buffer: InputBufferState,
  pressedMask: InputMask,
  currentFrame: number,
  bufferFrames: number,
): InputBufferState {
  assertInputBufferState(buffer);
  const frame = assertSafeInteger(currentFrame, 'currentFrame');
  const maxTtl = assertSafeInteger(bufferFrames, 'config.input.bufferFrames');
  if (frame < 0) {
    throw new Error(`currentFrame 不可為負數，實際值：${frame}`);
  }
  if (maxTtl < 0) {
    throw new Error(`config.input.bufferFrames 不可為負數，實際值：${maxTtl}`);
  }

  const picked = pickBufferedAction(pressedMask);
  if (picked !== null) {
    if (maxTtl === 0) {
      return createEmptyInputBuffer();
    }
    return {
      action: picked,
      ttl: maxTtl,
      pressedFrame: frame,
    };
  }

  if (buffer.action === null || buffer.ttl <= 0) {
    return createEmptyInputBuffer();
  }

  return {
    action: buffer.action,
    ttl: buffer.ttl,
    pressedFrame: buffer.pressedFrame,
  };
}

/** 檢查緩衝目前是否有效（選擇性指定欲檢查的動作）。 */
export function hasBufferedAction(
  buffer: InputBufferState,
  action?: BufferedAction,
): boolean {
  assertInputBufferState(buffer);
  if (buffer.action === null || buffer.ttl <= 0) {
    return false;
  }
  return action === undefined ? true : buffer.action === action;
}

/**
 * 嘗試消耗緩衝中的動作（選擇性限定特定動作）。
 * 若命中則回傳清空後的新緩衝與被消耗動作；未命中則回傳等價的新緩衝與 consumed = null。
 */
export function consumeInputBuffer(
  buffer: InputBufferState,
  action?: BufferedAction,
): ConsumeBufferResult {
  assertInputBufferState(buffer);
  if (buffer.action === null || buffer.ttl <= 0) {
    return {
      buffer: createEmptyInputBuffer(),
      consumed: null,
    };
  }
  if (action !== undefined && buffer.action !== action) {
    return {
      buffer: {
        action: buffer.action,
        ttl: buffer.ttl,
        pressedFrame: buffer.pressedFrame,
      },
      consumed: null,
    };
  }
  return {
    buffer: createEmptyInputBuffer(),
    consumed: buffer.action,
  };
}

/**
 * 階段 6「計時器」幀末遞減緩衝 TTL（GDD 第 10.6 節）：
 * 若本幀未消耗，TTL 減 1；減到 0 時失效並清空。
 * 純函式，不修改傳入的 buffer。
 */
export function tickInputBuffer(buffer: InputBufferState): InputBufferState {
  assertInputBufferState(buffer);
  if (buffer.action === null || buffer.ttl <= 0) {
    return createEmptyInputBuffer();
  }
  const nextTtl = buffer.ttl - 1;
  if (nextTtl <= 0) {
    return createEmptyInputBuffer();
  }
  return {
    action: buffer.action,
    ttl: nextTtl,
    pressedFrame: buffer.pressedFrame,
  };
}
