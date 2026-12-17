// src/sim/state.ts｜模擬狀態型別與每幀整數斷言入口（GDD 第 2.1、9.2、10.1、10.6、10.9 節）。

import {
  assertInputBufferState,
  createEmptyInputBuffer,
  type InputBufferState,
} from './buffer';
import { getSolidContacts } from './collision';
import type { TunablesConfig } from './config';
import { assertAllIntegers, assertSafeInteger } from './fixed';
import {
  assertInputMask,
  INPUT_MASK_NONE,
  type AxisValue,
  type InputMask,
} from './input';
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
}

/** 頂層模擬狀態（RNG 內部狀態、上一幀輸入遮罩與單格輸入緩衝皆置於模擬狀態內）。 */
export interface SimState {
  readonly frame: number;
  readonly rng: RngState;
  readonly prevInputMask: InputMask;
  readonly inputBuffer: InputBufferState;
  readonly player: PlayerState;
}

export interface SpawnPoint {
  readonly x: number;
  readonly y: number;
}

/**
 * 依據設定檔與種子建立初始模擬狀態。
 * 所有遊戲初值皆由 config 讀取，不在此處寫死任何遊戲數值。
 * 若提供 world，會依出生碰撞盒與地形接觸狀態初始化著地／貼牆旗標與初始狀態（Idle／Air）。
 */
export function createInitialSimState(
  config: TunablesConfig,
  seed: number,
  spawn: SpawnPoint = { x: 0, y: 0 },
  world?: WorldData,
): SimState {
  const spawnX = assertSafeInteger(spawn.x, 'spawn.x');
  const spawnY = assertSafeInteger(spawn.y, 'spawn.y');
  const width = assertSafeInteger(config.player.hitbox.width, 'config.player.hitbox.width');
  const height = assertSafeInteger(config.player.hitbox.height, 'config.player.hitbox.height');
  const hp = assertSafeInteger(config.player.hp, 'config.player.hp');

  let initialState: PlayerStateKind = 'Idle';
  let onGround = false;
  let onWallLeft = false;
  let onWallRight = false;

  if (world !== undefined) {
    const contacts = getSolidContacts(
      { x: spawnX, y: spawnY, width, height },
      world,
    );
    onGround = contacts.onGround;
    onWallLeft = contacts.onWallLeft;
    onWallRight = contacts.onWallRight;
    initialState = onGround ? 'Idle' : 'Air';
  }

  const state: SimState = {
    frame: 0,
    rng: createRngState(seed),
    prevInputMask: INPUT_MASK_NONE,
    inputBuffer: createEmptyInputBuffer(),
    player: {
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
    },
  };

  assertSimStateIntegers(state);
  return state;
}

/**
 * 驗證模擬狀態中所有數值欄位皆為安全整數（GDD 第 10.9 節每幀整數斷言），
 * 並驗證上一幀輸入遮罩、單格輸入緩衝與玩家移動狀態之語意合法性。
 */
export function assertSimStateIntegers(state: SimState): void {
  assertAllIntegers(state, 'SimState');
  assertInputMask(state.prevInputMask, 'SimState.prevInputMask');
  assertInputBufferState(state.inputBuffer);

  const p = state.player;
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
}
