// src/sim/damage.ts｜玩家受擊判定入口、擊退計算、無敵忽略與 AttackInstanceID 去重（GDD 第 2.1、9.3、10.4 節）。
// 全程純整數定點運算（1px = 256 單位），零浮點數，所有遊戲數值皆從 TunablesConfig 讀取。

import { aabbOverlaps } from './collision';
import type { TunablesConfig } from './config';
import { assertSafeInteger, clampInt, maxInt, mulInt } from './fixed';
import { transitionPlayerState, type SimEvent } from './log';
import type { Facing, PlayerState } from './state';
import { aabbCenterX, createAabb, type Aabb } from './world';

/** 一般化傷害來源（供單元測試假傷害來源、Hazard 或未來 Boss 招式統一接入）。 */
export interface DamageSource {
  /** 攻擊判定框（定點整數 AABB）。 */
  readonly box: Aabb;
  /** 傷害值（非負整數，單位：玩家 HP 格數）。 */
  readonly damage: number;
  /** 攻擊實例唯一整數識別碼（同一 ID 不重複結算傷害，GDD 第 9.3 節）。 */
  readonly attackInstanceId: number;
  /** 攻擊來源中心 x 座標（定點整數，用來決定擊退水平方向）。 */
  readonly sourceCenterX: number;
}

/** 階段 5「Hitbox／Hurtbox 結算」的玩家受擊回傳結果。 */
export interface DamageResolutionResult {
  readonly player: PlayerState;
  /** 本幀是否實際受擊並結算傷害（受無敵、Dead 或重複 ID 忽略時為 false）。 */
  readonly hit: boolean;
  /** 本幀受擊是否導致 HP 歸零進入 Dead。 */
  readonly fatal: boolean;
  /** 本幀實際扣除的血量（未命中時為 0）。 */
  readonly damageTaken: number;
  /** 本幀實際命中的 AttackInstanceID（未命中時為 null）。 */
  readonly hitAttackInstanceId: number | null;
  readonly events: readonly SimEvent[];
}

/** 驗證傷害來源所有欄位皆為合法安全整數。 */
export function assertDamageSource(source: DamageSource): DamageSource {
  const safeBox = createAabb(
    source.box.x,
    source.box.y,
    source.box.width,
    source.box.height,
  );
  const safeDamage = assertSafeInteger(source.damage, 'damageSource.damage');
  if (safeDamage < 0) {
    throw new Error(`傷害來源 damage 不可為負數，實際值：${safeDamage}`);
  }
  const safeAttackId = assertSafeInteger(
    source.attackInstanceId,
    'damageSource.attackInstanceId',
  );
  const safeCenterX = assertSafeInteger(
    source.sourceCenterX,
    'damageSource.sourceCenterX',
  );
  return {
    box: safeBox,
    damage: safeDamage,
    attackInstanceId: safeAttackId,
    sourceCenterX: safeCenterX,
  };
}

/** 建立並驗證一般化傷害來源（未指定 sourceCenterX 時以判定框中心 x 計算）。 */
export function createDamageSource(
  box: Aabb,
  damage: number,
  attackInstanceId: number,
  sourceCenterX?: number,
): DamageSource {
  const safeBox = createAabb(box.x, box.y, box.width, box.height);
  const centerX = sourceCenterX !== undefined ? sourceCenterX : aabbCenterX(safeBox);
  return assertDamageSource({
    box: safeBox,
    damage,
    attackInstanceId,
    sourceCenterX: centerX,
  });
}

/** 取得玩家受擊框（GDD 第 10.1 節：受擊框與碰撞盒相同）。 */
export function getPlayerHurtbox(player: PlayerState): Aabb {
  return {
    x: player.x,
    y: player.y,
    width: player.width,
    height: player.height,
  };
}

/** 檢查指定 AttackInstanceID 是否已對玩家結算過傷害。 */
export function hasAttackInstanceHitPlayer(
  player: PlayerState,
  attackInstanceId: number,
): boolean {
  const targetId = assertSafeInteger(attackInstanceId, 'attackInstanceId');
  for (let i = 0; i < player.hitAttackInstanceIds.length; i++) {
    if (player.hitAttackInstanceIds[i] === targetId) {
      return true;
    }
  }
  return false;
}

