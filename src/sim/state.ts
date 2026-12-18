// src/sim/state.ts｜模擬狀態型別、白盒重置與每幀整數斷言入口（GDD 第 2.1、9.2、10.1、10.4、10.6、10.8、10.9 節）。

import {
  assertBossStateIntegers,
  createInitialBossState,
  type BossPhase,
  type BossState,
} from './boss/boss';
import type { BossMoveId } from './boss/moves';
export type { BossMoveId, BossPhase, BossState };
import {
  assertInputBufferState,
  createEmptyInputBuffer,
  type InputBufferState,
} from './buffer';
import { getSolidContacts } from './collision';
import type { TunablesConfig } from './config';
import { assertAllIntegers, assertSafeInteger } from './fixed';
import {
  assertAttackHitbox,
  MELEE_DIRECTION_IDS,
  MELEE_PHASE_IDS,
  type AttackHitbox,
  type MeleeDirection,
  type MeleePhase,
} from './hitbox';
import {
  assertInputMask,
  INPUT_MASK_NONE,
  type AxisValue,
  type InputMask,
} from './input';
import { createStateTransitionEvent, type StateTransitionEvent } from './log';
import {
  assertMarkerPoint,
  clearAllMarkers,
  INITIAL_MARKER_ID,
  type MarkerPoint,
  type MarkerSlot,
} from './marker';
export type { MarkerPoint, MarkerSlot };
import { createRngState, type RngState } from './rng';
import type { WorldData } from './world';

/** 玩家主狀態列舉（對應 GDD 第 2.1 節互斥狀態表）。 */
export type PlayerStateKind =
  | 'Idle'
  | 'Run'
  | 'Air'
  | 'MeleeAttack'
  | 'IDash'
  | 'NormalDash'
  | 'PlaceMarker'
  | 'Swap'
  | 'HurtStun'
  | 'Dead';

/** 玩家主狀態固定整數代碼（供狀態雜湊依固定整數序列化使用）。 */
export const PLAYER_STATE_IDS: Readonly<Record<PlayerStateKind, number>> = {
  Idle: 0,
  Run: 1,
  Air: 2,
  MeleeAttack: 3,
  IDash: 4,
  NormalDash: 5,
  PlaceMarker: 6,
  Swap: 7,
  HurtStun: 8,
  Dead: 9,
};

/** 朝向：1 代表向右，-1 代表向左。 */
export type Facing = 1 | -1;

/** 衝刺階段列舉（啟動／持續／後搖，GDD 第 10.3 節）。 */
export type DashPhase = 'none' | 'startup' | 'active' | 'recovery';

/** 衝刺階段固定整數代碼（供狀態雜湊依固定整數序列化使用）。 */
export const DASH_PHASE_IDS: Readonly<Record<DashPhase, number>> = {
  none: 0,
  startup: 1,
  active: 2,
  recovery: 3,
};

/** 玩家近戰三段平 A 狀態（起手／判定中／後搖分開記錄，GDD 第 2.1、10.2 節）。 */
export interface PlayerMeleeState {
  readonly phase: MeleePhase;
  readonly direction: MeleeDirection;
  /** 當前連段段數（0 代表非攻擊狀態；1..comboLength 代表第 1..N 段）。 */
  readonly comboStep: number;
  /** 當前攻擊實例唯一識別碼（0 代表非攻擊狀態；>= 1 代表有效 AttackInstanceID）。 */
  readonly attackInstanceId: number;
  /** 後搖期間是否已預約接續下一段連段。 */
  readonly comboQueued: boolean;
  /** 本次下劈攻擊實例是否已觸發過命中回彈。 */
  readonly downBounceApplied: boolean;
  /** 本次攻擊實例已命中過之目標 ID 清單（同一 AttackInstanceID 不重複命中同一目標）。 */
  readonly hitTargetIds: readonly number[];
}

