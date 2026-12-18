// src/debug/telemetry.ts｜H1–H3 遙測收集器、每輪統計封存與 JSON／CSV（LF 換行）匯出工具（GDD 第 7.2、7.3、10.8、10.9 節）。
// 設計原則：
// - 只消費 step() 附加輸出的 TelemetryEvent，絕不屬於 SimState、絕不納入 hashSimState、絕不修改任何模擬狀態。
// - 所有遊戲規則門檻（例如連鎖吃招視窗 chainHitWindowFrames）皆由 TunablesConfig 讀取，不在程式內寫死遊戲數值。
// - 安全處理 0 迴避、0 樣本等除法邊界，絕不出現 NaN 或 Infinity。

import type { BossMoveId } from '../sim/boss/moves';
import { normalizeLineEndings, type TunablesConfig } from '../sim/config';
import { assertSafeInteger } from '../sim/fixed';
import type { MarkerSlot } from '../sim/marker';
import type { StepResult } from '../sim/step';
import {
  SWAP_SOURCE_CATEGORIES,
  type SwapSourceCategory,
  type TelemetryEvent,
  type TelemetryResetReason,
} from '../sim/telemetry-events';

/** 遙測匯出結構版本號（結構常數）。 */
export const TELEMETRY_SCHEMA_VERSION = 1;

/** 固定順序之木樁 Boss 五招 ID 清單。 */
export const TELEMETRY_BOSS_MOVES: readonly BossMoveId[] = [
  'floor_sweep',
  'triple_dash',
  'marker_wipe_wave',
  'landing_trap',
  'ultimate_recovery',
];

/** 成功迴避方式分類（嚴格依 GDD 第 10.8 節優先序：換位 > 無敵衝刺 > 一般衝刺 > 走位）。 */
export type DodgeMethod = 'swap' | 'iDash' | 'normalDash' | 'positioning';

/** 成功迴避方式固定順序清單（即優先序）。 */
export const DODGE_METHODS: readonly DodgeMethod[] = [
  'swap',
  'iDash',
  'normalDash',
  'positioning',
];

/** 單輪戰鬥結算結果。 */
export type TelemetryRoundOutcome = 'in_progress' | 'victory' | 'defeat' | 'aborted';

/** 單輪封存原因（進行中為 null）。 */
export type TelemetryRoundEndReason = TelemetryResetReason | 'manual_archive' | null;

/** 單一 Boss 招式的吃招與迴避統計。 */
export interface PerMoveTelemetryReport {
  readonly hitsTaken: number;
  readonly damageTaken: number;
  readonly dodgesTotal: number;
  readonly dodgesByMethod: Readonly<Record<DodgeMethod, number>>;
}

/** H3 換位輸入到傳送完成幀數統計（0 樣本時皆為 0，絕不出現 NaN／Infinity）。 */
export interface SwapLatencyReport {
  readonly samples: readonly number[];
  readonly count: number;
  readonly avgFrames: number;
  readonly minFrames: number;
  readonly maxFrames: number;
}

/** 單輪 H1–H3 完整遙測報告（不可變快照）。 */
export interface TelemetryRoundReport {
  readonly roundIndex: number;
  readonly seed: number | null;
  readonly startFrame: number | null;
  readonly endFrame: number | null;
  readonly framesObserved: number;
  readonly outcome: TelemetryRoundOutcome;
  readonly resetReason: TelemetryRoundEndReason;
  readonly totalSwaps: number;
  readonly completedSwaps: number;
  readonly cancelledSwaps: number;
  readonly swapsBySource: Readonly<Record<SwapSourceCategory, number>>;
  readonly swapsBySlot: Readonly<{ readonly 1: number; readonly 2: number }>;
  readonly iDashCount: number;
  readonly normalDashCount: number;
  readonly totalHitsTaken: number;
  readonly chainHitCount: number;
  readonly chainHitWindowFrames: number;
  readonly perMove: Readonly<Record<BossMoveId, PerMoveTelemetryReport>>;
  readonly dodgesTotal: number;
  readonly dodgesByMethod: Readonly<Record<DodgeMethod, number>>;
  readonly h2SwapDodgeRatio: number;
  readonly h2SwapDodgePercent: number;
  readonly h3SwapLatency: SwapLatencyReport;
  readonly playerMaxHp: number;
  readonly playerRemainingHp: number;
  readonly bossMaxHp: number;
  readonly bossRemainingHp: number;
  readonly damageTakenTotal: number;
  readonly damageDealtTotal: number;
  readonly bossKeyMoveDamageConfig: number;
}

/** 多輪彙總統計（供 UI 總覽與匯出分析使用）。 */
export interface TelemetryAggregateSummary {
  readonly roundCount: number;
  readonly victories: number;
  readonly defeats: number;
  readonly aborted: number;
  readonly inProgress: number;
  readonly totalFramesObserved: number;
  readonly totalSwaps: number;
  readonly completedSwaps: number;
  readonly cancelledSwaps: number;
  readonly swapsBySource: Readonly<Record<SwapSourceCategory, number>>;
  readonly swapsBySlot: Readonly<{ readonly 1: number; readonly 2: number }>;
  readonly iDashCount: number;
  readonly normalDashCount: number;
  readonly totalHitsTaken: number;
  readonly chainHitCount: number;
  readonly perMove: Readonly<Record<BossMoveId, PerMoveTelemetryReport>>;
  readonly dodgesTotal: number;
  readonly dodgesByMethod: Readonly<Record<DodgeMethod, number>>;
  readonly h2SwapDodgeRatio: number;
  readonly h2SwapDodgePercent: number;
  readonly h3SwapLatency: SwapLatencyReport;
  readonly damageTakenTotal: number;
  readonly damageDealtTotal: number;
}

