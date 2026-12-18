// src/sim/melee.ts｜玩家近戰三段平 A（起手／判定中／後搖、橫劈／上劈／下劈、空中平 A、連段接續、下劈回彈與判定框生成）。
// 規格依據：GDD v0.10 第 2.1、3、8、9.3、10.2 節（平 A 期間移動與朝向鎖定由 player.ts 處理）。
// 全程純整數定點運算（1px = 256 單位），零浮點數，所有遊戲數值皆從 TunablesConfig 讀取。

import type { TunablesConfig } from './config';
import { assertSafeInteger, divFloor } from './fixed';
import {
  createAttackHitbox,
  findNewHitboxTargetHits,
  type ActiveMeleeDirection,
  type AttackHitbox,
  type AttackHitResult,
  type AttackTarget,
  type MeleePhase,
} from './hitbox';
import type { AxisValue } from './input';
import { transitionPlayerState, type SimEvent } from './log';
import { createIdleMeleeState, type Facing, type PlayerState } from './state';
import { createAabb, type Aabb } from './world';

/** 啟動或接續平 A 的回傳結果（純函式）。 */
export interface StartMeleeResult {
  readonly player: PlayerState;
  readonly nextAttackInstanceId: number;
  readonly event: SimEvent | null;
}

/** 階段 5 玩家平 A 命中目標結算結果（純函式）。 */
export interface MeleeHitResolutionResult {
  readonly player: PlayerState;
  readonly hits: readonly AttackHitResult[];
}

/** 驗證並取得單段平 A 三階段幀數（起手／判定中／後搖）與總幀數。 */
export function getMeleePhaseDurations(config: TunablesConfig): {
  readonly startupFrames: number;
  readonly activeFrames: number;
  readonly recoveryFrames: number;
  readonly totalFrames: number;
} {
  const startupFrames = assertSafeInteger(
    config.melee.startupFrames,
    'config.melee.startupFrames',
  );
  const activeFrames = assertSafeInteger(
    config.melee.activeFrames,
    'config.melee.activeFrames',
  );
  const recoveryFrames = assertSafeInteger(
    config.melee.recoveryFrames,
    'config.melee.recoveryFrames',
  );
  if (startupFrames < 0 || activeFrames < 0 || recoveryFrames < 0) {
    throw new Error(
      `平 A 階段幀數不可為負數：startup=${startupFrames}, active=${activeFrames}, recovery=${recoveryFrames}`,
    );
  }
  const totalFrames = assertSafeInteger(
    startupFrames + activeFrames + recoveryFrames,
    'melee.totalFrames',
  );
  return { startupFrames, activeFrames, recoveryFrames, totalFrames };
}

/** 取得單段平 A 總幀數（起手 ＋ 判定中 ＋ 後搖）。 */
export function getMeleeTotalFrames(config: TunablesConfig): number {
  return getMeleePhaseDurations(config).totalFrames;
}

/**
 * 依當前 stateFrame 計算平 A 所處階段（起手／判定中／後搖，GDD 第 2.1、3 節）。
 * 呼叫端應已先檢查 stateFrame < totalFrames。
 */
export function resolveMeleePhase(stateFrame: number, config: TunablesConfig): MeleePhase {
  const safeFrame = assertSafeInteger(stateFrame, 'player.stateFrame');
  const { startupFrames, activeFrames } = getMeleePhaseDurations(config);
  if (safeFrame < startupFrames) {
    return 'startup';
  }
  if (safeFrame < assertSafeInteger(startupFrames + activeFrames, 'melee.activeEnd')) {
    return 'active';
  }
  return 'recovery';
}

/**
 * 依著地狀態與垂直方向輸入決定平 A 方向（GDD 第 10.2 節）：
 * - 按住上（moveY === -1）→ 上劈（'up'）
 * - 空中（!onGround）按住下（moveY === 1）→ 下劈（'down'）
 * - 其餘情況（含地面按住下）→ 橫劈（'horizontal'）
 */
export function resolveMeleeDirection(
  onGround: boolean,
  moveY: AxisValue,
): ActiveMeleeDirection {
  if (moveY === -1) {
    return 'up';
  }
  if (!onGround && moveY === 1) {
    return 'down';
  }
  return 'horizontal';
}

/** 取得指定連段段數（1-based）的傷害值（從 config.melee.damagePerCombo 讀取，GDD 第 10.2 節）。 */
export function getMeleeComboDamage(comboStep: number, config: TunablesConfig): number {
  const safeStep = assertSafeInteger(comboStep, 'comboStep');
  const comboLength = assertSafeInteger(config.melee.comboLength, 'config.melee.comboLength');
  if (safeStep < 1 || safeStep > comboLength) {
    throw new Error(`無效的平 A 連段段數：${safeStep}（允許範圍 1..${comboLength}）`);
  }
  const index = safeStep - 1;
  if (index >= config.melee.damagePerCombo.length) {
    throw new Error(
      `config.melee.damagePerCombo 長度（${config.melee.damagePerCombo.length}）不足以支援第 ${safeStep} 段`,
    );
  }
  const damage = assertSafeInteger(
    config.melee.damagePerCombo[index],
    `config.melee.damagePerCombo[${index}]`,
  );
  if (damage < 0) {
    throw new Error(`平 A 傷害不可為負數，實際值：${damage}`);
  }
  return damage;
}