/** 玩家同鍵雙模衝刺狀態（GDD 第 2.1、8、10.3 節）。 */
export interface PlayerDashState {
  readonly phase: DashPhase;
  /** 衝刺水平方向（-1 向左、1 向右、0 非衝刺中）。 */
  readonly direction: AxisValue;
  /** 無敵衝刺剩餘冷卻幀數（0 代表就緒；只在戰鬥中倒數，從衝刺結束當幀起算）。 */
  readonly iDashCooldownFrames: number;
  /** 一般衝刺剩餘冷卻幀數（0 代表就緒；只在戰鬥中倒數，從衝刺結束當幀起算）。 */
  readonly normalDashCooldownFrames: number;
  /** 空中剩餘一般衝刺次數（著地或下劈命中時重置為 config.dash.normalDash.airUses）。 */
  readonly airNormalDashUsesLeft: number;
}

/** 玩家 4F 換位傳送子狀態（GDD 第 2.2、8、10.4、10.5 節）。 */
export interface PlayerSwapState {
  /** 兩次成功換位之間的剩餘間隔幀數（0 代表可發動；從換位開始幀起算，推擠失敗取消時歸 0）。 */
  readonly intervalFrames: number;
  /** 進行中換位的目標紀錄點 ID（0 代表非換位中；>= 1 代表有效 MarkerPoint.id）。 */
  readonly targetMarkerId: number;
  /** 換位開始時玩家原位碰撞盒左上角 x（定點整數；非換位中為 0）。 */
  readonly originX: number;
  /** 換位開始時玩家原位碰撞盒左上角 y（定點整數；非換位中為 0）。 */
  readonly originY: number;
  /** 換位開始時玩家原腳下中心 x（第 3 幀紀錄點移入位置；非換位中為 0）。 */
  readonly originFootX: number;
  /** 換位開始時玩家原腳底 y（第 3 幀紀錄點移入位置；非換位中為 0）。 */
  readonly originFootY: number;
  /** 目標紀錄點對應的玩家碰撞盒左上角 x（定點整數；非換位中為 0）。 */
  readonly targetX: number;
  /** 目標紀錄點對應的玩家碰撞盒左上角 y（定點整數；非換位中為 0）。 */
  readonly targetY: number;
  /** 4F 傳送期間凍結保留的原始水平速度（第 5 幀或取消時還原；非換位中為 0）。 */
  readonly savedVx: number;
  /** 4F 傳送期間凍結保留的原始垂直速度（第 5 幀或取消時還原；非換位中為 0）。 */
  readonly savedVy: number;
  /** 第 3 幀是否已成功將玩家與受擊框移至目標點（第 1–2 幀為 false，第 3–4 幀為 true）。 */
  readonly movedToTarget: boolean;
  /** 本次傳送途中是否已結算過 Hazard 區傷害（避免同一場換位在第 3–4 幀重複扣血）。 */
  readonly hazardHitApplied: boolean;
  /** 傳送途中是否累積待處理受擊（第 5 幀傳送結束後套用硬直與擊退，或致命進 Dead）。 */
  readonly pendingHit: boolean;
  /** 傳送途中累積的待處理受擊是否導致 HP 歸零（跑完 4F 後於第 5 幀進入 Dead）。 */
  readonly pendingHitFatal: boolean;
  /** 傳送途中待處理受擊的擊退水平方向（-1 向左、1 向右、0 無待處理擊退）。 */
  readonly pendingKnockbackDir: AxisValue;
}

/** 初始攻擊實例識別碼起始值（結構常數：正整數單調遞增）。 */
export const INITIAL_ATTACK_INSTANCE_ID = 1;

/** 建立非攻擊狀態的預設平 A 子狀態。 */
export function createIdleMeleeState(): PlayerMeleeState {
  return {
    phase: 'none',
    direction: 'none',
    comboStep: 0,
    attackInstanceId: 0,
    comboQueued: false,
    downBounceApplied: false,
    hitTargetIds: [],
  };
}