/** 遙測收集器唯讀完整快照（供 UI 面板與 JSON／CSV 匯出共用）。 */
export interface TelemetrySnapshot {
  readonly version: number;
  readonly enabled: boolean;
  readonly chainHitWindowFrames: number;
  readonly currentRound: TelemetryRoundReport;
  readonly completedRounds: readonly TelemetryRoundReport[];
  readonly completedSummary: TelemetryAggregateSummary;
  readonly overallSummary: TelemetryAggregateSummary;
}

/** 消費事件時可選附帶的唯讀幀狀態提示（用於同步血量與種子，不影響模擬）。 */
export interface TelemetryFrameHint {
  readonly frame: number;
  readonly seed?: number;
  readonly playerHp?: number;
  readonly playerMaxHp?: number;
  readonly bossHp?: number;
  readonly bossMaxHp?: number;
  readonly chainHitWindowFrames?: number;
  readonly bossKeyMoveDamageConfig?: number;
}

/** 建立 TelemetryCollector 的設定參數（遊戲數值由 TunablesConfig 注入，禁止寫死）。 */
export interface TelemetryCollectorOptions {
  readonly config?: TunablesConfig;
  readonly chainHitWindowFrames?: number;
  readonly playerMaxHp?: number;
  readonly bossMaxHp?: number;
  readonly bossKeyMoveDamageConfig?: number;
  readonly enabled?: boolean;
  readonly seed?: number | null;
}

/** CSV 匯出選項。 */
export interface TelemetryCsvExportOptions {
  /** 是否在 CSV 中包含當前尚未結束的輪次（預設 true）。 */
  readonly includeCurrentRound?: boolean;
}

interface MutablePerMoveTelemetry {
  hitsTaken: number;
  damageTaken: number;
  dodgesTotal: number;
  dodgesByMethod: Record<DodgeMethod, number>;
}

interface PendingSwapTracker {
  readonly inputFrame: number;
  readonly startFrame: number;
  readonly slot: MarkerSlot;
  readonly targetMarkerId: number;
}

interface ActiveBossWindowTracker {
  move: BossMoveId;
  usedSwap: boolean;
  usedIDash: boolean;
  usedNormalDash: boolean;
  hitPlayer: boolean;
  activeAttackInstanceId: number;
}

interface MutableRoundState {
  roundIndex: number;
  seed: number | null;
  startFrame: number | null;
  endFrame: number | null;
  framesObserved: number;
  outcome: TelemetryRoundOutcome;
  resetReason: TelemetryRoundEndReason;
  totalSwaps: number;
  completedSwaps: number;
  cancelledSwaps: number;
  swapsBySource: Record<SwapSourceCategory, number>;
  swapsBySlot: { 1: number; 2: number };
  iDashCount: number;
  normalDashCount: number;
  totalHitsTaken: number;
  chainHitCount: number;
  chainHitWindowFrames: number;
  perMove: Record<BossMoveId, MutablePerMoveTelemetry>;
  dodgesTotal: number;
  dodgesByMethod: Record<DodgeMethod, number>;
  h3Samples: number[];
  playerMaxHp: number;
  playerRemainingHp: number;
  bossMaxHp: number;
  bossRemainingHp: number;
  damageTakenTotal: number;
  damageDealtTotal: number;
  bossKeyMoveDamageConfig: number;
  lastActualHitFrame: number | null;
  pendingSwap: PendingSwapTracker | null;
  activeBossWindow: ActiveBossWindowTracker | null;
}

const JSON_INDENT_SPACES = 2;
const PERCENT_SCALE = 100;

function createZeroSwapsBySource(): Record<SwapSourceCategory, number> {
  return {
    'Idle/Run': 0,
    Air: 0,
    MeleeAttack: 0,
    IDash: 0,
    NormalDash: 0,
    PlaceMarker: 0,
    HurtStunBuffered: 0,
  };
}

function createZeroDodgesByMethod(): Record<DodgeMethod, number> {
  return {
    swap: 0,
    iDash: 0,
    normalDash: 0,
    positioning: 0,
  };
}

function createZeroPerMove(): Record<BossMoveId, MutablePerMoveTelemetry> {
  return {
    floor_sweep: { hitsTaken: 0, damageTaken: 0, dodgesTotal: 0, dodgesByMethod: createZeroDodgesByMethod() },
    triple_dash: { hitsTaken: 0, damageTaken: 0, dodgesTotal: 0, dodgesByMethod: createZeroDodgesByMethod() },
    marker_wipe_wave: { hitsTaken: 0, damageTaken: 0, dodgesTotal: 0, dodgesByMethod: createZeroDodgesByMethod() },
    landing_trap: { hitsTaken: 0, damageTaken: 0, dodgesTotal: 0, dodgesByMethod: createZeroDodgesByMethod() },
    ultimate_recovery: { hitsTaken: 0, damageTaken: 0, dodgesTotal: 0, dodgesByMethod: createZeroDodgesByMethod() },
  };
}

/** 安全計算 H2 換位迴避占比（0 迴避時回傳 0，絕不產生 NaN 或 Infinity）。 */
export function computeH2SwapDodgeRatio(
  swapDodges: number,
  totalDodges: number,
): number {
  if (totalDodges <= 0 || swapDodges <= 0) {
    return 0;
  }
  const ratio = swapDodges / totalDodges;
  return Number.isFinite(ratio) ? ratio : 0;
}

