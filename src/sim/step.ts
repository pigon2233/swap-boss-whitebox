// src/sim/step.ts｜固定每幀更新順序之純函式模擬步（GDD 第 9.2、10.1、10.6、10.9 節）。
// 固定更新順序：
// 1. 輸入取樣（input_sample）
// 2. 輸入緩衝（input_buffer）
// 3. 狀態機（state_machine）
// 4. 移動與碰撞（move_and_collide）
// 5. Hitbox／Hurtbox 結算（hitbox_hurtbox）
// 6. 計時器（timers）
// 純函式保證：絕不修改傳入的 state、config 或 world；events 為附加輸出，不屬於模擬狀態、不納入狀態雜湊。

import {
  tickInputBuffer,
  writeInputBuffer,
  type InputBufferState,
} from './buffer';
import { validateTunablesConfig, type TunablesConfig } from './config';
import { assertSafeInteger } from './fixed';
import {
  assertInputMask,
  sampleInputFrame,
  type InputFrame,
  type InputMask,
} from './input';
import type { SimEvent } from './log';
import {
  NO_PLAYER_FRAME_MOVE_FLAGS,
  stepPlayerMoveAndCollide,
  stepPlayerStateMachine,
  tickPlayerMoveTimers,
  type PlayerFrameMoveFlags,
} from './player';
import type { RngState } from './rng';
import {
  assertSimStateIntegers,
  type PlayerState,
  type SimState,
} from './state';
import type { WorldData } from './world';

/** 固定每幀更新順序（對應 GDD 第 9.2 節硬規則）。 */
export const STEP_STAGE_ORDER = [
  'input_sample',
  'input_buffer',
  'state_machine',
  'move_and_collide',
  'hitbox_hurtbox',
  'timers',
] as const;

export type StepStageName = (typeof STEP_STAGE_ORDER)[number];

/** 單幀模擬結果：全新不可變狀態 ＋ 附加輸出事件（events 不納入狀態雜湊）。 */
export interface StepResult {
  readonly state: SimState;
  readonly events: readonly SimEvent[];
}

/** 傳遞給各階段的唯讀上下文快照。 */
export interface StepStageContext {
  readonly stage: StepStageName;
  readonly frame: number;
  readonly input: InputFrame;
  readonly config: TunablesConfig;
  readonly world?: WorldData;
  readonly rng: RngState;
  readonly inputBuffer: InputBufferState;
  readonly player: PlayerState;
  readonly events: readonly SimEvent[];
}

/** 階段掛勾可回傳的不可變增量更新（不修改原狀態物件）。 */
export interface StepStagePatch {
  readonly rng?: RngState;
  readonly inputBuffer?: InputBufferState;
  readonly player?: PlayerState;
  readonly events?: readonly SimEvent[];
}

export type StepStageHook = (ctx: StepStageContext) => StepStagePatch | void;

/** 供骨架驗證與測試注入階段邏輯的純函式掛勾（依固定 6 階段順序執行）。 */
export interface StepHooks {
  readonly onInputSample?: StepStageHook;
  readonly onInputBuffer?: StepStageHook;
  readonly onStateMachine?: StepStageHook;
  readonly onMoveAndCollide?: StepStageHook;
  readonly onResolveHitboxes?: StepStageHook;
  readonly onTimers?: StepStageHook;
}

/** step 函式可選參數（傳入 world 時執行平台移動與碰撞；未傳入時僅執行骨架流程）。 */
export interface StepOptions {
  readonly world?: WorldData;
  readonly hooks?: StepHooks;
}

interface WorkingStepState {
  rng: RngState;
  inputBuffer: InputBufferState;
  player: PlayerState;
  events: SimEvent[];
}

function appendEvents(target: SimEvent[], incoming: readonly SimEvent[]): void {
  for (let i = 0; i < incoming.length; i++) {
    target.push(incoming[i]);
  }
}

function applyStageHook(
  stage: StepStageName,
  frame: number,
  input: InputFrame,
  config: TunablesConfig,
  world: WorldData | undefined,
  working: WorkingStepState,
  hook: StepStageHook | undefined,
): void {
  if (hook === undefined) {
    return;
  }
  const ctx: StepStageContext = {
    stage,
    frame,
    input,
    config,
    world,
    rng: { ...working.rng },
    inputBuffer: { ...working.inputBuffer },
    player: { ...working.player },
    events: [...working.events],
  };
  const patch = hook(ctx);
  if (patch === undefined) {
    return;
  }
  if (patch.rng !== undefined) {
    working.rng = { ...patch.rng };
  }
  if (patch.inputBuffer !== undefined) {
    working.inputBuffer = { ...patch.inputBuffer };
  }
  if (patch.player !== undefined) {
    working.player = { ...patch.player };
  }
  if (patch.events !== undefined && patch.events.length > 0) {
    appendEvents(working.events, patch.events);
  }
}

