// src/sim/telemetry-events.ts｜step 附加遙測事件純型別與純建構器（GDD 第 7.3、10.8、10.9 節）。
// 硬規則：
// - 遙測事件僅為 step 的附加輸出，絕不屬於 SimState、絕不納入 hashSimState。
// - 全程純函式、純安全整數驗證、零浮點數、零 Math.random / Date / performance / window / document / JSON.stringify。

import type { BossPhase } from './boss/boss';
import type { BossMoveId } from './boss/moves';
import type { DashMode } from './dash';
import { assertSafeInteger } from './fixed';
import type { MarkerSlot } from './marker';
import type { PlayerStateKind } from './state';

/** 換位來源狀態分類（嚴格對應 GDD 第 7.3 節）。 */
export type SwapSourceCategory =
  | 'Idle/Run'
  | 'Air'
  | 'MeleeAttack'
  | 'IDash'
  | 'NormalDash'
  | 'PlaceMarker'
  | 'HurtStunBuffered';

/** 固定順序之換位來源狀態分類清單。 */
export const SWAP_SOURCE_CATEGORIES: readonly SwapSourceCategory[] = [
  'Idle/Run',
  'Air',
  'MeleeAttack',
  'IDash',
  'NormalDash',
  'PlaceMarker',
  'HurtStunBuffered',
];

/** 玩家受擊傷害來源類型。 */
export type PlayerDamageSourceKind = 'boss' | 'hazard' | 'external';

/** 白盒重置原因類型。 */
export type TelemetryResetReason = 'reset_input' | 'death_auto_reset';

/** 換位輸入事件（記錄玩家按下 SWAP_1／SWAP_2 邊緣的幀號，供 H3 延遲追蹤）。 */
export interface SwapInputTelemetryEvent {
  readonly type: 'swap_input';
  readonly frame: number;
  readonly slot: MarkerSlot;
  readonly duringHitstop: boolean;
}

/** 換位啟動事件（進入 4F Swap 狀態當幀發出，含來源狀態分類、槽位與原始輸入幀）。 */
export interface SwapStartedTelemetryEvent {
  readonly type: 'swap_started';
  readonly frame: number;
  readonly inputFrame: number;
  readonly slot: MarkerSlot;
  readonly targetMarkerId: number;
  readonly fromState: PlayerStateKind;
  readonly sourceCategory: SwapSourceCategory;
  readonly reason: string;
}

/** 換位傳送完成事件（第 5 幀結束 4F 傳送當幀發出，供 H3 計算輸入到傳送完成幀數）。 */
export interface SwapCompletedTelemetryEvent {
  readonly type: 'swap_completed';
  readonly frame: number;
  readonly targetMarkerId: number;
  readonly toState: PlayerStateKind;
  readonly reason: string;
}

/** 換位推擠失敗取消事件（第 3 幀卡牆取消當幀發出，不計入 H3 完成樣本）。 */
export interface SwapCancelledTelemetryEvent {
  readonly type: 'swap_cancelled';
  readonly frame: number;
  readonly targetMarkerId: number;
  readonly reason: string;
}

/** 衝刺啟動事件（區分無敵衝刺 IDash 與一般衝刺 NormalDash）。 */
export interface DashStartedTelemetryEvent {
  readonly type: 'dash_started';
  readonly frame: number;
  readonly mode: DashMode;
  readonly isInvincible: boolean;
  readonly fromState: PlayerStateKind;
  readonly reason: string;
}

/** 玩家實際扣血受擊事件（僅於實際扣血 > 0 時發出；無敵格擋與 0 傷害不發出）。 */
export interface PlayerDamagedTelemetryEvent {
  readonly type: 'player_damaged';
  readonly frame: number;
  readonly damageTaken: number;
  readonly playerHpBefore: number;
  readonly playerHpAfter: number;
  readonly fatal: boolean;
  readonly duringSwap: boolean;
  readonly sourceKind: PlayerDamageSourceKind;
  readonly bossMove: BossMoveId | null;
  readonly bossSegmentIndex: number;
  readonly attackInstanceId: number | null;
}

/** 玩家對木樁 Boss 造成實際傷害事件。 */
export interface BossDamagedTelemetryEvent {
  readonly type: 'boss_damaged';
  readonly frame: number;
  readonly damageDealt: number;
  readonly bossHpBefore: number;
  readonly bossHpAfter: number;
  readonly bossMaxHp: number;
  readonly fatal: boolean;
}

