// tests/input-buffer.test.ts｜T-03 驗收：輸入遮罩、按下邊緣、6F 緩衝生命週期、新輸入覆蓋與同幀優先序。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  consumeInputBuffer,
  createEmptyInputBuffer,
  hasBufferedAction,
  pickBufferedAction,
  tickInputBuffer,
  writeInputBuffer,
  type BufferedAction,
} from '../src/sim/buffer';
import { parseTunablesJson, type TunablesConfig } from '../src/sim/config';
import {
  assertInputMask,
  createInputMask,
  getMoveX,
  getMoveY,
  getPressedMask,
  getReleasedMask,
  hasInput,
  INPUT_BITS,
  INPUT_MASK_ALL,
  INPUT_MASK_NONE,
  sampleInputFrame,
} from '../src/sim/input';
import { createInitialSimState } from '../src/sim/state';
import { step } from '../src/sim/step';

const root = fileURLToPath(new URL('..', import.meta.url));
const goldenRaw = readFileSync(resolve(root, 'tests/fixtures/golden-tunables.json'), 'utf8');
const goldenConfig = parseTunablesJson(goldenRaw);

describe('輸入位元遮罩與按下邊緣（input.ts）', () => {
  it('全部 11 個輸入位元互不重疊且可任意組合（含 SWAP_1 與 SWAP_2 獨立位元）', () => {
    const bits = Object.values(INPUT_BITS);
    expect(bits.length).toBe(11);
    expect(new Set(bits).size).toBe(11);
    expect(INPUT_BITS.SWAP_1).toBe(1 << 8);
    expect(INPUT_BITS.RESET).toBe(1 << 9);
    expect(INPUT_BITS.SWAP_2).toBe(1 << 10);

    let union = 0;
    for (const bit of bits) {
      expect(union & bit).toBe(0);
      union |= bit;
    }
    expect(union).toBe(INPUT_MASK_ALL);

    const combined = createInputMask({
      left: true,
      up: true,
      jump: true,
      placeMarker: true,
      swap1: true,
      swap2: true,
      reset: true,
    });
    expect(hasInput(combined, INPUT_BITS.LEFT)).toBe(true);
    expect(hasInput(combined, INPUT_BITS.UP)).toBe(true);
    expect(hasInput(combined, INPUT_BITS.JUMP)).toBe(true);
    expect(hasInput(combined, INPUT_BITS.PLACE_MARKER)).toBe(true);
    expect(hasInput(combined, INPUT_BITS.SWAP_1)).toBe(true);
    expect(hasInput(combined, INPUT_BITS.SWAP_2)).toBe(true);
    expect(hasInput(combined, INPUT_BITS.RESET)).toBe(true);
    expect(hasInput(combined, INPUT_BITS.RIGHT)).toBe(false);
    expect(hasInput(combined, INPUT_BITS.DASH)).toBe(false);
  });

  it('方向軸符合 y 軸向下為正，且反向同時按下互抵為 0', () => {
    expect(getMoveX(INPUT_MASK_NONE)).toBe(0);
    expect(getMoveX(INPUT_BITS.RIGHT)).toBe(1);
    expect(getMoveX(INPUT_BITS.LEFT)).toBe(-1);
    expect(getMoveX(INPUT_BITS.LEFT | INPUT_BITS.RIGHT)).toBe(0);

    expect(getMoveY(INPUT_MASK_NONE)).toBe(0);
    expect(getMoveY(INPUT_BITS.DOWN)).toBe(1);
    expect(getMoveY(INPUT_BITS.UP)).toBe(-1);
    expect(getMoveY(INPUT_BITS.UP | INPUT_BITS.DOWN)).toBe(0);
  });

  it('按住不重複產生按下邊緣，放開後再按才重新產生', () => {
    const f1 = sampleInputFrame(INPUT_BITS.JUMP, INPUT_MASK_NONE);
    expect(f1.pressed).toBe(INPUT_BITS.JUMP);
    expect(f1.released).toBe(INPUT_MASK_NONE);

    // 持續按住：pressed 必為 0
    const f2 = sampleInputFrame(INPUT_BITS.JUMP, f1.held);
    expect(f2.pressed).toBe(INPUT_MASK_NONE);
    expect(f2.released).toBe(INPUT_MASK_NONE);

    // 放開：released 含 JUMP
    const f3 = sampleInputFrame(INPUT_MASK_NONE, f2.held);
    expect(f3.pressed).toBe(INPUT_MASK_NONE);
    expect(f3.released).toBe(INPUT_BITS.JUMP);

    // 再次按下：重新產生 pressed 邊緣
    const f4 = sampleInputFrame(INPUT_BITS.JUMP, f3.held);
    expect(f4.pressed).toBe(INPUT_BITS.JUMP);
    expect(getPressedMask(INPUT_BITS.JUMP, INPUT_MASK_NONE)).toBe(INPUT_BITS.JUMP);
    expect(getReleasedMask(INPUT_MASK_NONE, INPUT_BITS.JUMP)).toBe(INPUT_BITS.JUMP);
  });

  it('非法遮罩（負數、浮點數、超出定義位元）一律拋錯', () => {
    expect(() => assertInputMask(-1)).toThrow();
    expect(() => assertInputMask(1.5)).toThrow();
    expect(() => assertInputMask(INPUT_MASK_ALL + 1)).toThrow();
  });
});

