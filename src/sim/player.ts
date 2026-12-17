// src/sim/player.ts｜玩家基礎平台移動（左右加減速、重力、跳躍、可變跳躍截斷、土狼時間、貼牆滑落、蹬牆跳）與受擊硬直／死亡行為。
// 規格依據：GDD v0.9 第 2.1、8、9.2、10.1、10.4、10.6 節。
// 全程純整數定點運算（1px = 256 單位），零浮點數，所有遊戲數值皆從 TunablesConfig 讀取。

import {
  consumeInputBuffer,
  hasBufferedAction,
  type InputBufferState,
} from './buffer';
import { moveAndCollideAabb } from './collision';
import type { TunablesConfig } from './config';
import {
  assertSafeInteger,
  maxInt,
  minInt,
  mulInt,
  signInt,
} from './fixed';
import {
  INPUT_BITS,
  type AxisValue,
  type InputFrame,
} from './input';
import { transitionPlayerState, type SimEvent } from './log';
import type { Facing, PlayerState, PlayerStateKind } from './state';
import type { WorldData } from './world';

/** 本幀移動階段內部傳遞的不可變旗標（不屬於模擬狀態，僅於單步內跨階段傳遞）。 */
export interface PlayerFrameMoveFlags {
  /** 本幀是否於狀態機階段剛執行跳躍（地面跳、土狼跳或蹬牆跳）。 */
  readonly justJumped: boolean;
  /** 本幀是否於狀態機階段剛執行蹬牆跳。 */
  readonly justWallJumped: boolean;
}

/** 預設空移動旗標。 */
export const NO_PLAYER_FRAME_MOVE_FLAGS: PlayerFrameMoveFlags = {
  justJumped: false,
  justWallJumped: false,
};

/** 階段 3（玩家基礎移動狀態機）回傳結果。 */
export interface PlayerStateMachineResult {
  readonly player: PlayerState;
  readonly inputBuffer: InputBufferState;
  readonly events: readonly SimEvent[];
  readonly flags: PlayerFrameMoveFlags;
}

/** 階段 4（玩家基礎移動與碰撞）回傳結果。 */
export interface PlayerMoveResult {
  readonly player: PlayerState;
  readonly events: readonly SimEvent[];
}

/** 判斷目前主狀態是否屬於 T-04 基礎平台移動狀態（Idle／Run／Air）。 */
export function isBasicMoveState(state: PlayerStateKind): boolean {
  return state === 'Idle' || state === 'Run' || state === 'Air';
}

/**
 * 計算套用蹬牆跳輸入鎖定後的有效水平輸入（GDD 第 10.1 節）：
 * 鎖定期間忽略朝牆方向的水平輸入，其餘方向照常生效。
 */
export function getEffectiveMoveX(
  player: PlayerState,
  rawMoveX: AxisValue,
): AxisValue {
  if (
    player.wallJumpLockFrames > 0 &&
    rawMoveX !== 0 &&
    rawMoveX === player.wallJumpLockDir
  ) {
    return 0;
  }
  return rawMoveX;
}

/**
 * 判斷目前是否符合貼牆滑落條件（GDD 第 10.1 節）：
 * 空中、身體側面貼牆、且朝牆方向按住。
 */
export function isPlayerWallSliding(
  player: PlayerState,
  effectiveMoveX: AxisValue,
): boolean {
  if (player.onGround) {
    return false;
  }
  const pressingLeftWall = player.onWallLeft && effectiveMoveX === -1;
  const pressingRightWall = player.onWallRight && effectiveMoveX === 1;
  return pressingLeftWall || pressingRightWall;
}

/** 將數值以固定正步長朝 0 減速（絕不越過 0）。 */
function decelerateTowardZero(value: number, decel: number): number {
  const safeVal = assertSafeInteger(value, 'vx');
  const safeDecel = assertSafeInteger(decel, 'decel');
  if (safeVal > 0) {
    return maxInt(0, assertSafeInteger(safeVal - safeDecel, 'vx'));
  }
  if (safeVal < 0) {
    return minInt(0, assertSafeInteger(safeVal + safeDecel, 'vx'));
  }
  return 0;
}

/**
 * 依 GDD 第 10.1 節規則更新單幀水平速度：
 * - 地面：無方向輸入或反向輸入時以 groundDecel 先減速至 0；同向輸入以 groundAccel 加速至 maxRunSpeed。
 * - 空中：無方向輸入時以 airDecel 朝 0 減速；有方向輸入時以 airAccel 朝目標跑速加速；
 *   若同向速度已超過 maxRunSpeed（例如蹬牆跳初速），則以 airDecel 衰減回 maxRunSpeed。
 */
