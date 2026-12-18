// tests/step-pure.test.ts｜T-03 驗收：step 純函式不變性、固定 6 階段順序、狀態轉換日誌與 events 不納入雜湊。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseTunablesJson } from '../src/sim/config';
import { hashSimState } from '../src/sim/hash';
import { INPUT_BITS, INPUT_MASK_NONE } from '../src/sim/input';
import {
  appendStateTransition,
  extractStateTransitions,
  formatStateTransitionLine,
  formatStateTransitionLines,
  transitionPlayerState,
  type StateTransitionLogEntry,
} from '../src/sim/log';
import { createInitialSimState, type SimState } from '../src/sim/state';
import { step, STEP_STAGE_ORDER, type StepStageName } from '../src/sim/step';

const root = fileURLToPath(new URL('..', import.meta.url));
const goldenRaw = readFileSync(resolve(root, 'tests/fixtures/golden-tunables.json'), 'utf8');
const goldenConfig = parseTunablesJson(goldenRaw);

/** 深度凍結物件，確保 strict mode 下任何對傳入狀態或設定的突變都會立即拋錯。 */
function deepFreeze<T>(obj: T): T {
  if (obj !== null && typeof obj === 'object') {
    Object.freeze(obj);
    for (const value of Object.values(obj as Record<string, unknown>)) {
      deepFreeze(value);
    }
  }
  return obj;
}