describe('單格輸入緩衝（buffer.ts 與 step 整合）', () => {
  it('6F 緩衝生命週期：按下當幀與後 5 幀有效，第 7 個模擬幀失效', () => {
    expect(goldenConfig.input.bufferFrames).toBe(6);

    let state = createInitialSimState(goldenConfig, 100);
    const observedInStateMachine: Array<{
      simFrameIndex: number;
      action: BufferedAction | null;
      ttl: number;
    }> = [];

    // 連續跑 7 個模擬幀：僅第 1 幀（index 1）按下 JUMP，其餘不按
    for (let i = 1; i <= 7; i++) {
      const mask = i === 1 ? INPUT_BITS.JUMP : INPUT_MASK_NONE;
      const result = step(state, mask, goldenConfig, {
        hooks: {
          onStateMachine: (ctx) => {
            observedInStateMachine.push({
              simFrameIndex: i,
              action: ctx.inputBuffer.action,
              ttl: ctx.inputBuffer.ttl,
            });
          },
        },
      });
      state = result.state;
    }

    // 第 1 幀（按下當幀）到第 6 幀（按下後第 5 幀）皆有效，TTL 依序為 6, 5, 4, 3, 2, 1
    expect(observedInStateMachine.slice(0, 6)).toEqual([
      { simFrameIndex: 1, action: 'jump', ttl: 6 },
      { simFrameIndex: 2, action: 'jump', ttl: 5 },
      { simFrameIndex: 3, action: 'jump', ttl: 4 },
      { simFrameIndex: 4, action: 'jump', ttl: 3 },
      { simFrameIndex: 5, action: 'jump', ttl: 2 },
      { simFrameIndex: 6, action: 'jump', ttl: 1 },
    ]);

    // 第 7 個模擬幀失效
    expect(observedInStateMachine[6]).toEqual({
      simFrameIndex: 7,
      action: null,
      ttl: 0,
    });
  });

  it('第 6 個模擬幀（最後 1 幀）仍可成功消耗，消耗後立即清空', () => {
    let state = createInitialSimState(goldenConfig, 101);
    let consumedOnFrame6: BufferedAction | null = null;
    let actionOnFrame7: BufferedAction | null = 'jump';

    for (let i = 1; i <= 7; i++) {
      const mask = i === 1 ? INPUT_BITS.SWAP_1 : INPUT_MASK_NONE;
      const result = step(state, mask, goldenConfig, {
        hooks: {
          onStateMachine: (ctx) => {
            if (i === 6) {
              const consumed = consumeInputBuffer(ctx.inputBuffer, 'swap1');
              consumedOnFrame6 = consumed.consumed;
              return { inputBuffer: consumed.buffer };
            }
            if (i === 7) {
              actionOnFrame7 = ctx.inputBuffer.action;
            }
          },
        },
      });
      state = result.state;
    }

    expect(consumedOnFrame6).toBe('swap1');
    expect(actionOnFrame7).toBeNull();
  });

  it('持續按住動作鍵不重複產生按下邊緣，第 7 個模擬幀依然失效', () => {
    let state = createInitialSimState(goldenConfig, 102);
    const seenActions: Array<BufferedAction | null> = [];

    // 連續 8 幀一直按住 ATTACK，從不放開
    for (let i = 1; i <= 8; i++) {
      const result = step(state, INPUT_BITS.ATTACK, goldenConfig, {
        hooks: {
          onStateMachine: (ctx) => {
            seenActions.push(ctx.inputBuffer.action);
          },
        },
      });
      state = result.state;
    }

    expect(seenActions).toEqual([
      'attack',
      'attack',
      'attack',
      'attack',
      'attack',
      'attack',
      null,
      null,
    ]);
    expect(state.prevInputMask).toBe(INPUT_BITS.ATTACK);
  });

  it('新輸入覆蓋舊緩衝並重新計算 TTL', () => {
    let state = createInitialSimState(goldenConfig, 103);
    const observed: Array<{ frame: number; action: BufferedAction | null; ttl: number }> = [];

    // 第 1 幀按 jump，第 3 幀按 attack（覆蓋 jump 並重置 TTL=6），第 9 幀應失效
    for (let i = 1; i <= 9; i++) {
      let mask = INPUT_MASK_NONE;
      if (i === 1) mask = INPUT_BITS.JUMP;
      if (i === 3) mask = INPUT_BITS.ATTACK;

      const result = step(state, mask, goldenConfig, {
        hooks: {
          onStateMachine: (ctx) => {
            observed.push({
              frame: i,
              action: ctx.inputBuffer.action,
              ttl: ctx.inputBuffer.ttl,
            });
          },
        },
      });
      state = result.state;
    }

    expect(observed).toEqual([
      { frame: 1, action: 'jump', ttl: 6 },
      { frame: 2, action: 'jump', ttl: 5 },
      { frame: 3, action: 'attack', ttl: 6 },
      { frame: 4, action: 'attack', ttl: 5 },
      { frame: 5, action: 'attack', ttl: 4 },
      { frame: 6, action: 'attack', ttl: 3 },
      { frame: 7, action: 'attack', ttl: 2 },
      { frame: 8, action: 'attack', ttl: 1 },
      { frame: 9, action: null, ttl: 0 },
    ]);
  });

  it('同幀優先序嚴格遵守：換位 #1 > 換位 #2 > 衝刺 > 跳 > 平 A', () => {
    expect(
      pickBufferedAction(
        INPUT_BITS.SWAP_1 |
          INPUT_BITS.SWAP_2 |
          INPUT_BITS.DASH |
          INPUT_BITS.JUMP |
          INPUT_BITS.ATTACK,
      ),
    ).toBe('swap1');
    expect(
      pickBufferedAction(
        INPUT_BITS.SWAP_2 | INPUT_BITS.DASH | INPUT_BITS.JUMP | INPUT_BITS.ATTACK,
      ),
    ).toBe('swap2');
    expect(
      pickBufferedAction(INPUT_BITS.DASH | INPUT_BITS.JUMP | INPUT_BITS.ATTACK),
    ).toBe('dash');
    expect(pickBufferedAction(INPUT_BITS.JUMP | INPUT_BITS.ATTACK)).toBe('jump');
    expect(pickBufferedAction(INPUT_BITS.ATTACK)).toBe('attack');
    expect(
      pickBufferedAction(
        INPUT_BITS.LEFT |
          INPUT_BITS.RIGHT |
          INPUT_BITS.UP |
          INPUT_BITS.DOWN |
          INPUT_BITS.PLACE_MARKER |
          INPUT_BITS.RESET,
      ),
    ).toBeNull();

    // 透過 step 驗證同幀全按會寫入 swap1；次幀持續按住 swap1 且新按下 swap2 → 覆蓋為 swap2；再按 attack → 覆蓋為 attack
    let state = createInitialSimState(goldenConfig, 104);
    const seen: Array<BufferedAction | null> = [];

    const r1 = step(
      state,
      INPUT_BITS.SWAP_1 |
        INPUT_BITS.SWAP_2 |
        INPUT_BITS.DASH |
        INPUT_BITS.JUMP |
        INPUT_BITS.ATTACK,
      goldenConfig,
      {
        hooks: {
          onStateMachine: (ctx) => {
            seen.push(ctx.inputBuffer.action);
          },
        },
      },
    );
    state = r1.state;

    // 放開其他鍵、僅持續按住 swap1
    const r2 = step(state, INPUT_BITS.SWAP_1, goldenConfig, {
      hooks: {
        onStateMachine: (ctx) => {
          seen.push(ctx.inputBuffer.action);
        },
      },
    });
    state = r2.state;

    // 仍按住 swap1（無邊緣），同時新按下 swap2（有邊緣）→ 覆蓋為 swap2
    const r3 = step(state, INPUT_BITS.SWAP_1 | INPUT_BITS.SWAP_2, goldenConfig, {
      hooks: {
        onStateMachine: (ctx) => {
          seen.push(ctx.inputBuffer.action);
        },
      },
    });
    state = r3.state;

    // 仍按住 swap1+swap2，同時新按下 attack（有邊緣）→ 覆蓋為 attack
    const r4 = step(
      state,
      INPUT_BITS.SWAP_1 | INPUT_BITS.SWAP_2 | INPUT_BITS.ATTACK,
      goldenConfig,
      {
        hooks: {
          onStateMachine: (ctx) => {
            seen.push(ctx.inputBuffer.action);
          },
        },
      },
    );
    state = r4.state;

    expect(seen).toEqual(['swap1', 'swap1', 'swap2', 'attack']);
  });

  it('非緩衝輸入（place_marker、reset、方向鍵）不覆蓋既有緩衝', () => {
    let state = createInitialSimState(goldenConfig, 105);
    state = step(state, INPUT_BITS.DASH, goldenConfig).state;
    expect(state.inputBuffer.action).toBe('dash');
    expect(state.inputBuffer.ttl).toBe(5);

    state = step(
      state,
      INPUT_BITS.PLACE_MARKER | INPUT_BITS.RESET | INPUT_BITS.RIGHT,
      goldenConfig,
    ).state;
    expect(state.inputBuffer.action).toBe('dash');
    expect(state.inputBuffer.ttl).toBe(4);
  });

  it('緩衝幀數完全由 config.input.bufferFrames 驅動（無寫死數值）', () => {
    const customConfig: TunablesConfig = {
      ...goldenConfig,
      input: {
        ...goldenConfig.input,
        bufferFrames: 3,
      },
    };

    let state = createInitialSimState(customConfig, 106);
    const ttls: number[] = [];
    for (let i = 1; i <= 4; i++) {
      const mask = i === 1 ? INPUT_BITS.JUMP : INPUT_MASK_NONE;
      state = step(state, mask, customConfig, {
        hooks: {
          onStateMachine: (ctx) => {
            ttls.push(ctx.inputBuffer.ttl);
          },
        },
      }).state;
    }
    expect(ttls).toEqual([3, 2, 1, 0]);
  });

  it('buffer.ts 獨立輔助函式：寫入、查詢、限定消耗與幀末遞減', () => {
    let buf = createEmptyInputBuffer();
    expect(hasBufferedAction(buf)).toBe(false);

    buf = writeInputBuffer(buf, INPUT_BITS.JUMP, 10, 2);
    expect(hasBufferedAction(buf)).toBe(true);
    expect(hasBufferedAction(buf, 'jump')).toBe(true);
    expect(hasBufferedAction(buf, 'swap1')).toBe(false);
    expect(hasBufferedAction(buf, 'swap2')).toBe(false);

    // 動作不符不消耗
    const miss = consumeInputBuffer(buf, 'swap1');
    expect(miss.consumed).toBeNull();
    expect(miss.buffer.action).toBe('jump');
    expect(miss.buffer.ttl).toBe(2);

    // 未消耗遞減一次後剩 1，再遞減一次清空
    const afterTick1 = tickInputBuffer(buf);
    expect(afterTick1.action).toBe('jump');
    expect(afterTick1.ttl).toBe(1);

    const afterTick2 = tickInputBuffer(afterTick1);
    expect(afterTick2.action).toBeNull();
    expect(afterTick2.ttl).toBe(0);
  });
});