/**
 * 推進一個固定 60Hz 模擬步（純函式）。
 *
 * 固定更新順序（GDD 第 9.2 節）：
 * 1. 輸入取樣：依本幀遮罩與 state.prevInputMask 計算按下／放開邊緣與方向軸。
 * 2. 輸入緩衝：依優先序寫入新按下邊緣（TTL = config.input.bufferFrames），新輸入覆蓋舊的。
 * 3. 狀態機：嘗試消耗輸入緩衝並執行狀態轉換（提供 world 時執行玩家基礎移動跳躍／蹬牆跳）。
 * 4. 移動與碰撞：更新水平加減速、重力、可變跳躍截斷、貼牆滑落與純整數 AABB 碰撞解析。
 * 5. Hitbox／Hurtbox 結算：攻擊與受擊判定（骨架；後續卡片接入）。
 * 6. 計時器：未消耗的緩衝於幀末 TTL - 1；更新土狼時間與蹬牆跳鎖定；無敵幀獨立倒數；狀態幀與總幀數遞增。
 */
export function step(
  state: SimState,
  inputMask: InputMask,
  config: TunablesConfig,
  options?: StepOptions,
): StepResult {
  assertSimStateIntegers(state);
  validateTunablesConfig(config);
  const currentMask = assertInputMask(inputMask, 'inputMask');
  const currentFrame = assertSafeInteger(state.frame, 'state.frame');
  const world = options?.world;
  const hooks = options?.hooks;

  // 階段 1：輸入取樣
  const input = sampleInputFrame(currentMask, state.prevInputMask);

  const working: WorkingStepState = {
    rng: { ...state.rng },
    inputBuffer: { ...state.inputBuffer },
    player: { ...state.player },
    events: [],
  };

  applyStageHook(
    'input_sample',
    currentFrame,
    input,
    config,
    world,
    working,
    hooks?.onInputSample,
  );

  // 階段 2：輸入緩衝（按下當幀寫入 TTL = config.input.bufferFrames，未減 1）
  working.inputBuffer = writeInputBuffer(
    working.inputBuffer,
    input.pressed,
    currentFrame,
    config.input.bufferFrames,
  );
  applyStageHook(
    'input_buffer',
    currentFrame,
    input,
    config,
    world,
    working,
    hooks?.onInputBuffer,
  );

  // 階段 3：狀態機（提供 world 時執行玩家基礎移動狀態機：地面跳、土狼跳、蹬牆跳）
  const wasOnGround = working.player.onGround;
  let moveFlags: PlayerFrameMoveFlags = NO_PLAYER_FRAME_MOVE_FLAGS;
  if (world !== undefined) {
    const smResult = stepPlayerStateMachine(
      working.player,
      working.inputBuffer,
      currentFrame,
      config,
    );
    working.player = smResult.player;
    working.inputBuffer = smResult.inputBuffer;
    moveFlags = smResult.flags;
    appendEvents(working.events, smResult.events);
  }
  applyStageHook(
    'state_machine',
    currentFrame,
    input,
    config,
    world,
    working,
    hooks?.onStateMachine,
  );

  // 階段 4：移動與碰撞（提供 world 時執行玩家基礎平台移動與純整數 AABB 碰撞）
  if (world !== undefined) {
    const moveResult = stepPlayerMoveAndCollide(
      working.player,
      input,
      world,
      currentFrame,
      config,
      wasOnGround,
      moveFlags,
    );
    working.player = moveResult.player;
    appendEvents(working.events, moveResult.events);
  }
  applyStageHook(
    'move_and_collide',
    currentFrame,
    input,
    config,
    world,
    working,
    hooks?.onMoveAndCollide,
  );

  // 階段 5：Hitbox／Hurtbox 結算（骨架；後續卡片於此接入攻防判定）
  applyStageHook(
    'hitbox_hurtbox',
    currentFrame,
    input,
    config,
    world,
    working,
    hooks?.onResolveHitboxes,
  );

  // 階段 6：計時器（幀末）
  // 6a. 輸入緩衝未消耗時於幀末 TTL - 1，歸零即失效（GDD 第 10.6 節）
  working.inputBuffer = tickInputBuffer(working.inputBuffer);

  // 6b. 玩家移動相關計時器（土狼時間與蹬牆跳輸入鎖定）
  if (world !== undefined) {
    working.player = tickPlayerMoveTimers(working.player, wasOnGround, moveFlags);
  }

  // 6c. 獨立無敵幀計數器（不隨狀態轉換清除，GDD 第 2.2、9.3 節）與狀態幀計數器
  const nextInvulnFrames =
    working.player.invulnFrames > 0 ? working.player.invulnFrames - 1 : 0;
  const nextStateFrame = assertSafeInteger(working.player.stateFrame + 1, 'player.stateFrame');
  working.player = {
    ...working.player,
    invulnFrames: nextInvulnFrames,
    stateFrame: nextStateFrame,
  };

  applyStageHook('timers', currentFrame, input, config, world, working, hooks?.onTimers);

  const nextState: SimState = {
    frame: assertSafeInteger(currentFrame + 1, 'state.frame'),
    rng: { ...working.rng },
    prevInputMask: input.held,
    inputBuffer: { ...working.inputBuffer },
    player: { ...working.player },
  };

  // 每幀整數斷言（GDD 第 10.9 節）
  assertSimStateIntegers(nextState);

  return {
    state: nextState,
    events: working.events,
  };
}