/** 建立初始衝刺子狀態（從設定檔讀取空中一般衝刺次數初值）。 */
export function createInitialDashState(config: TunablesConfig): PlayerDashState {
  const airUses = assertSafeInteger(
    config.dash.normalDash.airUses,
    'config.dash.normalDash.airUses',
  );
  if (airUses < 0) {
    throw new Error(`config.dash.normalDash.airUses 不可為負數，實際值：${airUses}`);
  }
  return {
    phase: 'none',
    direction: 0,
    iDashCooldownFrames: 0,
    normalDashCooldownFrames: 0,
    airNormalDashUsesLeft: airUses,
  };
}

/** 建立初始（或已結束）換位子狀態（可選保留剩餘換位間隔幀數）。 */
export function createInitialSwapState(intervalFrames = 0): PlayerSwapState {
  const safeInterval = assertSafeInteger(intervalFrames, 'swap.intervalFrames');
  if (safeInterval < 0) {
    throw new Error(`swap.intervalFrames 不可為負數，實際值：${safeInterval}`);
  }
  return {
    intervalFrames: safeInterval,
    targetMarkerId: 0,
    originX: 0,
    originY: 0,
    originFootX: 0,
    originFootY: 0,
    targetX: 0,
    targetY: 0,
    savedVx: 0,
    savedVy: 0,
    movedToTarget: false,
    hazardHitApplied: false,
    pendingHit: false,
    pendingHitFatal: false,
    pendingKnockbackDir: 0,
  };
}

/** 玩家核心狀態（所有座標、速度、尺寸與計時器皆為整數，定點比例 1px = 256 單位）。 */
export interface PlayerState {
  readonly state: PlayerStateKind;
  readonly stateFrame: number;
  readonly x: number;
  readonly y: number;
  readonly vx: number;
  readonly vy: number;
  readonly width: number;
  readonly height: number;
  readonly facing: Facing;
  readonly hp: number;
  readonly invulnFrames: number;
  readonly onGround: boolean;
  /** 是否貼齊左側實心牆或房間左邊界。 */
  readonly onWallLeft: boolean;
  /** 是否貼齊右側實心牆或房間右邊界。 */
  readonly onWallRight: boolean;
  /** 剩餘土狼時間幀數（0 代表不可土狼跳；離地後最多 config.input.coyoteFrames 幀）。 */
  readonly coyoteFrames: number;
  /** 本次離地上升是否已執行過可變跳躍截斷（確保每次跳躍只截斷一次）。 */
  readonly jumpCutApplied: boolean;
  /** 蹬牆跳剩餘水平輸入鎖定幀數（期間忽略朝牆方向的水平輸入）。 */
  readonly wallJumpLockFrames: number;
  /** 蹬牆跳輸入鎖定要忽略的朝牆方向（-1 左牆、1 右牆、0 無鎖定）。 */
  readonly wallJumpLockDir: AxisValue;
  /** 本輪已對玩家實際結算過傷害的 AttackInstanceID 清單（同一 ID 不重複扣血，GDD 第 9.3 節）。 */
  readonly hitAttackInstanceIds: readonly number[];
  /** 近戰三段平 A 子狀態（起手／判定中／後搖與連段追蹤）。 */
  readonly melee: PlayerMeleeState;
  /** 同鍵雙模衝刺子狀態（階段、冷卻與空中一般衝刺次數）。 */
  readonly dash: PlayerDashState;
  /** 本幀作用中的玩家攻擊判定框清單（非判定中為空陣列；供階段 5 結算與渲染層唯讀繪製）。 */
  readonly activeHitboxes: readonly AttackHitbox[];
  /** 放置紀錄點剩餘冷卻幀數（0 代表就緒；僅於戰鬥中倒數，脫戰立即重置為 0，GDD 第 3、8 節）。 */
  readonly placeMarkerCooldownFrames: number;
  /** 4F 換位傳送與換位間隔子狀態（GDD 第 2.2、8、10.4、10.5 節）。 */
  readonly swap: PlayerSwapState;
}

