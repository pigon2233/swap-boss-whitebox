// tests/helpers/fake-target.ts｜T-08 測試用假目標注入工具（不依賴後續卡片之 Boss 系統）。

import { pxToFixed } from '../../src/sim/fixed';
import {
  createAttackTarget,
  type AttackHitResult,
  type AttackTarget,
} from '../../src/sim/hitbox';
import type { PlayerState } from '../../src/sim/state';
import { createAabb, type Aabb } from '../../src/sim/world';

/** 測試用假目標不可變狀態（追蹤血量、累計傷害、命中次數與已命中 AttackInstanceID）。 */
export interface FakeTarget {
  readonly id: number;
  readonly box: Aabb;
  readonly hp: number;
  readonly totalDamageTaken: number;
  readonly hitCount: number;
  readonly hitAttackInstanceIds: readonly number[];
}

/** 建立明確位置假目標的參數。 */
export interface FakeTargetOptions {
  readonly id: number;
  readonly box: Aabb;
  readonly hp?: number;
}

/** 相對於玩家建立假目標的快捷參數。 */
export interface RelativeFakeTargetOptions {
  readonly id: number;
  readonly hp?: number;
  /** 與玩家邊緣距離（像素整數，預設 10px）。 */
  readonly distancePx?: number;
  /** 目標寬度（像素整數，預設 32px）。 */
  readonly widthPx?: number;
  /** 目標高度（像素整數，預設 40px）。 */
  readonly heightPx?: number;
}

/** 建立明確指定判定框之假目標。 */
export function createFakeTarget(options: FakeTargetOptions): FakeTarget {
  const hp = options.hp ?? 20;
  return {
    id: options.id,
    box: createAabb(options.box.x, options.box.y, options.box.width, options.box.height),
    hp,
    totalDamageTaken: 0,
    hitCount: 0,
    hitAttackInstanceIds: [],
  };
}

/** 在玩家面朝前方建立可被橫劈命中的假目標。 */
export function createFakeTargetInFrontOf(
  player: PlayerState,
  options: RelativeFakeTargetOptions,
): FakeTarget {
  const dist = pxToFixed(options.distancePx ?? 10);
  const w = pxToFixed(options.widthPx ?? 32);
  const h = pxToFixed(options.heightPx ?? 40);
  const x = player.facing === 1 ? player.x + player.width + dist : player.x - dist - w;
  const y = player.y;
  return createFakeTarget({
    id: options.id,
    box: createAabb(x, y, w, h),
    hp: options.hp,
  });
}

/** 在玩家頭頂上方建立可被上劈命中的假目標。 */
export function createFakeTargetAbove(
  player: PlayerState,
  options: RelativeFakeTargetOptions,
): FakeTarget {
  const dist = pxToFixed(options.distancePx ?? 10);
  const w = pxToFixed(options.widthPx ?? 32);
  const h = pxToFixed(options.heightPx ?? 32);
  const x = player.x;
  const y = player.y - dist - h;
  return createFakeTarget({
    id: options.id,
    box: createAabb(x, y, w, h),
    hp: options.hp,
  });
}

/** 在玩家腳下建立可被下劈命中的假目標。 */
export function createFakeTargetBelow(
  player: PlayerState,
  options: RelativeFakeTargetOptions,
): FakeTarget {
  const dist = pxToFixed(options.distancePx ?? 10);
  const w = pxToFixed(options.widthPx ?? 32);
  const h = pxToFixed(options.heightPx ?? 32);
  const x = player.x;
  const y = player.y + player.height + dist;
  return createFakeTarget({
    id: options.id,
    box: createAabb(x, y, w, h),
    hp: options.hp,
  });
}

/** 將單一假目標轉換為 step 可接受的一般化 AttackTarget。 */
export function toAttackTarget(target: FakeTarget): AttackTarget {
  return createAttackTarget(target.id, target.box, target.hitAttackInstanceIds);
}

/** 將假目標清單轉換為 step 可接受的一般化 AttackTarget 清單。 */
export function toAttackTargets(targets: readonly FakeTarget[]): readonly AttackTarget[] {
  return targets.map(toAttackTarget);
}

/**
 * 純函式：將本幀 step 回傳的 attackHits 套用到假目標清單，更新各目標血量與命中紀錄。
 */
export function applyAttackHitsToTargets(
  targets: readonly FakeTarget[],
  hits: readonly AttackHitResult[],
): readonly FakeTarget[] {
  if (hits.length === 0) {
    return targets;
  }
  return targets.map((target) => {
    let hp = target.hp;
    let totalDamageTaken = target.totalDamageTaken;
    let hitCount = target.hitCount;
    const hitIds = [...target.hitAttackInstanceIds];

    for (let i = 0; i < hits.length; i++) {
      const hit = hits[i];
      if (hit.targetId !== target.id) {
        continue;
      }
      hp = Math.max(0, hp - hit.damage);
      totalDamageTaken += hit.damage;
      hitCount += 1;
      hitIds.push(hit.attackInstanceId);
    }

    return {
      ...target,
      hp,
      totalDamageTaken,
      hitCount,
      hitAttackInstanceIds: hitIds,
    };
  });
}