/** 安全計算 H3 換位延遲統計（0 樣本時皆為 0，絕不產生 NaN 或 Infinity）。 */
export function computeSwapLatencyReport(samples: readonly number[]): SwapLatencyReport {
  const count = samples.length;
  if (count === 0) {
    return {
      samples: [],
      count: 0,
      avgFrames: 0,
      minFrames: 0,
      maxFrames: 0,
    };
  }
  let sum = 0;
  let minVal = samples[0];
  let maxVal = samples[0];
  const copied: number[] = [];
  for (let i = 0; i < count; i++) {
    const val = samples[i];
    copied.push(val);
    sum += val;
    if (val < minVal) {
      minVal = val;
    }
    if (val > maxVal) {
      maxVal = val;
    }
  }
  const avg = sum / count;
  return {
    samples: copied,
    count,
    avgFrames: Number.isFinite(avg) ? avg : 0,
    minFrames: minVal,
    maxFrames: maxVal,
  };
}

/** 依 GDD 第 10.8 節固定優先序決定單次成功迴避之歸類：換位 > 無敵衝刺 > 一般衝刺 > 走位。 */
export function classifyDodgeMethod(flags: {
  readonly usedSwap: boolean;
  readonly usedIDash: boolean;
  readonly usedNormalDash: boolean;
}): DodgeMethod {
  if (flags.usedSwap) {
    return 'swap';
  }
  if (flags.usedIDash) {
    return 'iDash';
  }
  if (flags.usedNormalDash) {
    return 'normalDash';
  }
  return 'positioning';
}

function freezePerMove(
  perMove: Record<BossMoveId, MutablePerMoveTelemetry>,
): Readonly<Record<BossMoveId, PerMoveTelemetryReport>> {
  return {
    floor_sweep: {
      hitsTaken: perMove.floor_sweep.hitsTaken,
      damageTaken: perMove.floor_sweep.damageTaken,
      dodgesTotal: perMove.floor_sweep.dodgesTotal,
      dodgesByMethod: { ...perMove.floor_sweep.dodgesByMethod },
    },
    triple_dash: {
      hitsTaken: perMove.triple_dash.hitsTaken,
      damageTaken: perMove.triple_dash.damageTaken,
      dodgesTotal: perMove.triple_dash.dodgesTotal,
      dodgesByMethod: { ...perMove.triple_dash.dodgesByMethod },
    },
    marker_wipe_wave: {
      hitsTaken: perMove.marker_wipe_wave.hitsTaken,
      damageTaken: perMove.marker_wipe_wave.damageTaken,
      dodgesTotal: perMove.marker_wipe_wave.dodgesTotal,
      dodgesByMethod: { ...perMove.marker_wipe_wave.dodgesByMethod },
    },
    landing_trap: {
      hitsTaken: perMove.landing_trap.hitsTaken,
      damageTaken: perMove.landing_trap.damageTaken,
      dodgesTotal: perMove.landing_trap.dodgesTotal,
      dodgesByMethod: { ...perMove.landing_trap.dodgesByMethod },
    },
    ultimate_recovery: {
      hitsTaken: perMove.ultimate_recovery.hitsTaken,
      damageTaken: perMove.ultimate_recovery.damageTaken,
      dodgesTotal: perMove.ultimate_recovery.dodgesTotal,
      dodgesByMethod: { ...perMove.ultimate_recovery.dodgesByMethod },
    },
  };
}

function snapshotRound(round: MutableRoundState): TelemetryRoundReport {
  const h2Ratio = computeH2SwapDodgeRatio(round.dodgesByMethod.swap, round.dodgesTotal);
  return {
    roundIndex: round.roundIndex,
    seed: round.seed,
    startFrame: round.startFrame,
    endFrame: round.endFrame,
    framesObserved: round.framesObserved,
    outcome: round.outcome,
    resetReason: round.resetReason,
    totalSwaps: round.totalSwaps,
    completedSwaps: round.completedSwaps,
    cancelledSwaps: round.cancelledSwaps,
    swapsBySource: { ...round.swapsBySource },
    swapsBySlot: { 1: round.swapsBySlot[1], 2: round.swapsBySlot[2] },
    iDashCount: round.iDashCount,
    normalDashCount: round.normalDashCount,
    totalHitsTaken: round.totalHitsTaken,
    chainHitCount: round.chainHitCount,
    chainHitWindowFrames: round.chainHitWindowFrames,
    perMove: freezePerMove(round.perMove),
    dodgesTotal: round.dodgesTotal,
    dodgesByMethod: { ...round.dodgesByMethod },
    h2SwapDodgeRatio: h2Ratio,
    h2SwapDodgePercent: h2Ratio * PERCENT_SCALE,
    h3SwapLatency: computeSwapLatencyReport(round.h3Samples),
    playerMaxHp: round.playerMaxHp,
    playerRemainingHp: round.playerRemainingHp,
    bossMaxHp: round.bossMaxHp,
    bossRemainingHp: round.bossRemainingHp,
    damageTakenTotal: round.damageTakenTotal,
    damageDealtTotal: round.damageDealtTotal,
    bossKeyMoveDamageConfig: round.bossKeyMoveDamageConfig,
  };
}

