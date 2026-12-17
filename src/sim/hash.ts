// src/sim/hash.ts｜唯一狀態雜湊與設定檔雜湊模組（GDD 第 10.9 節）。
// 狀態雜湊依固定欄位順序直接以整數序列化，不採用字串化物件的方式。

import { canonicalizeConfig } from './config';
import { assertSafeInteger } from './fixed';
import { assertSimStateIntegers, PLAYER_STATE_IDS, type SimState } from './state';

// FNV-1a 64-bit 標準雜湊常數（演算法結構常數）。
const FNV_OFFSET_BASIS_64 = 0xcbf29ce484222325n;
const FNV_PRIME_64 = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;
const BYTE_MASK_BIGINT = 0xffn;
const BYTE_SHIFT_BIGINT = 8n;
const INT64_BYTE_COUNT = 8;
const HEX_RADIX = 16;
const HEX_DIGEST_LENGTH = 16;

// UTF-8 編碼結構常數（純 JS 編碼，不依賴瀏覽器或 Node 執行期 API）。
const UTF8_1BYTE_MAX = 0x7f;
const UTF8_2BYTE_MAX = 0x7ff;
const UTF8_3BYTE_MAX = 0xffff;
const UTF8_LEAD_2 = 0xc0;
const UTF8_LEAD_3 = 0xe0;
const UTF8_LEAD_4 = 0xf0;
const UTF8_CONT = 0x80;
const UTF8_CONT_MASK = 0x3f;
const SHIFT_6 = 6;
const SHIFT_12 = 12;
const SHIFT_18 = 18;
const SURROGATE_HIGH_MIN = 0xd800;
const SURROGATE_HIGH_MAX = 0xdbff;
const SURROGATE_LOW_MIN = 0xdc00;
const SURROGATE_LOW_MAX = 0xdfff;
const SURROGATE_BASE = 0x10000;
const SHIFT_10 = 10;

/** 64-bit FNV-1a 串流雜湊寫入器（純 BigInt 運算，無外部依賴）。 */
class Fnv1a64Writer {
  private hash: bigint = FNV_OFFSET_BASIS_64;

  writeByte(byte: number): void {
    this.hash ^= BigInt(byte) & BYTE_MASK_BIGINT;
    this.hash = (this.hash * FNV_PRIME_64) & MASK_64;
  }

  writeBool(value: boolean): void {
    this.writeByte(value ? 1 : 0);
  }

  /** 以固定 8 位元組 little-endian 二補數寫入安全整數，避免欄位邊界碰撞。 */
  writeInt(value: number, label = 'hashInt'): void {
    const safe = assertSafeInteger(value, label);
    let unsigned = BigInt.asUintN(64, BigInt(safe));
    for (let i = 0; i < INT64_BYTE_COUNT; i++) {
      this.writeByte(Number(unsigned & BYTE_MASK_BIGINT));
      unsigned >>= BYTE_SHIFT_BIGINT;
    }
  }

  /** 將字串依標準 UTF-8 位元組序列寫入雜湊。 */
  writeUtf8(text: string): void {
    for (let i = 0; i < text.length; i++) {
      let codePoint = text.charCodeAt(i);
      if (
        codePoint >= SURROGATE_HIGH_MIN &&
        codePoint <= SURROGATE_HIGH_MAX &&
        i + 1 < text.length
      ) {
        const low = text.charCodeAt(i + 1);
        if (low >= SURROGATE_LOW_MIN && low <= SURROGATE_LOW_MAX) {
          codePoint =
            SURROGATE_BASE +
            ((codePoint - SURROGATE_HIGH_MIN) << SHIFT_10) +
            (low - SURROGATE_LOW_MIN);
          i += 1;
        }
      }

      if (codePoint <= UTF8_1BYTE_MAX) {
        this.writeByte(codePoint);
      } else if (codePoint <= UTF8_2BYTE_MAX) {
        this.writeByte(UTF8_LEAD_2 | (codePoint >> SHIFT_6));
        this.writeByte(UTF8_CONT | (codePoint & UTF8_CONT_MASK));
      } else if (codePoint <= UTF8_3BYTE_MAX) {
        this.writeByte(UTF8_LEAD_3 | (codePoint >> SHIFT_12));
        this.writeByte(UTF8_CONT | ((codePoint >> SHIFT_6) & UTF8_CONT_MASK));
        this.writeByte(UTF8_CONT | (codePoint & UTF8_CONT_MASK));
      } else {
        this.writeByte(UTF8_LEAD_4 | (codePoint >> SHIFT_18));
        this.writeByte(UTF8_CONT | ((codePoint >> SHIFT_12) & UTF8_CONT_MASK));
        this.writeByte(UTF8_CONT | ((codePoint >> SHIFT_6) & UTF8_CONT_MASK));
        this.writeByte(UTF8_CONT | (codePoint & UTF8_CONT_MASK));
      }
    }
  }

  digestHex(): string {
    return this.hash.toString(HEX_RADIX).padStart(HEX_DIGEST_LENGTH, '0');
  }
}

/**
 * 計算模擬狀態的確定性雜湊（全專案唯一實作點）。
 * 依固定欄位順序直接序列化整數與布林值，並納入 RNG 內部狀態（GDD 第 10.9 節）。
 */
export function hashSimState(state: SimState): string {
  assertSimStateIntegers(state);

  const writer = new Fnv1a64Writer();
  writer.writeInt(state.frame, 'state.frame');
  writer.writeInt(state.rng.seed, 'state.rng.seed');
  writer.writeInt(state.rng.state, 'state.rng.state');

  const p = state.player;
  const stateId = PLAYER_STATE_IDS[p.state];
  writer.writeInt(stateId, 'state.player.state');
  writer.writeInt(p.stateFrame, 'state.player.stateFrame');
  writer.writeInt(p.x, 'state.player.x');
  writer.writeInt(p.y, 'state.player.y');
  writer.writeInt(p.vx, 'state.player.vx');
  writer.writeInt(p.vy, 'state.player.vy');
  writer.writeInt(p.width, 'state.player.width');
  writer.writeInt(p.height, 'state.player.height');
  writer.writeInt(p.facing, 'state.player.facing');
  writer.writeInt(p.hp, 'state.player.hp');
  writer.writeInt(p.invulnFrames, 'state.player.invulnFrames');
  writer.writeBool(p.onGround);

  return writer.digestHex();
}

/**
 * 計算設定檔雜湊：解析 JSON、依排序鍵重新序列化、換行正規化為 LF 後計算 64-bit FNV-1a 雜湊（GDD 第 10.9 節）。
 * 接受 JSON 原文字串或已解析物件。
 */
export function hashConfig(input: string | unknown): string {
  const canonical = canonicalizeConfig(input);
  const writer = new Fnv1a64Writer();
  writer.writeUtf8(canonical);
  return writer.digestHex();
}