function updateHorizontalVelocity(
  vx: number,
  effectiveMoveX: AxisValue,
  onGround: boolean,
  moveConfig: TunablesConfig['player']['move'],
): number {
  const safeVx = assertSafeInteger(vx, 'player.vx');
  const maxRunSpeed = assertSafeInteger(moveConfig.maxRunSpeed, 'move.maxRunSpeed');

  if (onGround) {
    if (effectiveMoveX === 0) {
      return decelerateTowardZero(safeVx, moveConfig.groundDecel);
    }
    // 反向輸入先以地面減速度減速（GDD 第 10.1 節）
    if (safeVx !== 0 && signInt(safeVx) !== effectiveMoveX) {
      return decelerateTowardZero(safeVx, moveConfig.groundDecel);
    }
    const targetVx = mulInt(effectiveMoveX, maxRunSpeed);
    if (effectiveMoveX > 0) {
      if (safeVx <= targetVx) {
        return minInt(targetVx, assertSafeInteger(safeVx + moveConfig.groundAccel, 'vx'));
      }
      return maxInt(targetVx, assertSafeInteger(safeVx - moveConfig.groundDecel, 'vx'));
    }
    if (safeVx >= targetVx) {
      return maxInt(targetVx, assertSafeInteger(safeVx - moveConfig.groundAccel, 'vx'));
    }
    return minInt(targetVx, assertSafeInteger(safeVx + moveConfig.groundDecel, 'vx'));
  }

  // 空中水平速度更新
  if (effectiveMoveX === 0) {
    return decelerateTowardZero(safeVx, moveConfig.airDecel);
  }
  const targetVx = mulInt(effectiveMoveX, maxRunSpeed);
  if (effectiveMoveX > 0) {
    if (safeVx <= targetVx) {
      return minInt(targetVx, assertSafeInteger(safeVx + moveConfig.airAccel, 'vx'));
    }
    return maxInt(targetVx, assertSafeInteger(safeVx - moveConfig.airDecel, 'vx'));
  }
  if (safeVx >= targetVx) {
    return maxInt(targetVx, assertSafeInteger(safeVx - moveConfig.airAccel, 'vx'));
  }
  return minInt(targetVx, assertSafeInteger(safeVx + moveConfig.airDecel, 'vx'));
}

/** 決定蹬牆跳所依附的牆面方向（-1 左牆、1 右牆）。 */
function resolveWallDir(player: PlayerState): Facing {
  if (player.onWallLeft && !player.onWallRight) {
    return -1;
  }
  if (player.onWallRight && !player.onWallLeft) {
    return 1;
  }
  // 兩側同時貼牆的極端情況下，依目前朝向推離
  return player.facing;
}

/** 依玩家著地與水平速度推導恢復基礎移動時應進入的主狀態。 */
export function resolveBasicMoveState(player: PlayerState): PlayerStateKind {
  if (!player.onGround) {
    return 'Air';
  }
  return player.vx !== 0 ? 'Run' : 'Idle';
}

/** 複製玩家狀態（確保陣列欄位獨立）。 */
function clonePlayer(player: PlayerState): PlayerState {
  return {
    ...player,
    hitAttackInstanceIds: [...player.hitAttackInstanceIds],
  };
}

/**
 * 階段 3「狀態機」：
 * - Dead：鎖定全部動作，不消耗輸入緩衝。
 * - HurtStun：硬直幀數未滿前鎖定全部動作（不消耗緩衝）；滿 config.damage.hurtStunFrames 時退出硬直並於同幀恢復可操作（可消費尚未過期的緩衝）。
 * - Idle／Run／Air：處理跳躍緩衝消耗（地面跳、土狼跳與蹬牆跳）。
 * 純函式，不修改傳入物件。
 */