/** 彙總多輪遙測報告為整體統計（純函式）。 */
export function aggregateTelemetryRounds(
  rounds: readonly TelemetryRoundReport[],
): TelemetryAggregateSummary {
  const swapsBySource = createZeroSwapsBySource();
  const swapsBySlot = { 1: 0, 2: 0 };
  const perMove = createZeroPerMove();
  const dodgesByMethod = createZeroDodgesByMethod();
  const allSamples: number[] = [];

  let victories = 0;
  let defeats = 0;
  let aborted = 0;
  let inProgress = 0;
  let totalFramesObserved = 0;
  let totalSwaps = 0;
  let completedSwaps = 0;
  let cancelledSwaps = 0;
  let iDashCount = 0;
  let normalDashCount = 0;
  let totalHitsTaken = 0;
  let chainHitCount = 0;
  let dodgesTotal = 0;
  let damageTakenTotal = 0;
  let damageDealtTotal = 0;

  for (let i = 0; i < rounds.length; i++) {
    const r = rounds[i];
    if (r.outcome === 'victory') {
      victories += 1;
    } else if (r.outcome === 'defeat') {
      defeats += 1;
    } else if (r.outcome === 'aborted') {
      aborted += 1;
    } else {
      inProgress += 1;
    }

    totalFramesObserved += r.framesObserved;
    totalSwaps += r.totalSwaps;
    completedSwaps += r.completedSwaps;
    cancelledSwaps += r.cancelledSwaps;
    swapsBySlot[1] += r.swapsBySlot[1];
    swapsBySlot[2] += r.swapsBySlot[2];
    iDashCount += r.iDashCount;
    normalDashCount += r.normalDashCount;
    totalHitsTaken += r.totalHitsTaken;
    chainHitCount += r.chainHitCount;
    dodgesTotal += r.dodgesTotal;
    damageTakenTotal += r.damageTakenTotal;
    damageDealtTotal += r.damageDealtTotal;

    for (let s = 0; s < SWAP_SOURCE_CATEGORIES.length; s++) {
      const cat = SWAP_SOURCE_CATEGORIES[s];
      swapsBySource[cat] += r.swapsBySource[cat];
    }
    for (let d = 0; d < DODGE_METHODS.length; d++) {
      const method = DODGE_METHODS[d];
      dodgesByMethod[method] += r.dodgesByMethod[method];
    }
    for (let m = 0; m < TELEMETRY_BOSS_MOVES.length; m++) {
      const moveId = TELEMETRY_BOSS_MOVES[m];
      perMove[moveId].hitsTaken += r.perMove[moveId].hitsTaken;
      perMove[moveId].damageTaken += r.perMove[moveId].damageTaken;
      perMove[moveId].dodgesTotal += r.perMove[moveId].dodgesTotal;
      for (let d = 0; d < DODGE_METHODS.length; d++) {
        const method = DODGE_METHODS[d];
        perMove[moveId].dodgesByMethod[method] += r.perMove[moveId].dodgesByMethod[method];
      }
    }
    for (let k = 0; k < r.h3SwapLatency.samples.length; k++) {
      allSamples.push(r.h3SwapLatency.samples[k]);
    }
  }

  const h2Ratio = computeH2SwapDodgeRatio(dodgesByMethod.swap, dodgesTotal);
  return {
    roundCount: rounds.length,
    victories,
    defeats,
    aborted,
    inProgress,
    totalFramesObserved,
    totalSwaps,
    completedSwaps,
    cancelledSwaps,
    swapsBySource,
    swapsBySlot,
    iDashCount,
    normalDashCount,
    totalHitsTaken,
    chainHitCount,
    perMove: freezePerMove(perMove),
    dodgesTotal,
    dodgesByMethod,
    h2SwapDodgeRatio: h2Ratio,
    h2SwapDodgePercent: h2Ratio * PERCENT_SCALE,
    h3SwapLatency: computeSwapLatencyReport(allSamples),
    damageTakenTotal,
    damageDealtTotal,
  };
}

/**
 * H1–H3 遙測收集器（消費 step() 輸出的 TelemetryEvent，完全獨立於 SimState 與 hashSimState）。
 */
export class TelemetryCollector {
  private enabled: boolean;
  private chainHitWindowFrames: number;
  private defaultPlayerMaxHp: number;
  private defaultBossMaxHp: number;
  private defaultBossKeyMoveDamage: number;
  private completedRounds: TelemetryRoundReport[] = [];
  private current: MutableRoundState;
  /** 上一次 consumeStep 消費後的模擬幀號（用於偵測停用空窗或模擬狀態被替換）。 */
  private lastConsumedFrame: number | null = null;

  constructor(options: TelemetryCollectorOptions) {
    const cfg = options.config;
    const rawWindow = options.chainHitWindowFrames ?? cfg?.whitebox.chainHitWindowFrames;
    if (rawWindow === undefined) {
      throw new Error('TelemetryCollector 必須提供 config 或 chainHitWindowFrames');
    }
    const safeWindow = assertSafeInteger(rawWindow, 'telemetry.chainHitWindowFrames');
    if (safeWindow < 0) {
      throw new Error(`chainHitWindowFrames 不可為負數，實際值：${safeWindow}`);
    }

    const playerMaxHp = assertSafeInteger(
      options.playerMaxHp ?? cfg?.player.hp ?? 0,
      'telemetry.playerMaxHp',
    );
    const bossMaxHp = assertSafeInteger(
      options.bossMaxHp ?? cfg?.boss.hp ?? 0,
      'telemetry.bossMaxHp',
    );
    const bossKeyMoveDamage = assertSafeInteger(
      options.bossKeyMoveDamageConfig ?? cfg?.damage.bossKeyMoveDamage ?? 0,
      'telemetry.bossKeyMoveDamageConfig',
    );

    this.enabled = options.enabled ?? true;
    this.chainHitWindowFrames = safeWindow;
    this.defaultPlayerMaxHp = playerMaxHp;
    this.defaultBossMaxHp = bossMaxHp;
    this.defaultBossKeyMoveDamage = bossKeyMoveDamage;
    this.current = this.createFreshRound(1, options.seed ?? null);
  }