/** Boss 招式開始事件（進入前搖／判定／收招硬直當幀發出）。 */
export interface BossMoveStartedTelemetryEvent {
  readonly type: 'boss_move_started';
  readonly frame: number;
  readonly move: BossMoveId;
  readonly phase: BossPhase;
}

/** Boss 招式結束事件（自然完成或因 Boss 死亡中斷當幀發出）。 */
export interface BossMoveEndedTelemetryEvent {
  readonly type: 'boss_move_ended';
  readonly frame: number;
  readonly move: BossMoveId;
  readonly interruptedByDeath: boolean;
}

/** Boss 單段攻擊判定開始事件（每段獨立 AttackInstanceID）。 */
export interface BossSegmentStartedTelemetryEvent {
  readonly type: 'boss_segment_started';
  readonly frame: number;
  readonly move: BossMoveId;
  readonly segmentIndex: number;
  readonly attackInstanceId: number;
}

/** Boss 單段攻擊判定結束事件（用於依 GDD 第 10.8 節結算該招／該段是否成功迴避）。 */
export interface BossSegmentEndedTelemetryEvent {
  readonly type: 'boss_segment_ended';
  readonly frame: number;
  readonly move: BossMoveId;
  readonly segmentIndex: number;
  readonly attackInstanceId: number;
  readonly playerAlive: boolean;
}

/** 玩家死亡進入 Dead 事件。 */
export interface PlayerDiedTelemetryEvent {
  readonly type: 'player_died';
  readonly frame: number;
  readonly bossHp: number;
  readonly bossMaxHp: number;
  readonly reason: string;
}

/** 木樁 Boss 血量歸零被擊敗事件。 */
export interface BossDefeatedTelemetryEvent {
  readonly type: 'boss_defeated';
  readonly frame: number;
  readonly playerHp: number;
  readonly bossMaxHp: number;
}

/** 白盒輪次重置事件（手動按 R 或 Dead 後自動重置）。 */
export interface RoundResetTelemetryEvent {
  readonly type: 'round_reset';
  readonly frame: number;
  readonly reason: TelemetryResetReason;
  readonly playerHpBefore: number;
  readonly playerMaxHp: number;
  readonly bossHpBefore: number;
  readonly bossMaxHp: number;
  readonly seed: number;
}

/** step 附加遙測事件 discriminated union（絕不屬於 SimState、不納入 hashSimState）。 */
export type TelemetryEvent =
  | SwapInputTelemetryEvent
  | SwapStartedTelemetryEvent
  | SwapCompletedTelemetryEvent
  | SwapCancelledTelemetryEvent
  | DashStartedTelemetryEvent
  | PlayerDamagedTelemetryEvent
  | BossDamagedTelemetryEvent
  | BossMoveStartedTelemetryEvent
  | BossMoveEndedTelemetryEvent
  | BossSegmentStartedTelemetryEvent
  | BossSegmentEndedTelemetryEvent
  | PlayerDiedTelemetryEvent
  | BossDefeatedTelemetryEvent
  | RoundResetTelemetryEvent;

function assertNonNegativeInt(value: number, label: string): number {
  const safe = assertSafeInteger(value, label);
  if (safe < 0) {
    throw new Error(`${label} 不可為負數，實際值：${safe}`);
  }
  return safe;
}

function assertPositiveInt(value: number, label: string): number {
  const safe = assertSafeInteger(value, label);
  if (safe <= 0) {
    throw new Error(`${label} 必須為正整數，實際值：${safe}`);
  }
  return safe;
}

/** 依換位前狀態與觸發原因歸類為 GDD 第 7.3 節之換位來源狀態分類。 */
export function classifySwapSourceCategory(
  fromState: PlayerStateKind,
  reason: string,
): SwapSourceCategory {
  if (fromState === 'HurtStun' || reason === 'swap_buffered_after_hurt_stun') {
    return 'HurtStunBuffered';
  }
  if (fromState === 'Air') {
    return 'Air';
  }
  if (fromState === 'MeleeAttack') {
    return 'MeleeAttack';
  }
  if (fromState === 'IDash') {
    return 'IDash';
  }
  if (fromState === 'NormalDash') {
    return 'NormalDash';
  }
  if (fromState === 'PlaceMarker') {
    return 'PlaceMarker';
  }
  return 'Idle/Run';
}

export function createSwapInputEvent(
  frame: number,
  slot: MarkerSlot,
  duringHitstop: boolean,
): SwapInputTelemetryEvent {
  return {
    type: 'swap_input',
    frame: assertNonNegativeInt(frame, 'telemetry.swap_input.frame'),
    slot,
    duringHitstop,
  };
}