/**
 * 依玩家碰撞盒、朝向與平 A 方向計算純整數定點判定框（GDD 第 10.2 節）：
 * - 橫劈：面向前方 hitboxHorizontal（68×32px），垂直置中。
 * - 上劈：身體上方 hitboxUp（40×68px），水平置中。
 * - 下劈：腳下 hitboxDown（40×68px），水平置中。
 */
export function computeMeleeHitboxAabb(
  player: PlayerState,
  direction: ActiveMeleeDirection,
  config: TunablesConfig,
): Aabb {
  if (direction === 'horizontal') {
    const w = assertSafeInteger(
      config.melee.hitboxHorizontal.width,
      'config.melee.hitboxHorizontal.width',
    );
    const h = assertSafeInteger(
      config.melee.hitboxHorizontal.height,
      'config.melee.hitboxHorizontal.height',
    );
    const x =
      player.facing === 1
        ? assertSafeInteger(player.x + player.width, 'meleeHitbox.x')
        : assertSafeInteger(player.x - w, 'meleeHitbox.x');
    const y = assertSafeInteger(
      player.y + divFloor(assertSafeInteger(player.height - h, 'meleeHitbox.dy'), 2),
      'meleeHitbox.y',
    );
    return createAabb(x, y, w, h);
  }

  if (direction === 'up') {
    const w = assertSafeInteger(config.melee.hitboxUp.width, 'config.melee.hitboxUp.width');
    const h = assertSafeInteger(config.melee.hitboxUp.height, 'config.melee.hitboxUp.height');
    const x = assertSafeInteger(
      player.x + divFloor(assertSafeInteger(player.width - w, 'meleeHitbox.dx'), 2),
      'meleeHitbox.x',
    );
    const y = assertSafeInteger(player.y - h, 'meleeHitbox.y');
    return createAabb(x, y, w, h);
  }

  // 下劈（direction === 'down'）
  const w = assertSafeInteger(config.melee.hitboxDown.width, 'config.melee.hitboxDown.width');
  const h = assertSafeInteger(config.melee.hitboxDown.height, 'config.melee.hitboxDown.height');
  const x = assertSafeInteger(
    player.x + divFloor(assertSafeInteger(player.width - w, 'meleeHitbox.dx'), 2),
    'meleeHitbox.x',
  );
  const y = assertSafeInteger(player.y + player.height, 'meleeHitbox.y');
  return createAabb(x, y, w, h);
}

/**
 * 依據玩家當前平 A 狀態建構本幀作用中判定框清單（非判定中回傳空陣列）。
 */
export function buildActiveMeleeHitboxes(
  player: PlayerState,
  config: TunablesConfig,
): readonly AttackHitbox[] {
  if (
    player.state !== 'MeleeAttack' ||
    player.melee.phase !== 'active' ||
    player.melee.direction === 'none' ||
    player.melee.comboStep <= 0 ||
    player.melee.attackInstanceId <= 0
  ) {
    return [];
  }

  const box = computeMeleeHitboxAabb(player, player.melee.direction, config);
  const damage = getMeleeComboDamage(player.melee.comboStep, config);
  return [
    createAttackHitbox(
      box,
      damage,
      player.melee.attackInstanceId,
      player.melee.direction,
      player.melee.comboStep,
    ),
  ];
}

/**
 * 判斷指定平 A 階段是否允許被換位取消（GDD 第 2.1、2.2 節）：
 * 僅後搖（recovery）階段可被換位取消；起手（startup）與判定中（active）不可取消。
 */
export function canCancelMeleeWithSwap(phase: MeleePhase): boolean {
  return phase === 'recovery';
}

/** 清除玩家的平 A 子狀態與作用中判定框（供退出平 A、換位／衝刺取消或受擊中斷使用）。 */
export function clearPlayerMeleeState(player: PlayerState): PlayerState {
  return {
    ...player,
    hitAttackInstanceIds: [...player.hitAttackInstanceIds],
    melee: createIdleMeleeState(),
    activeHitboxes: [],
  };
}

/**
 * 發動新一段平 A（第 1 段起手或第 2／3 段連段接續），並分配唯一 AttackInstanceID。
 * 純函式，不修改傳入物件。
 */