/** 頂層模擬狀態（RNG 內部狀態、上一幀輸入遮罩、單格輸入緩衝、頓幀計數、戰鬥狀態與場上紀錄點皆置於模擬狀態內）。 */
export interface SimState {
  readonly frame: number;
  /** 剩餘 Hitstop 頓幀計數（0 代表正常活動幀；> 0 時凍結物理與計時，僅照常寫入輸入緩衝）。 */
  readonly hitstopFrames: number;
  /** 頓幀期間是否曾放開跳鍵（頓幀後第 1 個活動幀補送放開邊緣供可變跳高截斷，隨即清除；T-11D）。 */
  readonly hitstopJumpReleased: boolean;
  readonly rng: RngState;
  readonly prevInputMask: InputMask;
  readonly inputBuffer: InputBufferState;
  /** 是否處於戰鬥中（GDD 第 10.4 節：白盒房間從載入或重置起為 true，直到下一次重置）。 */
  readonly inCombat: boolean;
  /** 下一個分配給攻擊實例的唯一正整數識別碼（單調遞增，重置時回復為 1）。 */
  readonly nextAttackInstanceId: number;
  /** 下一個分配給紀錄點的唯一正整數識別碼（單調遞增，重置與 Dead 清除時回復為 1）。 */
  readonly nextMarkerId: number;
  /** 場上所有紀錄點清單（依 FIFO 由舊到新排列，上限讀 config.marker.maxCount）。 */
  readonly markers: readonly MarkerPoint[];
  /** 白盒起始出生點座標（供自動重置與 reset 輸入還原玩家位置）。 */
  readonly spawn: SpawnPoint;
  readonly player: PlayerState;
  /** 資料驅動的木樁 Boss 狀態（T-12，GDD 第 5、10.7 節）。 */
  readonly boss: BossState;
}

export interface SpawnPoint {
  readonly x: number;
  readonly y: number;
}

/** 白盒重置選項（純函式，不修改傳入狀態）。 */
export interface WhiteboxResetOptions {
  /** 重置後的新幀號（預設沿用 state.frame）。 */
  readonly nextFrame?: number;
  /** 重置後的上一幀輸入遮罩（於 step 內呼叫時填入本幀 held 遮罩，避免按住 reset 連發重置）。 */
  readonly prevInputMask?: InputMask;
  /** 狀態轉換日誌觸發原因（預設 'whitebox_reset'）。 */
  readonly reason?: string;
  /** 狀態轉換日誌所記錄的幀號（預設 state.frame）。 */
  readonly transitionFrame?: number;
}

/** 白盒重置回傳結果（包含全新模擬狀態與狀態轉換事件）。 */
export interface WhiteboxResetResult {
  readonly state: SimState;
  readonly event: StateTransitionEvent;
}

/**
 * 依據設定檔與出生點建立乾淨的初始玩家狀態。
 * 所有遊戲數值皆從 config 讀取，不在此處寫死任何遊戲數值。
 */
function buildInitialPlayerState(
  config: TunablesConfig,
  spawnX: number,
  spawnY: number,
  world?: WorldData,
): PlayerState {
  const width = assertSafeInteger(config.player.hitbox.width, 'config.player.hitbox.width');
  const height = assertSafeInteger(config.player.hitbox.height, 'config.player.hitbox.height');
  const hp = assertSafeInteger(config.player.hp, 'config.player.hp');

  let initialState: PlayerStateKind = 'Idle';
  let onGround = false;
  let onWallLeft = false;
  let onWallRight = false;

  if (world !== undefined) {
    const contacts = getSolidContacts({ x: spawnX, y: spawnY, width, height }, world);
    onGround = contacts.onGround;
    onWallLeft = contacts.onWallLeft;
    onWallRight = contacts.onWallRight;
    initialState = onGround ? 'Idle' : 'Air';
  }

  return {
    state: initialState,
    stateFrame: 0,
    x: spawnX,
    y: spawnY,
    vx: 0,
    vy: 0,
    width,
    height,
    facing: 1,
    hp,
    invulnFrames: 0,
    onGround,
    onWallLeft,
    onWallRight,
    coyoteFrames: 0,
    jumpCutApplied: false,
    wallJumpLockFrames: 0,
    wallJumpLockDir: 0,
    hitAttackInstanceIds: [],
    melee: createIdleMeleeState(),
    dash: createInitialDashState(config),
    activeHitboxes: [],
    placeMarkerCooldownFrames: 0,
    swap: createInitialSwapState(),
  };
}