export function createSwapStartedEvent(
  frame: number,
  inputFrame: number,
  slot: MarkerSlot,
  targetMarkerId: number,
  fromState: PlayerStateKind,
  reason: string,
): SwapStartedTelemetryEvent {
  const safeFrame = assertNonNegativeInt(frame, 'telemetry.swap_started.frame');
  const safeInputFrame = assertNonNegativeInt(inputFrame, 'telemetry.swap_started.inputFrame');
  return {
    type: 'swap_started',
    frame: safeFrame,
    inputFrame: safeInputFrame,
    slot,
    targetMarkerId: assertNonNegativeInt(targetMarkerId, 'telemetry.swap_started.targetMarkerId'),
    fromState,
    sourceCategory: classifySwapSourceCategory(fromState, reason),
    reason,
  };
}

export function createSwapCompletedEvent(
  frame: number,
  targetMarkerId: number,
  toState: PlayerStateKind,
  reason: string,
): SwapCompletedTelemetryEvent {
  return {
    type: 'swap_completed',
    frame: assertNonNegativeInt(frame, 'telemetry.swap_completed.frame'),
    targetMarkerId: assertNonNegativeInt(targetMarkerId, 'telemetry.swap_completed.targetMarkerId'),
    toState,
    reason,
  };
}

export function createSwapCancelledEvent(
  frame: number,
  targetMarkerId: number,
  reason: string,
): SwapCancelledTelemetryEvent {
  return {
    type: 'swap_cancelled',
    frame: assertNonNegativeInt(frame, 'telemetry.swap_cancelled.frame'),
    targetMarkerId: assertNonNegativeInt(targetMarkerId, 'telemetry.swap_cancelled.targetMarkerId'),
    reason,
  };
}

export function createDashStartedEvent(
  frame: number,
  mode: DashMode,
  fromState: PlayerStateKind,
  reason: string,
): DashStartedTelemetryEvent {
  return {
    type: 'dash_started',
    frame: assertNonNegativeInt(frame, 'telemetry.dash_started.frame'),
    mode,
    isInvincible: mode === 'IDash',
    fromState,
    reason,
  };
}

export function createPlayerDamagedEvent(params: {
  readonly frame: number;
  readonly damageTaken: number;
  readonly playerHpBefore: number;
  readonly playerHpAfter: number;
  readonly fatal: boolean;
  readonly duringSwap: boolean;
  readonly sourceKind: PlayerDamageSourceKind;
  readonly bossMove: BossMoveId | null;
  readonly bossSegmentIndex: number;
  readonly attackInstanceId: number | null;
}): PlayerDamagedTelemetryEvent {
  return {
    type: 'player_damaged',
    frame: assertNonNegativeInt(params.frame, 'telemetry.player_damaged.frame'),
    damageTaken: assertPositiveInt(params.damageTaken, 'telemetry.player_damaged.damageTaken'),
    playerHpBefore: assertNonNegativeInt(
      params.playerHpBefore,
      'telemetry.player_damaged.playerHpBefore',
    ),
    playerHpAfter: assertNonNegativeInt(
      params.playerHpAfter,
      'telemetry.player_damaged.playerHpAfter',
    ),
    fatal: params.fatal,
    duringSwap: params.duringSwap,
    sourceKind: params.sourceKind,
    bossMove: params.bossMove,
    bossSegmentIndex: assertNonNegativeInt(
      params.bossSegmentIndex,
      'telemetry.player_damaged.bossSegmentIndex',
    ),
    attackInstanceId:
      params.attackInstanceId === null
        ? null
        : assertSafeInteger(params.attackInstanceId, 'telemetry.player_damaged.attackInstanceId'),
  };
}

export function createBossDamagedEvent(params: {
  readonly frame: number;
  readonly damageDealt: number;
  readonly bossHpBefore: number;
  readonly bossHpAfter: number;
  readonly bossMaxHp: number;
  readonly fatal: boolean;
}): BossDamagedTelemetryEvent {
  return {
    type: 'boss_damaged',
    frame: assertNonNegativeInt(params.frame, 'telemetry.boss_damaged.frame'),
    damageDealt: assertPositiveInt(params.damageDealt, 'telemetry.boss_damaged.damageDealt'),
    bossHpBefore: assertNonNegativeInt(params.bossHpBefore, 'telemetry.boss_damaged.bossHpBefore'),
    bossHpAfter: assertNonNegativeInt(params.bossHpAfter, 'telemetry.boss_damaged.bossHpAfter'),
    bossMaxHp: assertPositiveInt(params.bossMaxHp, 'telemetry.boss_damaged.bossMaxHp'),
    fatal: params.fatal,
  };
}