/**
 * 純整數 BigInt 平方距離判定：點 (px, py) 是否位於以 (cx, cy) 為圓心、半徑 radius 內（含圓周，零浮點數與 Math.sqrt）。
 */
export function isPointWithinCircleInt(
  px: number,
  py: number,
  cx: number,
  cy: number,
  radius: number,
): boolean {
  const safePx = assertSafeInteger(px, 'circlePoint.x');
  const safePy = assertSafeInteger(py, 'circlePoint.y');
  const safeCx = assertSafeInteger(cx, 'circle.centerX');
  const safeCy = assertSafeInteger(cy, 'circle.centerY');
  const safeR = assertSafeInteger(radius, 'circle.radius');
  if (safeR < 0) {
    throw new Error(`圓形判定半徑不可為負數，實際值：${safeR}`);
  }
  const dx = BigInt(safePx) - BigInt(safeCx);
  const dy = BigInt(safePy) - BigInt(safeCy);
  const r = BigInt(safeR);
  return dx * dx + dy * dy <= r * r;
}

/**
 * 純整數 BigInt 平方距離判定：圓 (cx, cy, radius) 是否與指定 AABB 重疊（含邊界，零浮點數與 Math.sqrt）。
 */
export function doesCircleOverlapAabbInt(
  cx: number,
  cy: number,
  radius: number,
  box: Aabb,
): boolean {
  const safeBox = createAabb(box.x, box.y, box.width, box.height);
  const closestX = clampInt(
    assertSafeInteger(cx, 'circle.centerX'),
    safeBox.x,
    assertSafeInteger(safeBox.x + safeBox.width, 'box.right'),
  );
  const closestY = clampInt(
    assertSafeInteger(cy, 'circle.centerY'),
    safeBox.y,
    assertSafeInteger(safeBox.y + safeBox.height, 'box.bottom'),
  );
  return isPointWithinCircleInt(closestX, closestY, cx, cy, radius);
}

/**
 * 計算擊退水平方向（GDD 第 10.4 節）：
 * - 比較玩家中心 x 與攻擊來源中心 x，方向為遠離攻擊來源；
 * - 兩者相同時，取玩家目前面向的反方向。
 */
export function computeKnockbackDirection(
  player: PlayerState,
  sourceCenterX: number,
): Facing {
  const safeSourceCenterX = assertSafeInteger(sourceCenterX, 'sourceCenterX');
  const playerCenterX = aabbCenterX(getPlayerHurtbox(player));
  if (playerCenterX > safeSourceCenterX) {
    return 1;
  }
  if (playerCenterX < safeSourceCenterX) {
    return -1;
  }
  return player.facing === 1 ? -1 : 1;
}

/** 複製玩家狀態（確保陣列欄位不與原狀態共用參考）。 */
function clonePlayer(player: PlayerState): PlayerState {
  return {
    ...player,
    hitAttackInstanceIds: [...player.hitAttackInstanceIds],
  };
}

/**
 * 階段 5「Hitbox／Hurtbox 結算」玩家受擊入口（純函式，對應 GDD 第 2.1、9.3、10.4 節）：
 * - Dead 狀態關閉判定，一律忽略。
 * - 無敵期間（invulnFrames > 0，含硬直期間）命中一律忽略：不扣血、不重算硬直、不擊退。
 * - 同一 AttackInstanceID 不重複結算傷害。
 * - 首次有效命中：扣血、記錄 AttackInstanceID；
 *   - 若 HP 歸零：進入 Dead、速度歸零、記錄狀態轉換日誌；
 *   - 若 HP > 0：設定擊退向量（覆寫原速度）、立即給予 config.damage.hitInvulnFrames 無敵、進入 HurtStun。
 * - 單幀至多結算一次有效命中（命中後立即進入無敵或 Dead，同幀其餘來源自動忽略）。
 */
