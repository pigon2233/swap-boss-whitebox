// tests/hash.test.ts｜T-02 驗收：狀態雜湊穩定性、RNG 納入雜湊、設定檔正規化（鍵順序與 CRLF/LF 無關）。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { canonicalizeConfig, parseTunablesJson } from '../src/sim/config';
import { hashConfig, hashSimState } from '../src/sim/hash';
import { nextRng } from '../src/sim/rng';
import { createInitialSimState, type SimState } from '../src/sim/state';

const root = fileURLToPath(new URL('..', import.meta.url));
const goldenRaw = readFileSync(resolve(root, 'tests/fixtures/golden-tunables.json'), 'utf8');
const goldenConfig = parseTunablesJson(goldenRaw);

describe('模擬狀態雜湊（hashSimState）', () => {
  it('同一狀態多次計算雜湊穩定一致，且相同參數建立的獨立物件雜湊相同', () => {
    const s1 = createInitialSimState(goldenConfig, 42, { x: 2560, y: 5120 });
    const s2 = createInitialSimState(goldenConfig, 42, { x: 2560, y: 5120 });

    const h1a = hashSimState(s1);
    const h1b = hashSimState(s1);
    const h2 = hashSimState(s2);

    expect(h1a).toMatch(/^[0-9a-f]{16}$/);
    expect(h1a).toBe(h1b);
    expect(h1a).toBe(h2);
  });

  it('任意核心欄位或 RNG 內部狀態改變時雜湊必改變', () => {
    const base = createInitialSimState(goldenConfig, 42, { x: 2560, y: 5120 });
    const baseHash = hashSimState(base);

    const steppedRng = nextRng(base.rng).rng;
    const variants: readonly SimState[] = [
      { ...base, frame: base.frame + 1 },
      { ...base, rng: steppedRng },
      { ...base, player: { ...base.player, state: 'Run' } },
      { ...base, player: { ...base.player, stateFrame: 1 } },
      { ...base, player: { ...base.player, x: base.player.x + 1 } },
      { ...base, player: { ...base.player, y: base.player.y - 1 } },
      { ...base, player: { ...base.player, vx: 1024 } },
      { ...base, player: { ...base.player, vy: -2816 } },
      { ...base, player: { ...base.player, facing: -1 } },
      { ...base, player: { ...base.player, hp: base.player.hp - 1 } },
      { ...base, player: { ...base.player, invulnFrames: 12 } },
      { ...base, player: { ...base.player, onGround: true } },
    ];

    const hashes = variants.map((v) => hashSimState(v));
    for (const h of hashes) {
      expect(h).not.toBe(baseHash);
    }
    // 所有單欄變異產生的雜湊彼此不同
    expect(new Set([baseHash, ...hashes]).size).toBe(variants.length + 1);
  });

  it('模擬狀態混入浮點數時於雜湊階段觸發每幀整數斷言並拋錯', () => {
    const base = createInitialSimState(goldenConfig, 42);
    const broken: SimState = {
      ...base,
      player: {
        ...base.player,
        x: 12.5,
      },
    };
    expect(() => hashSimState(broken)).toThrow();
  });
});

describe('設定檔雜湊（hashConfig）', () => {
  it('鍵順序不同的同一設定得到完全相同的正規化輸出與雜湊', () => {
    const jsonA = `{
  "z": 10,
  "a": { "second": 2, "first": 1 },
  "arr": [{ "b": 2, "a": 1 }, 3]
}`;
    const jsonB = `{
  "arr": [{ "a": 1, "b": 2 }, 3],
  "a": { "first": 1, "second": 2 },
  "z": 10
}`;

    expect(canonicalizeConfig(jsonA)).toBe(canonicalizeConfig(jsonB));
    expect(hashConfig(jsonA)).toBe(hashConfig(jsonB));
  });

  it('CRLF、LF 與 CR 換行不同的同一設定（含字串內換行）得到相同雜湊', () => {
    const withLf = '{\n  "meta": {\n    "fps": 60,\n    "note": "line1\\nline2"\n  }\n}\n';
    const withCrlf = '{\r\n  "meta": {\r\n    "fps": 60,\r\n    "note": "line1\\r\\nline2"\r\n  }\r\n}\r\n';
    const withCr = '{\r  "meta": {\r    "fps": 60,\r    "note": "line1\\rline2"\r  }\r}\r';
    const minified = '{"meta":{"note":"line1\\nline2","fps":60}}';

    const hLf = hashConfig(withLf);
    expect(hashConfig(withCrlf)).toBe(hLf);
    expect(hashConfig(withCr)).toBe(hLf);
    expect(hashConfig(minified)).toBe(hLf);
  });

  it('實際 golden-tunables.json 字串與已解析物件雜湊相同，改動任一數值後雜湊不同', () => {
    const hashFromRaw = hashConfig(goldenRaw);
    const hashFromCrlfRaw = hashConfig(goldenRaw.replace(/\r?\n/g, '\r\n'));
    const hashFromObj = hashConfig(goldenConfig);

    expect(hashFromRaw).toMatch(/^[0-9a-f]{16}$/);
    expect(hashFromCrlfRaw).toBe(hashFromRaw);
    expect(hashFromObj).toBe(hashFromRaw);

    const modified = {
      ...goldenConfig,
      dash: {
        ...goldenConfig.dash,
        iDash: {
          ...goldenConfig.dash.iDash,
          cooldownFrames: goldenConfig.dash.iDash.cooldownFrames + 1,
        },
      },
    };
    expect(hashConfig(modified)).not.toBe(hashFromRaw);
  });
});
