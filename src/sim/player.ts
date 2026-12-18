// src/sim/player.ts｜玩家基礎平台移動、三段平 A、同鍵雙模衝刺與受擊硬直／死亡行為。
// 規格依據：GDD v0.10 第 2.1、2.2、3、8、9.2、10.1、10.2、10.3、10.4、10.6 節（v0.10：平 A 全速邊走邊跳、起手／判定中鎖朝向）。
// 全程純整數定點運算（1px = 256 單位），零浮點數，所有遊戲數值皆從 TunablesConfig 讀取。

import {
  consumeInputBuffer,
  createEmptyInputBuffer,
  hasBufferedAction,
  type InputBufferState,
} from './buffer';
import { moveAndCollideAabb } from './collision';
import type { TunablesConfig } from './config';
import {
  cancelDashForSwap,
  finishDash,
  getDashPhaseVelocityX,
  getDashTotalFrames,
  isDashState,
  tryStartDash,
  updateActiveDashPhase,
} from './dash';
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
import {
  canCancelPlaceMarkerRecovery,
  cloneMarkers,
  getPlaceMarkerDurations,
  INITIAL_MARKER_ID,
  tryPlaceMarker,
  type MarkerPoint,
  type MarkerSlot,
} from './marker';
import {
  buildActiveMeleeHitboxes,
  canCancelMeleeWithSwap,
  clearPlayerMeleeState,
  getMeleeTotalFrames,
  resolveMeleePhase,
  startMeleeAttack,
} from './melee';
import {
  canStartSwap,
  finishSwapTeleport,
  getSwapConfigParams,
  tryStartSwap,
} from './swap';
import type { Facing, PlayerState, PlayerStateKind } from './state';
import type { HazardZone, WorldData } from './world';

/** 本幀移動階段內部傳遞的不可變旗標（不屬於模擬狀態，僅於單步內跨階段傳遞）。 */
export interface PlayerFrameMoveFlags {
  /** 本幀是否於狀態機階段剛執行跳躍（地面跳、土狼跳或蹬牆跳）。 */
  readonly justJumped: boolean;
  /** 本幀是否於狀態機階段剛執行蹬牆跳。 */
  readonly justWallJumped: boolean;
  /** 本幀是否於狀態機階段剛自然結束衝刺（當幀保留截斷後水平速度與 vy = 0，次幀恢復重力）。 */
  readonly justEndedDash: boolean;
  /** 本幀是否於狀態機階段剛完成 4F 換位（第 5 幀原樣還原完整速度向量與維持朝向不變，次幀恢復加減速與重力）。 */
  readonly justEndedSwap: boolean;
}

/** 預設空移動旗標。 */
export const NO_PLAYER_FRAME_MOVE_FLAGS: PlayerFrameMoveFlags = {
  justJumped: false,
  justWallJumped: false,
  justEndedDash: false,
  justEndedSwap: false,
};