describe('step 純函式與不可變性（step.ts）', () => {
  it('step 呼叫前後傳入狀態與設定檔完全不變（含深度凍結保護）', () => {
    const initial = createInitialSimState(goldenConfig, 777, { x: 2560, y: 5120 });
    const frozenState = deepFreeze(structuredClone(initial));
    const frozenConfig = deepFreeze(structuredClone(goldenConfig));
    const hashBefore = hashSimState(frozenState);

    const result = step(frozenState, INPUT_BITS.RIGHT | INPUT_BITS.JUMP, frozenConfig);

    // 原狀態完全未被改動
    expect(frozenState).toEqual(initial);
    expect(hashSimState(frozenState)).toBe(hashBefore);

    // 回傳全新狀態與子物件參考
    expect(result.state).not.toBe(frozenState);
    expect(result.state.rng).not.toBe(frozenState.rng);
    expect(result.state.inputBuffer).not.toBe(frozenState.inputBuffer);
    expect(result.state.player).not.toBe(frozenState.player);

    // 狀態已正確推進一幀
    expect(result.state.frame).toBe(1);
    expect(result.state.prevInputMask).toBe(INPUT_BITS.RIGHT | INPUT_BITS.JUMP);
    expect(result.state.inputBuffer.action).toBe('jump');
    expect(result.state.inputBuffer.ttl).toBe(goldenConfig.input.bufferFrames - 1);
    expect(result.state.player.stateFrame).toBe(1);
    expect(result.events).toEqual([]);
  });

  it('相同初始狀態與相同輸入序列執行兩次，每幀狀態雜湊與 events 完全一致', () => {
    const inputs = [
      INPUT_MASK_NONE,
      INPUT_BITS.RIGHT | INPUT_BITS.JUMP,
      INPUT_BITS.RIGHT | INPUT_BITS.JUMP,
      INPUT_BITS.DASH,
      INPUT_BITS.SWAP_1 | INPUT_BITS.ATTACK,
      INPUT_MASK_NONE,
      INPUT_BITS.ATTACK,
    ];

    const runSequence = () => {
      let state = createInitialSimState(goldenConfig, 2026);
      const hashes: string[] = [];
      const eventCounts: number[] = [];
      for (const mask of inputs) {
        const res = step(state, mask, goldenConfig);
        state = res.state;
        hashes.push(hashSimState(state));
        eventCounts.push(res.events.length);
      }
      return { finalState: state, hashes, eventCounts };
    };

    const runA = runSequence();
    const runB = runSequence();

    expect(runA.hashes).toEqual(runB.hashes);
    expect(runA.eventCounts).toEqual(runB.eventCounts);
    expect(runA.finalState).toEqual(runB.finalState);
  });

  it('嚴格依照固定每幀 6 階段順序執行（GDD 第 9.2 節）', () => {
    const state = createInitialSimState(goldenConfig, 123);
    const trace: StepStageName[] = [];

    step(state, INPUT_BITS.JUMP, goldenConfig, {
      hooks: {
        onInputSample: (ctx) => {
          trace.push(ctx.stage);
          // 階段 1 結束時尚末寫入緩衝
          expect(ctx.input.pressed).toBe(INPUT_BITS.JUMP);
          expect(ctx.inputBuffer.action).toBeNull();
        },
        onInputBuffer: (ctx) => {
          trace.push(ctx.stage);
          // 階段 2 已寫入緩衝且 TTL 為滿值 6
          expect(ctx.inputBuffer.action).toBe('jump');
          expect(ctx.inputBuffer.ttl).toBe(goldenConfig.input.bufferFrames);
        },
        onStateMachine: (ctx) => {
          trace.push(ctx.stage);
          expect(ctx.inputBuffer.ttl).toBe(goldenConfig.input.bufferFrames);
        },
        onMoveAndCollide: (ctx) => {
          trace.push(ctx.stage);
        },
        onResolveHitboxes: (ctx) => {
          trace.push(ctx.stage);
        },
        onTimers: (ctx) => {
          trace.push(ctx.stage);
          // 階段 6 已於幀末扣減緩衝 TTL
          expect(ctx.inputBuffer.ttl).toBe(goldenConfig.input.bufferFrames - 1);
        },
      },
    });

    expect(trace).toEqual([...STEP_STAGE_ORDER]);
  });

  it('狀態轉換日誌記錄幀號／前狀態／後狀態／原因，且無敵幀不隨狀態轉換清除', () => {
    const base = createInitialSimState(goldenConfig, 555);
    const withInvuln: SimState = {
      ...base,
      player: {
        ...base.player,
        state: 'IDash',
        stateFrame: 4,
        invulnFrames: 10,
      },
    };
    const frozen = deepFreeze(structuredClone(withInvuln));

    const res = step(frozen, INPUT_BITS.SWAP_1, goldenConfig, {
      hooks: {
        onStateMachine: (ctx) => {
          const transitioned = transitionPlayerState(
            ctx.player,
            'Swap',
            ctx.frame,
            'swap_cancel_idash',
          );
          return {
            player: transitioned.player,
            events: transitioned.event ? [transitioned.event] : [],
          };
        },
      },
    });

    // 原狀態不變
    expect(frozen.player.state).toBe('IDash');
    expect(frozen.player.invulnFrames).toBe(10);

    // 狀態已轉換，stateFrame 由 0 跑完本幀變 1，invulnFrames 獨立倒數 10 -> 9（未因換狀態被清除）
    expect(res.state.player.state).toBe('Swap');
    expect(res.state.player.stateFrame).toBe(1);
    expect(res.state.player.invulnFrames).toBe(9);

    // 檢查狀態轉換事件內容與格式化日誌
    const transitions = extractStateTransitions(res.events);
    expect(transitions).toEqual([
      {
        frame: 0,
        from: 'IDash',
        to: 'Swap',
        reason: 'swap_cancel_idash',
      },
    ]);
    expect(formatStateTransitionLine(transitions[0])).toBe(
      'F0 IDash -> Swap (swap_cancel_idash)',
    );

    let log: readonly StateTransitionLogEntry[] = [];
    log = appendStateTransition(log, transitions[0]);
    expect(formatStateTransitionLines(log)).toEqual(['F0 IDash -> Swap (swap_cancel_idash)']);
  });

  it('events 為附加輸出，不屬於模擬狀態、不納入狀態雜湊', () => {
    const initial = createInitialSimState(goldenConfig, 888);

    // 執行 A：不產生任何 events
    const resWithoutEvents = step(initial, INPUT_MASK_NONE, goldenConfig);

    // 執行 B：在模擬狀態欄位完全相同的條件下額外附帶狀態轉換 event（自我轉換同狀態僅改 event 不改最終狀態欄位）
    const resWithEvents = step(initial, INPUT_MASK_NONE, goldenConfig, {
      hooks: {
        onStateMachine: (ctx) => {
          const t = transitionPlayerState(ctx.player, 'Idle', ctx.frame, 'noop_log_probe', {
            allowSameState: true,
          });
          return {
            player: t.player,
            events: t.event ? [t.event] : [],
          };
        },
      },
    });

    expect(resWithoutEvents.events.length).toBe(0);
    expect(resWithEvents.events.length).toBe(1);
    // 兩者模擬狀態一致，狀態雜湊必須完全相同
    expect(resWithEvents.state).toEqual(resWithoutEvents.state);
    expect(hashSimState(resWithEvents.state)).toBe(hashSimState(resWithoutEvents.state));
  });

  it('傳入或產出非整數狀態欄位時觸發每幀整數斷言並拋錯', () => {
    const initial = createInitialSimState(goldenConfig, 999);
    const brokenInputState: SimState = {
      ...initial,
      player: {
        ...initial.player,
        vx: 0.5,
      },
    };
    expect(() => step(brokenInputState, INPUT_MASK_NONE, goldenConfig)).toThrow();
    expect(() => step(initial, 1.25, goldenConfig)).toThrow();

    expect(() =>
      step(initial, INPUT_MASK_NONE, goldenConfig, {
        hooks: {
          onMoveAndCollide: (ctx) => ({
            player: {
              ...ctx.player,
              x: 12.25,
            },
          }),
        },
      }),
    ).toThrow();
  });
});
