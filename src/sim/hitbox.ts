// src/sim/hitbox.ts｜玩家攻擊 Hitbox、AttackInstanceID 去重與一般化目標受擊結算（GDD 第 9.3、10.2 節）。
// 全程純整數定點運算（1px = 256 單位），零浮點數，所有遊戲數值皆由設定檔提供。

import { aabbOverlaps } from './collision';
import { assertSafeInteger } from './fixed';
import { createAabb, type Aabb } from './world';

/** 平 A 階段列舉（起手／判定中／後搖分開記錄，GDD 第 2.1、10.2 節）。 */
export type MeleePhase = 'none' | 'startup' | 'active' | 'recovery';

/** 平 A 階段固定整數代碼（供狀態雜湊依固定整數序列化使用）。 */
export const MELEE_PHASE_IDS: Readonly<Record<MeleePhase, number>> = {
  none: 0,
  startup: 1,
  active: 2,
  recovery: 3,
};

/** 平 A 攻擊方向列舉（橫劈／上劈／下劈，GDD 第 10.2 節）。 */
export type ActiveMeleeDirection = 'horizontal' | 'up' | 'down';

/** 玩家狀態中記錄的平 A 方向（非攻擊中為 'none'）。 */
export type MeleeDirection = 'none' | ActiveMeleeDirection;

/** 平 A 方向固定整數代碼（供狀態雜湊依固定整數序列化使用）。 */
export const MELEE_DIRECTION_IDS: Readonly<Record<MeleeDirection, number>> = {
  none: 0,
  horizontal: 1,
  up: 2,
  down: 3,
};

/** 玩家作用中攻擊判定框（定點整數 AABB ＋ 傷害 ＋ 唯一 AttackInstanceID）。 */
export interface AttackHitbox {
  readonly box: Aabb;
  readonly damage: number;
  readonly attackInstanceId: number;
  readonly direction: ActiveMeleeDirection;
  readonly comboStep: number;
}

/** 一般化可被玩家攻擊命中的目標（供單元測試假目標或未來 T-12 Boss 統一接入）。 */
export interface AttackTarget {
  /** 目標唯一正整數識別碼。 */
  readonly id: number;
  /** 目標受擊框（定點整數 AABB）。 */
  readonly box: Aabb;
  /** 目標端已知曾命中的 AttackInstanceID 清單（選填；與玩家端 hitTargetIds 雙重去重）。 */
  readonly hitAttackInstanceIds?: readonly number[];
}

/** 單次玩家攻擊命中目標的附加輸出紀錄（不屬於模擬狀態、不納入狀態雜湊）。 */
export interface AttackHitResult {
  readonly frame: number;
  readonly targetId: number;
  readonly attackInstanceId: number;
  readonly damage: number;
  readonly comboStep: number;
  readonly direction: ActiveMeleeDirection;
  /** 該次命中是否觸發下劈回彈與空中一般衝刺重置。 */
  readonly triggeredDownBounce: boolean;
}

/** 驗證 AttackHitbox 所有數值欄位皆為合法安全整數。 */
export function assertAttackHitbox(hitbox: AttackHitbox): AttackHitbox {
  const safeBox = createAabb(
    hitbox.box.x,
    hitbox.box.y,
    hitbox.box.width,
    hitbox.box.height,
  );
  const safeDamage = assertSafeInteger(hitbox.damage, 'attackHitbox.damage');
  if (safeDamage < 0) {
    throw new Error(`AttackHitbox.damage 不可為負數，實際值：${safeDamage}`);
  }
  const safeAttackId = assertSafeInteger(
    hitbox.attackInstanceId,
    'attackHitbox.attackInstanceId',
  );
  if (safeAttackId <= 0) {
    throw new Error(`AttackHitbox.attackInstanceId 必須為正整數，實際值：${safeAttackId}`);
  }
  const safeComboStep = assertSafeInteger(hitbox.comboStep, 'attackHitbox.comboStep');
  if (safeComboStep <= 0) {
    throw new Error(`AttackHitbox.comboStep 必須為正整數，實際值：${safeComboStep}`);
  }
  if (
    hitbox.direction !== 'horizontal' &&
    hitbox.direction !== 'up' &&
    hitbox.direction !== 'down'
  ) {
    throw new Error(`AttackHitbox.direction 無效：${String(hitbox.direction)}`);
  }
  return {
    box: safeBox,
    damage: safeDamage,
    attackInstanceId: safeAttackId,
    direction: hitbox.direction,
    comboStep: safeComboStep,
  };
}

