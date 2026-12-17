// tests/tunables.test.ts｜T-01 驗收：參數檔可載入、所有數值為整數、黄金設定與 config/tunables.json 內容一致。
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// 以本測試檔位置定位專案根目錄（tests/ 的上一層）。
const root = fileURLToPath(new URL('..', import.meta.url));

function loadJson(path: string): unknown {
  return JSON.parse(readFileSync(resolve(root, path), 'utf8'));
}

/** 遞迴檢查：所有數值必須為整數（GDD 第 9.2 節整數運算、第 10.9 節整數斷言）。 */
function assertAllIntegers(value: unknown, path: string): void {
  if (typeof value === 'number') {
    expect(Number.isInteger(value), `${path} 必須為整數，實際值：${value}`).toBe(true);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => assertAllIntegers(item, `${path}[${i}]`));
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      assertAllIntegers(item, `${path}.${key}`);
    }
  }
}

describe('config/tunables.json', () => {
  it('可以載入且為物件', () => {
    const tunables = loadJson('config/tunables.json');
    expect(typeof tunables).toBe('object');
    expect(tunables).not.toBeNull();
  });

  it('所有數值皆為整數（無浮點數）', () => {
    assertAllIntegers(loadJson('config/tunables.json'), 'tunables');
  });
});

describe('tests/fixtures/golden-tunables.json（黃金測試凍結設定）', () => {
  it('可以載入且為物件', () => {
    const golden = loadJson('tests/fixtures/golden-tunables.json');
    expect(typeof golden).toBe('object');
    expect(golden).not.toBeNull();
  });

  it('所有數值皆為整數（無浮點數）', () => {
    assertAllIntegers(loadJson('tests/fixtures/golden-tunables.json'), 'golden');
  });

  it('與 config/tunables.json 內容一致', () => {
    expect(loadJson('tests/fixtures/golden-tunables.json')).toEqual(
      loadJson('config/tunables.json'),
    );
  });
});