/**
 * 依據設定檔與種子建立初始模擬狀態。
 * 所有遊戲初值皆由 config 讀取，不在此處寫死任何遊戲數值。
 * 若提供 world，會依出生碰撞盒與地形接觸狀態初始化著地／貼牆旗標與初始狀態（Idle／Air）。
 * 依 GDD 第 10.4 節：白盒房間從載入或重置起 inCombat = true。
 */
export function createInitialSimState(
  config: TunablesConfig,
  seed: number,
  spawn: SpawnPoint = { x: 0, y: 0 },
  world?: WorldData,
): SimState {
  const spawnX = assertSafeInteger(spawn.x, 'spawn.x');
  const spawnY = assertSafeInteger(spawn.y, 'spawn.y');

  const state: SimState = {
    frame: 0,
    hitstopFrames: 0,
    hitstopJumpReleased: false,
    rng: createRngState(seed),
    prevInputMask: INPUT_MASK_NONE,
    inputBuffer: createEmptyInputBuffer(),
    inCombat: true,
    nextAttackInstanceId: INITIAL_ATTACK_INSTANCE_ID,
    nextMarkerId: INITIAL_MARKER_ID,
    markers: clearAllMarkers(),
    spawn: { x: spawnX, y: spawnY },
    player: buildInitialPlayerState(config, spawnX, spawnY, world),
    boss: createInitialBossState(config, world),
  };

  assertSimStateIntegers(state);
  return state;
}

/**
 * 執行白盒重置（純函式，對應 GDD 第 10.4、10.8 節）：
 * - 回復滿血、位置回出生點、速度歸零、清空無敵幀與已命中 AttackInstanceID。
 * - 維持 inCombat = true。
 * - RNG 回到該輪種子（state.rng.seed）。
 * - 清空輸入緩衝、清除全部場上紀錄點並重設紀錄點識別碼與放置冷卻。
 * - 記錄一筆狀態轉換事件（from 原狀態 -> 重置後初始狀態）。
 */
export function resetWhiteboxState(
  state: SimState,
  config: TunablesConfig,
  world?: WorldData,
  options?: WhiteboxResetOptions,
): WhiteboxResetResult {
  assertSimStateIntegers(state);
  const spawnX = assertSafeInteger(state.spawn.x, 'state.spawn.x');
  const spawnY = assertSafeInteger(state.spawn.y, 'state.spawn.y');
  const nextFrame = assertSafeInteger(options?.nextFrame ?? state.frame, 'reset.nextFrame');
  const transitionFrame = assertSafeInteger(
    options?.transitionFrame ?? state.frame,
    'reset.transitionFrame',
  );
  const prevInputMask = assertInputMask(
    options?.prevInputMask ?? INPUT_MASK_NONE,
    'reset.prevInputMask',
  );
  const reason = options?.reason ?? 'whitebox_reset';

  const resetPlayer = buildInitialPlayerState(config, spawnX, spawnY, world);
  const nextState: SimState = {
    frame: nextFrame,
    hitstopFrames: 0,
    hitstopJumpReleased: false,
    rng: createRngState(state.rng.seed),
    prevInputMask,
    inputBuffer: createEmptyInputBuffer(),
    inCombat: true,
    nextAttackInstanceId: INITIAL_ATTACK_INSTANCE_ID,
    nextMarkerId: INITIAL_MARKER_ID,
    markers: clearAllMarkers(),
    spawn: { x: spawnX, y: spawnY },
    player: resetPlayer,
    boss: createInitialBossState(config, world),
  };

  assertSimStateIntegers(nextState);
  const event = createStateTransitionEvent(
    transitionFrame,
    state.player.state,
    resetPlayer.state,
    reason,
  );
  return {
    state: nextState,
    event,
  };
}