  private createFreshRound(roundIndex: number, seed: number | null): MutableRoundState {
    return {
      roundIndex,
      seed,
      startFrame: null,
      endFrame: null,
      framesObserved: 0,
      outcome: 'in_progress',
      resetReason: null,
      totalSwaps: 0,
      completedSwaps: 0,
      cancelledSwaps: 0,
      swapsBySource: createZeroSwapsBySource(),
      swapsBySlot: { 1: 0, 2: 0 },
      iDashCount: 0,
      normalDashCount: 0,
      totalHitsTaken: 0,
      chainHitCount: 0,
      chainHitWindowFrames: this.chainHitWindowFrames,
      perMove: createZeroPerMove(),
      dodgesTotal: 0,
      dodgesByMethod: createZeroDodgesByMethod(),
      h3Samples: [],
      playerMaxHp: this.defaultPlayerMaxHp,
      playerRemainingHp: this.defaultPlayerMaxHp,
      bossMaxHp: this.defaultBossMaxHp,
      bossRemainingHp: this.defaultBossMaxHp,
      damageTakenTotal: 0,
      damageDealtTotal: 0,
      bossKeyMoveDamageConfig: this.defaultBossKeyMoveDamage,
      lastActualHitFrame: null,
      pendingSwap: null,
      activeBossWindow: null,
    };
  }

  /** 查詢目前是否啟用遙測收集。 */
  isEnabled(): boolean {
    return this.enabled;
  }

  /** 啟用或停用遙測收集（停用期間 consumeStep／consumeEvents 不記錄任何資料）。 */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  /** 同步最新調參值（例如即時調參修改連鎖吃招視窗或關鍵招傷害時）。 */
  syncConfig(config: TunablesConfig): void {
    const safeWindow = assertSafeInteger(
      config.whitebox.chainHitWindowFrames,
      'config.whitebox.chainHitWindowFrames',
    );
    if (safeWindow < 0) {
      throw new Error(`chainHitWindowFrames 不可為負數，實際值：${safeWindow}`);
    }
    this.chainHitWindowFrames = safeWindow;
    this.defaultPlayerMaxHp = assertSafeInteger(config.player.hp, 'config.player.hp');
    this.defaultBossMaxHp = assertSafeInteger(config.boss.hp, 'config.boss.hp');
    this.defaultBossKeyMoveDamage = assertSafeInteger(
      config.damage.bossKeyMoveDamage,
      'config.damage.bossKeyMoveDamage',
    );
    this.current.chainHitWindowFrames = safeWindow;
    this.current.bossKeyMoveDamageConfig = this.defaultBossKeyMoveDamage;
  }

  /** 便利入口：直接消費一次 step() 的結果與生效中的 TunablesConfig（不修改傳入物件）。 */
  consumeStep(result: StepResult, config: TunablesConfig): void {
    if (!this.enabled) {
      return;
    }
    this.handleFrameDiscontinuity(result.state.frame);
    this.syncConfig(config);
    this.consumeEvents(result.telemetryEvents, {
      frame: result.state.frame,
      seed: result.state.rng.seed,
      playerHp: result.state.player.hp,
      playerMaxHp: config.player.hp,
      bossHp: result.state.boss.hp,
      bossMaxHp: result.state.boss.maxHp,
      chainHitWindowFrames: config.whitebox.chainHitWindowFrames,
      bossKeyMoveDamageConfig: config.damage.bossKeyMoveDamage,
    });
  }

  /**
   * 幀號不連續時清除跨幀追蹤器，避免未觀測期間的舊資料汙染後續統計：
   * - 幀號倒退：模擬狀態已換成另一場戰鬥（例如開始錄製回到 frame 0），先封存舊輪次。
   * - 幀號跳增：中途有未觀測的幀（例如停用後再啟用），保留本輪累計，只清除待配對資料。
   */
  private handleFrameDiscontinuity(nextFrame: number): void {
    const last = this.lastConsumedFrame;
    this.lastConsumedFrame = nextFrame;
    if (last === null || nextFrame === last + 1) {
      return;
    }
    if (nextFrame <= last && this.current.framesObserved > 0) {
      this.archiveCurrentRound('manual_archive');
      return;
    }
    this.current.pendingSwap = null;
    this.current.activeBossWindow = null;
    this.current.lastActualHitFrame = null;
  }

  /** 消費單幀或多幀遙測事件清單（僅於啟用時生效）。 */
  consumeEvents(events: readonly TelemetryEvent[], hint?: TelemetryFrameHint): void {
    if (!this.enabled) {
      return;
    }

    if (hint?.chainHitWindowFrames !== undefined) {
      const safeWin = assertSafeInteger(
        hint.chainHitWindowFrames,
        'telemetryHint.chainHitWindowFrames',
      );
      if (safeWin >= 0) {
        this.chainHitWindowFrames = safeWin;
        this.current.chainHitWindowFrames = safeWin;
      }
    }
    if (hint?.bossKeyMoveDamageConfig !== undefined) {
      this.defaultBossKeyMoveDamage = assertSafeInteger(
        hint.bossKeyMoveDamageConfig,
        'telemetryHint.bossKeyMoveDamageConfig',
      );
      this.current.bossKeyMoveDamageConfig = this.defaultBossKeyMoveDamage;
    }

    let sawReset = false;
    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      if (ev.type === 'round_reset') {
        sawReset = true;
      }
      this.processEvent(ev);
    }