/** 建立並驗證玩家作用中攻擊判定框。 */
export function createAttackHitbox(
  box: Aabb,
  damage: number,
  attackInstanceId: number,
  direction: ActiveMeleeDirection,
  comboStep: number,
): AttackHitbox {
  return assertAttackHitbox({
    box,
    damage,
    attackInstanceId,
    direction,
    comboStep,
  });
}

/** 驗證一般化攻擊目標所有數值欄位皆為合法安全整數。 */
export function assertAttackTarget(target: AttackTarget): AttackTarget {
  const safeId = assertSafeInteger(target.id, 'attackTarget.id');
  const safeBox = createAabb(
    target.box.x,
    target.box.y,
    target.box.width,
    target.box.height,
  );
  const hitIds: number[] = [];
  if (target.hitAttackInstanceIds !== undefined) {
    for (let i = 0; i < target.hitAttackInstanceIds.length; i++) {
      hitIds.push(
        assertSafeInteger(
          target.hitAttackInstanceIds[i],
          `attackTarget.hitAttackInstanceIds[${i}]`,
        ),
      );
    }
  }
  return {
    id: safeId,
    box: safeBox,
    hitAttackInstanceIds: hitIds,
  };
}

/** 建立並驗證一般化攻擊目標。 */
export function createAttackTarget(
  id: number,
  box: Aabb,
  hitAttackInstanceIds: readonly number[] = [],
): AttackTarget {
  return assertAttackTarget({
    id,
    box,
    hitAttackInstanceIds,
  });
}

/** 檢查整數陣列中是否已包含指定識別碼。 */
export function containsIntId(ids: readonly number[], targetId: number): boolean {
  const safeId = assertSafeInteger(targetId, 'targetId');
  for (let i = 0; i < ids.length; i++) {
    if (ids[i] === safeId) {
      return true;
    }
  }
  return false;
}

/**
 * 針對單一作用中攻擊判定框與目標清單進行純函式碰撞與 AttackInstanceID 去重檢查。
 * 同一攻擊實例（attackInstanceId）不會重複命中同一目標（同時檢查玩家端 alreadyHitTargetIds 與目標端 hitAttackInstanceIds）。
 * 回傳本幀新命中的所有目標（維持傳入目標陣列順序）。
 */
export function findNewHitboxTargetHits(
  hitbox: AttackHitbox,
  targets: readonly AttackTarget[],
  alreadyHitTargetIds: readonly number[],
): readonly AttackTarget[] {
  const safeHitbox = assertAttackHitbox(hitbox);
  const newlyHit: AttackTarget[] = [];

  for (let i = 0; i < targets.length; i++) {
    const target = assertAttackTarget(targets[i]);
    // 玩家端已命中過該目標：跳過
    if (containsIntId(alreadyHitTargetIds, target.id)) {
      continue;
    }
    // 目標端已記錄過同一 AttackInstanceID：跳過
    if (
      target.hitAttackInstanceIds !== undefined &&
      containsIntId(target.hitAttackInstanceIds, safeHitbox.attackInstanceId)
    ) {
      continue;
    }
    if (!aabbOverlaps(safeHitbox.box, target.box)) {
      continue;
    }
    newlyHit.push(target);
  }

  return newlyHit;
}