export function stepPlayerStateMachine(
  player: PlayerState,
  inputBuffer: InputBufferState,
  frame: number,
  config: TunablesConfig,
): PlayerStateMachineResult {
  if (player.state === 'Dead') {
    return {
      player: clonePlayer(player),
      inputBuffer: { ...inputBuffer },
      events: [],
      flags: NO_PLAYER_FRAME_MOVE_FLAGS,
    };
  }

  let currentPlayer = clonePlayer(player);
  const events: SimEvent[] = [];

  if (currentPlayer.state === 'HurtStun') {
    const hurtStunFrames = assertSafeInteger(
      config.damage.hurtStunFrames,
      'config.damage.hurtStunFrames',
    );
    if (hurtStunFrames < 0) {
      throw new Error(
        `config.damage.hurtStunFrames 不可為負數，實際值：${hurtStunFrames}`,
      );
    }
    if (currentPlayer.stateFrame < hurtStunFrames) {
      // 硬直期間鎖定全部動作，輸入緩衝照常留存但不消耗（GDD 第 2.1、2.2、10.4 節）
      return {
        player: currentPlayer,
        inputBuffer: { ...inputBuffer },
        events,
        flags: NO_PLAYER_FRAME_MOVE_FLAGS,
      };
    }

    // 硬直結束：依著地狀態轉回 Idle／Run／Air，並允許同幀立即消費有效緩衝
    const recoveredState = resolveBasicMoveState(currentPlayer);
    const recoverTransition = transitionPlayerState(
      currentPlayer,
      recoveredState,
      frame,
      'hurt_stun_end',
    );
    currentPlayer = recoverTransition.player;
    if (recoverTransition.event !== null) {
      events.push(recoverTransition.event);
    }
  }

  if (!isBasicMoveState(currentPlayer.state)) {
    return {
      player: currentPlayer,
      inputBuffer: { ...inputBuffer },
      events,
      flags: NO_PLAYER_FRAME_MOVE_FLAGS,
    };
  }

  if (!hasBufferedAction(inputBuffer, 'jump')) {
    return {
      player: currentPlayer,
      inputBuffer: { ...inputBuffer },
      events,
      flags: NO_PLAYER_FRAME_MOVE_FLAGS,
    };
  }

  const moveConfig = config.player.move;

  // 1. 地面跳或土狼時間內起跳（優先於蹬牆跳）
  if (currentPlayer.onGround || currentPlayer.coyoteFrames > 0) {
    const consumed = consumeInputBuffer(inputBuffer, 'jump');
    const isCoyoteJump = !currentPlayer.onGround;
    const reason = isCoyoteJump ? 'coyote_jump' : 'jump';
    const jumpedPlayer: PlayerState = {
      ...currentPlayer,
      vy: assertSafeInteger(moveConfig.jumpVelocity, 'move.jumpVelocity'),
      onGround: false,
      coyoteFrames: 0,
      jumpCutApplied: false,
    };
    const transition = transitionPlayerState(jumpedPlayer, 'Air', frame, reason, {
      allowSameState: isCoyoteJump,
    });
    if (transition.event !== null) {
      events.push(transition.event);
    }
    return {
      player: transition.player,
      inputBuffer: consumed.buffer,
      events,
      flags: {
        justJumped: true,
        justWallJumped: false,
      },
    };
  }

  // 2. 空中貼牆蹬牆跳（GDD 第 10.1 節）
  if (currentPlayer.onWallLeft || currentPlayer.onWallRight) {
    const consumed = consumeInputBuffer(inputBuffer, 'jump');
    const wallDir = resolveWallDir(currentPlayer);
    const awayDir: Facing = wallDir === -1 ? 1 : -1;
    const lockFrames = assertSafeInteger(
      moveConfig.wallJumpInputLockFrames,
      'move.wallJumpInputLockFrames',
    );
    const lockDir: AxisValue = lockFrames > 0 ? wallDir : 0;

    const wallJumpedPlayer: PlayerState = {
      ...currentPlayer,
      vx: mulInt(awayDir, moveConfig.wallJumpHorizontalVelocity),
      vy: assertSafeInteger(
        moveConfig.wallJumpVerticalVelocity,
        'move.wallJumpVerticalVelocity',
      ),
      facing: awayDir,
      onGround: false,
      coyoteFrames: 0,
      jumpCutApplied: false,
      wallJumpLockFrames: lockFrames,
      wallJumpLockDir: lockDir,
    };
    const transition = transitionPlayerState(wallJumpedPlayer, 'Air', frame, 'wall_jump', {
      allowSameState: true,
    });
    if (transition.event !== null) {
      events.push(transition.event);
    }
    return {
      player: transition.player,
      inputBuffer: consumed.buffer,
      events,
      flags: {
        justJumped: true,
        justWallJumped: true,
      },
    };
  }

  return {
    player: currentPlayer,
    inputBuffer: { ...inputBuffer },
    events,
    flags: NO_PLAYER_FRAME_MOVE_FLAGS,
  };
}