    if (hint !== undefined) {
      if (hint.seed !== undefined) {
        this.current.seed = hint.seed;
      }
      if (hint.playerMaxHp !== undefined) {
        this.defaultPlayerMaxHp = hint.playerMaxHp;
        this.current.playerMaxHp = hint.playerMaxHp;
      }
      if (hint.bossMaxHp !== undefined) {
        this.defaultBossMaxHp = hint.bossMaxHp;
        this.current.bossMaxHp = hint.bossMaxHp;
      }
      if (hint.playerHp !== undefined) {
        this.current.playerRemainingHp = hint.playerHp;
      }
      if (hint.bossHp !== undefined) {
        this.current.bossRemainingHp = hint.bossHp;
      }
      if (!sawReset) {
        if (this.current.startFrame === null) {
          this.current.startFrame = hint.frame > 0 ? hint.frame - 1 : 0;
        }
        this.current.endFrame = hint.frame;
        this.current.framesObserved += 1;
      }
    }
  }

  private touchEventFrame(frame: number): void {
    if (this.current.startFrame === null) {
      this.current.startFrame = frame;
    }
    if (this.current.endFrame === null || frame > this.current.endFrame) {
      this.current.endFrame = frame;
    }
  }

  private processEvent(ev: TelemetryEvent): void {
    switch (ev.type) {
      case 'swap_input': {
        this.touchEventFrame(ev.frame);
        break;
      }

      case 'swap_started': {
        this.touchEventFrame(ev.frame);
        this.current.totalSwaps += 1;
        this.current.swapsBySource[ev.sourceCategory] += 1;
        this.current.swapsBySlot[ev.slot] += 1;
        this.current.pendingSwap = {
          inputFrame: ev.inputFrame,
          startFrame: ev.frame,
          slot: ev.slot,
          targetMarkerId: ev.targetMarkerId,
        };
        if (this.current.activeBossWindow !== null) {
          this.current.activeBossWindow.usedSwap = true;
        }
        break;
      }

      case 'swap_completed': {
        this.touchEventFrame(ev.frame);
        this.current.completedSwaps += 1;
        if (this.current.pendingSwap !== null) {
          const latency = ev.frame - this.current.pendingSwap.inputFrame;
          if (latency >= 0) {
            this.current.h3Samples.push(latency);
          }
          this.current.pendingSwap = null;
        }
        break;
      }

      case 'swap_cancelled': {
        this.touchEventFrame(ev.frame);
        this.current.cancelledSwaps += 1;
        this.current.pendingSwap = null;
        break;
      }

      case 'dash_started': {
        this.touchEventFrame(ev.frame);
        if (ev.isInvincible) {
          this.current.iDashCount += 1;
          if (this.current.activeBossWindow !== null) {
            this.current.activeBossWindow.usedIDash = true;
          }
        } else {
          this.current.normalDashCount += 1;
          if (this.current.activeBossWindow !== null) {
            this.current.activeBossWindow.usedNormalDash = true;
          }
        }
        break;
      }

      case 'player_damaged': {
        this.touchEventFrame(ev.frame);
        if (ev.damageTaken > 0) {
          this.current.totalHitsTaken += 1;
          this.current.damageTakenTotal += ev.damageTaken;
          this.current.playerRemainingHp = ev.playerHpAfter;

          // 連鎖吃招判定（GDD 第 10.8 節）：180F 滑動視窗內實際扣血 ≥ 2 次（含邊界 <= window；> window 不計入）
          if (
            this.current.lastActualHitFrame !== null &&
            ev.frame - this.current.lastActualHitFrame <= this.current.chainHitWindowFrames
          ) {
            this.current.chainHitCount += 1;
          }
          this.current.lastActualHitFrame = ev.frame;

          if (ev.sourceKind === 'boss' && ev.bossMove !== null) {
            const moveEntry = this.current.perMove[ev.bossMove];
            moveEntry.hitsTaken += 1;
            moveEntry.damageTaken += ev.damageTaken;
            if (
              this.current.activeBossWindow !== null &&
              this.current.activeBossWindow.move === ev.bossMove
            ) {
              this.current.activeBossWindow.hitPlayer = true;
            }
          }

          if (ev.fatal && this.current.outcome === 'in_progress') {
            this.current.outcome = 'defeat';
          }
        }
        break;
      }

      case 'boss_damaged': {
        this.touchEventFrame(ev.frame);
        this.current.damageDealtTotal += ev.damageDealt;
        this.current.bossRemainingHp = ev.bossHpAfter;
        this.current.bossMaxHp = ev.bossMaxHp;
        if (ev.fatal && this.current.outcome === 'in_progress') {
          this.current.outcome = 'victory';
        }
        break;
      }

      case 'boss_move_started': {
        this.touchEventFrame(ev.frame);
        // ultimate_recovery 無判定框、不造成傷害，不建立迴避視窗
        if (ev.move === 'ultimate_recovery') {
          this.current.activeBossWindow = null;
        } else {
          this.current.activeBossWindow = {
            move: ev.move,
            usedSwap: false,
            usedIDash: false,
            usedNormalDash: false,
            hitPlayer: false,
            activeAttackInstanceId: 0,
          };
        }
        break;
      }

      case 'boss_segment_started': {
        this.touchEventFrame(ev.frame);
        if (
          this.current.activeBossWindow === null ||
          this.current.activeBossWindow.move !== ev.move
        ) {
          this.current.activeBossWindow = {
            move: ev.move,
            usedSwap: false,
            usedIDash: false,
            usedNormalDash: false,
            hitPlayer: false,
            activeAttackInstanceId: ev.attackInstanceId,
          };
        } else {
          this.current.activeBossWindow.activeAttackInstanceId = ev.attackInstanceId;
        }
        break;
      }

      case 'boss_segment_ended': {
        this.touchEventFrame(ev.frame);
        const win = this.current.activeBossWindow;
        if (win !== null && win.move === ev.move) {
          if (!win.hitPlayer && ev.playerAlive) {
            const method = classifyDodgeMethod({
              usedSwap: win.usedSwap,
              usedIDash: win.usedIDash,
              usedNormalDash: win.usedNormalDash,
            });
            const moveEntry = this.current.perMove[ev.move];
            moveEntry.dodgesTotal += 1;
            moveEntry.dodgesByMethod[method] += 1;
            this.current.dodgesTotal += 1;
            this.current.dodgesByMethod[method] += 1;
          }

          // 多段招式（triple_dash）在每段判定結束後重設下一段的動作與受擊追蹤，
          // 使第 2／3 段段間 8F 與判定中的換位／衝刺各自獨立歸類
          if (ev.move === 'triple_dash') {
            this.current.activeBossWindow = {
              move: 'triple_dash',
              usedSwap: false,
              usedIDash: false,
              usedNormalDash: false,
              hitPlayer: false,
              activeAttackInstanceId: 0,
            };
          } else {
            this.current.activeBossWindow = null;
          }
        }
        break;
      }

      case 'boss_move_ended': {
        this.touchEventFrame(ev.frame);
        this.current.activeBossWindow = null;
        break;
      }

      case 'player_died': {
        this.touchEventFrame(ev.frame);
        this.current.playerRemainingHp = 0;
        this.current.bossRemainingHp = ev.bossHp;
        this.current.bossMaxHp = ev.bossMaxHp;
        if (this.current.outcome === 'in_progress') {
          this.current.outcome = 'defeat';
        }
        break;
      }

      case 'boss_defeated': {
        this.touchEventFrame(ev.frame);
        this.current.bossRemainingHp = 0;
        this.current.bossMaxHp = ev.bossMaxHp;
        this.current.playerRemainingHp = ev.playerHp;
        if (this.current.outcome === 'in_progress') {
          this.current.outcome = 'victory';
        }
        break;
      }

      case 'round_reset': {
        this.touchEventFrame(ev.frame);
        this.current.endFrame = ev.frame;
        this.current.resetReason = ev.reason;
        this.current.playerRemainingHp = ev.playerHpBefore;
        this.current.playerMaxHp = ev.playerMaxHp;
        this.current.bossRemainingHp = ev.bossHpBefore;
        this.current.bossMaxHp = ev.bossMaxHp;
        if (this.current.seed === null) {
          this.current.seed = ev.seed;
        }
        if (this.current.outcome === 'in_progress') {
          if (ev.bossHpBefore === 0) {
            this.current.outcome = 'victory';
          } else if (ev.playerHpBefore === 0 || ev.reason === 'death_auto_reset') {
            this.current.outcome = 'defeat';
          } else {
            this.current.outcome = 'aborted';
          }
        }

        this.defaultPlayerMaxHp = ev.playerMaxHp;
        this.defaultBossMaxHp = ev.bossMaxHp;
        this.completedRounds.push(snapshotRound(this.current));
        const nextRoundIndex = this.current.roundIndex + 1;
        this.current = this.createFreshRound(nextRoundIndex, ev.seed);
        break;
      }
    }
  }

  /** 手動封存目前進行中的輪次並開啟新輪次（供批次腳本或錄製／重播切換使用）。 */
  archiveCurrentRound(reason: TelemetryRoundEndReason = 'manual_archive'): TelemetryRoundReport {
    if (this.current.outcome === 'in_progress') {
      if (this.current.bossRemainingHp === 0 && this.current.bossMaxHp > 0) {
        this.current.outcome = 'victory';
      } else if (this.current.playerRemainingHp === 0 && this.current.playerMaxHp > 0) {
        this.current.outcome = 'defeat';
      } else {
        this.current.outcome = 'aborted';
      }
    }
    this.current.resetReason = reason;
    const archived = snapshotRound(this.current);
    this.completedRounds.push(archived);
    this.current = this.createFreshRound(this.current.roundIndex + 1, this.current.seed);
    return archived;
  }

  /** 清空所有已封存歷史輪次並將當前輪次歸零。 */
  clearHistory(): void {
    this.completedRounds = [];
    this.current = this.createFreshRound(1, null);
  }

  /** 取得當前輪唯讀快照。 */
  getCurrentRound(): TelemetryRoundReport {
    return snapshotRound(this.current);
  }

  /** 取得所有已結束封存輪次唯讀清單。 */
  getCompletedRounds(): readonly TelemetryRoundReport[] {
    return [...this.completedRounds];
  }

  /** 取得完整遙測快照（含當前輪、已結束輪次、已完成彙總與整體彙總）。 */
  getSnapshot(): TelemetrySnapshot {
    const currentRound = this.getCurrentRound();
    const completedRounds = this.getCompletedRounds();
    const completedSummary = aggregateTelemetryRounds(completedRounds);
    const overallSummary = aggregateTelemetryRounds([...completedRounds, currentRound]);
    return {
      version: TELEMETRY_SCHEMA_VERSION,
      enabled: this.enabled,
      chainHitWindowFrames: this.chainHitWindowFrames,
      currentRound,
      completedRounds,
      completedSummary,
      overallSummary,
    };
  }
}