/** 階段 3（玩家狀態機）回傳結果。 */
export interface PlayerStateMachineResult {
  readonly player: PlayerState;
  readonly inputBuffer: InputBufferState;
  readonly nextAttackInstanceId: number;
  readonly markers: readonly MarkerPoint[];
  readonly nextMarkerId: number;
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

/** 緩衝跳躍（地面跳／土狼跳／蹬牆跳）套用結果；不含主狀態轉換，由呼叫端決定是否轉為 Air。 */
interface BufferedJumpResult {
  readonly player: PlayerState;
  readonly inputBuffer: InputBufferState;
  readonly kind: 'jump' | 'coyote_jump' | 'wall_jump';
}

/**
 * 嘗試消費緩衝中的跳躍（GDD 第 10.1 節）：地面或土狼時間內起跳優先，否則空中貼牆蹬牆跳。
 * - turnFacingOnWallJump：蹬牆跳是否把朝向改為遠離牆面（Idle／Run／Air 與平 A 後搖為 true；
 *   平 A 起手／判定中為 false，朝向維持鎖定，GDD v0.10 第 10.2 節）。
 * 不轉換主狀態、不記錄事件；無跳躍緩衝或無法起跳時回傳 null。純函式。
 */
function tryApplyBufferedJump(
  player: PlayerState,
  inputBuffer: InputBufferState,
  turnFacingOnWallJump: boolean,
  config: TunablesConfig,
): BufferedJumpResult | null {
  if (!hasBufferedAction(inputBuffer, 'jump')) {
    return null;
  }
  const moveConfig = config.player.move;

  // 地面跳或土狼時間內起跳（優先於蹬牆跳）
  if (player.onGround || player.coyoteFrames > 0) {
    const consumed = consumeInputBuffer(inputBuffer, 'jump');
    const isCoyoteJump = !player.onGround;
    return {
      player: {
        ...player,
        vy: assertSafeInteger(moveConfig.jumpVelocity, 'move.jumpVelocity'),
        onGround: false,
        coyoteFrames: 0,
        jumpCutApplied: false,
      },
      inputBuffer: consumed.buffer,
      kind: isCoyoteJump ? 'coyote_jump' : 'jump',
    };
  }

  // 空中貼牆蹬牆跳
  if (player.onWallLeft || player.onWallRight) {
    const consumed = consumeInputBuffer(inputBuffer, 'jump');
    const wallDir = resolveWallDir(player);
    const awayDir: Facing = wallDir === -1 ? 1 : -1;
    const lockFrames = assertSafeInteger(
      moveConfig.wallJumpInputLockFrames,
      'move.wallJumpInputLockFrames',
    );
    const lockDir: AxisValue = lockFrames > 0 ? wallDir : 0;
    return {
      player: {
        ...player,
        vx: mulInt(awayDir, moveConfig.wallJumpHorizontalVelocity),
        vy: assertSafeInteger(
          moveConfig.wallJumpVerticalVelocity,
          'move.wallJumpVerticalVelocity',
        ),
        facing: turnFacingOnWallJump ? awayDir : player.facing,
        onGround: false,
        coyoteFrames: 0,
        jumpCutApplied: false,
        wallJumpLockFrames: lockFrames,
        wallJumpLockDir: lockDir,
      },
      inputBuffer: consumed.buffer,
      kind: 'wall_jump',
    };
  }

  return null;
}

/** 依平 A 期間的起跳結果產生本幀移動旗標（未起跳時為空旗標）。 */
function meleeJumpFlags(jump: BufferedJumpResult | null): PlayerFrameMoveFlags {
  if (jump === null) {
    return NO_PLAYER_FRAME_MOVE_FLAGS;
  }
  return {
    justJumped: true,
    justWallJumped: jump.kind === 'wall_jump',
    justEndedDash: false,
    justEndedSwap: false,
  };
}

/** 單格緩衝中待處理的專屬槽位換位請求（#1 或 #2）。 */
interface BufferedSwapRequest {
  readonly action: 'swap1' | 'swap2';
  readonly slot: MarkerSlot;
}

/** 讀取緩衝中的專屬槽位換位請求（若非換位動作則回傳 null）。 */
function getBufferedSwapRequest(buffer: InputBufferState): BufferedSwapRequest | null {
  if (hasBufferedAction(buffer, 'swap1')) {
    return { action: 'swap1', slot: 1 };
  }
  if (hasBufferedAction(buffer, 'swap2')) {
    return { action: 'swap2', slot: 2 };
  }
  return null;
}

/** 複製玩家狀態（確保巢狀物件與陣列欄位完全獨立）。 */
function clonePlayer(player: PlayerState): PlayerState {
  return {
    ...player,
    hitAttackInstanceIds: [...player.hitAttackInstanceIds],
    melee: {
      ...player.melee,
      hitTargetIds: [...player.melee.hitTargetIds],
    },
    dash: {
      ...player.dash,
    },
    activeHitboxes: [...player.activeHitboxes],
    swap: {
      ...player.swap,
    },
  };
}

/**
 * 階段 3「狀態機」：
 * - Dead：鎖定全部動作，不消耗輸入緩衝。
 * - Swap：4F 傳送期間不可取消自己（輸入照常進緩衝）；第 5 幀依待處理致命傷／待處理受擊／正常落點還原速度（地面超速截斷）進行轉換。
 * - HurtStun：硬直幀數未滿前鎖定全部動作（不消耗緩衝）；滿 config.damage.hurtStunFrames 時若緩衝含有效換位且滿足條件則直接發動換位，否則轉回 Idle／Run／Air 並允許同幀消費其他緩衝。
 * - IDash／NormalDash：依啟動／持續／後搖階段推進；期間可被換位取消（起算冷卻、保留衝刺速度與獨立無敵幀）；滿總幀數時截斷速度、起算冷卻並恢復可操作。
 * - MeleeAttack：依起手／判定中／後搖階段推進；起手／判定中不可被換位取消（只進 6F 緩衝）；後搖期間可被換位取消、衝刺取消或預約接續下一段連段；滿總幀數時接續下一段或退出重置連段。
 *   全階段皆可消費跳躍緩衝（地面跳／土狼跳／蹬牆跳），主狀態維持 MeleeAttack（v0.10）。
 * - PlaceMarker：按下當幀已生成紀錄點，之後進行 15F 後搖；後搖期間可被換位或衝刺取消；滿後搖幀數時退出並允許同幀消費緩衝。
 * - Idle／Run／Air：依緩衝消費換位、衝刺、跳躍（地面跳／土狼跳／蹬牆跳）、平 A，以及獨立按鍵於地面非 Hazard 區放置紀錄點。
 * 純函式，不修改傳入物件。
 */
export function stepPlayerStateMachine(
  player: PlayerState,
  inputBuffer: InputBufferState,
  input: InputFrame,
  inCombat: boolean,
  nextAttackInstanceId: number,
  markers: readonly MarkerPoint[],
  nextMarkerId: number,
  hazards: readonly HazardZone[],
  frame: number,
  config: TunablesConfig,
): PlayerStateMachineResult {
  const safeNextAttackId = assertSafeInteger(nextAttackInstanceId, 'nextAttackInstanceId');
  const safeNextMarkerId = assertSafeInteger(nextMarkerId, 'nextMarkerId');
  let currentMarkers = cloneMarkers(markers);
  let currentNextMarkerId = safeNextMarkerId;

  if (player.state === 'Dead') {
    return {
      player: clonePlayer(player),
      inputBuffer: { ...inputBuffer },
      nextAttackInstanceId: safeNextAttackId,
      markers: currentMarkers,
      nextMarkerId: currentNextMarkerId,
      events: [],
      flags: NO_PLAYER_FRAME_MOVE_FLAGS,
    };
  }

  let currentPlayer = clonePlayer(player);
  let currentBuffer: InputBufferState = { ...inputBuffer };
  let currentNextAttackId = safeNextAttackId;
  let justEndedDash = false;
  let justEndedSwap = false;
  const events: SimEvent[] = [];

  // 0. Swap（4F 換位傳送，GDD 第 2.1、2.2、10.4、10.5 節）
  if (currentPlayer.state === 'Swap') {
    const { teleportFrames } = getSwapConfigParams(config);
    if (currentPlayer.stateFrame < teleportFrames) {
      // 4F 傳送期間不可取消，輸入緩衝照常留存但不消耗
      return {
        player: currentPlayer,
        inputBuffer: currentBuffer,
        nextAttackInstanceId: currentNextAttackId,
        markers: currentMarkers,
        nextMarkerId: currentNextMarkerId,
        events,
        flags: NO_PLAYER_FRAME_MOVE_FLAGS,
      };
    }

    // 第 5 幀傳送結束：依待處理致命傷／待處理受擊／正常落點還原速度進行轉換
    const finished = finishSwapTeleport(currentPlayer, currentMarkers, frame, config);
    currentPlayer = finished.player;
    currentMarkers = cloneMarkers(finished.markers);
    for (let i = 0; i < finished.events.length; i++) {
      events.push(finished.events[i]);
    }

    if (finished.fatalCleared) {
      return {
        player: currentPlayer,
        inputBuffer: createEmptyInputBuffer(),
        nextAttackInstanceId: currentNextAttackId,
        markers: currentMarkers,
        nextMarkerId: INITIAL_MARKER_ID,
        events,
        flags: NO_PLAYER_FRAME_MOVE_FLAGS,
      };
    }

    // 若傳送中非致命受擊，第 5 幀起進入 HurtStun 鎖定全部動作（不消耗緩衝）
    if (currentPlayer.state === 'HurtStun') {
      return {
        player: currentPlayer,
        inputBuffer: currentBuffer,
        nextAttackInstanceId: currentNextAttackId,
        markers: currentMarkers,
        nextMarkerId: currentNextMarkerId,
        events,
        flags: NO_PLAYER_FRAME_MOVE_FLAGS,
      };
    }

    justEndedSwap = finished.justEndedSwap;
  }

  // 1. HurtStun（受擊硬直）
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
        inputBuffer: currentBuffer,
        nextAttackInstanceId: currentNextAttackId,
        markers: currentMarkers,
        nextMarkerId: currentNextMarkerId,
        events,
        flags: NO_PLAYER_FRAME_MOVE_FLAGS,
      };
    }

    // 硬直結束那一幀（GDD v0.12 第 2.1、2.2、2.3 節）：
    // 若 6F 緩衝內仍有有效專屬槽位換位請求、該槽位有紀錄點且已過共用 8F 換位間隔，立刻發動換位；
    // 否則依一般結束流程轉回 Idle／Run／Air 並允許同幀消費其他有效緩衝。
    const bufferedSwapAfterHurt = getBufferedSwapRequest(currentBuffer);
    if (bufferedSwapAfterHurt !== null) {
      const swapped = tryStartSwap(
        currentPlayer,
        currentMarkers,
        bufferedSwapAfterHurt.slot,
        frame,
        config,
        'swap_buffered_after_hurt_stun',
      );
      if (swapped !== null) {
        const consumed = consumeInputBuffer(currentBuffer, bufferedSwapAfterHurt.action);
        if (swapped.event !== null) {
          events.push(swapped.event);
        }
        return {
          player: swapped.player,
          inputBuffer: consumed.buffer,
          nextAttackInstanceId: currentNextAttackId,
          markers: currentMarkers,
          nextMarkerId: currentNextMarkerId,
          events,
          flags: NO_PLAYER_FRAME_MOVE_FLAGS,
        };
      }
    }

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

  // 2. IDash／NormalDash（同鍵雙模衝刺，GDD 第 2.1、2.2、10.3 節）
  if (isDashState(currentPlayer.state)) {
    const totalDashFrames = getDashTotalFrames(currentPlayer.state, config);
    if (currentPlayer.stateFrame < totalDashFrames) {
      currentPlayer = updateActiveDashPhase(currentPlayer, config);

      // 衝刺（IDash／NormalDash）任何階段皆可被指定槽位換位取消：
      // 立即結束衝刺、冷卻從取消當幀起算、保留當幀衝刺水平速度與獨立無敵幀，進入 Swap。
      const bufferedSwapInDash = getBufferedSwapRequest(currentBuffer);
      if (
        bufferedSwapInDash !== null &&
        canStartSwap(currentPlayer, currentMarkers, bufferedSwapInDash.slot)
      ) {
        const cancelledDash = cancelDashForSwap(currentPlayer, inCombat, config);
        const swapped = tryStartSwap(
          cancelledDash,
          currentMarkers,
          bufferedSwapInDash.slot,
          frame,
          config,
          'swap_cancel_dash',
        );
        if (swapped !== null) {
          const consumed = consumeInputBuffer(currentBuffer, bufferedSwapInDash.action);
          if (swapped.event !== null) {
            events.push(swapped.event);
          }
          return {
            player: swapped.player,
            inputBuffer: consumed.buffer,
            nextAttackInstanceId: currentNextAttackId,
            markers: currentMarkers,
            nextMarkerId: currentNextMarkerId,
            events,
            flags: NO_PLAYER_FRAME_MOVE_FLAGS,
          };
        }
      }

      return {
        player: currentPlayer,
        inputBuffer: currentBuffer,
        nextAttackInstanceId: currentNextAttackId,
        markers: currentMarkers,
        nextMarkerId: currentNextMarkerId,
        events,
        flags: NO_PLAYER_FRAME_MOVE_FLAGS,
      };
    }

    // 衝刺自然結束：截斷速度、從本幀起算冷卻、恢復基礎狀態並允許同幀消費緩衝
    const finished = finishDash(currentPlayer, inCombat, frame, config);
    currentPlayer = finished.player;
    if (finished.event !== null) {
      events.push(finished.event);
    }
    justEndedDash = true;
  }

  // 3. MeleeAttack（三段平 A，GDD 第 2.1、10.2 節）
  if (currentPlayer.state === 'MeleeAttack') {
    const totalMeleeFrames = getMeleeTotalFrames(config);
    const comboLength = assertSafeInteger(
      config.melee.comboLength,
      'config.melee.comboLength',
    );

    if (currentPlayer.stateFrame >= totalMeleeFrames) {
      // 後搖結束當幀若緩衝內有專屬槽位換位且可發動，依優先序（換位 > 平 A）優先於預約連段
      const bufferedSwapAtMeleeEnd = getBufferedSwapRequest(currentBuffer);
      if (currentPlayer.melee.comboQueued && bufferedSwapAtMeleeEnd !== null) {
        const swapped = tryStartSwap(
          currentPlayer,
          currentMarkers,
          bufferedSwapAtMeleeEnd.slot,
          frame,
          config,
          'swap_cancel_melee',
        );
        if (swapped !== null) {
          const consumed = consumeInputBuffer(currentBuffer, bufferedSwapAtMeleeEnd.action);
          if (swapped.event !== null) {
            events.push(swapped.event);
          }
          return {
            player: swapped.player,
            inputBuffer: consumed.buffer,
            nextAttackInstanceId: currentNextAttackId,
            markers: currentMarkers,
            nextMarkerId: currentNextMarkerId,
            events,
            flags: NO_PLAYER_FRAME_MOVE_FLAGS,
          };
        }
      }

      // 同理，衝刺優先於預約連段；否則會被鎖進下一段起手／判定中 6F，緩衝剛好過期而吃鍵（T-11D）
      if (currentPlayer.melee.comboQueued && hasBufferedAction(currentBuffer, 'dash')) {
        const dashed = tryStartDash(
          currentPlayer,
          inCombat,
          input.moveX,
          frame,
          'dash_cancel_melee',
          config,
        );
        if (dashed !== null) {
          const consumed = consumeInputBuffer(currentBuffer, 'dash');
          if (dashed.event !== null) {
            events.push(dashed.event);
          }
          return {
            player: dashed.player,
            inputBuffer: consumed.buffer,
            nextAttackInstanceId: currentNextAttackId,
            markers: currentMarkers,
            nextMarkerId: currentNextMarkerId,
            events,
            flags: NO_PLAYER_FRAME_MOVE_FLAGS,
          };
        }
      }

      // 第 1、2 段後搖結束且已預約連段 → 立即接下一段
      if (currentPlayer.melee.comboQueued && currentPlayer.melee.comboStep < comboLength) {
        const effectiveMoveX = getEffectiveMoveX(currentPlayer, input.moveX);
        const chained = startMeleeAttack(
          currentPlayer,
          effectiveMoveX,
          input.moveY,
          frame,
          currentNextAttackId,
          assertSafeInteger(currentPlayer.melee.comboStep + 1, 'melee.comboStep'),
          'melee_combo_chain',
          config,
        );
        if (chained.event !== null) {
          events.push(chained.event);
        }
        // 接段當幀若緩衝中有跳躍，照常起跳（主狀態維持 MeleeAttack；新一段起手鎖定朝向）
        const chainJump = tryApplyBufferedJump(chained.player, currentBuffer, false, config);
        return {
          player: chainJump !== null ? chainJump.player : chained.player,
          inputBuffer: chainJump !== null ? chainJump.inputBuffer : currentBuffer,
          nextAttackInstanceId: chained.nextAttackInstanceId,
          markers: currentMarkers,
          nextMarkerId: currentNextMarkerId,
          events,
          flags: meleeJumpFlags(chainJump),
        };
      }

      // 後搖結束未接續（或第 3 段結束）→ 退出平 A 並重置連段回第 1 段，允許同幀消費緩衝
      const cleared = clearPlayerMeleeState(currentPlayer);
      const exitTransition = transitionPlayerState(
        cleared,
        resolveBasicMoveState(cleared),
        frame,
        'melee_end',
      );
      currentPlayer = exitTransition.player;
      if (exitTransition.event !== null) {
        events.push(exitTransition.event);
      }
    } else {
      // 平 A 進行中：依 stateFrame 更新起手／判定中／後搖階段
      const nextPhase = resolveMeleePhase(currentPlayer.stateFrame, config);
      currentPlayer = {
        ...currentPlayer,
        melee: {
          ...currentPlayer.melee,
          phase: nextPhase,
        },
      };

      // 僅後搖階段允許換位取消、衝刺取消或預約接續下一段連段（起手／判定中不可取消，輸入留存於 6F 緩衝）
      if (canCancelMeleeWithSwap(nextPhase)) {
        const bufferedSwapInMelee = getBufferedSwapRequest(currentBuffer);
        if (bufferedSwapInMelee !== null) {
          const swapped = tryStartSwap(
            currentPlayer,
            currentMarkers,
            bufferedSwapInMelee.slot,
            frame,
            config,
            'swap_cancel_melee',
          );
          if (swapped !== null) {
            const consumed = consumeInputBuffer(currentBuffer, bufferedSwapInMelee.action);
            if (swapped.event !== null) {
              events.push(swapped.event);
            }
            return {
              player: swapped.player,
              inputBuffer: consumed.buffer,
              nextAttackInstanceId: currentNextAttackId,
              markers: currentMarkers,
              nextMarkerId: currentNextMarkerId,
              events,
              flags: NO_PLAYER_FRAME_MOVE_FLAGS,
            };
          }
        }

        if (hasBufferedAction(currentBuffer, 'dash')) {
          const dashed = tryStartDash(
            currentPlayer,
            inCombat,
            input.moveX,
            frame,
            'dash_cancel_melee',
            config,
          );
          if (dashed !== null) {
            const consumed = consumeInputBuffer(currentBuffer, 'dash');
            if (dashed.event !== null) {
              events.push(dashed.event);
            }
            return {
              player: dashed.player,
              inputBuffer: consumed.buffer,
              nextAttackInstanceId: currentNextAttackId,
              markers: currentMarkers,
              nextMarkerId: currentNextMarkerId,
              events,
              flags: NO_PLAYER_FRAME_MOVE_FLAGS,
            };
          }
        }

        if (
          hasBufferedAction(currentBuffer, 'attack') &&
          currentPlayer.melee.comboStep < comboLength &&
          !currentPlayer.melee.comboQueued
        ) {
          const consumed = consumeInputBuffer(currentBuffer, 'attack');
          currentBuffer = consumed.buffer;
          currentPlayer = {
            ...currentPlayer,
            melee: {
              ...currentPlayer.melee,
              comboQueued: true,
            },
          };
        }
      }

      // 平 A 全階段（起手／判定中／後搖）皆可照常起跳（地面跳／土狼跳／蹬牆跳），
      // 主狀態維持 MeleeAttack 直到該段自然結束或被取消（GDD v0.10 第 2.1、10.2 節）。
      // 同幀優先序沿用 換位 > 衝刺 > 跳 > 平 A；起手／判定中的換位與衝刺仍只留在緩衝。
      const meleeJump = tryApplyBufferedJump(
        currentPlayer,
        currentBuffer,
        nextPhase === 'recovery',
        config,
      );
      if (meleeJump !== null) {
        currentPlayer = meleeJump.player;
        currentBuffer = meleeJump.inputBuffer;
      }

      return {
        player: currentPlayer,
        inputBuffer: currentBuffer,
        nextAttackInstanceId: currentNextAttackId,
        markers: currentMarkers,
        nextMarkerId: currentNextMarkerId,
        events,
        flags: meleeJumpFlags(meleeJump),
      };
    }
  }

  // 3b. PlaceMarker（放置紀錄點後搖，GDD 第 2.1、3、8、10.6 節）
  if (currentPlayer.state === 'PlaceMarker') {
    const { totalFrames } = getPlaceMarkerDurations(config);
    if (currentPlayer.stateFrame >= totalFrames) {
      // 放置後搖自然結束：恢復基礎移動狀態並允許同幀消費緩衝
      const exitTransition = transitionPlayerState(
        currentPlayer,
        resolveBasicMoveState(currentPlayer),
        frame,
        'place_marker_end',
      );
      currentPlayer = exitTransition.player;
      if (exitTransition.event !== null) {
        events.push(exitTransition.event);
      }
    } else {
      // 後搖期間允許換位取消或衝刺取消（優先序：換位 > 衝刺）；已放置的紀錄點維持保留
      if (canCancelPlaceMarkerRecovery(currentPlayer, config)) {
        const bufferedSwapInPlace = getBufferedSwapRequest(currentBuffer);
        if (bufferedSwapInPlace !== null) {
          const swapped = tryStartSwap(
            currentPlayer,
            currentMarkers,
            bufferedSwapInPlace.slot,
            frame,
            config,
            'swap_cancel_place_marker',
          );
          if (swapped !== null) {
            const consumed = consumeInputBuffer(currentBuffer, bufferedSwapInPlace.action);
            if (swapped.event !== null) {
              events.push(swapped.event);
            }
            return {
              player: swapped.player,
              inputBuffer: consumed.buffer,
              nextAttackInstanceId: currentNextAttackId,
              markers: currentMarkers,
              nextMarkerId: currentNextMarkerId,
              events,
              flags: NO_PLAYER_FRAME_MOVE_FLAGS,
            };
          }
        }

        if (hasBufferedAction(currentBuffer, 'dash')) {
          const dashed = tryStartDash(
            currentPlayer,
            inCombat,
            input.moveX,
            frame,
            'dash_cancel_place_marker',
            config,
          );
          if (dashed !== null) {
            const consumed = consumeInputBuffer(currentBuffer, 'dash');
            if (dashed.event !== null) {
              events.push(dashed.event);
            }
            return {
              player: dashed.player,
              inputBuffer: consumed.buffer,
              nextAttackInstanceId: currentNextAttackId,
              markers: currentMarkers,
              nextMarkerId: currentNextMarkerId,
              events,
              flags: NO_PLAYER_FRAME_MOVE_FLAGS,
            };
          }
        }
      }

      return {
        player: currentPlayer,
        inputBuffer: currentBuffer,
        nextAttackInstanceId: currentNextAttackId,
        markers: currentMarkers,
        nextMarkerId: currentNextMarkerId,
        events,
        flags: NO_PLAYER_FRAME_MOVE_FLAGS,
      };
    }
  }

  if (!isBasicMoveState(currentPlayer.state)) {
    return {
      player: currentPlayer,
      inputBuffer: currentBuffer,
      nextAttackInstanceId: currentNextAttackId,
      markers: currentMarkers,
      nextMarkerId: currentNextMarkerId,
      events,
      flags: NO_PLAYER_FRAME_MOVE_FLAGS,
    };
  }

  // 4. Idle／Run／Air 狀態消費單格輸入緩衝與獨立按鍵動作（同幀優先序：換位 #1 > 換位 #2 > 衝刺 > 跳 > 平 A）
  // 4a. 專屬槽位換位緩衝（4F 換位核心：固定槽位選點、共用 8F 間隔、凍結速度與暫停重力，GDD v0.12 第 2.2、10.5 節）
  const bufferedSwapBasic = getBufferedSwapRequest(currentBuffer);
  if (bufferedSwapBasic !== null) {
    const swapped = tryStartSwap(
      currentPlayer,
      currentMarkers,
      bufferedSwapBasic.slot,
      frame,
      config,
      'swap',
    );
    if (swapped !== null) {
      const consumed = consumeInputBuffer(currentBuffer, bufferedSwapBasic.action);
      if (swapped.event !== null) {
        events.push(swapped.event);
      }
      return {
        player: swapped.player,
        inputBuffer: consumed.buffer,
        nextAttackInstanceId: currentNextAttackId,
        markers: currentMarkers,
        nextMarkerId: currentNextMarkerId,
        events,
        flags: NO_PLAYER_FRAME_MOVE_FLAGS,
      };
    }
  }

  // 4b. 衝刺緩衝（同鍵雙模：無敵衝刺／一般衝刺）
  if (hasBufferedAction(currentBuffer, 'dash')) {
    const dashed = tryStartDash(
      currentPlayer,
      inCombat,
      input.moveX,
      frame,
      'dash',
      config,
    );
    if (dashed !== null) {
      const consumed = consumeInputBuffer(currentBuffer, 'dash');
      if (dashed.event !== null) {
        events.push(dashed.event);
      }
      return {
        player: dashed.player,
        inputBuffer: consumed.buffer,
        nextAttackInstanceId: currentNextAttackId,
        markers: currentMarkers,
        nextMarkerId: currentNextMarkerId,
        events,
        flags: NO_PLAYER_FRAME_MOVE_FLAGS,
      };
    }
  }

  // 4b. 跳躍緩衝（地面跳、土狼跳與蹬牆跳）
  // 地面跳或土狼時間內起跳優先於空中貼牆蹬牆跳（GDD 第 10.1 節）
  const basicJump = tryApplyBufferedJump(currentPlayer, currentBuffer, true, config);
  if (basicJump !== null) {
    const isWallJump = basicJump.kind === 'wall_jump';
    const transition = transitionPlayerState(basicJump.player, 'Air', frame, basicJump.kind, {
      allowSameState: basicJump.kind !== 'jump',
    });
    if (transition.event !== null) {
      events.push(transition.event);
    }
    return {
      player: transition.player,
      inputBuffer: basicJump.inputBuffer,
      nextAttackInstanceId: currentNextAttackId,
      markers: currentMarkers,
      nextMarkerId: currentNextMarkerId,
      events,
      flags: {
        justJumped: true,
        justWallJumped: isWallJump,
        justEndedDash: isWallJump ? false : justEndedDash,
        justEndedSwap: false,
      },
    };
  }

  // 4c. 平 A 緩衝（起手第 1 段，橫劈／上劈／下劈）
  if (hasBufferedAction(currentBuffer, 'attack')) {
    const consumed = consumeInputBuffer(currentBuffer, 'attack');
    const effectiveMoveX = getEffectiveMoveX(currentPlayer, input.moveX);
    const started = startMeleeAttack(
      currentPlayer,
      effectiveMoveX,
      input.moveY,
      frame,
      currentNextAttackId,
      1,
      'melee_attack',
      config,
    );
    if (started.event !== null) {
      events.push(started.event);
    }
    // 平 A 期間沿用一般平台移動，因此衝刺結束／換位完成當幀的速度保留旗標照常傳遞
    return {
      player: started.player,
      inputBuffer: consumed.buffer,
      nextAttackInstanceId: started.nextAttackInstanceId,
      markers: currentMarkers,
      nextMarkerId: currentNextMarkerId,
      events,
      flags: {
        justJumped: false,
        justWallJumped: false,
        justEndedDash,
        justEndedSwap,
      },
    };
  }

  // 4d. 獨立按鍵放置紀錄點（不進輸入緩衝；空中／冷卻中／Hazard 區無效，GDD 第 3、6 #05、8、10.6 節）
  if ((input.pressed & INPUT_BITS.PLACE_MARKER) !== 0) {
    const placed = tryPlaceMarker(
      currentPlayer,
      currentMarkers,
      currentNextMarkerId,
      inCombat,
      hazards,
      frame,
      config,
    );
    if (placed !== null) {
      currentPlayer = placed.player;
      currentMarkers = cloneMarkers(placed.markers);
      currentNextMarkerId = placed.nextMarkerId;
      if (placed.event !== null) {
        events.push(placed.event);
      }
      return {
        player: currentPlayer,
        inputBuffer: currentBuffer,
        nextAttackInstanceId: currentNextAttackId,
        markers: currentMarkers,
        nextMarkerId: currentNextMarkerId,
        events,
        flags: {
          justJumped: false,
          justWallJumped: false,
          justEndedDash,
          justEndedSwap: false,
        },
      };
    }
  }

  return {
    player: currentPlayer,
    inputBuffer: currentBuffer,
    nextAttackInstanceId: currentNextAttackId,
    markers: currentMarkers,
    nextMarkerId: currentNextMarkerId,
    events,
    flags: {
      justJumped: false,
      justWallJumped: false,
      justEndedDash,
      justEndedSwap,
    },
  };
}

