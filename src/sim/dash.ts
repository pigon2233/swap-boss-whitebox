// src/sim/dash.ts｜同鍵雙模衝刺（無敵衝刺 IDash 與一般衝刺 NormalDash）規則、階段速度模型與冷卻管理。
// 規格依據：GDD v0.9 第 2.1、2.2、3、8、9.3、10.3 節。
// 全程純整數定點運算（1px = 256 單位），零浮點數，所有遊戲數值皆從 TunablesConfig 讀取。

import type { TunablesConfig } from './config';
import { assertSafeInteger, maxInt, mulInt } from './fixed';
import type { AxisValue } from './input';
import { transitionPlayerState, type SimEvent } from './log';
import {
  createIdleMeleeState,
  type DashPhase,
  type Facing,
  type PlayerState,
  type PlayerStateKind,
} from './state';

/** 衝刺模式（無敵衝刺或一般衝刺）。 */
export type DashMode = 'IDash' | 'NormalDash';

/** 發動衝刺回傳結果（純函式）。 */
export interface StartDashResult {
  readonly player: PlayerState;
  readonly mode: DashMode;
  readonly event: SimEvent | null;
}

/** 結束衝刺回傳結果（純函式）。 */
export interface FinishDashResult {
  readonly player: PlayerState;
  readonly event: SimEvent | null;
}

/** 判斷主狀態是否為衝刺中（IDash 或 NormalDash）。 */
export function isDashState(state: PlayerStateKind): state is DashMode {
  return state === 'IDash' || state === 'NormalDash';
}

/**
 * 判斷無敵衝刺目前是否就緒（GDD 第 3、8 節）：
 * - 脫戰（inCombat === false）：永遠就緒（永遠發動無敵衝刺且不進冷卻）。
 * - 戰鬥中（inCombat === true）：iDashCooldownFrames === 0 時就緒。
 */
export function isIDashReady(player: PlayerState, inCombat: boolean): boolean {
  if (!inCombat) {
    return true;
  }
  return player.dash.iDashCooldownFrames === 0;
}

/**
 * 依同鍵雙模規則決定按下衝刺鍵時應發動之模式（GDD 第 2.1、8、10.3 節）：
 * - 脫戰（inCombat === false）：永遠發動 IDash（不受冷卻與空中次數限制）。
 * - 戰鬥中（inCombat === true）：
 *   - 無敵衝刺冷卻就緒（iDashCooldownFrames === 0）→ IDash（無敵衝刺空中不另限次數）。
 *   - 否則 → 若一般衝刺冷卻就緒（normalDashCooldownFrames === 0）且（在地面或空中一般衝刺尚有次數）→ NormalDash。
 *   - 否則 → null（不可發動衝刺，保留輸入緩衝供後續幀嘗試）。
 */
export function selectDashMode(
  player: PlayerState,
  inCombat: boolean,
): DashMode | null {
  if (!inCombat) {
    return 'IDash';
  }
  if (player.dash.iDashCooldownFrames === 0) {
    return 'IDash';
  }
  if (
    player.dash.normalDashCooldownFrames === 0 &&
    (player.onGround || player.dash.airNormalDashUsesLeft > 0)
  ) {
    return 'NormalDash';
  }
  return null;
}

/** 驗證並取得指定衝刺模式的階段幀數（啟動／持續／後搖）與總幀數。 */
export function getDashPhaseDurations(
  mode: DashMode,
  config: TunablesConfig,
): {
  readonly startupFrames: number;
  readonly activeFrames: number;
  readonly recoveryFrames: number;
  readonly totalFrames: number;
} {
  const dashCfg = mode === 'IDash' ? config.dash.iDash : config.dash.normalDash;
  const labelPrefix = mode === 'IDash' ? 'config.dash.iDash' : 'config.dash.normalDash';
  const startupFrames = assertSafeInteger(
    dashCfg.startupFrames,
    `${labelPrefix}.startupFrames`,
  );
  const activeFrames = assertSafeInteger(
    dashCfg.activeFrames,
    `${labelPrefix}.activeFrames`,
  );
  const recoveryFrames = assertSafeInteger(
    dashCfg.recoveryFrames,
    `${labelPrefix}.recoveryFrames`,
  );
  if (startupFrames < 0 || activeFrames < 0 || recoveryFrames < 0) {
    throw new Error(
      `${mode} 階段幀數不可為負數：startup=${startupFrames}, active=${activeFrames}, recovery=${recoveryFrames}`,
    );
  }
  const totalFrames = assertSafeInteger(
    startupFrames + activeFrames + recoveryFrames,
    `${labelPrefix}.totalFrames`,
  );
  return { startupFrames, activeFrames, recoveryFrames, totalFrames };
}

