// tests/input-latch.test.ts｜T-07 驗收：鍵盤輸入鎖存（同一按鍵 press+release 不遺失）、按鍵映射與遮罩計算。
// 渲染層輸入鎖存為純資料函式，不依賴 DOM；模擬層只讀整數遮罩（GDD 第 10.6 節）。

import { describe, expect, it } from 'vitest';
import {
  clearLatchFrameFlag,
  consumeStepInput,
  createKeyboardLatch,
  getLatchMask,
  handleKeyDown,
  handleKeyUp,
  keyEventToInputMask,
} from '../src/render/input-keyboard';
import { INPUT_BITS } from '../src/sim/input';

/** 建立假 KeyboardEvent（僅使用 code 欄位；渲染層鎖存器不依賴其他 DOM 屬性）。 */
function fakeKeyEvent(code: string): KeyboardEvent {
  return { code } as KeyboardEvent;
}

describe('按鍵映射（GDD 第 10.6 節）', () => {
  it('A/D 與方向鍵映射至 LEFT/RIGHT', () => {
    expect(keyEventToInputMask(fakeKeyEvent('KeyA'))).toBe(INPUT_BITS.LEFT);
    expect(keyEventToInputMask(fakeKeyEvent('KeyD'))).toBe(INPUT_BITS.RIGHT);
    expect(keyEventToInputMask(fakeKeyEvent('ArrowLeft'))).toBe(INPUT_BITS.LEFT);
    expect(keyEventToInputMask(fakeKeyEvent('ArrowRight'))).toBe(INPUT_BITS.RIGHT);
  });

  it('W/ArrowUp 映射至 UP，S/ArrowDown 映射至 DOWN', () => {
    expect(keyEventToInputMask(fakeKeyEvent('KeyW'))).toBe(INPUT_BITS.UP);
    expect(keyEventToInputMask(fakeKeyEvent('ArrowUp'))).toBe(INPUT_BITS.UP);
    expect(keyEventToInputMask(fakeKeyEvent('KeyS'))).toBe(INPUT_BITS.DOWN);
    expect(keyEventToInputMask(fakeKeyEvent('ArrowDown'))).toBe(INPUT_BITS.DOWN);
  });

  it('Space/K 映射至 JUMP', () => {
    expect(keyEventToInputMask(fakeKeyEvent('Space'))).toBe(INPUT_BITS.JUMP);
    expect(keyEventToInputMask(fakeKeyEvent('KeyK'))).toBe(INPUT_BITS.JUMP);
  });

  it('ShiftLeft/ShiftRight/KeyL 映射至 DASH（T-07 要求「衝刺 Shift/L」）', () => {
    expect(keyEventToInputMask(fakeKeyEvent('ShiftLeft'))).toBe(INPUT_BITS.DASH);
    expect(keyEventToInputMask(fakeKeyEvent('ShiftRight'))).toBe(INPUT_BITS.DASH);
    expect(keyEventToInputMask(fakeKeyEvent('KeyL'))).toBe(INPUT_BITS.DASH);
  });

  it('J/U/I/1/O/2/R 映射至 ATTACK/PLACE_MARKER/SWAP_1/SWAP_2/RESET（無按鍵衝突）', () => {
    expect(keyEventToInputMask(fakeKeyEvent('KeyJ'))).toBe(INPUT_BITS.ATTACK);
    expect(keyEventToInputMask(fakeKeyEvent('KeyU'))).toBe(INPUT_BITS.PLACE_MARKER);
    expect(keyEventToInputMask(fakeKeyEvent('KeyI'))).toBe(INPUT_BITS.SWAP_1);
    expect(keyEventToInputMask(fakeKeyEvent('Digit1'))).toBe(INPUT_BITS.SWAP_1);
    expect(keyEventToInputMask(fakeKeyEvent('KeyO'))).toBe(INPUT_BITS.SWAP_2);
    expect(keyEventToInputMask(fakeKeyEvent('Digit2'))).toBe(INPUT_BITS.SWAP_2);
    expect(keyEventToInputMask(fakeKeyEvent('KeyR'))).toBe(INPUT_BITS.RESET);
    // SWAP_1 與 SWAP_2 為獨立位元
    expect(INPUT_BITS.SWAP_1 & INPUT_BITS.SWAP_2).toBe(0);
  });

  it('無對應按鍵回傳 0（不影響遮罩）', () => {
    expect(keyEventToInputMask(fakeKeyEvent('KeyZ'))).toBe(0);
    expect(keyEventToInputMask(fakeKeyEvent('Escape'))).toBe(0);
  });
});