export function startMeleeAttack(
  player: PlayerState,
  effectiveMoveX: AxisValue,
  moveY: AxisValue,
  frame: number,
  nextAttackInstanceId: number,
  comboStep: number,
  reason: string,
  config: TunablesConfig,
): StartMeleeResult {
  const safeAttackId = assertSafeInteger(nextAttackInstanceId, 'nextAttackInstanceId');
  if (safeAttackId <= 0) {
    throw new Error(`nextAttackInstanceId 必須為正整數，實際值：${safeAttackId}`);
  }
  // 驗證連段段數與傷害設定皆合法
  getMeleeComboDamage(comboStep, config);

  const direction = resolveMeleeDirection(player.onGround, moveY);
  const nextFacing: Facing = effectiveMoveX !== 0 ? effectiveMoveX : player.facing;
  const initialPhase = resolveMeleePhase(0, config);

  const attackBase: PlayerState = {
    ...player,
    hitAttackInstanceIds: [...player.hitAttackInstanceIds],
    facing: nextFacing,
    melee: {
      phase: initialPhase,
      direction,
      comboStep,
      attackInstanceId: safeAttackId,
      comboQueued: false,
      downBounceApplied: false,
      hitTargetIds: [],
    },
    activeHitboxes: [],
  };

  const transition = transitionPlayerState(attackBase, 'MeleeAttack', frame, reason, {
    allowSameState: player.state === 'MeleeAttack',
  });

  return {
    player: transition.player,
    nextAttackInstanceId: assertSafeInteger(safeAttackId + 1, 'nextAttackInstanceId'),
    event: transition.event,
  };
}

/**
 * 階段 5「Hitbox／Hurtbox 結算」：結算玩家作用中平 A 判定框對一般化目標的命中（純函式）。
 * - 同一 AttackInstanceID 不重複命中同一目標。
 * - 下劈（direction === 'down'）命中目標時觸發回彈（vy = config.melee.downHitBounceVelocity）
 *   並重置空中一般衝刺次數（airNormalDashUsesLeft = config.dash.normalDash.airUses），
 *   同一攻擊實例至多觸發一次回彈（GDD 第 8、10.2 節）。
 * - 回彈不是跳躍：同時標記 jumpCutApplied = true，之後放開先前按住的跳鍵不得截斷回彈速度
 *   （著地、蹬牆跳等新起跳會照常重置該旗標；T-11D）。
 */
export function resolvePlayerMeleeHits(
  player: PlayerState,
  targets: readonly AttackTarget[],
  frame: number,
  config: TunablesConfig,
): MeleeHitResolutionResult {
  const safeFrame = assertSafeInteger(frame, 'frame');
  if (player.activeHitboxes.length === 0 || targets.length === 0) {
    return {
      player: {
        ...player,
        hitAttackInstanceIds: [...player.hitAttackInstanceIds],
        melee: {
          ...player.melee,
          hitTargetIds: [...player.melee.hitTargetIds],
        },
        activeHitboxes: [...player.activeHitboxes],
      },
      hits: [],
    };
  }

  let nextVy = assertSafeInteger(player.vy, 'player.vy');
  let nextOnGround = player.onGround;
  let nextJumpCutApplied = player.jumpCutApplied;
  let nextDownBounceApplied = player.melee.downBounceApplied;
  let nextAirNormalDashUsesLeft = player.dash.airNormalDashUsesLeft;
  const nextHitTargetIds: number[] = [...player.melee.hitTargetIds];
  const hits: AttackHitResult[] = [];

  for (let i = 0; i < player.activeHitboxes.length; i++) {
    const hitbox = player.activeHitboxes[i];
    const newlyHitTargets = findNewHitboxTargetHits(hitbox, targets, nextHitTargetIds);

    for (let j = 0; j < newlyHitTargets.length; j++) {
      const target = newlyHitTargets[j];
      nextHitTargetIds.push(target.id);

      let triggeredDownBounce = false;
      if (hitbox.direction === 'down' && !nextDownBounceApplied) {
        nextVy = assertSafeInteger(
          config.melee.downHitBounceVelocity,
          'config.melee.downHitBounceVelocity',
        );
        nextOnGround = false;
        nextJumpCutApplied = true;
        nextAirNormalDashUsesLeft = assertSafeInteger(
          config.dash.normalDash.airUses,
          'config.dash.normalDash.airUses',
        );
        nextDownBounceApplied = true;
        triggeredDownBounce = true;
      }

      hits.push({
        frame: safeFrame,
        targetId: target.id,
        attackInstanceId: hitbox.attackInstanceId,
        damage: hitbox.damage,
        comboStep: hitbox.comboStep,
        direction: hitbox.direction,
        triggeredDownBounce,
      });
    }
  }

  return {
    player: {
      ...player,
      hitAttackInstanceIds: [...player.hitAttackInstanceIds],
      vy: nextVy,
      onGround: nextOnGround,
      jumpCutApplied: nextJumpCutApplied,
      melee: {
        ...player.melee,
        downBounceApplied: nextDownBounceApplied,
        hitTargetIds: nextHitTargetIds,
      },
      dash: {
        ...player.dash,
        airNormalDashUsesLeft: nextAirNormalDashUsesLeft,
      },
      activeHitboxes: [...player.activeHitboxes],
    },
    hits,
  };
}