/**
 * 階段 4「移動與碰撞」：
 * - Dead：鎖定不動。
 * - HurtStun：依 GDD 第 10.4 節，受重力與碰撞影響，水平速度每幀以地面減速度衰減，不可操作。
 * - Idle／Run／Air：更新水平加減速、重力、可變跳躍截斷、貼牆滑落上限、純整數 AABB 碰撞與狀態轉換。
 * 純函式，不修改傳入物件。
 */
export function stepPlayerMoveAndCollide(
  player: PlayerState,
  input: InputFrame,
  world: WorldData,
  frame: number,
  config: TunablesConfig,
  wasOnGround: boolean,
  flags: PlayerFrameMoveFlags,
): PlayerMoveResult {
  if (player.state === 'Dead') {
    return {
      player: clonePlayer(player),
      events: [],
    };
  }

  const moveConfig = config.player.move;

  if (player.state === 'HurtStun') {
    // 硬直期間不可操作：水平速度每幀以地面減速度衰減，受重力與地形碰撞影響（GDD 第 10.4 節）
    let nextVx = decelerateTowardZero(player.vx, moveConfig.groundDecel);
    let nextVy = assertSafeInteger(player.vy, 'player.vy');
    if (!player.onGround || nextVy < 0) {
      nextVy = minInt(
        moveConfig.maxFallSpeed,
        assertSafeInteger(nextVy + moveConfig.gravity, 'vy'),
      );
    }

    const collision = moveAndCollideAabb(
      {
        x: player.x,
        y: player.y,
        width: player.width,
        height: player.height,
      },
      nextVx,
      nextVy,
      world,
    );

    if ((nextVx < 0 && collision.hitLeft) || (nextVx > 0 && collision.hitRight)) {
      nextVx = 0;
    }
    if ((nextVy < 0 && collision.hitTop) || (nextVy > 0 && collision.hitBottom)) {
      nextVy = 0;
    }

    return {
      player: {
        ...clonePlayer(player),
        x: collision.x,
        y: collision.y,
        vx: nextVx,
        vy: nextVy,
        onGround: collision.onGround,
        onWallLeft: collision.onWallLeft,
        onWallRight: collision.onWallRight,
      },
      events: [],
    };
  }

  if (!isBasicMoveState(player.state)) {
    return {
      player: clonePlayer(player),
      events: [],
    };
  }

  const effectiveMoveX = getEffectiveMoveX(player, input.moveX);

  // 朝向更新：蹬牆跳當幀維持離牆方向；其餘情況有有效水平輸入才更新朝向
  const nextFacing: Facing = flags.justWallJumped
    ? player.facing
    : effectiveMoveX !== 0
      ? effectiveMoveX
      : player.facing;

  // 水平速度更新：蹬牆跳當幀保留精確離牆初速
  let nextVx = flags.justWallJumped
    ? assertSafeInteger(player.vx, 'player.vx')
    : updateHorizontalVelocity(player.vx, effectiveMoveX, player.onGround, moveConfig);

  // 垂直速度更新：起跳當幀保留精確起跳初速；其餘空中幀套用重力、可變跳躍截斷與貼牆滑落上限
  let nextVy = assertSafeInteger(player.vy, 'player.vy');
  let nextJumpCutApplied = player.jumpCutApplied;

  if (!flags.justJumped && !player.onGround) {
    nextVy = minInt(
      moveConfig.maxFallSpeed,
      assertSafeInteger(nextVy + moveConfig.gravity, 'vy'),
    );

    // 可變跳躍截斷（GDD 第 10.1 節）：上升中放開跳鍵，若 vy < jumpCutVelocity 則設為 jumpCutVelocity，只截斷一次
    const jumpReleased = (input.released & INPUT_BITS.JUMP) !== 0;
    if (jumpReleased && !nextJumpCutApplied && nextVy < moveConfig.jumpCutVelocity) {
      nextVy = assertSafeInteger(moveConfig.jumpCutVelocity, 'move.jumpCutVelocity');
      nextJumpCutApplied = true;
    }

    // 貼牆滑落最大落速上限（GDD 第 10.1 節）
    if (isPlayerWallSliding(player, effectiveMoveX)) {
      nextVy = minInt(nextVy, moveConfig.wallSlideMaxFallSpeed);
    }
  }

  // 純整數 AABB 掃掠碰撞解析
  const collision = moveAndCollideAabb(
    {
      x: player.x,
      y: player.y,
      width: player.width,
      height: player.height,
    },
    nextVx,
    nextVy,
    world,
  );

  // 撞擊阻擋面時歸零該軸速度
  if ((nextVx < 0 && collision.hitLeft) || (nextVx > 0 && collision.hitRight)) {
    nextVx = 0;
  }
  if ((nextVy < 0 && collision.hitTop) || (nextVy > 0 && collision.hitBottom)) {
    nextVy = 0;
  }

  const nowOnGround = collision.onGround;
  let nextCoyoteFrames = player.coyoteFrames;
  let nextWallJumpLockFrames = player.wallJumpLockFrames;
  let nextWallJumpLockDir = player.wallJumpLockDir;

  if (nowOnGround) {
    nextCoyoteFrames = 0;
    nextJumpCutApplied = false;
    nextWallJumpLockFrames = 0;
    nextWallJumpLockDir = 0;
  } else if (wasOnGround && !flags.justJumped) {
    // 非起跳離地（走下平台邊緣）：賦予完整土狼時間（GDD 第 10.6 節）
    nextCoyoteFrames = assertSafeInteger(
      config.input.coyoteFrames,
      'config.input.coyoteFrames',
    );
  }

  const movedPlayer: PlayerState = {
    ...clonePlayer(player),
    x: collision.x,
    y: collision.y,
    vx: nextVx,
    vy: nextVy,
    facing: nextFacing,
    onGround: nowOnGround,
    onWallLeft: collision.onWallLeft,
    onWallRight: collision.onWallRight,
    coyoteFrames: nextCoyoteFrames,
    jumpCutApplied: nextJumpCutApplied,
    wallJumpLockFrames: nextWallJumpLockFrames,
    wallJumpLockDir: nextWallJumpLockDir,
  };

  // 更新 Idle／Run／Air 主狀態轉換並記錄日誌
  if (!nowOnGround) {
    if (movedPlayer.state !== 'Air') {
      const transition = transitionPlayerState(movedPlayer, 'Air', frame, 'leave_ground');
      return {
        player: transition.player,
        events: transition.event !== null ? [transition.event] : [],
      };
    }
    return {
      player: movedPlayer,
      events: [],
    };
  }

  const targetGroundedState: PlayerStateKind = nextVx !== 0 ? 'Run' : 'Idle';
  if (movedPlayer.state === 'Air') {
    const transition = transitionPlayerState(movedPlayer, targetGroundedState, frame, 'land');
    return {
      player: transition.player,
      events: transition.event !== null ? [transition.event] : [],
    };
  }
  if (movedPlayer.state !== targetGroundedState) {
    const reason = targetGroundedState === 'Run' ? 'move' : 'stop';
    const transition = transitionPlayerState(movedPlayer, targetGroundedState, frame, reason);
    return {
      player: transition.player,
      events: transition.event !== null ? [transition.event] : [],
    };
  }

  return {
    player: movedPlayer,
    events: [],
  };
}