export function resolvePlayerDamage(
  player: PlayerState,
  sources: readonly DamageSource[],
  frame: number,
  config: TunablesConfig,
): DamageResolutionResult {
  const safeFrame = assertSafeInteger(frame, 'frame');

  // 先驗證全部傳入傷害來源，確保每幀整數斷言涵蓋輸入來源
  const validatedSources: DamageSource[] = [];
  for (let i = 0; i < sources.length; i++) {
    validatedSources.push(assertDamageSource(sources[i]));
  }

  // Dead 關閉判定；無敵期間（含硬直）命中一律忽略
  if (
    player.state === 'Dead' ||
    player.invulnFrames > 0 ||
    validatedSources.length === 0
  ) {
    return {
      player: clonePlayer(player),
      hit: false,
      fatal: false,
      damageTaken: 0,
      hitAttackInstanceId: null,
      events: [],
    };
  }

  const hurtbox = getPlayerHurtbox(player);

  for (let i = 0; i < validatedSources.length; i++) {
    const source = validatedSources[i];
    if (source.damage === 0) {
      continue;
    }
    if (hasAttackInstanceHitPlayer(player, source.attackInstanceId)) {
      continue;
    }
    if (!aabbOverlaps(hurtbox, source.box)) {
      continue;
    }

    const nextHp = maxInt(0, assertSafeInteger(player.hp - source.damage, 'player.hp'));
    const actualDamage = assertSafeInteger(player.hp - nextHp, 'damageTaken');
    const nextHitIds: readonly number[] = [
      ...player.hitAttackInstanceIds,
      source.attackInstanceId,
    ];

    // 致命傷：HP 歸零進入 Dead（GDD 第 2.1、2.3 節）
    if (nextHp === 0) {
      const deadBase: PlayerState = {
        ...player,
        vx: 0,
        vy: 0,
        hp: 0,
        coyoteFrames: 0,
        jumpCutApplied: false,
        wallJumpLockFrames: 0,
        wallJumpLockDir: 0,
        hitAttackInstanceIds: nextHitIds,
      };
      const transition = transitionPlayerState(deadBase, 'Dead', safeFrame, 'fatal_damage');
      return {
        player: transition.player,
        hit: true,
        fatal: true,
        damageTaken: actualDamage,
        hitAttackInstanceId: source.attackInstanceId,
        events: transition.event !== null ? [transition.event] : [],
      };
    }

    // 非致命傷：擊退覆寫原速度、受擊當幀起立即給予 hitInvulnFrames 無敵、進入 HurtStun（GDD 第 10.4 節）
    const knockbackDir = computeKnockbackDirection(player, source.sourceCenterX);
    const knockbackVx = mulInt(
      knockbackDir,
      assertSafeInteger(
        config.damage.knockbackHorizontalSpeed,
        'config.damage.knockbackHorizontalSpeed',
      ),
    );
    const knockbackVy = assertSafeInteger(
      config.damage.knockbackVerticalSpeed,
      'config.damage.knockbackVerticalSpeed',
    );
    const hitInvulnFrames = assertSafeInteger(
      config.damage.hitInvulnFrames,
      'config.damage.hitInvulnFrames',
    );
    if (hitInvulnFrames < 0) {
      throw new Error(
        `config.damage.hitInvulnFrames 不可為負數，實際值：${hitInvulnFrames}`,
      );
    }

    const hurtBase: PlayerState = {
      ...player,
      vx: knockbackVx,
      vy: knockbackVy,
      hp: nextHp,
      invulnFrames: hitInvulnFrames,
      onGround: knockbackVy < 0 ? false : player.onGround,
      coyoteFrames: 0,
      jumpCutApplied: false,
      wallJumpLockFrames: 0,
      wallJumpLockDir: 0,
      hitAttackInstanceIds: nextHitIds,
    };
    const transition = transitionPlayerState(hurtBase, 'HurtStun', safeFrame, 'hurt', {
      allowSameState: true,
    });
    return {
      player: transition.player,
      hit: true,
      fatal: false,
      damageTaken: actualDamage,
      hitAttackInstanceId: source.attackInstanceId,
      events: transition.event !== null ? [transition.event] : [],
    };
  }

  return {
    player: clonePlayer(player),
    hit: false,
    fatal: false,
    damageTaken: 0,
    hitAttackInstanceId: null,
    events: [],
  };
}