/**
 * 驗證模擬狀態中所有數值欄位皆為安全整數（GDD 第 10.9 節每幀整數斷言），
 * 並驗證上一幀輸入遮罩、單格輸入緩衝與玩家狀態之語意合法性。
 */
export function assertSimStateIntegers(state: SimState): void {
  assertAllIntegers(state, 'SimState');
  assertInputMask(state.prevInputMask, 'SimState.prevInputMask');
  assertInputBufferState(state.inputBuffer);

  if (state.frame < 0) {
    throw new Error(`state.frame 不可為負數，實際值：${state.frame}`);
  }
  if (state.hitstopFrames < 0) {
    throw new Error(`state.hitstopFrames 不可為負數，實際值：${state.hitstopFrames}`);
  }
  if (typeof state.hitstopJumpReleased !== 'boolean') {
    throw new Error(
      `state.hitstopJumpReleased 必須為布林值，實際型別：${typeof state.hitstopJumpReleased}`,
    );
  }
  if (typeof state.inCombat !== 'boolean') {
    throw new Error(`state.inCombat 必須為布林值，實際型別：${typeof state.inCombat}`);
  }
  if (state.nextAttackInstanceId <= 0) {
    throw new Error(
      `state.nextAttackInstanceId 必須為正整數，實際值：${state.nextAttackInstanceId}`,
    );
  }
  if (state.nextMarkerId <= 0) {
    throw new Error(`state.nextMarkerId 必須為正整數，實際值：${state.nextMarkerId}`);
  }
  for (let i = 0; i < state.markers.length; i++) {
    assertMarkerPoint(state.markers[i], `state.markers[${i}]`);
  }

  const p = state.player;
  if (p.stateFrame < 0) {
    throw new Error(`player.stateFrame 不可為負數，實際值：${p.stateFrame}`);
  }
  if (p.hp < 0) {
    throw new Error(`player.hp 不可為負數，實際值：${p.hp}`);
  }
  if (p.invulnFrames < 0) {
    throw new Error(`player.invulnFrames 不可為負數，實際值：${p.invulnFrames}`);
  }
  if (p.coyoteFrames < 0) {
    throw new Error(`player.coyoteFrames 不可為負數，實際值：${p.coyoteFrames}`);
  }
  if (p.wallJumpLockFrames < 0) {
    throw new Error(
      `player.wallJumpLockFrames 不可為負數，實際值：${p.wallJumpLockFrames}`,
    );
  }
  if (p.wallJumpLockDir !== -1 && p.wallJumpLockDir !== 0 && p.wallJumpLockDir !== 1) {
    throw new Error(
      `player.wallJumpLockDir 必須為 -1、0 或 1，實際值：${String(p.wallJumpLockDir)}`,
    );
  }
  if (p.wallJumpLockFrames === 0 && p.wallJumpLockDir !== 0) {
    throw new Error(
      `wallJumpLockFrames 為 0 時 wallJumpLockDir 必須為 0，實際值：${p.wallJumpLockDir}`,
    );
  }
  if (p.facing !== 1 && p.facing !== -1) {
    throw new Error(`player.facing 必須為 1 或 -1，實際值：${String(p.facing)}`);
  }

  // 驗證近戰平 A 子狀態
  if (MELEE_PHASE_IDS[p.melee.phase] === undefined) {
    throw new Error(`player.melee.phase 無效：${String(p.melee.phase)}`);
  }
  if (MELEE_DIRECTION_IDS[p.melee.direction] === undefined) {
    throw new Error(`player.melee.direction 無效：${String(p.melee.direction)}`);
  }
  if (p.melee.comboStep < 0) {
    throw new Error(`player.melee.comboStep 不可為負數，實際值：${p.melee.comboStep}`);
  }
  if (p.melee.attackInstanceId < 0) {
    throw new Error(
      `player.melee.attackInstanceId 不可為負數，實際值：${p.melee.attackInstanceId}`,
    );
  }
  if (typeof p.melee.comboQueued !== 'boolean') {
    throw new Error(
      `player.melee.comboQueued 必須為布林值，實際型別：${typeof p.melee.comboQueued}`,
    );
  }
  if (typeof p.melee.downBounceApplied !== 'boolean') {
    throw new Error(
      `player.melee.downBounceApplied 必須為布林值，實際型別：${typeof p.melee.downBounceApplied}`,
    );
  }

  // 驗證衝刺子狀態
  if (DASH_PHASE_IDS[p.dash.phase] === undefined) {
    throw new Error(`player.dash.phase 無效：${String(p.dash.phase)}`);
  }
  if (p.dash.direction !== -1 && p.dash.direction !== 0 && p.dash.direction !== 1) {
    throw new Error(
      `player.dash.direction 必須為 -1、0 或 1，實際值：${String(p.dash.direction)}`,
    );
  }
  if (p.dash.iDashCooldownFrames < 0) {
    throw new Error(
      `player.dash.iDashCooldownFrames 不可為負數，實際值：${p.dash.iDashCooldownFrames}`,
    );
  }
  if (p.dash.normalDashCooldownFrames < 0) {
    throw new Error(
      `player.dash.normalDashCooldownFrames 不可為負數，實際值：${p.dash.normalDashCooldownFrames}`,
    );
  }
  if (p.dash.airNormalDashUsesLeft < 0) {
    throw new Error(
      `player.dash.airNormalDashUsesLeft 不可為負數，實際值：${p.dash.airNormalDashUsesLeft}`,
    );
  }

  // 驗證作用中攻擊判定框
  for (let i = 0; i < p.activeHitboxes.length; i++) {
    assertAttackHitbox(p.activeHitboxes[i]);
  }

  // 驗證放置紀錄點冷卻計數器
  if (p.placeMarkerCooldownFrames < 0) {
    throw new Error(
      `player.placeMarkerCooldownFrames 不可為負數，實際值：${p.placeMarkerCooldownFrames}`,
    );
  }

  // 驗證 4F 換位子狀態
  if (p.swap.intervalFrames < 0) {
    throw new Error(
      `player.swap.intervalFrames 不可為負數，實際值：${p.swap.intervalFrames}`,
    );
  }
  if (p.swap.targetMarkerId < 0) {
    throw new Error(
      `player.swap.targetMarkerId 不可為負數，實際值：${p.swap.targetMarkerId}`,
    );
  }
  if (typeof p.swap.movedToTarget !== 'boolean') {
    throw new Error(
      `player.swap.movedToTarget 必須為布林值，實際型別：${typeof p.swap.movedToTarget}`,
    );
  }
  if (typeof p.swap.hazardHitApplied !== 'boolean') {
    throw new Error(
      `player.swap.hazardHitApplied 必須為布林值，實際型別：${typeof p.swap.hazardHitApplied}`,
    );
  }
  if (typeof p.swap.pendingHit !== 'boolean') {
    throw new Error(
      `player.swap.pendingHit 必須為布林值，實際型別：${typeof p.swap.pendingHit}`,
    );
  }
  if (typeof p.swap.pendingHitFatal !== 'boolean') {
    throw new Error(
      `player.swap.pendingHitFatal 必須為布林值，實際型別：${typeof p.swap.pendingHitFatal}`,
    );
  }
  if (
    p.swap.pendingKnockbackDir !== -1 &&
    p.swap.pendingKnockbackDir !== 0 &&
    p.swap.pendingKnockbackDir !== 1
  ) {
    throw new Error(
      `player.swap.pendingKnockbackDir 必須為 -1、0 或 1，實際值：${String(p.swap.pendingKnockbackDir)}`,
    );
  }

  // 驗證木樁 Boss 狀態
  assertBossStateIntegers(state.boss);
}
