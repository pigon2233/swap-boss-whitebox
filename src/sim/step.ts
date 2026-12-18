// src/sim/step.ts｜固定每幀更新順序之純函式模擬步（GDD 第 9.2、10.1、10.4、10.6、10.8、10.9 節）。
// 固定更新順序：
// 1. 輸入取樣（input_sample）
// 2. 輸入緩衝（input_buffer）
// 3. 狀態機（state_machine）
// 4. 移動與碰撞（move_and_collide）
// 5. Hitbox／Hurtbox 結算（hitbox_hurtbox）
// 6. 計時器（timers）
// 純函式保證：絕不修改傳入的 state、config、world 或 damageSources；events 為附加輸出，不屬於模擬狀態、不納入狀態雜湊。

import {
  applyBossMarkerWipeIfDue,
  applyPlayerMeleeHitsToBoss,
  buildBossDamageSourcesForPlayer,
  cloneBossState,
  createBossAttackTarget,
  stepBossMoveAndCollide,
  stepBossStateMachine,
  tickBossTimers,
  type BossState,
} from './boss/boss';
import type { BossMoveId } from './boss/moves';
import {
  createEmptyInputBuffer,
  tickInputBuffer,
  writeInputBuffer,
  type InputBufferState,
} from './buffer';
import { validateTunablesConfig, type TunablesConfig } from './config';
import { resolvePlayerDamage, type DamageSource } from './damage';
import { applyDashCooldownOnEnd, isDashState, tickDashCooldowns } from './dash';
import { assertSafeInteger } from './fixed';
import type { AttackHitResult, AttackTarget } from './hitbox';
import {
  assertInputMask,
  INPUT_BITS,
  sampleInputFrame,
  type InputFrame,
  type InputMask,
} from './input';
import { transitionPlayerState, type SimEvent } from './log';
import {
  clearAllMarkers,
  cloneMarkers,
  INITIAL_MARKER_ID,
  tickPlaceMarkerCooldown,
  type MarkerPoint,
  type MarkerSlot,
} from './marker';
import { resolvePlayerMeleeHits } from './melee';
import {
  NO_PLAYER_FRAME_MOVE_FLAGS,
  resolveBasicMoveState,
  stepPlayerMoveAndCollide,
  stepPlayerStateMachine,
  tickPlayerMoveTimers,
  type PlayerFrameMoveFlags,
} from './player';
import type { RngState } from './rng';
import {
  assertSimStateIntegers,
  createIdleMeleeState,
  createInitialSwapState,
  resetWhiteboxState,
  type PlayerState,
  type SimState,
} from './state';
import {
  resolveSwapTeleportDamage,
  stepSwapMoveAndPush,
  tickSwapInterval,
} from './swap';
import {
  createBossDamagedEvent,
  createBossDefeatedEvent,
  createBossMoveEndedEvent,
  createBossMoveStartedEvent,
  createBossSegmentEndedEvent,
  createBossSegmentStartedEvent,
  createDashStartedEvent,
  createPlayerDamagedEvent,
  createPlayerDiedEvent,
  createRoundResetEvent,
  createSwapCancelledEvent,
  createSwapCompletedEvent,
  createSwapInputEvent,
  createSwapStartedEvent,
  type TelemetryEvent,
} from './telemetry-events';
import { createHazardZone, type HazardZone, type WorldData } from './world';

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

/** 單幀模擬結果：全新不可變狀態 ＋ 附加輸出事件、命中紀錄與遙測事件（附加輸出皆不屬於模擬狀態、不納入狀態雜湊）。 */
export interface StepResult {
  readonly state: SimState;
  readonly events: readonly SimEvent[];
  readonly attackHits: readonly AttackHitResult[];
  readonly telemetryEvents: readonly TelemetryEvent[];
}

/** 傳遞給各階段的唯讀上下文快照。 */
export interface StepStageContext {
  readonly stage: StepStageName;
  readonly frame: number;
  readonly input: InputFrame;
  readonly config: TunablesConfig;
  readonly world?: WorldData;
  readonly inCombat: boolean;
  readonly rng: RngState;
  readonly inputBuffer: InputBufferState;
  readonly markers: readonly MarkerPoint[];
  readonly player: PlayerState;
  readonly boss: BossState;
  readonly events: readonly SimEvent[];
}

