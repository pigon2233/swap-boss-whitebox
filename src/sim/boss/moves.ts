// src/sim/boss/moves.ts｜資料驅動的木樁 Boss 五招原型規格表（GDD 第 5、8、10.7 節）。
// 全程純整數定點運算（1px = 256 單位），零浮點數，所有幀數／尺寸／傷害／速度／半徑皆從 TunablesConfig 讀取。

import type { TunablesConfig } from '../config';
import { assertSafeInteger } from '../fixed';

/** 木樁 Boss 五招原型唯一識別碼。 */
export type BossMoveId =
  | 'floor_sweep'
  | 'triple_dash'
  | 'marker_wipe_wave'
  | 'landing_trap'
  | 'ultimate_recovery';

/** 無執行中招式之固定整數雜湊代碼（結構常數）。 */
export const BOSS_MOVE_NONE_ID = 0;

/** 五招固定整數雜湊代碼（依固定順序編碼，供 hashSimState 序列化使用）。 */
export const BOSS_MOVE_IDS: Readonly<Record<BossMoveId, number>> = {
  floor_sweep: 1,
  triple_dash: 2,
  marker_wipe_wave: 3,
  landing_trap: 4,
  ultimate_recovery: 5,
};

/** 排程器可依權重抽取的四個主招式固定順序（對應 config.boss.scheduleWeights 索引 0..3）。 */
export const SCHEDULABLE_BOSS_MOVES: readonly BossMoveId[] = [
  'floor_sweep',
  'triple_dash',
  'marker_wipe_wave',
  'landing_trap',
];

/** 招式對紀錄點之特殊效果種類（對應 GDD 第 8 節 BossMove.markerEffect）。 */
export type BossMarkerEffectKind = 'none' | 'wipe_in_radius' | 'target_latest_marker';

/** 招式判定幾何類型。 */
export type BossHitboxShapeKind =
  | 'none'
  | 'floor_band'
  | 'boss_front'
  | 'circle_from_boss_foot'
  | 'target_centered_box';

/** 資料驅動的單一 Boss 招式完整規格（由 TunablesConfig 動態組裝）。 */
export interface BossMoveSpec {
  readonly id: BossMoveId;
  /** 前搖（預兆）幀數。 */
  readonly telegraphFrames: number;
  /** 單段判定幀數（多段招式為每段幀數；無判定招式為 0）。 */
  readonly activeFrames: number;
  /** 後搖（收招硬直）幀數。 */
  readonly recoveryFrames: number;
  /** 判定段數（一般招式為 1，連三段突進讀自 hitCount，大招收招硬直為 0）。 */
  readonly segmentCount: number;
  /** 段與段之間的間隔幀數（非多段招式為 0）。 */
  readonly segmentGapFrames: number;
  /** 單次判定對玩家傷害（格數）。 */
  readonly damage: number;
  /** 判定框幾何類型。 */
  readonly hitboxShape: BossHitboxShapeKind;
  /** 判定框寬度（定點整數；全房間寬或圓形／無判定時為 0）。 */
  readonly hitboxWidth: number;
  /** 判定框高度（定點整數；圓形／無判定時為 0）。 */
  readonly hitboxHeight: number;
  /** 圓形判定與抹點半徑（定點整數；非圓形招式為 0）。 */
  readonly radius: number;
  /** 突進移動速度（定點單位/幀；非突進招式為 0）。 */
  readonly dashSpeed: number;
  /** 紀錄點互動效果。 */
  readonly markerEffect: BossMarkerEffectKind;
  /** 結束後固定銜接之下一招（例如 floor_sweep 固定接 ultimate_recovery；無則 null）。 */
  readonly followUpMove: BossMoveId | null;
  /** 是否計入「不得連續抽到同一招」的上一招紀錄（ultimate_recovery 為 false）。 */
  readonly countsAsLastMove: boolean;
}

/** 驗證非負安全整數。 */
function requireNonNegativeInt(value: number, label: string): number {
  const safe = assertSafeInteger(value, label);
  if (safe < 0) {
    throw new Error(`${label} 不可為負數，實際值：${safe}`);
  }
  return safe;
}

/** 驗證正安全整數。 */
function requirePositiveInt(value: number, label: string): number {
  const safe = assertSafeInteger(value, label);
  if (safe <= 0) {
    throw new Error(`${label} 必須為正整數，實際值：${safe}`);
  }
  return safe;
}

/**
 * 依據 TunablesConfig 組裝單一 Boss 招式的資料驅動規格（純函式，零寫死遊戲數值）。
 */
