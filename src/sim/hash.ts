// src/sim/hash.ts｜唯一狀態雜湊與設定檔雜湊模組（GDD 第 10.9 節）。
// 狀態雜湊依固定欄位順序直接以整數序列化，不採用字串化物件的方式。

import { BOSS_PHASE_IDS } from './boss/boss';
import { BOSS_MOVE_IDS, BOSS_MOVE_NONE_ID } from './boss/moves';
import { BUFFERED_ACTION_IDS } from './buffer';
import { canonicalizeConfig } from './config';
import { assertSafeInteger } from './fixed';
import { MELEE_DIRECTION_IDS, MELEE_PHASE_IDS } from './hitbox';
import {
  assertSimStateIntegers,
  DASH_PHASE_IDS,
  PLAYER_STATE_IDS,
  type SimState,
} from './state';

// FNV-1a 64-bit 標準雜湊常數（演算法結構常數）。
const FNV_OFFSET_BASIS_64 = 0xcbf29ce484222325n;
const FNV_PRIME_64 = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;
const BYTE_MASK_BIGINT = 0xffn;
const BYTE_SHIFT_BIGINT = 8n;
const INT64_BYTE_COUNT = 8;
const HEX_RADIX = 16;
/** 64-bit 十六進位雜湊摘要固定長度（結構常數）。 */
export const HASH_HEX_LENGTH = 16;
const BUFFERED_ACTION_NONE_ID = 0;

/** 驗證字串是否為合法的 16 位小寫十六進位雜湊摘要。 */
export function isValidHashHex(value: unknown): value is string {
  return typeof value === 'string' && value.length === HASH_HEX_LENGTH && /^[0-9a-f]+$/.test(value);
}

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
    return this.hash.toString(HEX_RADIX).padStart(HASH_HEX_LENGTH, '0');
  }
}

/**
 * 計算模擬狀態的確定性雜湊（全專案唯一實作點）。
 * 依固定欄位順序直接序列化全部 SimState 與 PlayerState 欄位（含 RNG、輸入緩衝、
 * 牆面接觸、土狼與蹬牆鎖定計數、戰鬥狀態、出生點與已命中攻擊實例 ID 清單），
 * 不使用物件字串化（GDD 第 10.9 節）。
 */
