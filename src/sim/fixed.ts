// src/sim/fixed.ts｜整數定點數工具、統一整數除法（向負無限大取整）與每幀整數斷言（GDD 第 9.2、10、10.9 節）。

/** 定點數比例常數：1px = 256 單位。 */
export const FIXED_SCALE = 256;

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

/** 將 -0 正規化為 +0。 */
export function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

/** 斷言單一數值為安全整數（同時滿足 Number.isInteger 與未超過 ±(2^53 - 1)）。 */
export function assertSafeInteger(value: number, label = 'value'): number {
  if (!Number.isInteger(value)) {
    throw new Error(`${label} 必須為整數，實際值：${String(value)}`);
  }
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${label} 超出安全整數範圍（±(2^53 - 1)），實際值：${String(value)}`);
  }
  return normalizeZero(value);
}

/** 像素整數轉換為定點單位（乘以 FIXED_SCALE）。 */
export function pxToFixed(px: number): number {
  return mulInt(px, FIXED_SCALE);
}

/** 定點單位轉換為像素整數（向負無限大取整）。 */
export function fixedToPxFloor(fixed: number): number {
  return divFloor(fixed, FIXED_SCALE);
}

/**
 * 統一整數除法函式：向負無限大取整（floor）。
 * 使用 BigInt 計算，避免任何浮點誤差或位元運算截斷（GDD 第 10、10.9 節）。
 */
export function divFloor(numerator: number, denominator: number): number {
  const a = assertSafeInteger(numerator, 'numerator');
  const b = assertSafeInteger(denominator, 'denominator');
  if (b === 0) {
    throw new Error('整數除法分母不可為 0');
  }
  const ba = BigInt(a);
  const bb = BigInt(b);
  let quotient = ba / bb;
  const remainder = ba % bb;
  if (remainder !== 0n && (remainder < 0n) !== (bb < 0n)) {
    quotient -= 1n;
  }
  if (quotient > MAX_SAFE_BIGINT || quotient < MIN_SAFE_BIGINT) {
    throw new Error(`整數除法結果超出安全整數範圍：${quotient.toString()}`);
  }
  return normalizeZero(Number(quotient));
}

/**
 * 與 divFloor 配套的整數餘數運算：a - b * divFloor(a, b)。
 * 當 b > 0 時，結果必落於 [0, b - 1]。
 */
export function modFloor(numerator: number, denominator: number): number {
  const a = assertSafeInteger(numerator, 'numerator');
  const b = assertSafeInteger(denominator, 'denominator');
  if (b === 0) {
    throw new Error('整數餘數分母不可為 0');
  }
  const q = divFloor(a, b);
  return normalizeZero(a - mulInt(b, q));
}

/**
 * 安全整數乘法：確保乘積不超過 2^53 - 1（GDD 第 10.9 節）。
 */
export function mulInt(a: number, b: number): number {
  const safeA = assertSafeInteger(a, 'a');
  const safeB = assertSafeInteger(b, 'b');
  const product = BigInt(safeA) * BigInt(safeB);
  if (product > MAX_SAFE_BIGINT || product < MIN_SAFE_BIGINT) {
    throw new Error(`整數乘法溢位（超過 2^53 - 1）：${safeA} * ${safeB}`);
  }
  return normalizeZero(Number(product));
}

/**
 * 定點數乘法：(a * b) / FIXED_SCALE（向負無限大取整）。
 * 先驗證原始乘積不超過 2^53 - 1，再進行 floor 除法。
 */
export function mulFixed(a: number, b: number): number {
  const product = mulInt(a, b);
  return divFloor(product, FIXED_SCALE);
}

/** 整數絕對值（驗證安全整數）。 */
export function absInt(value: number): number {
  const safe = assertSafeInteger(value, 'value');
  return safe < 0 ? normalizeZero(-safe) : safe;
}

/** 整數正負號：回傳 -1、0 或 1。 */
export function signInt(value: number): -1 | 0 | 1 {
  const safe = assertSafeInteger(value, 'value');
  if (safe > 0) return 1;
  if (safe < 0) return -1;
  return 0;
}

/** 整數最小值。 */
export function minInt(a: number, b: number): number {
  const safeA = assertSafeInteger(a, 'a');
  const safeB = assertSafeInteger(b, 'b');
  return safeA <= safeB ? safeA : safeB;
}

/** 整數最大值。 */
export function maxInt(a: number, b: number): number {
  const safeA = assertSafeInteger(a, 'a');
  const safeB = assertSafeInteger(b, 'b');
  return safeA >= safeB ? safeA : safeB;
}

/** 整數夾值於 [min, max]。 */
export function clampInt(value: number, min: number, max: number): number {
  const safeValue = assertSafeInteger(value, 'value');
  const safeMin = assertSafeInteger(min, 'min');
  const safeMax = assertSafeInteger(max, 'max');
  if (safeMin > safeMax) {
    throw new Error(`clampInt 範圍無效：min (${safeMin}) > max (${safeMax})`);
  }
  if (safeValue < safeMin) return safeMin;
  if (safeValue > safeMax) return safeMax;
  return safeValue;
}

/**
 * 遞迴斷言物件／陣列中所有數值欄位皆為安全整數（GDD 第 10.9 節每幀整數斷言工具）。
 */
export function assertAllIntegers(value: unknown, path = 'state'): void {
  if (typeof value === 'number') {
    assertSafeInteger(value, path);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertAllIntegers(value[i], `${path}[${i}]`);
    }
    return;
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      assertAllIntegers(record[key], `${path}.${key}`);
    }
  }
}