/** 依 TunablesConfig 建立 H1–H3 遙測收集器的便利工廠函式。 */
export function createTelemetryCollector(
  config: TunablesConfig,
  options?: Omit<TelemetryCollectorOptions, 'config'>,
): TelemetryCollector {
  return new TelemetryCollector({
    ...options,
    config,
  });
}

/** 將遙測快照匯出為標準 LF 換行 JSON 字串（結尾附單一 \n、不含 \r）。 */
export function exportTelemetryJson(snapshot: TelemetrySnapshot, pretty = true): string {
  const raw = pretty
    ? JSON.stringify(snapshot, null, JSON_INDENT_SPACES)
    : JSON.stringify(snapshot);
  return `${normalizeLineEndings(raw)}\n`;
}

/** CSV 欄位標頭（固定順序，對應 H1–H3 全部關鍵指標）。 */
export const TELEMETRY_CSV_HEADERS = [
  'round_index',
  'status',
  'outcome',
  'reset_reason',
  'seed',
  'start_frame',
  'end_frame',
  'frames_observed',
  'total_swaps',
  'completed_swaps',
  'cancelled_swaps',
  'swap_slot_1',
  'swap_slot_2',
  'swap_src_idle_run',
  'swap_src_air',
  'swap_src_melee',
  'swap_src_idash',
  'swap_src_normal_dash',
  'swap_src_place_marker',
  'swap_src_hurt_stun_buffered',
  'idash_count',
  'normal_dash_count',
  'total_hits_taken',
  'chain_hit_count',
  'chain_hit_window_frames',
  'hits_floor_sweep',
  'hits_triple_dash',
  'hits_marker_wipe_wave',
  'hits_landing_trap',
  'hits_ultimate_recovery',
  'dodges_total',
  'dodges_swap',
  'dodges_idash',
  'dodges_normal_dash',
  'dodges_positioning',
  'dodges_floor_sweep',
  'dodges_triple_dash',
  'dodges_marker_wipe_wave',
  'dodges_landing_trap',
  'h2_swap_dodge_ratio',
  'h3_sample_count',
  'h3_avg_frames',
  'h3_min_frames',
  'h3_max_frames',
  'player_remaining_hp',
  'player_max_hp',
  'boss_remaining_hp',
  'boss_max_hp',
  'damage_taken_total',
  'damage_dealt_total',
  'boss_key_move_damage_cfg',
] as const;