export function hashSimState(state: SimState): string {
  assertSimStateIntegers(state);

  const writer = new Fnv1a64Writer();

  // 1. 頂層幀號、頓幀計數、RNG 狀態與輸入相關欄位（固定順序）
  writer.writeInt(state.frame, 'state.frame');
  writer.writeInt(state.hitstopFrames, 'state.hitstopFrames');
  writer.writeBool(state.hitstopJumpReleased);
  writer.writeInt(state.rng.seed, 'state.rng.seed');
  writer.writeInt(state.rng.state, 'state.rng.state');
  writer.writeInt(state.prevInputMask, 'state.prevInputMask');

  const buf = state.inputBuffer;
  const bufferedActionId =
    buf.action === null ? BUFFERED_ACTION_NONE_ID : BUFFERED_ACTION_IDS[buf.action];
  if (bufferedActionId === undefined) {
    throw new Error(`未知的輸入緩衝動作：${String(buf.action)}`);
  }
  writer.writeInt(bufferedActionId, 'state.inputBuffer.action');
  writer.writeInt(buf.ttl, 'state.inputBuffer.ttl');
  writer.writeInt(buf.pressedFrame, 'state.inputBuffer.pressedFrame');

  // 2. 戰鬥狀態、實例計數器與白盒出生點
  writer.writeBool(state.inCombat);
  writer.writeInt(state.nextAttackInstanceId, 'state.nextAttackInstanceId');
  writer.writeInt(state.nextMarkerId, 'state.nextMarkerId');
  writer.writeInt(state.spawn.x, 'state.spawn.x');
  writer.writeInt(state.spawn.y, 'state.spawn.y');

  // 2b. 場上紀錄點清單（T-09／T-11F：先寫長度再逐筆寫入全部欄位含固定槽位 slot，防止邊界碰撞）
  writer.writeInt(state.markers.length, 'state.markers.length');
  for (let i = 0; i < state.markers.length; i++) {
    const m = state.markers[i];
    writer.writeInt(m.id, `state.markers[${i}].id`);
    writer.writeInt(m.slot, `state.markers[${i}].slot`);
    writer.writeInt(m.x, `state.markers[${i}].x`);
    writer.writeInt(m.y, `state.markers[${i}].y`);
    writer.writeInt(m.usesLeft, `state.markers[${i}].usesLeft`);
    writer.writeInt(m.placedFrame, `state.markers[${i}].placedFrame`);
  }

  // 3. 玩家核心狀態、移動接觸／計時器與已命中攻擊實例 ID 清單
  const p = state.player;
  const stateId = PLAYER_STATE_IDS[p.state];
  if (stateId === undefined) {
    throw new Error(`未知的玩家狀態：${String(p.state)}`);
  }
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
  writer.writeBool(p.onWallLeft);
  writer.writeBool(p.onWallRight);
  writer.writeInt(p.coyoteFrames, 'state.player.coyoteFrames');
  writer.writeBool(p.jumpCutApplied);
  writer.writeInt(p.wallJumpLockFrames, 'state.player.wallJumpLockFrames');
  writer.writeInt(p.wallJumpLockDir, 'state.player.wallJumpLockDir');

  // 變動長度陣列先寫入長度再逐元素寫入，防止與後續欄位發生邊界碰撞
  writer.writeInt(p.hitAttackInstanceIds.length, 'state.player.hitAttackInstanceIds.length');
  for (let i = 0; i < p.hitAttackInstanceIds.length; i++) {
    writer.writeInt(p.hitAttackInstanceIds[i], `state.player.hitAttackInstanceIds[${i}]`);
  }

  // 4. 玩家近戰三段平 A 子狀態（T-08）
  const meleePhaseId = MELEE_PHASE_IDS[p.melee.phase];
  if (meleePhaseId === undefined) {
    throw new Error(`未知的平 A 階段：${String(p.melee.phase)}`);
  }
  const meleeDirId = MELEE_DIRECTION_IDS[p.melee.direction];
  if (meleeDirId === undefined) {
    throw new Error(`未知的平 A 方向：${String(p.melee.direction)}`);
  }
  writer.writeInt(meleePhaseId, 'state.player.melee.phase');
  writer.writeInt(meleeDirId, 'state.player.melee.direction');
  writer.writeInt(p.melee.comboStep, 'state.player.melee.comboStep');
  writer.writeInt(p.melee.attackInstanceId, 'state.player.melee.attackInstanceId');
  writer.writeBool(p.melee.comboQueued);
  writer.writeBool(p.melee.downBounceApplied);
  writer.writeInt(p.melee.hitTargetIds.length, 'state.player.melee.hitTargetIds.length');
  for (let i = 0; i < p.melee.hitTargetIds.length; i++) {
    writer.writeInt(p.melee.hitTargetIds[i], `state.player.melee.hitTargetIds[${i}]`);
  }

  // 5. 玩家同鍵雙模衝刺子狀態（T-08）
  const dashPhaseId = DASH_PHASE_IDS[p.dash.phase];
  if (dashPhaseId === undefined) {
    throw new Error(`未知的衝刺階段：${String(p.dash.phase)}`);
  }
  writer.writeInt(dashPhaseId, 'state.player.dash.phase');
  writer.writeInt(p.dash.direction, 'state.player.dash.direction');
  writer.writeInt(p.dash.iDashCooldownFrames, 'state.player.dash.iDashCooldownFrames');
  writer.writeInt(p.dash.normalDashCooldownFrames, 'state.player.dash.normalDashCooldownFrames');
  writer.writeInt(p.dash.airNormalDashUsesLeft, 'state.player.dash.airNormalDashUsesLeft');

  // 6. 玩家作用中攻擊判定框清單（T-08）
  writer.writeInt(p.activeHitboxes.length, 'state.player.activeHitboxes.length');
  for (let i = 0; i < p.activeHitboxes.length; i++) {
    const hb = p.activeHitboxes[i];
    const hbDirId = MELEE_DIRECTION_IDS[hb.direction];
    if (hbDirId === undefined) {
      throw new Error(`未知的作用中判定框方向：${String(hb.direction)}`);
    }
    writer.writeInt(hb.box.x, `state.player.activeHitboxes[${i}].box.x`);
    writer.writeInt(hb.box.y, `state.player.activeHitboxes[${i}].box.y`);
    writer.writeInt(hb.box.width, `state.player.activeHitboxes[${i}].box.width`);
    writer.writeInt(hb.box.height, `state.player.activeHitboxes[${i}].box.height`);
    writer.writeInt(hb.damage, `state.player.activeHitboxes[${i}].damage`);
    writer.writeInt(hb.attackInstanceId, `state.player.activeHitboxes[${i}].attackInstanceId`);
    writer.writeInt(hbDirId, `state.player.activeHitboxes[${i}].direction`);
    writer.writeInt(hb.comboStep, `state.player.activeHitboxes[${i}].comboStep`);
  }

  // 7. 玩家放置紀錄點冷卻計數器（T-09）
  writer.writeInt(
    p.placeMarkerCooldownFrames,
    'state.player.placeMarkerCooldownFrames',
  );

  // 8. 玩家 4F 換位傳送與間隔子狀態（T-10）
  writer.writeInt(p.swap.intervalFrames, 'state.player.swap.intervalFrames');
  writer.writeInt(p.swap.targetMarkerId, 'state.player.swap.targetMarkerId');
  writer.writeInt(p.swap.originX, 'state.player.swap.originX');
  writer.writeInt(p.swap.originY, 'state.player.swap.originY');
  writer.writeInt(p.swap.originFootX, 'state.player.swap.originFootX');
  writer.writeInt(p.swap.originFootY, 'state.player.swap.originFootY');
  writer.writeInt(p.swap.targetX, 'state.player.swap.targetX');
  writer.writeInt(p.swap.targetY, 'state.player.swap.targetY');
  writer.writeInt(p.swap.savedVx, 'state.player.swap.savedVx');
  writer.writeInt(p.swap.savedVy, 'state.player.swap.savedVy');
  writer.writeBool(p.swap.movedToTarget);
  writer.writeBool(p.swap.hazardHitApplied);
  writer.writeBool(p.swap.pendingHit);
  writer.writeBool(p.swap.pendingHitFatal);
  writer.writeInt(p.swap.pendingKnockbackDir, 'state.player.swap.pendingKnockbackDir');

  // 9. 木樁 Boss 狀態（T-12：依固定欄位順序序列化全部整數／代碼／布林與陣列欄位）
  const b = state.boss;
  const bossPhaseId = BOSS_PHASE_IDS[b.phase];
  if (bossPhaseId === undefined) {
    throw new Error(`未知的 Boss 階段：${String(b.phase)}`);
  }
  const currentMoveId =
    b.currentMove === null ? BOSS_MOVE_NONE_ID : BOSS_MOVE_IDS[b.currentMove];
  if (currentMoveId === undefined) {
    throw new Error(`未知的 Boss 目前招式：${String(b.currentMove)}`);
  }
  const lastMoveId =
    b.lastScheduledMove === null ? BOSS_MOVE_NONE_ID : BOSS_MOVE_IDS[b.lastScheduledMove];
  if (lastMoveId === undefined) {
    throw new Error(`未知的 Boss 上次排程招式：${String(b.lastScheduledMove)}`);
  }
  writer.writeInt(b.x, 'state.boss.x');
  writer.writeInt(b.y, 'state.boss.y');
  writer.writeInt(b.width, 'state.boss.width');
  writer.writeInt(b.height, 'state.boss.height');
  writer.writeInt(b.facing, 'state.boss.facing');
  writer.writeInt(b.hp, 'state.boss.hp');
  writer.writeInt(b.maxHp, 'state.boss.maxHp');
  writer.writeInt(bossPhaseId, 'state.boss.phase');
  writer.writeInt(b.phaseFrame, 'state.boss.phaseFrame');
  writer.writeInt(currentMoveId, 'state.boss.currentMove');
  writer.writeInt(lastMoveId, 'state.boss.lastScheduledMove');
  writer.writeInt(b.segmentIndex, 'state.boss.segmentIndex');
  writer.writeInt(b.attackInstanceId, 'state.boss.attackInstanceId');
  writer.writeInt(b.targetX, 'state.boss.targetX');
  writer.writeInt(b.targetY, 'state.boss.targetY');
  writer.writeBool(b.markerWipeApplied);
  writer.writeInt(b.hitByAttackInstanceIds.length, 'state.boss.hitByAttackInstanceIds.length');
  for (let i = 0; i < b.hitByAttackInstanceIds.length; i++) {
    writer.writeInt(b.hitByAttackInstanceIds[i], `state.boss.hitByAttackInstanceIds[${i}]`);
  }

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