describe('輸入鎖存：heldMask 與 latchedMask 分離維護', () => {
  it('初始鎖存器 heldMask 與 latchedMask 均為 0', () => {
    const latch = createKeyboardLatch();
    expect(getLatchMask(latch)).toBe(0);
    expect(latch.latchedMask).toBe(0);
    expect(latch.anyKeyEventThisFrame).toBe(false);
  });

  it('keydown 後 heldMask 與 latchedMask 同時加入對應位元', () => {
    let latch = createKeyboardLatch();
    latch = handleKeyDown(latch, fakeKeyEvent('KeyD'));
    expect(getLatchMask(latch) & INPUT_BITS.RIGHT).toBe(INPUT_BITS.RIGHT);
    expect(latch.latchedMask & INPUT_BITS.RIGHT).toBe(INPUT_BITS.RIGHT);
  });

  it('keyup 只從 heldMask 移除位元，latchedMask 保留（按鍵不遺失的核心）', () => {
    let latch = createKeyboardLatch();
    latch = handleKeyDown(latch, fakeKeyEvent('KeyD'));
    latch = handleKeyUp(latch, fakeKeyEvent('KeyD'));
    expect(getLatchMask(latch) & INPUT_BITS.RIGHT).toBe(0);
    expect(latch.latchedMask & INPUT_BITS.RIGHT).toBe(INPUT_BITS.RIGHT);
  });

  it('重複 keydown 不改變遮罩（heldMask 與 latchedMask 皆冪等）', () => {
    let latch = createKeyboardLatch();
    latch = handleKeyDown(latch, fakeKeyEvent('KeyA'));
    const heldFirst = getLatchMask(latch);
    const latchedFirst = latch.latchedMask;
    latch = handleKeyDown(latch, fakeKeyEvent('KeyA'));
    expect(getLatchMask(latch)).toBe(heldFirst);
    expect(latch.latchedMask).toBe(latchedFirst);
  });

  it('無對應按鍵的 keydown/keyup 不影響 heldMask 與 latchedMask', () => {
    let latch = createKeyboardLatch();
    latch = handleKeyDown(latch, fakeKeyEvent('KeyZ'));
    expect(getLatchMask(latch)).toBe(0);
    expect(latch.latchedMask).toBe(0);
    latch = handleKeyUp(latch, fakeKeyEvent('KeyZ'));
    expect(getLatchMask(latch)).toBe(0);
    expect(latch.latchedMask).toBe(0);
  });

  it('keyup 未先 keydown 時遮罩仍為 0（不會誤加位元）', () => {
    let latch = createKeyboardLatch();
    latch = handleKeyUp(latch, fakeKeyEvent('KeyJ'));
    expect(getLatchMask(latch) & INPUT_BITS.ATTACK).toBe(0);
    expect(latch.latchedMask & INPUT_BITS.ATTACK).toBe(0);
  });

  it('多鍵同時按住時 heldMask 為聯集（OR）', () => {
    let latch = createKeyboardLatch();
    latch = handleKeyDown(latch, fakeKeyEvent('KeyD'));
    latch = handleKeyDown(latch, fakeKeyEvent('Space'));
    expect(getLatchMask(latch) & (INPUT_BITS.RIGHT | INPUT_BITS.JUMP)).toBe(
      INPUT_BITS.RIGHT | INPUT_BITS.JUMP,
    );
  });

  it('clearLatchFrameFlag 清除 anyKeyEventThisFrame，但保留 heldMask 與 latchedMask', () => {
    let latch = createKeyboardLatch();
    latch = handleKeyDown(latch, fakeKeyEvent('KeyW'));
    expect(latch.anyKeyEventThisFrame).toBe(true);
    latch = clearLatchFrameFlag(latch);
    expect(latch.anyKeyEventThisFrame).toBe(false);
    expect(getLatchMask(latch) & INPUT_BITS.UP).toBe(INPUT_BITS.UP);
    expect(latch.latchedMask & INPUT_BITS.UP).toBe(INPUT_BITS.UP);
  });

  it('遮罩值為整數（模擬層可安全讀取）', () => {
    let latch = createKeyboardLatch();
    latch = handleKeyDown(latch, fakeKeyEvent('KeyI'));
    const mask = getLatchMask(latch);
    expect(Number.isInteger(mask)).toBe(true);
    expect(Number.isInteger(latch.latchedMask)).toBe(true);
  });
});

