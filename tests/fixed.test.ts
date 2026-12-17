// tests/fixed.test.ts｜T-02 驗收：定點整數工具、負數 floor 除法、每幀整數斷言與種子 RNG。

import { describe, expect, it } from 'vitest';
import {
  absInt,
  assertAllIntegers,
  assertSafeInteger,
  clampInt,
  divFloor,
  FIXED_SCALE,
  fixedToPxFloor,
  maxInt,
  minInt,
  modFloor,
  mulFixed,
  mulInt,
  pxToFixed,
  signInt,
} from '../src/sim/fixed';
import { createRngState, nextRng, nextRngInt, pickWeightedIndex } from '../src/sim/rng';

describe('定點整數與統一整數除法（divFloor）', () => {
  it('定點比例為 1px = 256 單位且正負數換算一致', () => {
    expect(FIXED_SCALE).toBe(256);
    expect(pxToFixed(0)).toBe(0);
    expect(pxToFixed(1)).toBe(256);
    expect(pxToFixed(-11)).toBe(-2816);
    expect(fixedToPxFloor(256)).toBe(1);
    expect(fixedToPxFloor(255)).toBe(0);
    expect(fixedToPxFloor(-1)).toBe(-1);
    expect(fixedToPxFloor(-256)).toBe(-1);
    expect(fixedToPxFloor(-257)).toBe(-2);
  });

  it('負數整數除法一律向負無限大取整（floor）', () => {
    expect(divFloor(5, 2)).toBe(2);
    expect(divFloor(4, 2)).toBe(2);
    expect(divFloor(-5, 2)).toBe(-3);
    expect(divFloor(-4, 2)).toBe(-2);
    expect(divFloor(-1, 2)).toBe(-1);
    expect(divFloor(5, -2)).toBe(-3);
    expect(divFloor(-5, -2)).toBe(2);
    expect(divFloor(-1, 256)).toBe(-1);
    expect(divFloor(0, -256)).toBe(0);
    expect(Object.is(divFloor(0, -256), -0)).toBe(false);
  });

  it('modFloor 與 divFloor 一致且正分母時結果落於 [0, b - 1]', () => {
    expect(modFloor(5, 3)).toBe(2);
    expect(modFloor(-1, 3)).toBe(2);
    expect(modFloor(-3, 3)).toBe(0);
    expect(modFloor(-4, 3)).toBe(2);
    expect(modFloor(0, 10)).toBe(0);
  });

  it('整數除法分母為 0 或傳入浮點數時拋出錯誤', () => {
    expect(() => divFloor(10, 0)).toThrow();
    expect(() => modFloor(10, 0)).toThrow();
    expect(() => divFloor(1.5, 2)).toThrow();
    expect(() => divFloor(10, 2.5)).toThrow();
  });

  it('安全整數乘法檢查 2^53 - 1 上限並支援定點乘法', () => {
    expect(mulInt(1024, 256)).toBe(262144);
    expect(mulInt(-15, 256)).toBe(-3840);
    expect(mulFixed(512, 384)).toBe(768); // 2.0 * 1.5 = 3.0 -> 768
    expect(mulFixed(-1, 1)).toBe(-1); // (-1 / 256) floor = -1
    // 超過 2^53 - 1 的乘法必須拋錯（GDD 第 10.9 節）
    expect(() => mulInt(100_000_000, 100_000_000)).toThrow();
  });

  it('基礎整數輔助函式正確且拒絕浮點數', () => {
    expect(absInt(-42)).toBe(42);
    expect(absInt(0)).toBe(0);
    expect(signInt(-10)).toBe(-1);
    expect(signInt(0)).toBe(0);
    expect(signInt(10)).toBe(1);
    expect(minInt(-5, 3)).toBe(-5);
    expect(maxInt(-5, 3)).toBe(3);
    expect(clampInt(15, 0, 10)).toBe(10);
    expect(clampInt(-3, 0, 10)).toBe(0);
    expect(clampInt(5, 0, 10)).toBe(5);
    expect(() => assertSafeInteger(0.1, 'vx')).toThrow();
    expect(() => assertSafeInteger(Number.NaN, 'vx')).toThrow();
    expect(() => assertSafeInteger(Number.POSITIVE_INFINITY, 'vx')).toThrow();
    expect(() => assertSafeInteger(Number.MAX_SAFE_INTEGER + 1, 'big')).toThrow();
  });

  it('assertAllIntegers 遞迴檢查巢狀結構並定位非整數路徑', () => {
    expect(() =>
      assertAllIntegers({ a: 1, b: [0, -256, { c: 1024 }], flag: true, tag: 'Idle' }, 'root'),
    ).not.toThrow();

    expect(() =>
      assertAllIntegers({ a: 1, nested: { arr: [2, 3.5] } }, 'SimState'),
    ).toThrow(/SimState\.nested\.arr\[1\]/);
  });
});

describe('種子 RNG 與整數加權抽取', () => {
  it('相同種子產生完全一致的序列，且不修改傳入狀態', () => {
    let a = createRngState(12345);
    let b = createRngState(12345);
    const frozenSnapshot = { ...a };

    const seqA: number[] = [];
    const seqB: number[] = [];
    for (let i = 0; i < 100; i++) {
      const ra = nextRng(a);
      const rb = nextRng(b);
      if (i === 0) {
        // 呼叫 nextRng 不得修改原本傳入的 RngState
        expect(a).toEqual(frozenSnapshot);
      }
      a = ra.rng;
      b = rb.rng;
      seqA.push(ra.value);
      seqB.push(rb.value);
    }

    expect(seqA).toEqual(seqB);
    expect(a).toEqual(b);
  });

  it('不同種子（含 0、負數與相鄰種子）產生不同序列', () => {
    const seeds = [-999, -1, 0, 1, 2, 3, 4, 5];
    const firstTenBySeed = seeds.map((seed) => {
      let rng = createRngState(seed);
      const vals: number[] = [];
      for (let i = 0; i < 10; i++) {
        const res = nextRngInt(rng, 1000);
        rng = res.rng;
        vals.push(res.value);
      }
      return vals.join(',');
    });
    const unique = new Set(firstTenBySeed);
    expect(unique.size).toBe(seeds.length);
  });

  it('pickWeightedIndex 使用整數取餘數且可重現，權重為 0 的項目不會被抽中', () => {
    const weights = [3, 3, 2, 2];
    let rng1 = createRngState(2026);
    let rng2 = createRngState(2026);

    const picks1: number[] = [];
    const picks2: number[] = [];
    const counts = [0, 0, 0, 0];

    for (let i = 0; i < 200; i++) {
      const r1 = pickWeightedIndex(rng1, weights);
      const r2 = pickWeightedIndex(rng2, weights);
      rng1 = r1.rng;
      rng2 = r2.rng;
      picks1.push(r1.index);
      picks2.push(r2.index);
      counts[r1.index] += 1;
    }

    expect(picks1).toEqual(picks2);
    // 所有權重 > 0 的項目在 200 次內都應出現
    for (const c of counts) {
      expect(c).toBeGreaterThan(0);
    }

    // 權重含 0 時絕不可抽到該索引
    let rngZero = createRngState(77);
    for (let i = 0; i < 50; i++) {
      const r = pickWeightedIndex(rngZero, [0, 5, 0, 5]);
      rngZero = r.rng;
      expect(r.index === 1 || r.index === 3).toBe(true);
    }
  });
});
