// src/render/input-keyboard.ts｜渲染層鍵盤輸入：按鍵事件轉輸入位元遮罩，並提供跨幀輸入鎖存（GDD 第 10.6 節）。
// 渲染層職責：監聽 keydown/keyup 事件，維護「當前按住遮罩」與「曾按下鎖存」；模擬層只讀取遮罩，不接觸 DOM。
// 輸入鎖存設計：
//   heldMask    —— 目前仍按住的按鍵位元（keydown 加入、keyup 移除）
//   latchedMask —— 自上次消費後曾按下過的位元（keydown 加入、keyup 不移除，只由 consumeStepInput 消費後歸零）
//   模擬層每步讀取 mask = heldMask | latchedMask，確保「兩步之間按下又放開」的按鍵不遺失。

import { INPUT_BITS, type InputMask } from '../sim/input';

/** 按鍵代碼對應的輸入位元（GDD v0.12 第 10.6 節按鍵表）。 */
const KEY_TO_BIT: Readonly<Record<string, number>> = {
  KeyA: INPUT_BITS.LEFT,
  KeyD: INPUT_BITS.RIGHT,
  ArrowLeft: INPUT_BITS.LEFT,
  ArrowRight: INPUT_BITS.RIGHT,
  KeyW: INPUT_BITS.UP,
  ArrowUp: INPUT_BITS.UP,
  KeyS: INPUT_BITS.DOWN,
  ArrowDown: INPUT_BITS.DOWN,
  Space: INPUT_BITS.JUMP,
  KeyK: INPUT_BITS.JUMP,
  ShiftLeft: INPUT_BITS.DASH,
  ShiftRight: INPUT_BITS.DASH,
  KeyL: INPUT_BITS.DASH,
  KeyJ: INPUT_BITS.ATTACK,
  KeyU: INPUT_BITS.PLACE_MARKER,
  KeyI: INPUT_BITS.SWAP_1,
  Digit1: INPUT_BITS.SWAP_1,
  KeyO: INPUT_BITS.SWAP_2,
  Digit2: INPUT_BITS.SWAP_2,
  KeyR: INPUT_BITS.RESET,
};

/** 將單一 KeyboardEvent 的 code 轉為輸入位元（無對應則回傳 0）。 */
export function keyEventToInputMask(event: KeyboardEvent): InputMask {
  const bit = KEY_TO_BIT[event.code];
  return bit !== undefined ? bit : 0;
}

/** 鍵盤輸入鎖存器狀態（純資料，不依賴 DOM）。 */
export interface KeyboardLatchState {
  /** 目前仍按住的按鍵位元遮罩（keydown 加入、keyup 移除）。 */
  readonly heldMask: InputMask;
  /** 自上次消費後曾按下過的位元遮罩（keydown 加入、keyup 不移除；由 consumeStepInput 消費後歸零）。 */
  readonly latchedMask: InputMask;
  /** 本幀是否曾收到過任何按鍵事件（供除錯顯示，模擬層不使用）。 */
  readonly anyKeyEventThisFrame: boolean;
}

/** 建立初始鍵盤鎖存器（無按鍵按住、無鎖存）。 */
export function createKeyboardLatch(): KeyboardLatchState {
  return {
    heldMask: 0,
    latchedMask: 0,
    anyKeyEventThisFrame: false,
  };
}

/**
 * 處理 keydown 事件：將對應位元加入 heldMask 與 latchedMask（OR 冪等，重複 keydown 不改變）。
 * 回傳新鎖存器狀態（不可變）。
 */
export function handleKeyDown(latch: KeyboardLatchState, event: KeyboardEvent): KeyboardLatchState {
  const bit = keyEventToInputMask(event);
  if (bit === 0) {
    // 無對應位元的按鍵：只標記 anyKeyEventThisFrame，不改變遮罩
    return {
      ...latch,
      anyKeyEventThisFrame: true,
    };
  }
  return {
    heldMask: latch.heldMask | bit,
    latchedMask: latch.latchedMask | bit,
    anyKeyEventThisFrame: true,
  };
}

/**
 * 處理 keyup 事件：只從 heldMask 移除對應位元，絕不清除 latchedMask。
 * 這樣即使按鍵在兩次模擬步之間按下又放開，latchedMask 仍保留該位元，
 * 下一次 consumeStepInput 消費時才歸零（GDD 10.6「按鍵不遺失」）。
 * 回傳新鎖存器狀態（不可變）。
 */
export function handleKeyUp(latch: KeyboardLatchState, event: KeyboardEvent): KeyboardLatchState {
  const bit = keyEventToInputMask(event);
  if (bit === 0) {
    return latch; // 無對應位元的按鍵：不影響遮罩
  }
  return {
    heldMask: latch.heldMask & ~bit,
    latchedMask: latch.latchedMask,
    anyKeyEventThisFrame: true,
  };
}

/**
 * 每幀結束後清除 anyKeyEventThisFrame（模擬層每幀呼叫一次，供除錯顯示）。
 * 不觸碰 heldMask 與 latchedMask。
 */
export function clearLatchFrameFlag(latch: KeyboardLatchState): KeyboardLatchState {
  return {
    ...latch,
    anyKeyEventThisFrame: false,
  };
}

/** 從鎖存器取得當前 heldMask（目前仍按住的位元；供除錯顯示與測試）。 */
export function getLatchMask(latch: KeyboardLatchState): InputMask {
  return latch.heldMask;
}

/**
 * 單次模擬步消費輸入（渲染層與模擬層之間的唯一接口）：
 * - 取出的遮罩 mask = latch.heldMask | latch.latchedMask（含曾按下但已放開的鎖存位元）；
 * - 回傳的新鎖存器將 latchedMask 歸零（heldMask 保留），確保同畫面補跑第 2 步時
 *   只拿到 heldMask，不會重複觸發已放開的點按。
 * 若 stepsToRun === 0（尚未累積滿一幀），呼叫端絕不可呼叫本函式，latchedMask 必須保留到下一次真正執行 step 時才消費。
 */
export function consumeStepInput(latch: KeyboardLatchState): {
  mask: InputMask;
  latch: KeyboardLatchState;
} {
  return {
    mask: latch.heldMask | latch.latchedMask,
    latch: {
      ...latch,
      latchedMask: 0,
    },
  };
}