/**
 * 一般平台移動（Idle／Run／Air 與 MeleeAttack 共用，GDD 第 10.1 節、v0.10 第 10.2 節）：
 * 水平加減速、重力、可變跳躍截斷、貼牆滑落上限、純整數 AABB 碰撞、土狼時間賦予與著地重置。
 * - lockFacing：為 true 時朝向維持不變（平 A 起手／判定中鎖定朝向）。
 * 不做主狀態轉換、不生成判定框（activeHitboxes 一律清空）。純函式。
 */
function computePlatformMovement(
  player: PlayerState,
  input: InputFrame,
  world: WorldData,
  config: TunablesConfig,
  wasOnGround: boolean,
  flags: PlayerFrameMoveFlags,
  lockFacing: boolean,
): PlayerState {
  const moveConfig = config.player.move;
  const maxAirNormalDashUses = assertSafeInteger(
    config.dash.normalDash.airUses,
    'config.dash.normalDash.airUses',
  );
  const effectiveMoveX = getEffectiveMoveX(player, input.moveX);

  // 朝向更新：平 A 起手／判定中鎖定朝向；蹬牆跳與換位完成當幀維持原朝向不變；其餘情況有有效水平輸入才更新朝向
  const nextFacing: Facing =
    lockFacing || flags.justWallJumped || flags.justEndedSwap
      ? player.facing
      : effectiveMoveX !== 0
        ? effectiveMoveX
        : player.facing;

  // 水平速度更新：蹬牆跳、衝刺結束與換位完成當幀保留精確速度（不套用當幀加減速）
  let nextVx =
    flags.justWallJumped || flags.justEndedDash || flags.justEndedSwap
      ? assertSafeInteger(player.vx, 'player.vx')
      : updateHorizontalVelocity(player.vx, effectiveMoveX, player.onGround, moveConfig);

  // 垂直速度更新：起跳、衝刺結束與換位完成當幀保留精確垂直速度（次幀恢復重力）；其餘空中幀套用重力與截斷
  let nextVy = assertSafeInteger(player.vy, 'player.vy');
  let nextJumpCutApplied = player.jumpCutApplied;

  if (!flags.justJumped && !flags.justEndedDash && !flags.justEndedSwap && !player.onGround) {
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
  let nextAirUses = player.dash.airNormalDashUsesLeft;

  if (nowOnGround) {
    nextCoyoteFrames = 0;
    nextJumpCutApplied = false;
    nextWallJumpLockFrames = 0;
    nextWallJumpLockDir = 0;
    nextAirUses = maxAirNormalDashUses;
  } else if (wasOnGround && !flags.justJumped && !flags.justEndedSwap) {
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
    dash: {
      ...player.dash,
      airNormalDashUsesLeft: nextAirUses,
    },
    activeHitboxes: [],
  };
  return movedPlayer;
}

/**
 * 階段 4「移動與碰撞」：
 * - Dead：鎖定不動。
 * - HurtStun：依 GDD 第 10.4 節，受重力與碰撞影響，水平速度每幀以地面減速度衰減，不可操作。
 * - IDash／NormalDash：依 GDD 第 10.3 節，暫停重力、vy = 0；啟動與後搖速度為 0，持續幀以固定衝刺速度水平移動。
 * - MeleeAttack：依 GDD v0.10 第 10.2 節，移動與 Idle／Run／Air 完全相同但不轉換主狀態；起手／判定中鎖定朝向、後搖依輸入轉向；判定中階段依移動後位置生成本幀作用中判定框。
 * - Idle／Run／Air：更新水平加減速、重力、可變跳躍截斷、貼牆滑落上限、純整數 AABB 碰撞與狀態轉換；著地重置空中一般衝刺次數。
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
      player: {
        ...clonePlayer(player),
        activeHitboxes: [],
      },
      events: [],
    };
  }

  const moveConfig = config.player.move;
  const maxAirNormalDashUses = assertSafeInteger(
    config.dash.normalDash.airUses,
    'config.dash.normalDash.airUses',
  );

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

    const nextAirUses = collision.onGround
      ? maxAirNormalDashUses
      : player.dash.airNormalDashUsesLeft;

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
        dash: {
          ...player.dash,
          airNormalDashUsesLeft: nextAirUses,
        },
        activeHitboxes: [],
      },
      events: [],
    };
  }

  if (isDashState(player.state)) {
    // 衝刺期間運動（GDD 第 10.3 節）：暫停重力，vy = 0；只有 active 階段以衝刺速度移動，startup／recovery 速度為 0
    let nextVx = getDashPhaseVelocityX(player, config);
    const nextVy = 0;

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

    const nextAirUses = collision.onGround
      ? maxAirNormalDashUses
      : player.dash.airNormalDashUsesLeft;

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
        dash: {
          ...player.dash,
          airNormalDashUsesLeft: nextAirUses,
        },
        activeHitboxes: [],
      },
      events: [],
    };
  }

  if (player.state === 'MeleeAttack') {
    // 平 A 期間移動（GDD v0.10 第 2.1、10.2 節）：
    // 水平加減速、重力、可變跳躍截斷、貼牆滑落與蹬牆跳輸入鎖定皆與 Idle／Run／Air 完全相同；
    // 起手與判定中鎖定朝向（判定框依鎖定朝向跟隨玩家位置），後搖起依水平輸入轉向。
    // 主狀態維持 MeleeAttack，不因起跳、落空、著地或滑牆被覆寫。
    const lockFacing = player.melee.phase !== 'recovery';
    const movedMeleePlayer = computePlatformMovement(
      player,
      input,
      world,
      config,
      wasOnGround,
      flags,
      lockFacing,
    );

    const activeHitboxes = buildActiveMeleeHitboxes(movedMeleePlayer, config);
    return {
      player: {
        ...movedMeleePlayer,
        activeHitboxes,
      },
      events: [],
    };
  }

  if (player.state === 'PlaceMarker') {
    // 放置紀錄點後搖期間移動（不可操作：水平以地面減速度自然停住，受重力與地形碰撞影響）
    let nextVx = player.onGround
      ? decelerateTowardZero(player.vx, moveConfig.groundDecel)
      : decelerateTowardZero(player.vx, moveConfig.airDecel);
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

    const nowOnGround = collision.onGround;
    const nextAirUses = nowOnGround
      ? maxAirNormalDashUses
      : player.dash.airNormalDashUsesLeft;

    return {
      player: {
        ...clonePlayer(player),
        x: collision.x,
        y: collision.y,
        vx: nextVx,
        vy: nextVy,
        onGround: nowOnGround,
        onWallLeft: collision.onWallLeft,
        onWallRight: collision.onWallRight,
        coyoteFrames: nowOnGround ? 0 : player.coyoteFrames,
        jumpCutApplied: nowOnGround ? false : player.jumpCutApplied,
        wallJumpLockFrames: nowOnGround ? 0 : player.wallJumpLockFrames,
        wallJumpLockDir: nowOnGround ? 0 : player.wallJumpLockDir,
        dash: {
          ...player.dash,
          airNormalDashUsesLeft: nextAirUses,
        },
        activeHitboxes: [],
      },
      events: [],
    };
  }

  if (!isBasicMoveState(player.state)) {
    return {
      player: {
        ...clonePlayer(player),
        activeHitboxes: [],
      },
      events: [],
    };
  }

  const movedPlayer = computePlatformMovement(player, input, world, config, wasOnGround, flags, false);
  const nowOnGround = movedPlayer.onGround;
  const nextVx = movedPlayer.vx;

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
  // 平 A 期間沿用一般平台移動（GDD v0.10 第 10.2 節），土狼時間與蹬牆跳輸入鎖定照常倒數
  if (!isBasicMoveState(player.state) && player.state !== 'MeleeAttack') {
    return clonePlayer(player);
  }

  let nextCoyoteFrames = player.coyoteFrames;
  if (player.onGround) {
    nextCoyoteFrames = 0;
  } else if (!(wasOnGround && !flags.justJumped && !flags.justEndedSwap)) {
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