/**
 * 階段 6「計時器」：幀末更新土狼時間與蹬牆跳輸入鎖定計數器。
 * - 土狼時間於剛走離地面的當幀維持滿值，其後每個空中幀末減 1，確保共有 coyoteFrames 幀可跳。
 * - 蹬牆跳輸入鎖定於蹬牆跳當幀即生效（含當幀共 wallJumpInputLockFrames 幀），每幀末減 1。
 * 純函式，不修改傳入物件。
 */
export function tickPlayerMoveTimers(
  player: PlayerState,
  wasOnGround: boolean,
  flags: PlayerFrameMoveFlags,
): PlayerState {
  if (!isBasicMoveState(player.state)) {
    return clonePlayer(player);
  }

  let nextCoyoteFrames = player.coyoteFrames;
  if (player.onGround) {
    nextCoyoteFrames = 0;
  } else if (!(wasOnGround && !flags.justJumped)) {
    nextCoyoteFrames = player.coyoteFrames > 0 ? player.coyoteFrames - 1 : 0;
  }

  let nextWallJumpLockFrames = player.wallJumpLockFrames;
  let nextWallJumpLockDir: AxisValue = player.wallJumpLockDir;
  if (player.onGround || player.wallJumpLockFrames === 0) {
    nextWallJumpLockFrames = 0;
    nextWallJumpLockDir = 0;
  } else {
    nextWallJumpLockFrames = player.wallJumpLockFrames - 1;
    if (nextWallJumpLockFrames === 0) {
      nextWallJumpLockDir = 0;
    }
  }

  return {
    ...clonePlayer(player),
    coyoteFrames: nextCoyoteFrames,
    wallJumpLockFrames: nextWallJumpLockFrames,
    wallJumpLockDir: nextWallJumpLockDir,
  };
}