describe('consumeStepInput：單次模擬步消費鎖存輸入', () => {
  it('兩步之間按下又放開（keydown → keyup）：第一步消費的 mask 仍包含該位元（不遺失）', () => {
    let latch = createKeyboardLatch();
    latch = handleKeyDown(latch, fakeKeyEvent('Space'));
    latch = handleKeyUp(latch, fakeKeyEvent('Space'));
    // heldMask 已因 keyup 歸零，但 latchedMask 保留 JUMP 位元。
    const first = consumeStepInput(latch);
    expect(first.mask & INPUT_BITS.JUMP).toBe(INPUT_BITS.JUMP);
  });

  it('消費後 latchedMask 歸零、heldMask 保留：同畫面第二步只拿到仍按住的位元', () => {
    let latch = createKeyboardLatch();
    latch = handleKeyDown(latch, fakeKeyEvent('Space')); // 點跳：按下後放開
    latch = handleKeyUp(latch, fakeKeyEvent('Space'));
    latch = handleKeyDown(latch, fakeKeyEvent('KeyD')); // 同時持續按住右移

    const first = consumeStepInput(latch);
    expect(first.mask & (INPUT_BITS.JUMP | INPUT_BITS.RIGHT)).toBe(
      INPUT_BITS.JUMP | INPUT_BITS.RIGHT,
    );
    // 第二步：JUMP 已消費歸零，只剩仍按住的 RIGHT（不會重複觸發已放開的點跳）。
    const second = consumeStepInput(first.latch);
    expect(second.mask & INPUT_BITS.JUMP).toBe(0);
    expect(second.mask & INPUT_BITS.RIGHT).toBe(INPUT_BITS.RIGHT);
  });

  it('持續按住（只 keydown 不 keyup）：第一步與第二步消費的 mask 都包含該位元', () => {
    let latch = createKeyboardLatch();
    latch = handleKeyDown(latch, fakeKeyEvent('KeyL'));
    const first = consumeStepInput(latch);
    expect(first.mask & INPUT_BITS.DASH).toBe(INPUT_BITS.DASH);
    const second = consumeStepInput(first.latch);
    expect(second.mask & INPUT_BITS.DASH).toBe(INPUT_BITS.DASH);
  });

  it('stepsToRun === 0 時不呼叫 consumeStepInput：latchedMask 不遺失，保留到下一次真正執行 step', () => {
    // 模擬累加器尚未累積滿一幀（deltaMs 過小、stepsToRun === 0）：
    // 呼叫端（src/main.ts 的 advanceOneFrame 迴圈）不會執行任何 step，
    // 因此絕不呼叫 consumeStepInput，latchedMask 必須原樣保留。
    let latch = createKeyboardLatch();
    latch = handleKeyDown(latch, fakeKeyEvent('Space'));
    latch = handleKeyUp(latch, fakeKeyEvent('Space'));
    // stepsToRun === 0：跳過整個 step 迴圈，latch 未經過任何消費。
    expect(latch.latchedMask & INPUT_BITS.JUMP).toBe(INPUT_BITS.JUMP);
    // 下一次真正執行 step 時才消費：仍不遺失。
    const next = consumeStepInput(latch);
    expect(next.mask & INPUT_BITS.JUMP).toBe(INPUT_BITS.JUMP);
  });

  it('消費後再消費（無新事件）：mask 只含仍按住的位元，不重複鎖存位元', () => {
    let latch = createKeyboardLatch();
    latch = handleKeyDown(latch, fakeKeyEvent('KeyA'));
    const first = consumeStepInput(latch);
    expect(first.mask & INPUT_BITS.LEFT).toBe(INPUT_BITS.LEFT);
    const second = consumeStepInput(first.latch);
    expect(second.mask & INPUT_BITS.LEFT).toBe(INPUT_BITS.LEFT); // heldMask 保留
    const third = consumeStepInput(second.latch);
    expect(third.mask & INPUT_BITS.LEFT).toBe(INPUT_BITS.LEFT); // 持續按住仍讀得到
  });
});
