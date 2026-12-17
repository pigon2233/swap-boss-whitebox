// tests/helpers/fake-hit.ts｜T-05 測試用假傷害來源注入工具（不依賴後續卡片之 Boss 或攻擊系統）。

import { createDamageSource, getPlayerHurtbox, type DamageSource } from '../../src/sim/damage';
import { pxToFixed } from '../../src/sim/fixed';
import type { PlayerState } from '../../src/sim/state';
import { aabbCenterX, createAabb, type Aabb } from '../../src/sim/world';

/** 建立一般化假傷害來源的參數。 */
export interface FakeHitOptions {
  readonly box: Aabb;
  readonly damage: number;
  readonly attackInstanceId: number;
  readonly sourceCenterX?: number;
}

/** 依玩家位置快捷建立重疊假傷害來源的參數。 */
export interface FakeHitOnPlayerOptions {
  readonly damage: number;
  readonly attackInstanceId: number;
  /** 攻擊來源中心相對於玩家中心的位置：right（右側）、left（左側）、center（完全同中心 x）。 */
  readonly side?: 'right' | 'left' | 'center';
  /** 來源中心水平偏移量（像素整數，預設 20px；side === 'center' 時忽略）。 */
  readonly offsetPx?: number;
}

/** 建立明確指定判定框與屬性的假傷害來源。 */
export function createFakeHit(options: FakeHitOptions): DamageSource {
  return createDamageSource(
    options.box,
    options.damage,
    options.attackInstanceId,
    options.sourceCenterX,
  );
}

/**
 * 依玩家當前受擊框建立保證重疊的假傷害來源，方便精準測試扣血、無敵、AttackInstanceID 與三種擊退方向。
 */
export function createFakeHitOnPlayer(
  player: PlayerState,
  options: FakeHitOnPlayerOptions,
): DamageSource {
  const hurtbox = getPlayerHurtbox(player);
  const playerCenterX = aabbCenterX(hurtbox);
  const side = options.side ?? 'right';
  const offsetFixed = pxToFixed(options.offsetPx ?? 20);

  let sourceCenterX = playerCenterX;
  if (side === 'right') {
    sourceCenterX = playerCenterX + offsetFixed;
  } else if (side === 'left') {
    sourceCenterX = playerCenterX - offsetFixed;
  }

  // 判定框覆蓋玩家受擊框以保證嚴格重疊，並顯式設定 sourceCenterX 控制擊退方向
  const box = createAabb(hurtbox.x, hurtbox.y, hurtbox.width, hurtbox.height);
  return createDamageSource(box, options.damage, options.attackInstanceId, sourceCenterX);
}

/** 建立位於玩家遠處、不與玩家重疊的假傷害來源。 */
export function createFakeHitMissed(
  player: PlayerState,
  damage: number,
  attackInstanceId: number,
): DamageSource {
  const box = createAabb(
    player.x + player.width + pxToFixed(100),
    player.y,
    pxToFixed(20),
    pxToFixed(20),
  );
  return createDamageSource(box, damage, attackInstanceId);
}