/** 取得指定衝刺模式的總幀數（啟動 ＋ 持續 ＋ 後搖）。 */
export function getDashTotalFrames(mode: DashMode, config: TunablesConfig): number {
  return getDashPhaseDurations(mode, config).totalFrames;
}

/** 取得指定衝刺模式在「持續（active）」階段的固定水平速度（正定點整數）。 */
export function getDashActiveSpeed(mode: DashMode, config: TunablesConfig): number {
  const speed =
    mode === 'IDash'
      ? assertSafeInteger(config.dash.iDash.speed, 'config.dash.iDash.speed')
      : assertSafeInteger(config.dash.normalDash.speed, 'config.dash.normalDash.speed');
  if (speed < 0) {
    throw new Error(`${mode} 衝刺速度不可為負數，實際值：${speed}`);
  }
  return speed;
}

/**
 * 依當前 stateFrame 計算衝刺階段（startup／active／recovery，GDD 第 10.3 節）。
 * 呼叫端應已先檢查 stateFrame < totalFrames。
 */
export function resolveDashPhase(
  stateFrame: number,
  mode: DashMode,
  config: TunablesConfig,
): DashPhase {
  const safeFrame = assertSafeInteger(stateFrame, 'player.stateFrame');
  const { startupFrames, activeFrames } = getDashPhaseDurations(mode, config);
  if (safeFrame < startupFrames) {
    return 'startup';
  }
  if (safeFrame < assertSafeInteger(startupFrames + activeFrames, 'dash.activeEnd')) {
    return 'active';
  }
  return 'recovery';
}

/**
 * 嘗試發動同鍵雙模衝刺（純函式，對應 GDD 第 2.1、8、10.3 節）：
 * - 方向：有左右輸入時朝該方向，無方向輸入時朝目前朝向，並更新 facing。
 * - 啟動與後搖期間速度為 0；若 startupFrames === 0 立即進入 active 並給予 IDash 無敵幀。
 * - 空中發動 NormalDash 消耗 1 次空中一般衝刺次數；IDash 空中不另限次數。
 * - 取消平 A 後搖發動衝刺時一併清除平 A 子狀態與判定框。
 * - 冷卻不在發動時起算，而是從衝刺結束當幀（或被取消當幀）起算。
 */
export function tryStartDash(
  player: PlayerState,
  inCombat: boolean,
  inputMoveX: AxisValue,
  frame: number,
  reason: string,
  config: TunablesConfig,
): StartDashResult | null {
  const mode = selectDashMode(player, inCombat);
  if (mode === null) {
    return null;
  }

  const dashDir: Facing = inputMoveX !== 0 ? inputMoveX : player.facing;
  const initialPhase = resolveDashPhase(0, mode, config);

  let nextAirUses = player.dash.airNormalDashUsesLeft;
  if (mode === 'NormalDash' && !player.onGround) {
    nextAirUses = maxInt(0, assertSafeInteger(nextAirUses - 1, 'airNormalDashUsesLeft'));
  }

  // 無敵幀獨立計數器：只取較大值，絕不覆蓋掉剩餘時間更長的既有受擊無敵（GDD 第 2.2、9.3 節）
  let nextInvulnFrames = player.invulnFrames;
  if (mode === 'IDash' && initialPhase === 'active') {
    const iDashInvuln = assertSafeInteger(
      config.dash.iDash.invulnFrames,
      'config.dash.iDash.invulnFrames',
    );
    if (iDashInvuln < 0) {
      throw new Error(`config.dash.iDash.invulnFrames 不可為負數，實際值：${iDashInvuln}`);
    }
    nextInvulnFrames = maxInt(nextInvulnFrames, iDashInvuln);
  }

  const dashBase: PlayerState = {
    ...player,
    hitAttackInstanceIds: [...player.hitAttackInstanceIds],
    vx: 0,
    vy: 0,
    facing: dashDir,
    invulnFrames: nextInvulnFrames,
    coyoteFrames: 0,
    jumpCutApplied: false,
    wallJumpLockFrames: 0,
    wallJumpLockDir: 0,
    melee: createIdleMeleeState(),
    dash: {
      ...player.dash,
      phase: initialPhase,
      direction: dashDir,
      airNormalDashUsesLeft: nextAirUses,
    },
    activeHitboxes: [],
  };

  const transition = transitionPlayerState(dashBase, mode, frame, reason, {
    allowSameState: true,
  });

  return {
    player: transition.player,
    mode,
    event: transition.event,
  };
}

