// tests/loop.test.ts｜T-02 驗收：60Hz 整數累加器在不同真實幀間隔下步數一致、單畫面最多 5 步、暫停／逐幀／慢動作控制。

import { describe, expect, it } from 'vitest';
import {
  advanceLoopMicroseconds,
  advanceLoopMilliseconds,
  createLoopState,
  DEFAULT_MAX_STEPS_PER_FRAME,
  pauseLoop,
  requestSingleStep,
  resumeLoop,
  runFixedSteps,
  setLoopSlowDivisor,
} from '../src/sim/loop';

const FPS = 60;

describe('固定 60Hz 整數累加器', () => {
  it('相同總真實時間（1000ms）在不同幀間隔切分下產生完全相同的總模擬步數（60 步）', () => {
    const schedulesMs: readonly (readonly number[])[] = [
      // 100Hz：100 幀 × 10ms = 1000ms
      Array.from({ length: 100 }, () => 10),
      // 20Hz：20 幀 × 50ms = 1000ms
      Array.from({ length: 20 }, () => 50),
      // 60Hz 整數毫秒抖動：[16, 17, 17] × 20 = 1000ms
      Array.from({ length: 20 }, () => [16, 17, 17]).flat(),
      // 不規則抖動（每幀皆小於 5 步上限）：總和 100ms × 10 = 1000ms
      Array.from({ length: 10 }, () => [8, 25, 13, 34, 20]).flat(),
    ];

    const finalStates = schedulesMs.map((deltas) => {
      let loop = createLoopState(FPS);
      let simCounter = 0;

      for (const dtMs of deltas) {
        const res = advanceLoopMilliseconds(loop, dtMs);
        expect(res.stepsToRun).toBeLessThanOrEqual(DEFAULT_MAX_STEPS_PER_FRAME);
        expect(res.clamped).toBe(false);
        loop = res.loop;
        // 模擬步本身完全不接觸真實時間
        simCounter = runFixedSteps(simCounter, res.stepsToRun, (n) => n + 1);
      }

      return { totalSteps: loop.totalStepsExecuted, simCounter, remainder: loop.accumulatorTicks };
    });

    for (const result of finalStates) {
      expect(result.totalSteps).toBe(60);
      expect(result.simCounter).toBe(60);
      expect(result.remainder).toBe(0);
    }
  });

  it('以微秒精度切分（120Hz 與 30Hz）累積 1 秒同樣精確等於 60 步', () => {
    // 120Hz：120 幀總計 1_000_000 µs（80 幀 8333µs + 40 幀 8334µs = 1_000_000 µs）
    let loop120 = createLoopState(FPS);
    for (let i = 0; i < 120; i++) {
      const dtUs = i % 3 === 0 ? 8334 : 8333;
      const res = advanceLoopMicroseconds(loop120, dtUs);
      expect(res.stepsToRun).toBeLessThanOrEqual(1);
      loop120 = res.loop;
    }

    // 30Hz：30 幀總計 1_000_000 µs（20 幀 33333µs + 10 幀 33334µs = 1_000_000 µs）
    let loop30 = createLoopState(FPS);
    for (let i = 0; i < 30; i++) {
      const dtUs = i % 3 === 0 ? 33334 : 33333;
      const res = advanceLoopMicroseconds(loop30, dtUs);
      expect(res.stepsToRun).toBeLessThanOrEqual(2);
      loop30 = res.loop;
    }

    expect(loop120.totalStepsExecuted).toBe(60);
    expect(loop30.totalStepsExecuted).toBe(60);
    expect(loop120.accumulatorTicks).toBe(0);
    expect(loop30.accumulatorTicks).toBe(0);
  });

  it('以微秒精度模擬 60Hz 與 144Hz 螢幕 1 秒皆精準推進 60 步且正確保留跨幀餘數（T-11E）', () => {
    // 60Hz：60 幀總計 1_000_000 µs（40 幀 16667µs + 20 幀 16666µs = 1_000_000 µs）
    let loop60 = createLoopState(FPS);
    let totalUs60 = 0;
    const remainders60: number[] = [];
    for (let i = 0; i < 60; i++) {
      const dtUs = i % 3 === 2 ? 16666 : 16667;
      totalUs60 += dtUs;
      const res = advanceLoopMicroseconds(loop60, dtUs);
      expect(res.clamped).toBe(false);
      expect(res.stepsToRun).toBe(1);
      loop60 = res.loop;
      remainders60.push(loop60.accumulatorTicks);
    }

    expect(totalUs60).toBe(1_000_000);
    // 驗證 60Hz 每 3 幀週期的亞毫秒餘數精準保留於 accumulatorTicks：20 → 40 → 0
    expect(remainders60.slice(0, 6)).toEqual([20, 40, 0, 20, 40, 0]);
    expect(loop60.totalStepsExecuted).toBe(60);
    expect(loop60.accumulatorTicks).toBe(0);

    // 144Hz：144 幀總計 1_000_000 µs（80 幀 6944µs + 64 幀 6945µs = 1_000_000 µs）
    let loop144 = createLoopState(FPS);
    let totalUs144 = 0;
    let nonZeroRemainderFrames144 = 0;
    let zeroStepFrames144 = 0;
    const firstFiveTicks144: number[] = [];
    for (let i = 0; i < 144; i++) {
      const prevUs = Math.floor((i * 1_000_000) / 144);
      const currUs = Math.floor(((i + 1) * 1_000_000) / 144);
      const dtUs = currUs - prevUs;
      expect(dtUs === 6944 || dtUs === 6945).toBe(true);
      totalUs144 += dtUs;

      const res = advanceLoopMicroseconds(loop144, dtUs);
      expect(res.clamped).toBe(false);
      expect(res.stepsToRun).toBeLessThanOrEqual(1);
      if (res.stepsToRun === 0) {
        zeroStepFrames144 += 1;
      }
      loop144 = res.loop;
      if (loop144.accumulatorTicks > 0) {
        nonZeroRemainderFrames144 += 1;
      }
      if (i < 5) {
        firstFiveTicks144.push(loop144.accumulatorTicks);
      }
    }

    expect(totalUs144).toBe(1_000_000);
    // 144Hz 畫面間隔為 6944/6945 µs：前 2 幀不滿 1 步（餘數 416640 → 833280），第 3 幀推進 1 步並保留 249980
    expect(firstFiveTicks144).toEqual([416_640, 833_280, 249_980, 666_620, 83_320]);
    expect(zeroStepFrames144).toBe(84);
    expect(nonZeroRemainderFrames144).toBeGreaterThan(100);
    expect(loop144.totalStepsExecuted).toBe(60);
    expect(loop144.accumulatorTicks).toBe(0);
  });

  it('單畫面掉幀超載時最多補 5 步且不引起後續畫面連環補幀', () => {
    let loop = createLoopState(FPS);

    // 單畫面經過 1000ms（理論需 60 步），必須截斷為 5 步
    const spike = advanceLoopMilliseconds(loop, 1000);
    expect(spike.stepsToRun).toBe(5);
    expect(spike.clamped).toBe(true);
    expect(spike.loop.accumulatorTicks).toBe(0);
    loop = spike.loop;

    // 下一畫面恢復正常 17ms，應只執行 1 步
    const next = advanceLoopMilliseconds(loop, 17);
    expect(next.stepsToRun).toBe(1);
    expect(next.clamped).toBe(false);
  });

  it('支援暫停、逐幀前進與慢動作分頻（不改變單步步長）', () => {
    let loop = createLoopState(FPS);

    // 暫停後不論經過多久皆執行 0 步
    loop = pauseLoop(loop);
    const pausedTick = advanceLoopMilliseconds(loop, 500);
    expect(pausedTick.stepsToRun).toBe(0);
    loop = pausedTick.loop;

    // 暫停中請求逐幀前進 1 步
    loop = requestSingleStep(loop, 1);
    const stepOne = advanceLoopMilliseconds(loop, 16);
    expect(stepOne.stepsToRun).toBe(1);
    loop = stepOne.loop;

    // 消耗完後下一畫面回到 0 步
    const afterStep = advanceLoopMilliseconds(loop, 16);
    expect(afterStep.stepsToRun).toBe(0);
    loop = afterStep.loop;

    // 暫停中一次請求 8 步，單畫面仍不得超過 5 步
    loop = requestSingleStep(loop, 8);
    const burst1 = advanceLoopMilliseconds(loop, 16);
    expect(burst1.stepsToRun).toBe(5);
    expect(burst1.clamped).toBe(true);
    const burst2 = advanceLoopMilliseconds(burst1.loop, 16);
    expect(burst2.stepsToRun).toBe(3);
    expect(burst2.clamped).toBe(false);

    // 恢復並切換為 1/2 速慢動作：1000ms 應精確跑 30 步
    loop = resumeLoop(burst2.loop);
    loop = setLoopSlowDivisor(loop, 2);
    let slowSteps = 0;
    for (let i = 0; i < 20; i++) {
      const r = advanceLoopMilliseconds(loop, 50);
      expect(r.stepsToRun).toBeLessThanOrEqual(5);
      slowSteps += r.stepsToRun;
      loop = r.loop;
    }
    expect(slowSteps).toBe(30);

    // 切換為 1/4 速慢動作：1000ms 應精確跑 15 步
    loop = setLoopSlowDivisor(loop, 4);
    let quarterSteps = 0;
    for (let i = 0; i < 20; i++) {
      const r = advanceLoopMilliseconds(loop, 50);
      quarterSteps += r.stepsToRun;
      loop = r.loop;
    }
    expect(quarterSteps).toBe(15);
  });

  it('拒絕負時間、浮點時間與無效參數', () => {
    const loop = createLoopState(FPS);
    expect(() => createLoopState(0)).toThrow();
    expect(() => createLoopState(60, 0)).toThrow();
    expect(() => advanceLoopMilliseconds(loop, -1)).toThrow();
    expect(() => advanceLoopMilliseconds(loop, 16.67)).toThrow();
    expect(() => advanceLoopMicroseconds(loop, 16666.5)).toThrow();
    expect(() => setLoopSlowDivisor(loop, 0)).toThrow();
    expect(() => requestSingleStep(loop, 0)).toThrow();
  });
});
