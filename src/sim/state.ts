// src/sim/state.ts｜模擬狀態型別骨架與每幀整數斷言入口（GDD 第 2.1、9.2、10.6、10.9 節）。

import {
  assertInputBufferState,
  createEmptyInputBuffer,
  type InputBufferState,
} from './buffer';
import type { TunablesConfig } from './config';
import { assertAllIntegers, assertSafeInteger } from './fixed';
import { assertInputMask, INPUT_MASK_NONE, type InputMask } from './input';
import { createRngState, type RngState } from './rng';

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

/** 玩家核心狀態骨架（所有座標、速度與尺寸皆為定點整數，1px = 256 單位）。 */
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
}

/** 頂層模擬狀態骨架（RNG 內部狀態、上一幀輸入遮罩與單格輸入緩衝皆置於模擬狀態內）。 */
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
 * 依據設定檔與種子建立初始模擬狀態骨架。
 * 所有遊戲初值皆由 config 讀取，不在此處寫死任何遊戲數值。
 */
export function createInitialSimState(
  config: TunablesConfig,
  seed: number,
  spawn: SpawnPoint = { x: 0, y: 0 },
): SimState {
  const spawnX = assertSafeInteger(spawn.x, 'spawn.x');
  const spawnY = assertSafeInteger(spawn.y, 'spawn.y');
  const width = assertSafeInteger(config.player.hitbox.width, 'config.player.hitbox.width');
  const height = assertSafeInteger(config.player.hitbox.height, 'config.player.hitbox.height');
  const hp = assertSafeInteger(config.player.hp, 'config.player.hp');

  const state: SimState = {
    frame: 0,
    rng: createRngState(seed),
    prevInputMask: INPUT_MASK_NONE,
    inputBuffer: createEmptyInputBuffer(),
    player: {
      state: 'Idle',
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
      onGround: false,
    },
  };

  assertSimStateIntegers(state);
  return state;
}

/**
 * 驗證模擬狀態中所有數值欄位皆為安全整數（GDD 第 10.9 節每幀整數斷言），
 * 並驗證上一幀輸入遮罩與單格輸入緩衝之語意合法性。
 */
export function assertSimStateIntegers(state: SimState): void {
  assertAllIntegers(state, 'SimState');
  assertInputMask(state.prevInputMask, 'SimState.prevInputMask');
  assertInputBufferState(state.inputBuffer);
}