/**
 * 推進衝刺中（stateFrame < totalFrames）之階段更新（純函式）。
 * 當無敵衝刺（IDash）首次進入 active 階段時，給予獨立無敵幀計數（max(現有無敵, config.dash.iDash.invulnFrames)），
 * 確保完整覆蓋全部 active 持續幀。
 */
export function updateActiveDashPhase(
  player: PlayerState,
  config: TunablesConfig,
): PlayerState {
  if (!isDashState(player.state)) {
    return player;
  }

  const nextPhase = resolveDashPhase(player.stateFrame, player.state, config);
  let nextInvulnFrames = player.invulnFrames;

  if (
    player.state === 'IDash' &&
    player.dash.phase !== 'active' &&
    nextPhase === 'active'
  ) {
    const iDashInvuln = assertSafeInteger(
      config.dash.iDash.invulnFrames,
      'config.dash.iDash.invulnFrames',
    );
    if (iDashInvuln < 0) {
      throw new Error(`config.dash.iDash.invulnFrames 不可為負數，實際值：${iDashInvuln}`);
    }
    nextInvulnFrames = maxInt(nextInvulnFrames, iDashInvuln);
  }

  return {
    ...player,
    hitAttackInstanceIds: [...player.hitAttackInstanceIds],
    invulnFrames: nextInvulnFrames,
    dash: {
      ...player.dash,
      phase: nextPhase,
    },
  };
}

/**
 * 計算指定衝刺結束／被取消時應寫入之冷卻幀數（GDD 第 8、10.3 節）：
 * - IDash：僅於 inCombat === true 時進入 config.dash.iDash.cooldownFrames；脫戰不進冷卻。
 * - NormalDash：進入 config.dash.normalDash.cooldownFrames。
 */
export function applyDashCooldownOnEnd(
  player: PlayerState,
  endedMode: DashMode,
  inCombat: boolean,
  config: TunablesConfig,
): PlayerState {
  let nextIDashCd = player.dash.iDashCooldownFrames;
  let nextNormalDashCd = player.dash.normalDashCooldownFrames;

  if (endedMode === 'IDash') {
    if (inCombat) {
      const cd = assertSafeInteger(
        config.dash.iDash.cooldownFrames,
        'config.dash.iDash.cooldownFrames',
      );
      if (cd < 0) {
        throw new Error(`config.dash.iDash.cooldownFrames 不可為負數，實際值：${cd}`);
      }
      nextIDashCd = cd;
    }
  } else {
    const cd = assertSafeInteger(
      config.dash.normalDash.cooldownFrames,
      'config.dash.normalDash.cooldownFrames',
    );
    if (cd < 0) {
      throw new Error(`config.dash.normalDash.cooldownFrames 不可為負數，實際值：${cd}`);
    }
    nextNormalDashCd = cd;
  }

  return {
    ...player,
    hitAttackInstanceIds: [...player.hitAttackInstanceIds],
    dash: {
      ...player.dash,
      phase: 'none',
      direction: 0,
      iDashCooldownFrames: nextIDashCd,
      normalDashCooldownFrames: nextNormalDashCd,
    },
  };
}

/**
 * 計算衝刺狀態當前階段的水平速度（純整數定點，對應 GDD 第 10.3 節）：
 * - 僅於持續（active）階段以固定衝刺速度沿衝刺方向移動；
 * - 啟動（startup）與後搖（recovery）階段速度為 0。
 */