/** 階段掛勾可回傳的不可變增量更新（不修改原狀態物件）。 */
export interface StepStagePatch {
  readonly rng?: RngState;
  readonly inputBuffer?: InputBufferState;
  readonly markers?: readonly MarkerPoint[];
  readonly player?: PlayerState;
  readonly boss?: BossState;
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

/**
 * step 函式可選參數：
 * - 傳入 world 時執行完整白盒房間邏輯（基礎移動、三段平 A、雙模衝刺、放置紀錄點、硬直移動、Dead 鎖定、reset 與 Dead 自動重置）；
 * - 傳入 hazardZones 時與 world.hazards 合併作為本幀有效 Hazard 危險區（禁止放點等判定用）；
 * - 傳入 damageSources 時於階段 5 執行一般化玩家受擊判定；
 * - 傳入 attackTargets 時於階段 5 執行玩家平 A 判定框命中結算；
 * - 未傳入 world 時維持 T-03 純骨架流程，確保既有骨架測試完全相容。
 */
export interface StepOptions {
  readonly world?: WorldData;
  readonly hazardZones?: readonly HazardZone[];
  readonly damageSources?: readonly DamageSource[];
  readonly attackTargets?: readonly AttackTarget[];
  readonly hooks?: StepHooks;
}

interface WorkingStepState {
  hitstopFrames: number;
  inCombat: boolean;
  nextAttackInstanceId: number;
  nextMarkerId: number;
  markers: MarkerPoint[];
  rng: RngState;
  inputBuffer: InputBufferState;
  player: PlayerState;
  boss: BossState;
  events: SimEvent[];
  attackHits: AttackHitResult[];
  telemetryEvents: TelemetryEvent[];
}

/** 依階段 3 Boss 狀態機前後快照產出純遙測附加事件（不影響任何模擬狀態）。 */
function emitBossStage3Telemetry(
  preBoss: BossState,
  postBoss: BossState,
  playerAlive: boolean,
  frame: number,
  out: TelemetryEvent[],
): void {
  const segmentEnded =
    preBoss.phase === 'active' &&
    preBoss.currentMove !== null &&
    (postBoss.phase !== 'active' ||
      postBoss.segmentIndex !== preBoss.segmentIndex ||
      postBoss.attackInstanceId !== preBoss.attackInstanceId ||
      postBoss.currentMove !== preBoss.currentMove);

  if (segmentEnded && preBoss.currentMove !== null) {
    out.push(
      createBossSegmentEndedEvent(
        frame,
        preBoss.currentMove,
        preBoss.segmentIndex,
        preBoss.attackInstanceId,
        playerAlive,
      ),
    );
  }

  const exitedRecovery =
    preBoss.phase === 'recovery' &&
    (postBoss.currentMove !== preBoss.currentMove ||
      postBoss.phase !== 'recovery' ||
      postBoss.phaseFrame < preBoss.phaseFrame);
  // 後搖 0F 時 active 會直接銜接下一招；連出同一招時 currentMove 不變，須改由階段／段數回捲辨識
  const exitedActiveToNextMove =
    preBoss.phase === 'active' &&
    (postBoss.currentMove !== preBoss.currentMove ||
      postBoss.phase === 'telegraph' ||
      (postBoss.phase === 'active' &&
        postBoss.attackInstanceId !== preBoss.attackInstanceId &&
        postBoss.segmentIndex <= preBoss.segmentIndex));

  if ((exitedRecovery || exitedActiveToNextMove) && preBoss.currentMove !== null) {
    out.push(createBossMoveEndedEvent(frame, preBoss.currentMove, false));
  }

  const startedNewMove =
    postBoss.currentMove !== null &&
    postBoss.phase !== 'dead' &&
    (preBoss.phase === 'opening' ||
      preBoss.currentMove === null ||
      exitedRecovery ||
      exitedActiveToNextMove);

  if (startedNewMove && postBoss.currentMove !== null) {
    out.push(createBossMoveStartedEvent(frame, postBoss.currentMove, postBoss.phase));
  }

  const segmentStarted =
    postBoss.phase === 'active' &&
    postBoss.currentMove !== null &&
    (preBoss.phase !== 'active' ||
      postBoss.segmentIndex !== preBoss.segmentIndex ||
      postBoss.attackInstanceId !== preBoss.attackInstanceId ||
      postBoss.currentMove !== preBoss.currentMove);

  if (segmentStarted && postBoss.currentMove !== null) {
    out.push(
      createBossSegmentStartedEvent(
        frame,
        postBoss.currentMove,
        postBoss.segmentIndex,
        postBoss.attackInstanceId,
      ),
    );
  }
}

/** 依階段 3 玩家狀態機轉換事件產出純遙測附加事件（換位啟動／完成、衝刺啟動、傳送致命死亡）。 */
function emitPlayerStage3Telemetry(
  smEvents: readonly SimEvent[],
  prePlayer: PlayerState,
  preInputBuffer: InputBufferState,
  postPlayer: PlayerState,
  postBoss: BossState,
  out: TelemetryEvent[],
): void {
  for (let i = 0; i < smEvents.length; i++) {
    const ev = smEvents[i];
    if (
      ev.from === 'Swap' &&
      (ev.reason === 'swap_end' ||
        ev.reason === 'swap_pending_hurt' ||
        ev.reason === 'swap_fatal_damage')
    ) {
      out.push(
        createSwapCompletedEvent(ev.frame, prePlayer.swap.targetMarkerId, ev.to, ev.reason),
      );
      if (ev.to === 'Dead') {
        out.push(createPlayerDiedEvent(ev.frame, postBoss.hp, postBoss.maxHp, ev.reason));
      }
    }

    if (ev.to === 'Swap') {
      const slot: MarkerSlot = preInputBuffer.action === 'swap2' ? 2 : 1;
      const inputFrame =
        preInputBuffer.pressedFrame >= 0 ? preInputBuffer.pressedFrame : ev.frame;
      out.push(
        createSwapStartedEvent(
          ev.frame,
          inputFrame,
          slot,
          postPlayer.swap.targetMarkerId,
          ev.from,
          ev.reason,
        ),
      );
    } else if (ev.to === 'IDash' || ev.to === 'NormalDash') {
      out.push(createDashStartedEvent(ev.frame, ev.to, ev.from, ev.reason));
    }
  }
}

function clonePlayerForStep(player: PlayerState): PlayerState {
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
    inCombat: working.inCombat,
    rng: { ...working.rng },
    inputBuffer: { ...working.inputBuffer },
    markers: cloneMarkers(working.markers),
    player: clonePlayerForStep(working.player),
    boss: cloneBossState(working.boss),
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
  if (patch.markers !== undefined) {
    working.markers = cloneMarkers(patch.markers);
  }
  if (patch.player !== undefined) {
    working.player = clonePlayerForStep(patch.player);
  }
  if (patch.boss !== undefined) {
    working.boss = cloneBossState(patch.boss);
  }
  if (patch.events !== undefined && patch.events.length > 0) {
    appendEvents(working.events, patch.events);
  }
}

/**
 * 推進一個固定 60Hz 模擬步（純函式）。
 *
 * 固定更新順序（GDD 第 9.2 節）：
 * 1. 輸入取樣：依本幀遮罩與 state.prevInputMask 計算按下／放開邊緣與方向軸；白盒模式偵測 reset 按下即刻重置。
 * 2. 輸入緩衝：Dead 鎖定全部輸入不寫入；其餘狀態依優先序寫入新按下邊緣（TTL = config.input.bufferFrames）。
 * 3. 狀態機：處理 Dead 鎖定、HurtStun 到期恢復、以及基礎移動跳躍／土狼跳／蹬牆跳。
 * 4. 移動與碰撞：處理 Dead 鎖定不動、HurtStun 擊退衰減與重力碰撞、以及基礎平台移動與純整數 AABB 碰撞。
 * 5. Hitbox／Hurtbox 結算：依一般化傷害來源執行玩家受擊、扣血、無敵忽略、AttackInstanceID 去重、擊退與致命進 Dead。
 * 6. 計時器：未消耗緩衝 TTL - 1、移動計時器、無敵幀獨立倒數、狀態幀遞增，以及 Dead 滿 deathResetFrames 自動重置。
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
  const injectedHazards = options?.hazardZones;
  const damageSources = options?.damageSources;
  const attackTargets = options?.attackTargets;
  const hooks = options?.hooks;

  // 合併並驗證本幀有效 Hazard 危險區（world.hazards 與 options.hazardZones）
  const effectiveHazards: HazardZone[] = [];
  if (world !== undefined) {
    for (let i = 0; i < world.hazards.length; i++) {
      const h = world.hazards[i];
      effectiveHazards.push(createHazardZone(h.id, h.box, h.damage));
    }
  }
  if (injectedHazards !== undefined) {
    for (let i = 0; i < injectedHazards.length; i++) {
      const h = injectedHazards[i];
      effectiveHazards.push(createHazardZone(h.id, h.box, h.damage));
    }
  }

  // 階段 1：輸入取樣
  // 頓幀期間放開跳鍵的邊緣無法當場套用可變跳高截斷（物理凍結），
  // 因此記錄於 hitstopJumpReleased，於頓幀後第 1 個活動幀補送一次放開邊緣（T-11D）。
  const sampledInput = sampleInputFrame(currentMask, state.prevInputMask);
  const input: InputFrame =
    state.hitstopFrames === 0 && state.hitstopJumpReleased
      ? { ...sampledInput, released: sampledInput.released | INPUT_BITS.JUMP }
      : sampledInput;

  // 白盒模式：任何時候按下 reset 鍵立即重置白盒房（GDD 第 10.8 節）
  if (world !== undefined && (input.pressed & INPUT_BITS.RESET) !== 0) {
    const resetResult = resetWhiteboxState(state, config, world, {
      nextFrame: assertSafeInteger(currentFrame + 1, 'state.frame'),
      prevInputMask: input.held,
      reason: 'reset_input',
      transitionFrame: currentFrame,
    });
    const resetTelemetry = createRoundResetEvent({
      frame: currentFrame,
      reason: 'reset_input',
      playerHpBefore: state.player.hp,
      playerMaxHp: config.player.hp,
      bossHpBefore: state.boss.hp,
      bossMaxHp: state.boss.maxHp,
      seed: state.rng.seed,
    });
    return {
      state: resetResult.state,
      events: [resetResult.event],
      attackHits: [],
      telemetryEvents: [resetTelemetry],
    };
  }

  const working: WorkingStepState = {
    hitstopFrames: state.hitstopFrames,
    inCombat: state.inCombat,
    nextAttackInstanceId: state.nextAttackInstanceId,
    nextMarkerId: state.nextMarkerId,
    markers: cloneMarkers(state.markers),
    rng: { ...state.rng },
    inputBuffer: { ...state.inputBuffer },
    player: clonePlayerForStep(state.player),
    boss: cloneBossState(state.boss),
    events: [],
    attackHits: [],
    telemetryEvents: [],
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

  // 階段 2：輸入緩衝（Dead 鎖定全部輸入不寫入；其餘狀態按下當幀寫入 TTL = config.input.bufferFrames）
  if (working.player.state === 'Dead') {
    working.inputBuffer = createEmptyInputBuffer();
  } else {
    if ((input.pressed & INPUT_BITS.SWAP_1) !== 0) {
      working.telemetryEvents.push(
        createSwapInputEvent(currentFrame, 1, state.hitstopFrames > 0),
      );
    } else if ((input.pressed & INPUT_BITS.SWAP_2) !== 0) {
      working.telemetryEvents.push(
        createSwapInputEvent(currentFrame, 2, state.hitstopFrames > 0),
      );
    }
    working.inputBuffer = writeInputBuffer(
      working.inputBuffer,
      input.pressed,
      currentFrame,
      config.input.bufferFrames,
    );
  }
  applyStageHook(
    'input_buffer',
    currentFrame,
    input,
    config,
    world,
    working,
    hooks?.onInputBuffer,
  );

  // Hitstop 頓幀凍結（T-11B）：
  // 當 state.hitstopFrames > 0 時，本幀已照常取樣輸入並將新按鍵鎖存寫入 6F 緩衝（不消耗、不扣減 TTL，絕不吃鍵）；
  // 凍結物理位移、狀態機、狀態計時、冷卻倒數、無敵計數、換位／放點計時，僅將 hitstopFrames 減 1 並推進 frame + 1。
  if (state.hitstopFrames > 0) {
    const frozenNextState: SimState = {
      frame: assertSafeInteger(currentFrame + 1, 'state.frame'),
      hitstopFrames: assertSafeInteger(state.hitstopFrames - 1, 'state.hitstopFrames'),
      hitstopJumpReleased:
        state.hitstopJumpReleased || (input.released & INPUT_BITS.JUMP) !== 0,
      rng: { ...working.rng },
      prevInputMask: input.held,
      inputBuffer: { ...working.inputBuffer },
      inCombat: working.inCombat,
      nextAttackInstanceId: working.nextAttackInstanceId,
      nextMarkerId: working.nextMarkerId,
      markers: cloneMarkers(working.markers),
      spawn: { x: state.spawn.x, y: state.spawn.y },
      player: clonePlayerForStep(working.player),
      boss: cloneBossState(working.boss),
    };
    assertSimStateIntegers(frozenNextState);
    return {
      state: frozenNextState,
      events: working.events,
      attackHits: [],
      telemetryEvents: working.telemetryEvents,
    };
  }

  // 階段 3：狀態機（提供 world 時執行完整玩家狀態機；無 world 時亦支援 HurtStun 到期退出）
  const wasOnGround = working.player.onGround;
  let moveFlags: PlayerFrameMoveFlags = NO_PLAYER_FRAME_MOVE_FLAGS;
  if (world !== undefined) {
    const prePlayerForTelemetry = working.player;
    const preInputBufferForTelemetry = working.inputBuffer;
    const preBossForTelemetry = working.boss;

    const smResult = stepPlayerStateMachine(
      working.player,
      working.inputBuffer,
      input,
      working.inCombat,
      working.nextAttackInstanceId,
      working.markers,
      working.nextMarkerId,
      effectiveHazards,
      currentFrame,
      config,
    );
    working.player = smResult.player;
    working.inputBuffer = smResult.inputBuffer;
    working.nextAttackInstanceId = smResult.nextAttackInstanceId;
    working.markers = cloneMarkers(smResult.markers);
    working.nextMarkerId = smResult.nextMarkerId;
    moveFlags = smResult.flags;
    appendEvents(working.events, smResult.events);

    // 推進木樁 Boss 狀態機與排程（GDD 第 10.7 節）
    const bossSmResult = stepBossStateMachine(
      working.boss,
      working.player,
      working.markers,
      working.rng,
      working.nextAttackInstanceId,
      config,
    );
    working.boss = bossSmResult.boss;
    working.rng = bossSmResult.rng;
    working.nextAttackInstanceId = bossSmResult.nextAttackInstanceId;

    // 遙測附加事件順序：先結算 Boss 階段轉換（含判定結束與新招開始），再記錄本幀玩家動作（換位／衝刺）
    // 傳送途中受致命傷時 HP 已歸零但仍為 Swap（第 5 幀才轉 Dead），須以 HP 一併判定存活
    const playerAliveForBossSegment =
      prePlayerForTelemetry.state !== 'Dead' &&
      working.player.state !== 'Dead' &&
      working.player.hp > 0;
    emitBossStage3Telemetry(
      preBossForTelemetry,
      working.boss,
      playerAliveForBossSegment,
      currentFrame,
      working.telemetryEvents,
    );
    emitPlayerStage3Telemetry(
      smResult.events,
      prePlayerForTelemetry,
      preInputBufferForTelemetry,
      working.player,
      working.boss,
      working.telemetryEvents,
    );
  } else if (
    working.player.state === 'HurtStun' &&
    working.player.stateFrame >=
      assertSafeInteger(config.damage.hurtStunFrames, 'config.damage.hurtStunFrames')
  ) {
    const recovered = transitionPlayerState(
      working.player,
      resolveBasicMoveState(working.player),
      currentFrame,
      'hurt_stun_end',
    );
    working.player = recovered.player;
    if (recovered.event !== null) {
      working.events.push(recovered.event);
    }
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

  // 階段 4：移動與碰撞（提供 world 時執行 4F 換位推擠、基礎移動、硬直移動與 Dead 鎖定）
  if (world !== undefined) {
    if (working.player.state === 'Swap') {
      const swapTargetMarkerIdBeforePush = working.player.swap.targetMarkerId;
      const swapMoveResult = stepSwapMoveAndPush(
        working.player,
        working.markers,
        world,
        currentFrame,
        config,
      );
      working.player = swapMoveResult.player;
      working.markers = cloneMarkers(swapMoveResult.markers);
      if (swapMoveResult.fatalCleared) {
        working.inputBuffer = createEmptyInputBuffer();
        working.nextMarkerId = INITIAL_MARKER_ID;
      }
      appendEvents(working.events, swapMoveResult.events);
      if (swapMoveResult.cancelled) {
        const cancelReason =
          swapMoveResult.events.length > 0
            ? swapMoveResult.events[0].reason
            : 'swap_cancel_blocked';
        working.telemetryEvents.push(
          createSwapCancelledEvent(currentFrame, swapTargetMarkerIdBeforePush, cancelReason),
        );
        if (swapMoveResult.fatalCleared) {
          working.telemetryEvents.push(
            createPlayerDiedEvent(
              currentFrame,
              working.boss.hp,
              working.boss.maxHp,
              cancelReason,
            ),
          );
        }
      }
    } else {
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

    // 推進木樁 Boss 移動與撞牆停止（僅 triple_dash active 階段水平衝刺）
    working.boss = stepBossMoveAndCollide(working.boss, world, config);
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

  // 階段 5：Hitbox／Hurtbox 結算（先結算玩家平 A 命中目標與 Boss，再結算抹點震波清點與 Boss／一般化玩家受擊入口）
  const effectiveAttackTargets: AttackTarget[] = [];
  if (attackTargets !== undefined) {
    for (let i = 0; i < attackTargets.length; i++) {
      effectiveAttackTargets.push(attackTargets[i]);
    }
  }
  if (world !== undefined) {
    const bossTarget = createBossAttackTarget(working.boss);
    if (bossTarget !== null) {
      effectiveAttackTargets.push(bossTarget);
    }
  }

  if (effectiveAttackTargets.length > 0 && working.player.activeHitboxes.length > 0) {
    const meleeHitResult = resolvePlayerMeleeHits(
      working.player,
      effectiveAttackTargets,
      currentFrame,
      config,
    );
    working.player = meleeHitResult.player;
    if (world !== undefined && meleeHitResult.hits.length > 0) {
      const bossHpBeforeMelee = working.boss.hp;
      const bossPhaseBeforeMelee = working.boss.phase;
      const bossMoveBeforeMelee = working.boss.currentMove;
      working.boss = applyPlayerMeleeHitsToBoss(working.boss, meleeHitResult.hits);
      const damageDealtToBoss = assertSafeInteger(
        bossHpBeforeMelee - working.boss.hp,
        'damageDealtToBoss',
      );
      if (damageDealtToBoss > 0) {
        working.telemetryEvents.push(
          createBossDamagedEvent({
            frame: currentFrame,
            damageDealt: damageDealtToBoss,
            bossHpBefore: bossHpBeforeMelee,
            bossHpAfter: working.boss.hp,
            bossMaxHp: working.boss.maxHp,
            fatal: working.boss.hp === 0,
          }),
        );
      }
      if (bossPhaseBeforeMelee !== 'dead' && working.boss.phase === 'dead') {
        if (bossMoveBeforeMelee !== null) {
          working.telemetryEvents.push(
            createBossMoveEndedEvent(currentFrame, bossMoveBeforeMelee, true),
          );
        }
        working.telemetryEvents.push(
          createBossDefeatedEvent(currentFrame, working.player.hp, working.boss.maxHp),
        );
      }
    }
    for (let i = 0; i < meleeHitResult.hits.length; i++) {
      const hit = meleeHitResult.hits[i];
      working.attackHits.push(hit);
      if (hit.damage > 0) {
        const meleeHitstop =
          hit.comboStep >= config.melee.comboLength
            ? config.feedback.hitstopFinisherFrames
            : config.feedback.hitstopMeleeFrames;
        working.hitstopFrames = Math.max(working.hitstopFrames, meleeHitstop);
      }
    }
  }

  // 5b. 抹點震波判定第 1 幀清除半徑內所有紀錄點（倖存點維持原 slot 不改號）
  if (world !== undefined) {
    const wipeResult = applyBossMarkerWipeIfDue(working.boss, working.markers, config);
    working.boss = wipeResult.boss;
    working.markers = cloneMarkers(wipeResult.markers);
  }

  // 5c. 合併外部注入傷害來源與本幀 Boss 作用中攻擊判定框
  const effectiveDamageSources: DamageSource[] = [];
  if (damageSources !== undefined) {
    for (let i = 0; i < damageSources.length; i++) {
      effectiveDamageSources.push(damageSources[i]);
    }
  }
  let bossActiveAttackId = 0;
  let bossActiveMove: BossMoveId | null = null;
  let bossActiveSegment = 0;
  if (world !== undefined) {
    const bossSources = buildBossDamageSourcesForPlayer(
      working.boss,
      working.player,
      world,
      config,
    );
    if (bossSources.length > 0 && working.boss.currentMove !== null) {
      bossActiveAttackId = working.boss.attackInstanceId;
      bossActiveMove = working.boss.currentMove;
      bossActiveSegment = working.boss.segmentIndex;
    }
    for (let i = 0; i < bossSources.length; i++) {
      effectiveDamageSources.push(bossSources[i]);
    }
  }

  let hurtAppliedThisFrame = false;
  let dashInterruptedByHitThisFrame = false;
  if (working.player.state === 'Swap') {
    // 傳送中受擊與 Hazard 落點判定（GDD 第 2.2、10.4、10.5 節）：
    // 立即扣血並記錄待處理受擊，但不中斷換位，硬直／擊退／65F 無敵／Dead 延後至第 5 幀套用。
    if (effectiveDamageSources.length > 0 || effectiveHazards.length > 0) {
      const playerHpBeforeSwapDmg = working.player.hp;
      const swapDmgResult = resolveSwapTeleportDamage(
        working.player,
        effectiveDamageSources,
        effectiveHazards,
      );
      working.player = swapDmgResult.player;
      if (swapDmgResult.hit && swapDmgResult.damageTaken > 0) {
        const hitIds = swapDmgResult.player.hitAttackInstanceIds;
        const hitAttackId = swapDmgResult.fromHazard
          ? null
          : hitIds.length > 0
            ? hitIds[hitIds.length - 1]
            : null;
        const fromBoss =
          !swapDmgResult.fromHazard &&
          bossActiveMove !== null &&
          hitAttackId !== null &&
          hitAttackId === bossActiveAttackId;
        working.telemetryEvents.push(
          createPlayerDamagedEvent({
            frame: currentFrame,
            damageTaken: swapDmgResult.damageTaken,
            playerHpBefore: playerHpBeforeSwapDmg,
            playerHpAfter: swapDmgResult.player.hp,
            fatal: swapDmgResult.fatal,
            duringSwap: true,
            sourceKind: swapDmgResult.fromHazard ? 'hazard' : fromBoss ? 'boss' : 'external',
            bossMove: fromBoss ? bossActiveMove : null,
            bossSegmentIndex: fromBoss ? bossActiveSegment : 0,
            attackInstanceId: hitAttackId,
          }),
        );
        working.hitstopFrames = Math.max(
          working.hitstopFrames,
          config.feedback.hitstopHurtFrames,
        );
      }
    }
  } else if (effectiveDamageSources.length > 0) {
    const prevStateBeforeDamage = working.player.state;
    const playerHpBeforeDmg = working.player.hp;
    const dmgResult = resolvePlayerDamage(
      working.player,
      effectiveDamageSources,
      currentFrame,
      config,
    );
    working.player = dmgResult.player;
    appendEvents(working.events, dmgResult.events);
    if (dmgResult.hit) {
      hurtAppliedThisFrame = true;
      if (dmgResult.damageTaken > 0) {
        const hitAttackId = dmgResult.hitAttackInstanceId;
        const fromBoss =
          bossActiveMove !== null &&
          hitAttackId !== null &&
          hitAttackId === bossActiveAttackId;
        working.telemetryEvents.push(
          createPlayerDamagedEvent({
            frame: currentFrame,
            damageTaken: dmgResult.damageTaken,
            playerHpBefore: playerHpBeforeDmg,
            playerHpAfter: dmgResult.player.hp,
            fatal: dmgResult.fatal,
            duringSwap: false,
            sourceKind: fromBoss ? 'boss' : 'external',
            bossMove: fromBoss ? bossActiveMove : null,
            bossSegmentIndex: fromBoss ? bossActiveSegment : 0,
            attackInstanceId: hitAttackId,
          }),
        );
        working.hitstopFrames = Math.max(
          working.hitstopFrames,
          config.feedback.hitstopHurtFrames,
        );
      }
      if (dmgResult.fatal) {
        working.telemetryEvents.push(
          createPlayerDiedEvent(
            currentFrame,
            working.boss.hp,
            working.boss.maxHp,
            'fatal_damage',
          ),
        );
      }
      // 受擊進入 HurtStun／Dead 時清除進行中的平 A 子狀態與作用中判定框
      working.player = {
        ...working.player,
        melee: createIdleMeleeState(),
        activeHitboxes: [],
      };
      // 若衝刺（啟動／後搖無保護期間）被受擊中斷，於非致命時依規則起算衝刺冷卻並清除衝刺階段
      if (isDashState(prevStateBeforeDamage)) {
        if (!dmgResult.fatal) {
          working.player = applyDashCooldownOnEnd(
            working.player,
            prevStateBeforeDamage,
            working.inCombat,
            config,
          );
          dashInterruptedByHitThisFrame = true;
        } else {
          working.player = {
            ...working.player,
            dash: {
              ...working.player.dash,
              phase: 'none',
              direction: 0,
            },
          };
        }
      }
      if (dmgResult.fatal) {
        // Dead 鎖定全部輸入，清除殘留緩衝與全部紀錄點並重設相關狀態（GDD 第 2.1 節；依總指揮規則於 step.ts 處理）
        working.inputBuffer = createEmptyInputBuffer();
        working.markers = cloneMarkers(clearAllMarkers());
        working.nextMarkerId = INITIAL_MARKER_ID;
        working.player = {
          ...working.player,
          placeMarkerCooldownFrames: 0,
          swap: createInitialSwapState(0),
        };
      }
    }
  }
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

  // 6c. 衝刺、放置紀錄點冷卻與 8F 換位間隔倒數、獨立無敵幀與狀態幀計數器
  if (!dashInterruptedByHitThisFrame) {
    working.player = tickDashCooldowns(working.player, working.inCombat);
  }
  working.player = tickPlaceMarkerCooldown(working.player, working.inCombat);
  working.player = tickSwapInterval(working.player);
  // 若本幀階段 5 剛觸發受擊進入 HurtStun／Dead，則保留剛設定的 invulnFrames 與 stateFrame (0)，
  // 使下一幀成為完整 20F 硬直／65F 無敵／60F 死亡自動重置倒數的第 1 幀。
  if (!hurtAppliedThisFrame) {
    const nextInvulnFrames =
      working.player.invulnFrames > 0 ? working.player.invulnFrames - 1 : 0;
    const nextStateFrame = assertSafeInteger(
      working.player.stateFrame + 1,
      'player.stateFrame',
    );
    working.player = {
      ...working.player,
      invulnFrames: nextInvulnFrames,
      stateFrame: nextStateFrame,
    };
  }

  // 6c-2. 木樁 Boss 階段計時器幀末遞增（dead 時不遞增）
  if (world !== undefined) {
    working.boss = tickBossTimers(working.boss);
  }

  applyStageHook('timers', currentFrame, input, config, world, working, hooks?.onTimers);

  // 6d. 白盒死亡自動重置：進入 Dead 滿 config.whitebox.deathResetFrames（初值 60F）後自動重置（GDD 第 10.8 節）
  const deathResetFrames = assertSafeInteger(
    config.whitebox.deathResetFrames,
    'config.whitebox.deathResetFrames',
  );
  if (deathResetFrames < 0) {
    throw new Error(
      `config.whitebox.deathResetFrames 不可為負數，實際值：${deathResetFrames}`,
    );
  }
  if (
    world !== undefined &&
    working.player.state === 'Dead' &&
    working.player.stateFrame >= deathResetFrames
  ) {
    const resetResult = resetWhiteboxState(
      {
        ...state,
        nextMarkerId: working.nextMarkerId,
        markers: cloneMarkers(working.markers),
        player: working.player,
      },
      config,
      world,
      {
        nextFrame: assertSafeInteger(currentFrame + 1, 'state.frame'),
        prevInputMask: input.held,
        reason: 'death_auto_reset',
        transitionFrame: currentFrame,
      },
    );
    working.events.push(resetResult.event);
    working.telemetryEvents.push(
      createRoundResetEvent({
        frame: currentFrame,
        reason: 'death_auto_reset',
        playerHpBefore: working.player.hp,
        playerMaxHp: config.player.hp,
        bossHpBefore: working.boss.hp,
        bossMaxHp: working.boss.maxHp,
        seed: state.rng.seed,
      }),
    );
    return {
      state: resetResult.state,
      events: working.events,
      attackHits: working.attackHits,
      telemetryEvents: working.telemetryEvents,
    };
  }

  const nextState: SimState = {
    frame: assertSafeInteger(currentFrame + 1, 'state.frame'),
    hitstopFrames: assertSafeInteger(working.hitstopFrames, 'state.hitstopFrames'),
    hitstopJumpReleased: false,
    rng: { ...working.rng },
    prevInputMask: input.held,
    inputBuffer: { ...working.inputBuffer },
    inCombat: working.inCombat,
    nextAttackInstanceId: working.nextAttackInstanceId,
    nextMarkerId: working.nextMarkerId,
    markers: cloneMarkers(working.markers),
    spawn: { x: state.spawn.x, y: state.spawn.y },
    player: clonePlayerForStep(working.player),
    boss: cloneBossState(working.boss),
  };

  // 每幀整數斷言（GDD 第 10.9 節）
  assertSimStateIntegers(nextState);

  return {
    state: nextState,
    events: working.events,
    attackHits: working.attackHits,
    telemetryEvents: working.telemetryEvents,
  };
}