export function createBossMoveStartedEvent(
  frame: number,
  move: BossMoveId,
  phase: BossPhase,
): BossMoveStartedTelemetryEvent {
  return {
    type: 'boss_move_started',
    frame: assertNonNegativeInt(frame, 'telemetry.boss_move_started.frame'),
    move,
    phase,
  };
}

export function createBossMoveEndedEvent(
  frame: number,
  move: BossMoveId,
  interruptedByDeath: boolean,
): BossMoveEndedTelemetryEvent {
  return {
    type: 'boss_move_ended',
    frame: assertNonNegativeInt(frame, 'telemetry.boss_move_ended.frame'),
    move,
    interruptedByDeath,
  };
}

export function createBossSegmentStartedEvent(
  frame: number,
  move: BossMoveId,
  segmentIndex: number,
  attackInstanceId: number,
): BossSegmentStartedTelemetryEvent {
  return {
    type: 'boss_segment_started',
    frame: assertNonNegativeInt(frame, 'telemetry.boss_segment_started.frame'),
    move,
    segmentIndex: assertPositiveInt(segmentIndex, 'telemetry.boss_segment_started.segmentIndex'),
    attackInstanceId: assertNonNegativeInt(
      attackInstanceId,
      'telemetry.boss_segment_started.attackInstanceId',
    ),
  };
}

export function createBossSegmentEndedEvent(
  frame: number,
  move: BossMoveId,
  segmentIndex: number,
  attackInstanceId: number,
  playerAlive: boolean,
): BossSegmentEndedTelemetryEvent {
  return {
    type: 'boss_segment_ended',
    frame: assertNonNegativeInt(frame, 'telemetry.boss_segment_ended.frame'),
    move,
    segmentIndex: assertPositiveInt(segmentIndex, 'telemetry.boss_segment_ended.segmentIndex'),
    attackInstanceId: assertNonNegativeInt(
      attackInstanceId,
      'telemetry.boss_segment_ended.attackInstanceId',
    ),
    playerAlive,
  };
}

export function createPlayerDiedEvent(
  frame: number,
  bossHp: number,
  bossMaxHp: number,
  reason: string,
): PlayerDiedTelemetryEvent {
  return {
    type: 'player_died',
    frame: assertNonNegativeInt(frame, 'telemetry.player_died.frame'),
    bossHp: assertNonNegativeInt(bossHp, 'telemetry.player_died.bossHp'),
    bossMaxHp: assertPositiveInt(bossMaxHp, 'telemetry.player_died.bossMaxHp'),
    reason,
  };
}

export function createBossDefeatedEvent(
  frame: number,
  playerHp: number,
  bossMaxHp: number,
): BossDefeatedTelemetryEvent {
  return {
    type: 'boss_defeated',
    frame: assertNonNegativeInt(frame, 'telemetry.boss_defeated.frame'),
    playerHp: assertNonNegativeInt(playerHp, 'telemetry.boss_defeated.playerHp'),
    bossMaxHp: assertPositiveInt(bossMaxHp, 'telemetry.boss_defeated.bossMaxHp'),
  };
}

export function createRoundResetEvent(params: {
  readonly frame: number;
  readonly reason: TelemetryResetReason;
  readonly playerHpBefore: number;
  readonly playerMaxHp: number;
  readonly bossHpBefore: number;
  readonly bossMaxHp: number;
  readonly seed: number;
}): RoundResetTelemetryEvent {
  return {
    type: 'round_reset',
    frame: assertNonNegativeInt(params.frame, 'telemetry.round_reset.frame'),
    reason: params.reason,
    playerHpBefore: assertNonNegativeInt(
      params.playerHpBefore,
      'telemetry.round_reset.playerHpBefore',
    ),
    playerMaxHp: assertPositiveInt(params.playerMaxHp, 'telemetry.round_reset.playerMaxHp'),
    bossHpBefore: assertNonNegativeInt(params.bossHpBefore, 'telemetry.round_reset.bossHpBefore'),
    bossMaxHp: assertPositiveInt(params.bossMaxHp, 'telemetry.round_reset.bossMaxHp'),
    seed: assertSafeInteger(params.seed, 'telemetry.round_reset.seed'),
  };
}