function escapeCsvCell(value: string | number | null): string {
  if (value === null) {
    return '';
  }
  const str = String(value);
  if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function roundToCsvRow(round: TelemetryRoundReport, status: 'completed' | 'current'): string {
  const cells: readonly (string | number | null)[] = [
    round.roundIndex,
    status,
    round.outcome,
    round.resetReason,
    round.seed,
    round.startFrame,
    round.endFrame,
    round.framesObserved,
    round.totalSwaps,
    round.completedSwaps,
    round.cancelledSwaps,
    round.swapsBySlot[1],
    round.swapsBySlot[2],
    round.swapsBySource['Idle/Run'],
    round.swapsBySource.Air,
    round.swapsBySource.MeleeAttack,
    round.swapsBySource.IDash,
    round.swapsBySource.NormalDash,
    round.swapsBySource.PlaceMarker,
    round.swapsBySource.HurtStunBuffered,
    round.iDashCount,
    round.normalDashCount,
    round.totalHitsTaken,
    round.chainHitCount,
    round.chainHitWindowFrames,
    round.perMove.floor_sweep.hitsTaken,
    round.perMove.triple_dash.hitsTaken,
    round.perMove.marker_wipe_wave.hitsTaken,
    round.perMove.landing_trap.hitsTaken,
    round.perMove.ultimate_recovery.hitsTaken,
    round.dodgesTotal,
    round.dodgesByMethod.swap,
    round.dodgesByMethod.iDash,
    round.dodgesByMethod.normalDash,
    round.dodgesByMethod.positioning,
    round.perMove.floor_sweep.dodgesTotal,
    round.perMove.triple_dash.dodgesTotal,
    round.perMove.marker_wipe_wave.dodgesTotal,
    round.perMove.landing_trap.dodgesTotal,
    Number(round.h2SwapDodgeRatio.toFixed(4)),
    round.h3SwapLatency.count,
    Number(round.h3SwapLatency.avgFrames.toFixed(2)),
    round.h3SwapLatency.minFrames,
    round.h3SwapLatency.maxFrames,
    round.playerRemainingHp,
    round.playerMaxHp,
    round.bossRemainingHp,
    round.bossMaxHp,
    round.damageTakenTotal,
    round.damageDealtTotal,
    round.bossKeyMoveDamageConfig,
  ];
  return cells.map(escapeCsvCell).join(',');
}

/**
 * 將遙測快照匯出為標準 LF 換行 CSV 字串（結尾附單一 \n、不含 \r）。
 * 每列代表一輪（包含所有已完成輪次，以及選擇性包含當前輪次）。
 */
export function exportTelemetryCsv(
  snapshot: TelemetrySnapshot,
  options?: TelemetryCsvExportOptions,
): string {
  const includeCurrent = options?.includeCurrentRound ?? true;
  const lines: string[] = [TELEMETRY_CSV_HEADERS.join(',')];

  for (let i = 0; i < snapshot.completedRounds.length; i++) {
    lines.push(roundToCsvRow(snapshot.completedRounds[i], 'completed'));
  }

  if (includeCurrent) {
    lines.push(roundToCsvRow(snapshot.currentRound, 'current'));
  }

  return `${normalizeLineEndings(lines.join('\n'))}\n`;
}

/** 依遙測快照產生易讀預設匯出檔名。 */
export function buildTelemetryExportFilename(
  snapshot: TelemetrySnapshot,
  ext: 'json' | 'csv',
): string {
  const completedCount = snapshot.completedRounds.length;
  return `telemetry-${completedCount}rounds-r${snapshot.currentRound.roundIndex}.${ext}`;
}

function triggerBrowserDownload(content: string, mimeType: string, filename: string): string {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    throw new Error('瀏覽器下載輔助函式僅能於瀏覽器環境呼叫');
  }
  const blob = new Blob([content], { type: mimeType });
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(objectUrl);
  return filename;
}

/** 瀏覽器輔助：將遙測快照以 LF 換行 JSON 檔案下載。 */
export function downloadTelemetryJson(snapshot: TelemetrySnapshot, filename?: string): string {
  const resolved = filename ?? buildTelemetryExportFilename(snapshot, 'json');
  return triggerBrowserDownload(
    exportTelemetryJson(snapshot, true),
    'application/json;charset=utf-8',
    resolved,
  );
}

/** 瀏覽器輔助：將遙測快照以 LF 換行 CSV 檔案下載。 */
export function downloadTelemetryCsv(snapshot: TelemetrySnapshot, filename?: string): string {
  const resolved = filename ?? buildTelemetryExportFilename(snapshot, 'csv');
  return triggerBrowserDownload(
    exportTelemetryCsv(snapshot),
    'text/csv;charset=utf-8',
    resolved,
  );
}