export function getDashPhaseVelocityX(
  player: PlayerState,
  config: TunablesConfig,
): number {
  if (!isDashState(player.state) || player.dash.phase !== 'active') {
    return 0;
  }
  const dashDir: Facing = player.dash.direction !== 0 ? player.dash.direction : player.facing;
  return mulInt(dashDir, getDashActiveSpeed(player.state, config));
}

/**
 * 衝刺被換位取消時的衝刺狀態收尾（純函式，對應 GDD 第 2.1、2.2、10.3 節）：
 * - 同步當幀衝刺水平速度（active 階段為衝刺速度，startup／recovery 為 0）且 vy = 0，供換位保存至 savedVx／savedVy；
 * - 立即清除衝刺階段與方向，並從取消當幀起算對應冷卻（對齊 finishDash 規則：IDash 僅戰鬥中進冷卻，NormalDash 進冷卻）；
 * - 保留獨立無敵幀計數器（invulnFrames 絕不清零）與原主狀態名（供緊接著的 tryStartSwap 記錄正確的來源狀態日誌）。
 */
export function cancelDashForSwap(
  player: PlayerState,
  inCombat: boolean,
  config: TunablesConfig,
): PlayerState {
  if (!isDashState(player.state)) {
    return player;
  }
  const cancelVx = getDashPhaseVelocityX(player, config);
  const withCooldown = applyDashCooldownOnEnd(player, player.state, inCombat, config);
  return {
    ...withCooldown,
    vx: cancelVx,
    vy: 0,
  };
}

/**
 * 衝刺自然結束（stateFrame >= totalFrames，GDD 第 10.3 節）：
 * - 水平速度截斷為最大跑速（config.dash.endSpeedCap）並維持衝刺同向；垂直速度設為 0。
 * - 從本結束當幀起算對應衝刺冷卻（脫戰 IDash 不進冷卻）。
 * - 依著地與速度轉入 Run／Idle／Air。
 */
export function finishDash(
  player: PlayerState,
  inCombat: boolean,
  frame: number,
  config: TunablesConfig,
): FinishDashResult {
  if (!isDashState(player.state)) {
    return {
      player,
      event: null,
    };
  }

  const endedMode: DashMode = player.state;
  const dashDir: Facing = player.dash.direction !== 0 ? player.dash.direction : player.facing;
  const endSpeedCap = assertSafeInteger(config.dash.endSpeedCap, 'config.dash.endSpeedCap');
  if (endSpeedCap < 0) {
    throw new Error(`config.dash.endSpeedCap 不可為負數，實際值：${endSpeedCap}`);
  }
  const truncatedVx = mulInt(dashDir, endSpeedCap);

  const withCooldown = applyDashCooldownOnEnd(player, endedMode, inCombat, config);
  const endedBase: PlayerState = {
    ...withCooldown,
    vx: truncatedVx,
    vy: 0,
  };

  const nextState: PlayerStateKind = !endedBase.onGround
    ? 'Air'
    : truncatedVx !== 0
      ? 'Run'
      : 'Idle';

  const transition = transitionPlayerState(endedBase, nextState, frame, 'dash_end');
  return {
    player: transition.player,
    event: transition.event,
  };
}

/**
 * 階段 6「計時器」幀末倒數衝刺冷卻（GDD 第 3、8、10.3 節）：
 * - 冷卻只在戰鬥中（inCombat === true）倒數；脫戰時暫停倒數。
 * 純函式，不修改傳入物件。
 */
export function tickDashCooldowns(
  player: PlayerState,
  inCombat: boolean,
): PlayerState {
  if (!inCombat) {
    return {
      ...player,
      hitAttackInstanceIds: [...player.hitAttackInstanceIds],
      dash: { ...player.dash },
    };
  }

  const nextIDashCd =
    player.dash.iDashCooldownFrames > 0 ? player.dash.iDashCooldownFrames - 1 : 0;
  const nextNormalDashCd =
    player.dash.normalDashCooldownFrames > 0 ? player.dash.normalDashCooldownFrames - 1 : 0;

  return {
    ...player,
    hitAttackInstanceIds: [...player.hitAttackInstanceIds],
    dash: {
      ...player.dash,
      iDashCooldownFrames: nextIDashCd,
      normalDashCooldownFrames: nextNormalDashCd,
    },
  };
}