export function getBossMoveSpec(moveId: BossMoveId, config: TunablesConfig): BossMoveSpec {
  const moves = config.boss.moves;

  if (moveId === 'floor_sweep') {
    const cfg = moves.floorSweep;
    return {
      id: 'floor_sweep',
      telegraphFrames: requireNonNegativeInt(cfg.telegraphFrames, 'boss.moves.floorSweep.telegraphFrames'),
      activeFrames: requireNonNegativeInt(cfg.activeFrames, 'boss.moves.floorSweep.activeFrames'),
      recoveryFrames: requireNonNegativeInt(cfg.recoveryFrames, 'boss.moves.floorSweep.recoveryFrames'),
      segmentCount: 1,
      segmentGapFrames: 0,
      damage: requireNonNegativeInt(cfg.damage, 'boss.moves.floorSweep.damage'),
      hitboxShape: 'floor_band',
      hitboxWidth: 0,
      hitboxHeight: requirePositiveInt(cfg.hitboxHeight, 'boss.moves.floorSweep.hitboxHeight'),
      radius: 0,
      dashSpeed: 0,
      markerEffect: 'none',
      followUpMove: 'ultimate_recovery',
      countsAsLastMove: true,
    };
  }

  if (moveId === 'triple_dash') {
    const cfg = moves.tripleCharge;
    return {
      id: 'triple_dash',
      telegraphFrames: requireNonNegativeInt(cfg.telegraphFrames, 'boss.moves.tripleCharge.telegraphFrames'),
      activeFrames: requireNonNegativeInt(
        cfg.activeFramesPerHit,
        'boss.moves.tripleCharge.activeFramesPerHit',
      ),
      recoveryFrames: requireNonNegativeInt(cfg.recoveryFrames, 'boss.moves.tripleCharge.recoveryFrames'),
      segmentCount: requirePositiveInt(cfg.hitCount, 'boss.moves.tripleCharge.hitCount'),
      segmentGapFrames: requireNonNegativeInt(
        cfg.gapFramesBetweenHits,
        'boss.moves.tripleCharge.gapFramesBetweenHits',
      ),
      damage: requireNonNegativeInt(cfg.damagePerHit, 'boss.moves.tripleCharge.damagePerHit'),
      hitboxShape: 'boss_front',
      hitboxWidth: requirePositiveInt(cfg.hitbox.width, 'boss.moves.tripleCharge.hitbox.width'),
      hitboxHeight: requirePositiveInt(cfg.hitbox.height, 'boss.moves.tripleCharge.hitbox.height'),
      radius: 0,
      dashSpeed: requireNonNegativeInt(cfg.dashSpeed, 'boss.moves.tripleCharge.dashSpeed'),
      markerEffect: 'none',
      followUpMove: null,
      countsAsLastMove: true,
    };
  }

  if (moveId === 'marker_wipe_wave') {
    const cfg = moves.markerEraser;
    return {
      id: 'marker_wipe_wave',
      telegraphFrames: requireNonNegativeInt(cfg.telegraphFrames, 'boss.moves.markerEraser.telegraphFrames'),
      activeFrames: requireNonNegativeInt(cfg.activeFrames, 'boss.moves.markerEraser.activeFrames'),
      recoveryFrames: requireNonNegativeInt(cfg.recoveryFrames, 'boss.moves.markerEraser.recoveryFrames'),
      segmentCount: 1,
      segmentGapFrames: 0,
      damage: requireNonNegativeInt(cfg.damage, 'boss.moves.markerEraser.damage'),
      hitboxShape: 'circle_from_boss_foot',
      hitboxWidth: 0,
      hitboxHeight: 0,
      radius: requireNonNegativeInt(cfg.radius, 'boss.moves.markerEraser.radius'),
      dashSpeed: 0,
      markerEffect: 'wipe_in_radius',
      followUpMove: null,
      countsAsLastMove: true,
    };
  }

  if (moveId === 'landing_trap') {
    const cfg = moves.trapDrop;
    return {
      id: 'landing_trap',
      telegraphFrames: requireNonNegativeInt(cfg.telegraphFrames, 'boss.moves.trapDrop.telegraphFrames'),
      activeFrames: requireNonNegativeInt(cfg.activeFrames, 'boss.moves.trapDrop.activeFrames'),
      recoveryFrames: requireNonNegativeInt(cfg.recoveryFrames, 'boss.moves.trapDrop.recoveryFrames'),
      segmentCount: 1,
      segmentGapFrames: 0,
      damage: requireNonNegativeInt(cfg.damage, 'boss.moves.trapDrop.damage'),
      hitboxShape: 'target_centered_box',
      hitboxWidth: requirePositiveInt(cfg.hitbox.width, 'boss.moves.trapDrop.hitbox.width'),
      hitboxHeight: requirePositiveInt(cfg.hitbox.height, 'boss.moves.trapDrop.hitbox.height'),
      radius: 0,
      dashSpeed: 0,
      markerEffect: 'target_latest_marker',
      followUpMove: null,
      countsAsLastMove: true,
    };
  }

  // ultimate_recovery（大招收招硬直）
  const cfg = moves.ultimateRecovery;
  return {
    id: 'ultimate_recovery',
    telegraphFrames: requireNonNegativeInt(
      cfg.telegraphFrames,
      'boss.moves.ultimateRecovery.telegraphFrames',
    ),
    activeFrames: requireNonNegativeInt(cfg.activeFrames, 'boss.moves.ultimateRecovery.activeFrames'),
    recoveryFrames: requireNonNegativeInt(
      cfg.recoveryFrames,
      'boss.moves.ultimateRecovery.recoveryFrames',
    ),
    segmentCount: 0,
    segmentGapFrames: 0,
    damage: requireNonNegativeInt(cfg.damage, 'boss.moves.ultimateRecovery.damage'),
    hitboxShape: 'none',
    hitboxWidth: 0,
    hitboxHeight: 0,
    radius: 0,
    dashSpeed: 0,
    markerEffect: 'none',
    followUpMove: null,
    countsAsLastMove: false,
  };
}

/** 取得全部五招規格對照表（由 TunablesConfig 即時建構）。 */
export function getAllBossMoveSpecs(
  config: TunablesConfig,
): Readonly<Record<BossMoveId, BossMoveSpec>> {
  return {
    floor_sweep: getBossMoveSpec('floor_sweep', config),
    triple_dash: getBossMoveSpec('triple_dash', config),
    marker_wipe_wave: getBossMoveSpec('marker_wipe_wave', config),
    landing_trap: getBossMoveSpec('landing_trap', config),
    ultimate_recovery: getBossMoveSpec('ultimate_recovery', config),
  };
}
