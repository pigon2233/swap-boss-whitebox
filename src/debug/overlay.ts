// src/debug/overlay.ts｜可收合除錯疊層、播放控制、狀態監控與瀏覽器即時調參介面（GDD 第 9.4 節）。
// 硬規則：
// - 預設收合，不遮擋 1200×600 遊戲畫布；展開時固定停靠於右側高對比深色面板，不蓋死主角操作區。
// - 嚴格唯讀 SimState，絕不回寫任何模擬欄位，亦禁用 Math.random。
// - 除錯快捷鍵（F1/`、F2、F3、F4）絕不與遊戲按鍵衝突，且在 <input>/<textarea>/<select> 聚焦時絕不攔截。
// - 預留 recorderSlot（T-14 錄播）與 telemetrySlot（T-15 遙測）掛載點。

import { fixedToPx } from '../render/canvas';
import { BOSS_MOVE_LABELS, BOSS_PHASE_LABELS } from '../render/scene';
import { formatStateTransitionLine, type StateTransitionLogEntry } from '../sim/log';
import type { MarkerSlot } from '../sim/marker';
import { INITIAL_HASH_MISMATCH_INDEX, type ReplayRecord } from '../sim/replay';
import type { SimState } from '../sim/state';
import { selectSwapTargetMarkerBySlot } from '../sim/swap';
import {
  formatPlaybackStatusText,
  formatSpeedLabel,
  SPEED_DIVISORS,
  type FrameControlState,
  type SpeedDivisor,
} from './frame-control';
import {
  copyReplayJsonToClipboard,
  downloadReplayJson,
  type RecorderStatus,
  type ReplayHashStatus,
  type ReplayPlaybackStatus,
} from './recorder';
import {
  downloadTelemetryCsv,
  downloadTelemetryJson,
  TELEMETRY_BOSS_MOVES,
  type TelemetryRoundReport,
  type TelemetrySnapshot,
} from './telemetry';
import {
  copyTunablesJsonToClipboard,
  downloadTunablesJson,
  getTunableValueByPath,
  isTunableModified,
  TUNABLE_FIELD_SPECS,
  type TunableCategory,
  type TunableFieldSpec,
  type TunerState,
} from './tuner';

/** 除錯疊層快捷鍵定義（與遊戲按鍵 A/D/W/S/Space/J/K/L/U/I/O/1/2/R/Shift/方向鍵 零衝突）。 */
export const DEBUG_HOTKEYS = {
  toggleOverlayPrimary: 'F1',
  toggleOverlaySecondary: 'Backquote',
  togglePause: 'F2',
  stepOnce: 'F3',
  cycleSpeed: 'F4',
} as const;

/** 預留之狀態轉換日誌顯示上限（結構 UI 常數）。 */
export const MAX_VISIBLE_TRANSITIONS = 24;

/** 調參面板分類顯示順序。 */
const CATEGORY_ORDER: readonly TunableCategory[] = [
  '換位與紀錄點',
  '雙模衝刺',
  '移動手感',
  '平 A 與頓幀',
  '受擊與木樁 Boss',
];

/** 預設展開的調參分類（核心換位與衝刺最常微調）。 */
const DEFAULT_OPEN_CATEGORIES = new Set<TunableCategory>(['換位與紀錄點', '雙模衝刺']);

/** 嚴格整數字串正則（禁止小數點與科學記號）。 */
const STRICT_INT_PATTERN = /^-?\d+$/;

const STYLE_ELEMENT_ID = 'swap-boss-debug-overlay-styles';
const ROOT_ELEMENT_ID = 'swap-boss-debug-root';

/** 單一槽位紀錄點除錯檢視快照（唯讀）。 */
export interface DebugMarkerSlotSnapshot {
  readonly slot: MarkerSlot;
  readonly active: boolean;
  readonly id: number | null;
  readonly usesLeft: number;
  readonly xPx: number | null;
  readonly yPx: number | null;
}

/** 除錯疊層唯讀狀態快照（純函式推導，供 DOM 更新與單元測試驗證）。 */
export interface DebugOverlaySnapshot {
  readonly frame: number;
  readonly hitstopFrames: number;
  readonly playerState: string;
  readonly playerStateFrame: number;
  readonly playerDetail: string;
  readonly playerHp: number;
  readonly invulnFrames: number;
  readonly swapIntervalFrames: number;
  readonly placeMarkerCooldownFrames: number;
  readonly iDashCooldownFrames: number;
  readonly normalDashCooldownFrames: number;
  readonly playerXPx: number;
  readonly playerYPx: number;
  readonly playerVx: number;
  readonly playerVy: number;
  readonly onGround: boolean;
  readonly facing: 1 | -1;
  readonly markers: readonly [DebugMarkerSlotSnapshot, DebugMarkerSlotSnapshot];
  readonly inputBufferText: string;
  readonly bossMoveText: string;
  readonly bossPhaseText: string;
  readonly bossPhaseFrame: number;
  readonly bossHp: number;
  readonly bossMaxHp: number;
  readonly bossSegmentIndex: number;
  readonly recentTransitionLines: readonly string[];
  readonly playbackPaused: boolean;
  readonly playbackSpeedDivisor: SpeedDivisor;
  readonly playbackStatusText: string;
  readonly configHash: string;
  readonly modifiedCount: number;
}

/** 除錯疊層操作回呼介面（由 src/main.ts 注入）。 */
export interface DebugOverlayCallbacks {
  readonly onTogglePause: () => void;
  readonly onStepOnce: () => void;
  readonly onSetSpeedDivisor: (divisor: SpeedDivisor) => void;
  readonly onCycleSpeed: () => void;
  readonly onApplyTunable: (path: string, value: number) => void;
  readonly onResetTunables: () => void;
}

/** 除錯疊層公開控制柄（含 T-14／T-15 預留掛載點）。 */
export interface DebugOverlayHandle {
  /** 預留給 T-14 錄製／重播 UI 的區塊掛載點（空時自動隱藏）。 */
  readonly recorderSlot: HTMLElement;
  /** 預留給 T-15 H1–H3 遙測 UI 的區塊掛載點（空時自動隱藏）。 */
  readonly telemetrySlot: HTMLElement;
  /** 查詢目前除錯面板是否展開。 */
  isOpen(): boolean;
  /** 設定除錯面板展開／收合狀態。 */
  setOpen(open: boolean): void;
  /** 切換除錯面板展開／收合狀態。 */
  toggleOpen(): void;
  /**
   * 處理除錯快捷鍵（F1/`、F2、F3、F4）；
   * 若焦點在可編輯元素內或非除錯按鍵則回傳 false，不攔截任何遊戲按鍵。
   */
  handleKeyDown(event: KeyboardEvent): boolean;
  /** 每畫面以唯讀資料刷新除錯顯示（收合時只更新右上角輕量狀態徽章）。 */
  update(
    state: SimState,
    frameControl: FrameControlState,
    tuner: TunerState,
    recentTransitions: readonly StateTransitionLogEntry[],
    extraBadgeText?: string | null,
  ): void;
  /** 銷毀 DOM 與事件監聽（供測試或重置清理）。 */
  destroy(): void;
}

/** T-14 錄製與重播面板回呼介面（由 src/main.ts 注入）。 */
export interface RecorderPanelCallbacks {
  readonly onStartRecording: (seed: number) => void;
  readonly onStopRecording: () => ReplayRecord | null;
  readonly onStartReplayJson: (rawJson: string) => ReplayPlaybackStatus;
  readonly onReplayLastRecord: () => ReplayPlaybackStatus;
  readonly onStopReplay: () => void;
  readonly getLastRecord: () => ReplayRecord | null;
}

/** T-14 錄製與重播面板控制柄。 */
export interface RecorderPanelHandle {
  update(
    recorderStatus: RecorderStatus,
    replayStatus: ReplayPlaybackStatus,
    lastRecord: ReplayRecord | null,
  ): void;
  destroy(): void;
}

/** T-15 H1–H3 遙測面板回呼介面（由 src/main.ts 注入）。 */
export interface TelemetryPanelCallbacks {
  readonly onSetEnabled: (enabled: boolean) => void;
  readonly onClearHistory: () => void;
  readonly getSnapshot: () => TelemetrySnapshot;
}

/** T-15 H1–H3 遙測面板控制柄。 */
export interface TelemetryPanelHandle {
  update(snapshot: TelemetrySnapshot): void;
  destroy(): void;
}

/** T-15 遙測面板純文字摘要（供 DOM 面板與單元測試共用，唯讀快照推導）。 */
export interface TelemetryPanelDisplaySummary {
  readonly statusLabel: string;
  readonly roundText: string;
  readonly swapsText: string;
  readonly swapSourcesText: string;
  readonly dashesText: string;
  readonly hitsChainText: string;
  readonly h2Text: string;
  readonly h3Text: string;
  readonly hpDamageText: string;
  readonly perMoveLines: readonly string[];
  readonly overallText: string;
}

function formatRoundOutcomeLabel(outcome: TelemetryRoundReport['outcome']): string {
  if (outcome === 'victory') {
    return '勝';
  }
  if (outcome === 'defeat') {
    return '敗';
  }
  if (outcome === 'aborted') {
    return '重置';
  }
  return '進行中';
}

/** 將 TelemetrySnapshot 格式化為除錯面板易讀文字（純函式，零副作用）。 */
export function formatTelemetryPanelSummary(
  snapshot: TelemetrySnapshot,
): TelemetryPanelDisplaySummary {
  const cur = snapshot.currentRound;
  const all = snapshot.overallSummary;
  const done = snapshot.completedSummary;

  const statusLabel = snapshot.enabled ? '● 收集中' : '已停用';
  const roundText = `第 ${cur.roundIndex} 輪（${formatRoundOutcomeLabel(cur.outcome)}・${cur.framesObserved}F）｜已封存 ${done.roundCount} 輪（勝 ${done.victories} / 敗 ${done.defeats} / 重置 ${done.aborted}）`;
  const swapsText = `總 ${cur.totalSwaps}（完成 ${cur.completedSwaps}・取消 ${cur.cancelledSwaps}）｜#1: ${cur.swapsBySlot[1]}・#2: ${cur.swapsBySlot[2]}`;
  const swapSourcesText = `地移 ${cur.swapsBySource['Idle/Run']}｜空 ${cur.swapsBySource.Air}｜平A ${cur.swapsBySource.MeleeAttack}｜iD ${cur.swapsBySource.IDash}｜nD ${cur.swapsBySource.NormalDash}｜放點 ${cur.swapsBySource.PlaceMarker}｜硬直 ${cur.swapsBySource.HurtStunBuffered}`;
  const dashesText = `無敵衝刺 ${cur.iDashCount}｜一般衝刺 ${cur.normalDashCount}`;
  const hitsChainText = `吃招 ${cur.totalHitsTaken} 次（扣血 ${cur.damageTakenTotal}）｜連鎖吃招 ${cur.chainHitCount} 次（≤${cur.chainHitWindowFrames}F）`;
  const h2Text = `${cur.h2SwapDodgePercent.toFixed(1)}%（換位 ${cur.dodgesByMethod.swap} / 總迴避 ${cur.dodgesTotal}｜iD ${cur.dodgesByMethod.iDash}・nD ${cur.dodgesByMethod.normalDash}・走位 ${cur.dodgesByMethod.positioning}）`;
  const h3Text =
    cur.h3SwapLatency.count === 0
      ? '尚無完成換位樣本（0 筆）'
      : `平均 ${cur.h3SwapLatency.avgFrames.toFixed(2)}F（最小 ${cur.h3SwapLatency.minFrames}F・最大 ${cur.h3SwapLatency.maxFrames}F・${cur.h3SwapLatency.count} 筆）`;
  const hpDamageText = `玩家 HP ${cur.playerRemainingHp}/${cur.playerMaxHp}（承傷 ${cur.damageTakenTotal}）｜Boss HP ${cur.bossRemainingHp}/${cur.bossMaxHp}（輸出 ${cur.damageDealtTotal}）`;

  const perMoveLines: string[] = [];
  for (let i = 0; i < TELEMETRY_BOSS_MOVES.length; i++) {
    const moveId = TELEMETRY_BOSS_MOVES[i];
    const m = cur.perMove[moveId];
    const label = BOSS_MOVE_LABELS[moveId];
    perMoveLines.push(
      `${label}：吃招 ${m.hitsTaken}（-${m.damageTaken}HP）｜迴避 ${m.dodgesTotal}（換${m.dodgesByMethod.swap}/無${m.dodgesByMethod.iDash}/般${m.dodgesByMethod.normalDash}/走${m.dodgesByMethod.positioning}）`,
    );
  }

  const overallH3 =
    all.h3SwapLatency.count === 0
      ? '-'
      : `${all.h3SwapLatency.avgFrames.toFixed(2)}F (${all.h3SwapLatency.minFrames}-${all.h3SwapLatency.maxFrames}F, n=${all.h3SwapLatency.count})`;
  const overallText = [
    `累計 ${all.roundCount} 輪（含本輪）｜換位 ${all.totalSwaps}（#1:${all.swapsBySlot[1]} #2:${all.swapsBySlot[2]}）｜iDash ${all.iDashCount} / nDash ${all.normalDashCount}`,
    `累計吃招 ${all.totalHitsTaken}｜連鎖吃招 ${all.chainHitCount}｜H2 換位占比 ${all.h2SwapDodgePercent.toFixed(1)}% (${all.dodgesByMethod.swap}/${all.dodgesTotal})｜H3 ${overallH3}`,
  ].join('\n');

  return {
    statusLabel,
    roundText,
    swapsText,
    swapSourcesText,
    dashesText,
    hitsChainText,
    h2Text,
    h3Text,
    hpDamageText,
    perMoveLines,
    overallText,
  };
}

/** 逐幀雜湊比對 UI 顯示摘要（純函式推導，供 DOM 面板與單元測試共用）。 */
export interface ReplayHashDisplaySummary {
  readonly badge: ReplayHashStatus;
  readonly detailText: string;
}

/** 依 ReplayPlaybackStatus 格式化逐幀雜湊比對狀態文字（IDLE / MATCH / MISMATCH）。 */
export function formatReplayHashSummary(
  status: ReplayPlaybackStatus,
): ReplayHashDisplaySummary {
  if (status.hashStatus === 'MISMATCH') {
    const progress = `已比對 ${status.checkedFrames} / ${status.expectedFrames} 幀`;
    const mismatch = status.firstMismatch;
    if (mismatch === null) {
      return {
        badge: 'MISMATCH',
        detailText: `MISMATCH（${progress}｜偵測到 ${status.mismatchCount} 處不一致）`,
      };
    }
    const frameLabel =
      mismatch.frameIndex === INITIAL_HASH_MISMATCH_INDEX
        ? '起始狀態 initialHash'
        : `第 ${mismatch.frameIndex} 幀`;
    return {
      badge: 'MISMATCH',
      detailText: `MISMATCH（${progress}｜首個不一致：${frameLabel}｜預期 ${mismatch.expectedHash} ≠ 實際 ${mismatch.actualHash}）`,
    };
  }

  if (status.hashStatus === 'MATCH') {
    const progress = `已比對 ${status.checkedFrames} / ${status.expectedFrames} 幀`;
    const suffix = status.completed ? '・全部一致' : '';
    return {
      badge: 'MATCH',
      detailText: `MATCH（${progress}${suffix}）`,
    };
  }

  if (status.loaded && !status.hasExpectedHashes) {
    return {
      badge: 'IDLE',
      detailText: 'IDLE（此紀錄未附預期雜湊，僅重播畫面）',
    };
  }
  return {
    badge: 'IDLE',
    detailText: 'IDLE（尚未啟動重播）',
  };
}

/**
 * 檢查鍵盤事件目標是否為可編輯表單控制項（<input>、<textarea>、<select> 或 contentEditable）。
 * 當焦點位於編輯元素內時，除錯快捷鍵與遊戲按鍵一律不可攔截輸入。
 */
export function isEditableEventTarget(target: EventTarget | null): boolean {
  if (target === null || typeof target !== 'object') {
    return false;
  }
  const maybeEl = target as { tagName?: unknown; isContentEditable?: unknown };
  if (maybeEl.isContentEditable === true) {
    return true;
  }
  if (typeof maybeEl.tagName === 'string') {
    const tag = maybeEl.tagName.toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  }
  return false;
}

/** 依目前玩家主狀態組合簡潔的子狀態除錯提示（方便逐幀驗證 4F 換位 F1–2 / F3–4 受擊框）。 */
function formatPlayerDetail(state: SimState): string {
  const p = state.player;
  if (p.state === 'Swap') {
    const phaseText = p.swap.movedToTarget
      ? 'F3–4 目標點受擊框'
      : 'F1–2 原位受擊框';
    const pendingText = p.swap.pendingHit ? '｜待結算受擊' : '';
    return `${phaseText}（目標點 #id=${p.swap.targetMarkerId}${pendingText}）`;
  }
  if (p.state === 'MeleeAttack') {
    const queued = p.melee.comboQueued ? '｜已預約接段' : '';
    return `第 ${p.melee.comboStep} 段｜${p.melee.phase}｜${p.melee.direction}${queued}`;
  }
  if (p.state === 'IDash' || p.state === 'NormalDash') {
    return `階段 ${p.dash.phase}｜空中剩餘一般衝刺 ${p.dash.airNormalDashUsesLeft}`;
  }
  return p.onGround ? '著地' : p.onWallLeft ? '貼左牆' : p.onWallRight ? '貼右牆' : '空中';
}

/** 建立單一槽位紀錄點唯讀快照。 */
function buildMarkerSlotSnapshot(state: SimState, slot: MarkerSlot): DebugMarkerSlotSnapshot {
  const marker = selectSwapTargetMarkerBySlot(state.markers, slot);
  if (marker === null) {
    return {
      slot,
      active: false,
      id: null,
      usesLeft: 0,
      xPx: null,
      yPx: null,
    };
  }
  return {
    slot,
    active: true,
    id: marker.id,
    usesLeft: marker.usesLeft,
    xPx: fixedToPx(marker.x),
    yPx: fixedToPx(marker.y),
  };
}

/**
 * 純函式建構除錯疊層唯讀快照（絕不修改傳入的 SimState / FrameControlState / TunerState）。
 */
export function buildDebugOverlaySnapshot(
  state: SimState,
  frameControl: FrameControlState,
  tuner: TunerState,
  recentTransitions: readonly StateTransitionLogEntry[],
): DebugOverlaySnapshot {
  const p = state.player;
  const b = state.boss;
  const buf = state.inputBuffer;

  const inputBufferText =
    buf.action === null
      ? '空'
      : `${buf.action}（TTL ${buf.ttl}F｜按下於 F${buf.pressedFrame}）`;

  const bossMoveText =
    b.currentMove === null ? '無（待機／結束）' : `${BOSS_MOVE_LABELS[b.currentMove]} (${b.currentMove})`;
  const bossPhaseText = `${BOSS_PHASE_LABELS[b.phase]} (${b.phase})`;

  const sliceStart =
    recentTransitions.length > MAX_VISIBLE_TRANSITIONS
      ? recentTransitions.length - MAX_VISIBLE_TRANSITIONS
      : 0;
  const visibleEntries = recentTransitions.slice(sliceStart);
  const recentTransitionLines: string[] = [];
  for (let i = visibleEntries.length - 1; i >= 0; i--) {
    recentTransitionLines.push(formatStateTransitionLine(visibleEntries[i]));
  }

  let modifiedCount = 0;
  for (let i = 0; i < TUNABLE_FIELD_SPECS.length; i++) {
    if (isTunableModified(tuner, TUNABLE_FIELD_SPECS[i].path)) {
      modifiedCount += 1;
    }
  }

  return {
    frame: state.frame,
    hitstopFrames: state.hitstopFrames,
    playerState: p.state,
    playerStateFrame: p.stateFrame,
    playerDetail: formatPlayerDetail(state),
    playerHp: p.hp,
    invulnFrames: p.invulnFrames,
    swapIntervalFrames: p.swap.intervalFrames,
    placeMarkerCooldownFrames: p.placeMarkerCooldownFrames,
    iDashCooldownFrames: p.dash.iDashCooldownFrames,
    normalDashCooldownFrames: p.dash.normalDashCooldownFrames,
    playerXPx: fixedToPx(p.x),
    playerYPx: fixedToPx(p.y),
    playerVx: p.vx,
    playerVy: p.vy,
    onGround: p.onGround,
    facing: p.facing,
    markers: [buildMarkerSlotSnapshot(state, 1), buildMarkerSlotSnapshot(state, 2)],
    inputBufferText,
    bossMoveText,
    bossPhaseText,
    bossPhaseFrame: b.phaseFrame,
    bossHp: b.hp,
    bossMaxHp: b.maxHp,
    bossSegmentIndex: b.segmentIndex,
    recentTransitionLines,
    playbackPaused: frameControl.paused,
    playbackSpeedDivisor: frameControl.speedDivisor,
    playbackStatusText: formatPlaybackStatusText(frameControl),
    configHash: tuner.currentConfigHash,
    modifiedCount,
  };
}

/** 注入深色高對比排版樣式（僅注入一次，不影響既有 Canvas 1200×600 尺寸）。 */
function ensureOverlayStyles(): void {
  if (document.getElementById(STYLE_ELEMENT_ID) !== null) {
    return;
  }
  const style = document.createElement('style');
  style.id = STYLE_ELEMENT_ID;
  style.textContent = `
    html, body {
      margin: 0;
      padding: 0;
      background: #0b0f19;
      color: #e2e8f0;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Microsoft JhengHei", monospace;
    }
    body {
      min-height: 100vh;
      display: flex;
      align-items: flex-start;
      justify-content: flex-start;
      gap: 12px;
      padding: 12px;
      box-sizing: border-box;
    }
    canvas#game-canvas {
      display: block;
      flex: 0 0 auto;
      border: 1px solid #334155;
      border-radius: 6px;
      box-shadow: 0 8px 28px rgba(0, 0, 0, 0.55);
      background: #161a24;
    }
    #${ROOT_ELEMENT_ID} {
      font-size: 12px;
      line-height: 1.45;
      color: #e2e8f0;
      z-index: 9999;
    }
    .dbg-fab-bar {
      position: fixed;
      top: 12px;
      right: 12px;
      display: flex;
      align-items: center;
      gap: 6px;
      z-index: 10000;
    }
    .dbg-pill-badge {
      padding: 4px 8px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.92);
      border: 1px solid #f59e0b;
      color: #fde68a;
      font-size: 11px;
      font-weight: 700;
      white-space: nowrap;
    }
    .dbg-pill-badge[hidden] {
      display: none;
    }
    .dbg-toggle-btn {
      padding: 6px 10px;
      border-radius: 6px;
      border: 1px solid #475569;
      background: rgba(15, 23, 42, 0.92);
      color: #e2e8f0;
      font: inherit;
      font-weight: 700;
      cursor: pointer;
      box-shadow: 0 2px 10px rgba(0, 0, 0, 0.4);
    }
    .dbg-toggle-btn:hover {
      background: #1e293b;
      border-color: #38bdf8;
      color: #f8fafc;
    }
    .dbg-drawer {
      position: fixed;
      top: 48px;
      right: 12px;
      bottom: 12px;
      width: 392px;
      max-width: calc(100vw - 24px);
      display: flex;
      flex-direction: column;
      background: rgba(15, 23, 42, 0.96);
      border: 1px solid #334155;
      border-radius: 8px;
      box-shadow: 0 12px 36px rgba(0, 0, 0, 0.65);
      overflow: hidden;
      z-index: 9999;
    }
    .dbg-drawer[hidden] {
      display: none;
    }
    @media (min-width: 1640px) {
      .dbg-drawer {
        position: static;
        height: calc(100vh - 24px);
        max-height: 820px;
        flex: 0 0 392px;
      }
    }
    .dbg-header {
      padding: 8px 10px;
      background: #1e293b;
      border-bottom: 1px solid #334155;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .dbg-header-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .dbg-title {
      font-size: 13px;
      font-weight: 700;
      color: #f8fafc;
    }
    .dbg-hash {
      font-size: 11px;
      color: #7dd3fc;
      background: #0f172a;
      border: 1px solid #334155;
      border-radius: 4px;
      padding: 1px 6px;
    }
    .dbg-hotkeys-hint {
      font-size: 11px;
      color: #94a3b8;
    }
    .dbg-body {
      flex: 1 1 auto;
      overflow-y: auto;
      padding: 8px 10px 14px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .dbg-section {
      background: #111827;
      border: 1px solid #293548;
      border-radius: 6px;
      padding: 8px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .dbg-section-title {
      font-size: 12px;
      font-weight: 700;
      color: #93c5fd;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .dbg-btn-row {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .dbg-btn {
      padding: 4px 8px;
      border-radius: 4px;
      border: 1px solid #475569;
      background: #1e293b;
      color: #f1f5f9;
      font: inherit;
      font-size: 11px;
      font-weight: 700;
      cursor: pointer;
    }
    .dbg-btn:hover {
      background: #334155;
      border-color: #60a5fa;
    }
    .dbg-btn-primary {
      background: #0369a1;
      border-color: #38bdf8;
    }
    .dbg-btn-primary:hover {
      background: #0284c7;
    }
    .dbg-btn-active {
      background: #0e7490;
      border-color: #22d3ee;
      color: #ecfeff;
    }
    .dbg-btn-warn {
      background: #7c2d12;
      border-color: #fb923c;
    }
    .dbg-btn-warn:hover {
      background: #9a3412;
    }
    .dbg-btn-danger {
      background: #991b1b;
      border-color: #f87171;
      color: #fef2f2;
    }
    .dbg-btn-danger:hover {
      background: #b91c1c;
    }
    .dbg-btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    .dbg-rec-seed-row {
      display: grid;
      grid-template-columns: auto 1fr;
      gap: 8px;
      align-items: center;
    }
    .dbg-replay-textarea {
      width: 100%;
      min-height: 58px;
      max-height: 140px;
      resize: vertical;
      box-sizing: border-box;
      padding: 5px 6px;
      border-radius: 4px;
      border: 1px solid #475569;
      background: #0b1120;
      color: #e2e8f0;
      font: inherit;
      font-size: 11px;
    }
    .dbg-replay-textarea:focus {
      outline: none;
      border-color: #38bdf8;
    }
    .dbg-hash-box {
      padding: 6px 8px;
      border-radius: 4px;
      border: 1px solid #334155;
      background: #0f172a;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .dbg-hash-box.match {
      border-color: #22c55e;
      background: rgba(34, 197, 94, 0.10);
    }
    .dbg-hash-box.mismatch {
      border-color: #ef4444;
      background: rgba(239, 68, 68, 0.14);
    }
    .dbg-hash-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .dbg-hash-badge {
      padding: 1px 7px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.04em;
    }
    .dbg-hash-badge.idle {
      background: #1e293b;
      border: 1px solid #64748b;
      color: #cbd5e1;
    }
    .dbg-hash-badge.match {
      background: #14532d;
      border: 1px solid #4ade80;
      color: #bbf7d0;
    }
    .dbg-hash-badge.mismatch {
      background: #7f1d1d;
      border: 1px solid #f87171;
      color: #fecaca;
    }
    .dbg-hash-detail {
      font-size: 11px;
      color: #e2e8f0;
      word-break: break-all;
    }
    .dbg-v-green { color: #86efac; }
    .dbg-v-red { color: #fca5a5; }
    .dbg-kv-grid {
      display: grid;
      grid-template-columns: auto 1fr;
      gap: 3px 10px;
      align-items: baseline;
    }
    .dbg-k {
      color: #94a3b8;
      white-space: nowrap;
    }
    .dbg-v {
      color: #f8fafc;
      font-weight: 600;
      word-break: break-all;
    }
    .dbg-v-cyan { color: #67e8f9; }
    .dbg-v-purple { color: #e879f9; }
    .dbg-v-amber { color: #fbbf24; }
    .dbg-v-muted { color: #94a3b8; font-weight: 400; }
    .dbg-marker-list {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 6px;
    }
    .dbg-marker-card {
      padding: 5px 6px;
      border-radius: 4px;
      border: 1px solid #334155;
      background: #0f172a;
      font-size: 11px;
    }
    .dbg-marker-card.slot-1.active {
      border-color: #22d3ee;
      background: rgba(34, 211, 238, 0.10);
    }
    .dbg-marker-card.slot-2.active {
      border-color: #c084fc;
      background: rgba(192, 132, 252, 0.10);
    }
    .dbg-log-list {
      max-height: 132px;
      overflow-y: auto;
      background: #0b1120;
      border: 1px solid #1e293b;
      border-radius: 4px;
      padding: 5px 6px;
      font-size: 11px;
      color: #cbd5e1;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .dbg-tuner-status {
      font-size: 11px;
      padding: 4px 6px;
      border-radius: 4px;
      background: #0f172a;
      border: 1px solid #334155;
      color: #cbd5e1;
    }
    .dbg-tuner-status.ok {
      border-color: #22c55e;
      color: #86efac;
    }
    .dbg-tuner-status.err {
      border-color: #ef4444;
      color: #fca5a5;
    }
    .dbg-tuner-group {
      border: 1px solid #1e293b;
      border-radius: 4px;
      background: #0f172a;
      padding: 4px 6px;
    }
    .dbg-tuner-group summary {
      cursor: pointer;
      font-weight: 700;
      color: #cbd5e1;
      user-select: none;
      padding: 2px 0;
    }
    .dbg-tuner-rows {
      display: flex;
      flex-direction: column;
      gap: 4px;
      margin-top: 6px;
    }
    .dbg-tuner-row {
      display: grid;
      grid-template-columns: 1fr 84px 36px;
      gap: 6px;
      align-items: center;
    }
    .dbg-tuner-label {
      color: #cbd5e1;
      font-size: 11px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .dbg-tuner-label.modified {
      color: #fde047;
      font-weight: 700;
    }
    .dbg-tuner-input {
      width: 100%;
      box-sizing: border-box;
      padding: 2px 5px;
      border-radius: 4px;
      border: 1px solid #475569;
      background: #1e293b;
      color: #f8fafc;
      font: inherit;
      font-size: 11px;
      text-align: right;
    }
    .dbg-tuner-input:focus {
      outline: none;
      border-color: #38bdf8;
      background: #0b1120;
    }
    .dbg-tuner-input.modified {
      border-color: #eab308;
    }
    .dbg-tuner-unit {
      font-size: 10px;
      color: #94a3b8;
      text-align: left;
    }
    .dbg-slot:empty {
      display: none;
    }
  `;
  document.head.appendChild(style);
}

/** 輔助建立標籤元素。 */
function createEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  textContent?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className !== undefined) {
    el.className = className;
  }
  if (textContent !== undefined) {
    el.textContent = textContent;
  }
  return el;
}

/**
 * 建立並掛載瀏覽器除錯疊層與工具面板（預設收合）。
 * 預留 recorderSlot（T-14）與 telemetrySlot（T-15）供後續工作卡直接掛入。
 */
export function createDebugOverlay(
  callbacks: DebugOverlayCallbacks,
  initialTuner: TunerState,
  mountTarget: HTMLElement = document.body,
): DebugOverlayHandle {
  ensureOverlayStyles();

  // 清除任何重複掛載之舊實例
  const existing = document.getElementById(ROOT_ELEMENT_ID);
  if (existing !== null && existing.parentElement !== null) {
    existing.parentElement.removeChild(existing);
  }

  let open = false;
  let latestTuner: TunerState = initialTuner;

  const root = createEl('div');
  root.id = ROOT_ELEMENT_ID;

  // 1. 右上角輕量控制列（永遠可見、不遮擋主角）
  const fabBar = createEl('div', 'dbg-fab-bar');
  const collapsedBadge = createEl('span', 'dbg-pill-badge');
  collapsedBadge.hidden = true;
  const toggleBtn = createEl('button', 'dbg-toggle-btn', '除錯面板 [F1/`]');
  toggleBtn.type = 'button';
  fabBar.appendChild(collapsedBadge);
  fabBar.appendChild(toggleBtn);
  root.appendChild(fabBar);

  // 2. 可收合側邊除錯面板（預設收合 hidden = true）
  const drawer = createEl('aside', 'dbg-drawer');
  drawer.hidden = true;
  root.appendChild(drawer);

  // 2a. Header
  const header = createEl('div', 'dbg-header');
  const headerTop = createEl('div', 'dbg-header-top');
  const titleEl = createEl('span', 'dbg-title', '白盒除錯疊層（T-13／T-14／T-15）');
  const hashEl = createEl('span', 'dbg-hash', `hash: ${initialTuner.currentConfigHash}`);
  headerTop.appendChild(titleEl);
  headerTop.appendChild(hashEl);
  const hotkeysHint = createEl(
    'div',
    'dbg-hotkeys-hint',
    '快捷鍵：F1/` 開關面板｜F2 暫停/繼續｜F3 單步 +1F｜F4 倍速',
  );
  header.appendChild(headerTop);
  header.appendChild(hotkeysHint);
  drawer.appendChild(header);

  const body = createEl('div', 'dbg-body');
  drawer.appendChild(body);

  // 2b. 播放控制區
  const playbackSec = createEl('section', 'dbg-section');
  const playbackTitle = createEl('div', 'dbg-section-title');
  playbackTitle.appendChild(createEl('span', undefined, '播放控制（固定 60Hz 步長）'));
  const playbackStatusEl = createEl('span', 'dbg-v-amber', '執行中（1x）');
  playbackTitle.appendChild(playbackStatusEl);
  playbackSec.appendChild(playbackTitle);

  const playbackRow1 = createEl('div', 'dbg-btn-row');
  const pauseBtn = createEl('button', 'dbg-btn dbg-btn-primary', '暫停 [F2]');
  pauseBtn.type = 'button';
  const stepBtn = createEl('button', 'dbg-btn', '單幀前進 +1F [F3]');
  stepBtn.type = 'button';
  playbackRow1.appendChild(pauseBtn);
  playbackRow1.appendChild(stepBtn);
  playbackSec.appendChild(playbackRow1);

  const speedRow = createEl('div', 'dbg-btn-row');
  const speedButtons = new Map<SpeedDivisor, HTMLButtonElement>();
  for (let i = 0; i < SPEED_DIVISORS.length; i++) {
    const divisor = SPEED_DIVISORS[i];
    const btn = createEl('button', 'dbg-btn', formatSpeedLabel(divisor));
    btn.type = 'button';
    btn.dataset.speedDivisor = String(divisor);
    btn.addEventListener('click', () => {
      callbacks.onSetSpeedDivisor(divisor);
      btn.blur();
    });
    speedButtons.set(divisor, btn);
    speedRow.appendChild(btn);
  }
  const cycleSpeedBtn = createEl('button', 'dbg-btn', '切換倍速 [F4]');
  cycleSpeedBtn.type = 'button';
  cycleSpeedBtn.addEventListener('click', () => {
    callbacks.onCycleSpeed();
    cycleSpeedBtn.blur();
  });
  speedRow.appendChild(cycleSpeedBtn);
  playbackSec.appendChild(speedRow);
  body.appendChild(playbackSec);

  // 2c. 狀態監控區
  const monitorSec = createEl('section', 'dbg-section');
  monitorSec.appendChild(createEl('div', 'dbg-section-title', '狀態監控（唯讀 SimState）'));
  const kvGrid = createEl('div', 'dbg-kv-grid');

  const addKv = (label: string, valueClass = 'dbg-v'): HTMLElement => {
    kvGrid.appendChild(createEl('span', 'dbg-k', label));
    const valEl = createEl('span', valueClass, '-');
    kvGrid.appendChild(valEl);
    return valEl;
  };

  const valFrame = addKv('幀號 / 頓幀');
  const valPlayerState = addKv('玩家狀態', 'dbg-v dbg-v-cyan');
  const valPlayerDetail = addKv('子狀態 / 受擊框');
  const valHpInvuln = addKv('HP / 無敵幀');
  const valCooldowns = addKv('換位間隔 / 冷卻');
  const valPosVel = addKv('座標(px) / 速度');
  const valInputBuffer = addKv('輸入緩衝', 'dbg-v dbg-v-amber');
  const valBossMove = addKv('Boss 招式 / 階段');
  const valBossHp = addKv('Boss HP / 幀數');
  monitorSec.appendChild(kvGrid);

  // 雙槽紀錄點卡片（#1 / #2）
  const markerList = createEl('div', 'dbg-marker-list');
  const marker1Card = createEl('div', 'dbg-marker-card slot-1');
  const marker2Card = createEl('div', 'dbg-marker-card slot-2');
  markerList.appendChild(marker1Card);
  markerList.appendChild(marker2Card);
  monitorSec.appendChild(markerList);

  // 最近狀態轉換日誌
  monitorSec.appendChild(createEl('div', 'dbg-k', '最近狀態轉換日誌（最新在前）：'));
  const transitionLogEl = createEl('div', 'dbg-log-list', '（尚無狀態轉換）');
  monitorSec.appendChild(transitionLogEl);
  body.appendChild(monitorSec);

  // 2d. 即時調參面板區
  const tunerSec = createEl('section', 'dbg-section');
  const tunerTitle = createEl('div', 'dbg-section-title');
  tunerTitle.appendChild(createEl('span', undefined, '即時調參（立即生效・免重啟）'));
  const modifiedCountEl = createEl('span', 'dbg-v-muted', '預設值');
  tunerTitle.appendChild(modifiedCountEl);
  tunerSec.appendChild(tunerTitle);

  const tunerToolbar = createEl('div', 'dbg-btn-row');
  const resetTunablesBtn = createEl('button', 'dbg-btn dbg-btn-warn', '重置預設');
  resetTunablesBtn.type = 'button';
  const downloadJsonBtn = createEl('button', 'dbg-btn', '下載 JSON');
  downloadJsonBtn.type = 'button';
  const copyJsonBtn = createEl('button', 'dbg-btn', '複製 JSON');
  copyJsonBtn.type = 'button';
  tunerToolbar.appendChild(resetTunablesBtn);
  tunerToolbar.appendChild(downloadJsonBtn);
  tunerToolbar.appendChild(copyJsonBtn);
  tunerSec.appendChild(tunerToolbar);

  const tunerStatusEl = createEl('div', 'dbg-tuner-status', '修改欄位後按 Enter 或移開焦點即刻生效。');
  tunerSec.appendChild(tunerStatusEl);

  const setTunerStatus = (message: string, kind: 'normal' | 'ok' | 'err' = 'normal'): void => {
    tunerStatusEl.textContent = message;
    tunerStatusEl.className =
      kind === 'ok'
        ? 'dbg-tuner-status ok'
        : kind === 'err'
          ? 'dbg-tuner-status err'
          : 'dbg-tuner-status';
  };

  interface TunerInputBinding {
    readonly spec: TunableFieldSpec;
    readonly input: HTMLInputElement;
    readonly label: HTMLLabelElement;
  }

  const tunerBindings: TunerInputBinding[] = [];

  for (let c = 0; c < CATEGORY_ORDER.length; c++) {
    const category = CATEGORY_ORDER[c];
    const specs = TUNABLE_FIELD_SPECS.filter((s) => s.category === category);
    if (specs.length === 0) {
      continue;
    }

    const details = createEl('details', 'dbg-tuner-group');
    details.open = DEFAULT_OPEN_CATEGORIES.has(category);
    const summary = createEl('summary', undefined, `${category}（${specs.length}）`);
    details.appendChild(summary);

    const rows = createEl('div', 'dbg-tuner-rows');
    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i];
      const row = createEl('div', 'dbg-tuner-row');
      const inputId = `dbg-tunable-${spec.path.replace(/\./g, '-')}`;

      const label = createEl('label', 'dbg-tuner-label', spec.label);
      label.htmlFor = inputId;
      label.title = spec.note ? `${spec.path}（${spec.note}）` : spec.path;

      const input = createEl('input', 'dbg-tuner-input');
      input.id = inputId;
      input.type = 'number';
      input.step = String(spec.step);
      input.value = String(getTunableValueByPath(initialTuner.currentConfig, spec.path));
      input.title = spec.path;

      const unit = createEl('span', 'dbg-tuner-unit', spec.unit);

      const commitInput = (): void => {
        const raw = input.value.trim();
        if (!STRICT_INT_PATTERN.test(raw)) {
          const fallback = getTunableValueByPath(latestTuner.currentConfig, spec.path);
          input.value = String(fallback);
          setTunerStatus(`拒絕無效值（${spec.label}）：僅接受整數，輸入為「${raw}」`, 'err');
          return;
        }
        const parsed = Number(raw);
        try {
          callbacks.onApplyTunable(spec.path, parsed);
          setTunerStatus(`已套用 ${spec.path} = ${parsed}`, 'ok');
        } catch (err) {
          const fallback = getTunableValueByPath(latestTuner.currentConfig, spec.path);
          input.value = String(fallback);
          const msg = err instanceof Error ? err.message : String(err);
          setTunerStatus(`套用失敗：${msg}`, 'err');
        }
      };

      input.addEventListener('change', commitInput);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          commitInput();
          input.blur();
        } else if (e.key === 'Escape') {
          input.value = String(getTunableValueByPath(latestTuner.currentConfig, spec.path));
          input.blur();
        }
      });

      row.appendChild(label);
      row.appendChild(input);
      row.appendChild(unit);
      rows.appendChild(row);
      tunerBindings.push({ spec, input, label });
    }

    details.appendChild(rows);
    tunerSec.appendChild(details);
  }
  body.appendChild(tunerSec);

  // 2e. 預留擴充插槽（T-14 錄播、T-15 遙測）
  const recorderSlot = createEl('section', 'dbg-section dbg-slot');
  recorderSlot.dataset.debugSlot = 'recorder';
  body.appendChild(recorderSlot);

  const telemetrySlot = createEl('section', 'dbg-section dbg-slot');
  telemetrySlot.dataset.debugSlot = 'telemetry';
  body.appendChild(telemetrySlot);

  // 3. 綁定按鈕互動
  const setOpenState = (nextOpen: boolean): void => {
    open = nextOpen;
    drawer.hidden = !open;
    toggleBtn.textContent = open ? '收合除錯 [F1/`]' : '除錯面板 [F1/`]';
  };

  toggleBtn.addEventListener('click', () => {
    setOpenState(!open);
    toggleBtn.blur();
  });

  pauseBtn.addEventListener('click', () => {
    callbacks.onTogglePause();
    pauseBtn.blur();
  });

  stepBtn.addEventListener('click', () => {
    callbacks.onStepOnce();
    stepBtn.blur();
  });

  resetTunablesBtn.addEventListener('click', () => {
    try {
      callbacks.onResetTunables();
      setTunerStatus('已重置為預設設定（config/tunables.json）', 'ok');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setTunerStatus(`重置失敗：${msg}`, 'err');
    }
    resetTunablesBtn.blur();
  });

  downloadJsonBtn.addEventListener('click', () => {
    try {
      downloadTunablesJson(latestTuner.currentConfig, 'tunables.json');
      setTunerStatus(`已下載 tunables.json（hash: ${latestTuner.currentConfigHash}）`, 'ok');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setTunerStatus(`下載失敗：${msg}`, 'err');
    }
    downloadJsonBtn.blur();
  });

  copyJsonBtn.addEventListener('click', () => {
    void copyTunablesJsonToClipboard(latestTuner.currentConfig).then((ok) => {
      if (ok) {
        setTunerStatus(`已複製設定 JSON 至剪貼簿（hash: ${latestTuner.currentConfigHash}）`, 'ok');
      } else {
        setTunerStatus('瀏覽器不支援剪貼簿寫入，請改用「下載 JSON」。', 'err');
      }
    });
    copyJsonBtn.blur();
  });

  mountTarget.appendChild(root);

  const syncTunerInputs = (tuner: TunerState): void => {
    for (let i = 0; i < tunerBindings.length; i++) {
      const { spec, input, label } = tunerBindings[i];
      const currentVal = getTunableValueByPath(tuner.currentConfig, spec.path);
      const modified = isTunableModified(tuner, spec.path);
      if (document.activeElement !== input) {
        const nextText = String(currentVal);
        if (input.value !== nextText) {
          input.value = nextText;
        }
      }
      input.classList.toggle('modified', modified);
      label.classList.toggle('modified', modified);
    }
  };

  const renderMarkerCard = (card: HTMLElement, m: DebugMarkerSlotSnapshot): void => {
    const keyHint = m.slot === 1 ? 'I/1' : 'O/2';
    card.classList.toggle('active', m.active);
    if (!m.active) {
      card.textContent = `#${m.slot} [${keyHint}] 空`;
      return;
    }
    card.textContent = `#${m.slot} [${keyHint}] ×${m.usesLeft}｜(${m.xPx}, ${m.yPx})px`;
  };

  let lastConfigHashSynced = initialTuner.currentConfigHash;
  let lastTransitionsText = '';

  return {
    recorderSlot,
    telemetrySlot,

    isOpen(): boolean {
      return open;
    },

    setOpen(nextOpen: boolean): void {
      setOpenState(nextOpen);
    },

    toggleOpen(): void {
      setOpenState(!open);
    },

    handleKeyDown(event: KeyboardEvent): boolean {
      if (isEditableEventTarget(event.target)) {
        return false;
      }

      if (
        event.code === DEBUG_HOTKEYS.toggleOverlayPrimary ||
        event.code === DEBUG_HOTKEYS.toggleOverlaySecondary
      ) {
        event.preventDefault();
        if (!event.repeat) {
          setOpenState(!open);
        }
        return true;
      }

      if (event.code === DEBUG_HOTKEYS.togglePause) {
        event.preventDefault();
        if (!event.repeat) {
          callbacks.onTogglePause();
        }
        return true;
      }

      if (event.code === DEBUG_HOTKEYS.stepOnce) {
        event.preventDefault();
        callbacks.onStepOnce();
        return true;
      }

      if (event.code === DEBUG_HOTKEYS.cycleSpeed) {
        event.preventDefault();
        if (!event.repeat) {
          callbacks.onCycleSpeed();
        }
        return true;
      }

      return false;
    },

    update(
      state: SimState,
      frameControl: FrameControlState,
      tuner: TunerState,
      recentTransitions: readonly StateTransitionLogEntry[],
      extraBadgeText?: string | null,
    ): void {
      latestTuner = tuner;

      // 收合時仍維持極輕量的暫停／慢動作／錄播提醒徽章，絕不遮擋畫布
      const badgeParts: string[] = [];
      if (extraBadgeText !== undefined && extraBadgeText !== null && extraBadgeText.length > 0) {
        badgeParts.push(extraBadgeText);
      }
      if (frameControl.paused) {
        badgeParts.push(`⏸ 暫停 F${state.frame}`);
      } else if (frameControl.speedDivisor !== 1) {
        badgeParts.push(`🐢 ${formatSpeedLabel(frameControl.speedDivisor)} F${state.frame}`);
      }
      const showCollapsedBadge = badgeParts.length > 0;
      collapsedBadge.hidden = !showCollapsedBadge;
      if (showCollapsedBadge) {
        collapsedBadge.textContent = badgeParts.join('｜');
      }

      if (tuner.currentConfigHash !== lastConfigHashSynced) {
        lastConfigHashSynced = tuner.currentConfigHash;
        syncTunerInputs(tuner);
      }

      if (!open) {
        return;
      }

      const snap = buildDebugOverlaySnapshot(state, frameControl, tuner, recentTransitions);

      hashEl.textContent = `hash: ${snap.configHash}`;
      playbackStatusEl.textContent = snap.playbackStatusText;
      pauseBtn.textContent = snap.playbackPaused ? '繼續 [F2]' : '暫停 [F2]';

      for (const [divisor, btn] of speedButtons.entries()) {
        btn.classList.toggle('dbg-btn-active', divisor === snap.playbackSpeedDivisor);
      }

      valFrame.textContent = `F${snap.frame}｜hitstop ${snap.hitstopFrames}F`;
      valPlayerState.textContent = `${snap.playerState}（stateFrame: ${snap.playerStateFrame}F）`;
      valPlayerDetail.textContent = snap.playerDetail;
      valHpInvuln.textContent = `HP ${snap.playerHp}｜無敵 ${snap.invulnFrames}F`;
      valCooldowns.textContent = `換位間隔 ${snap.swapIntervalFrames}F｜放點 ${snap.placeMarkerCooldownFrames}F｜iDash ${snap.iDashCooldownFrames}F｜nDash ${snap.normalDashCooldownFrames}F`;
      valPosVel.textContent = `(${snap.playerXPx}, ${snap.playerYPx})px｜v=(${snap.playerVx}, ${snap.playerVy})｜面向 ${snap.facing === 1 ? '右' : '左'}`;
      valInputBuffer.textContent = snap.inputBufferText;

      const segSuffix = snap.bossSegmentIndex > 0 ? `｜第 ${snap.bossSegmentIndex} 段` : '';
      valBossMove.textContent = `${snap.bossMoveText}｜${snap.bossPhaseText}${segSuffix}`;
      valBossHp.textContent = `HP ${snap.bossHp}/${snap.bossMaxHp}｜phaseFrame ${snap.bossPhaseFrame}F`;

      renderMarkerCard(marker1Card, snap.markers[0]);
      renderMarkerCard(marker2Card, snap.markers[1]);

      const nextTransitionsText =
        snap.recentTransitionLines.length === 0
          ? '（尚無狀態轉換）'
          : snap.recentTransitionLines.join('\n');
      if (nextTransitionsText !== lastTransitionsText) {
        lastTransitionsText = nextTransitionsText;
        transitionLogEl.textContent = nextTransitionsText;
      }

      modifiedCountEl.textContent =
        snap.modifiedCount > 0 ? `已修改 ${snap.modifiedCount} 項` : '預設值';
    },

    destroy(): void {
      if (root.parentElement !== null) {
        root.parentElement.removeChild(root);
      }
    },
  };
}

/**
 * 將 T-14 錄製與重播操作介面掛載至除錯疊層預留之 recorderSlot（不遮擋 1200×600 畫布）。
 * 僅做 UI 顯示與事件接線，嚴格唯讀狀態、絕不修改模擬規則。
 */
export function mountRecorderPanel(
  slot: HTMLElement,
  callbacks: RecorderPanelCallbacks,
  initialSeed: number,
): RecorderPanelHandle {
  ensureOverlayStyles();

  // 清空插槽舊內容避免重複掛載
  slot.textContent = '';

  const titleRow = createEl('div', 'dbg-section-title');
  titleRow.appendChild(createEl('span', undefined, '錄製與重播（T-14）'));
  const modeLabelEl = createEl('span', 'dbg-v-muted', '待機');
  titleRow.appendChild(modeLabelEl);
  slot.appendChild(titleRow);

  // 1. 種子設定
  const seedRow = createEl('div', 'dbg-rec-seed-row');
  const seedLabel = createEl('label', 'dbg-k', '錄製種子 (seed)');
  const seedInputId = 'dbg-recorder-seed-input';
  seedLabel.htmlFor = seedInputId;
  const seedInput = createEl('input', 'dbg-tuner-input');
  seedInput.id = seedInputId;
  seedInput.type = 'number';
  seedInput.step = '1';
  seedInput.value = String(initialSeed);
  seedRow.appendChild(seedLabel);
  seedRow.appendChild(seedInput);
  slot.appendChild(seedRow);

  // 2. 錄製與匯出按鈕列
  const recBtnRow = createEl('div', 'dbg-btn-row');
  const recordToggleBtn = createEl('button', 'dbg-btn dbg-btn-primary', '開始錄製');
  recordToggleBtn.type = 'button';
  const downloadReplayBtn = createEl('button', 'dbg-btn', '匯出下載 JSON');
  downloadReplayBtn.type = 'button';
  downloadReplayBtn.disabled = true;
  const copyReplayBtn = createEl('button', 'dbg-btn', '複製 JSON');
  copyReplayBtn.type = 'button';
  copyReplayBtn.disabled = true;
  recBtnRow.appendChild(recordToggleBtn);
  recBtnRow.appendChild(downloadReplayBtn);
  recBtnRow.appendChild(copyReplayBtn);
  slot.appendChild(recBtnRow);

  // 3. 錄製進度資訊
  const recKv = createEl('div', 'dbg-kv-grid');
  recKv.appendChild(createEl('span', 'dbg-k', '錄製進度'));
  const recSummaryEl = createEl('span', 'dbg-v', '尚未錄製');
  recKv.appendChild(recSummaryEl);
  slot.appendChild(recKv);

  // 4. 載入錄製 JSON 與重播控制
  const replayBtnRow = createEl('div', 'dbg-btn-row');
  const fileInput = createEl('input');
  fileInput.type = 'file';
  fileInput.accept = '.json,application/json';
  fileInput.hidden = true;
  const pickFileBtn = createEl('button', 'dbg-btn', '選擇 .json 檔重播');
  pickFileBtn.type = 'button';
  const replayLastBtn = createEl('button', 'dbg-btn', '重播最近錄製');
  replayLastBtn.type = 'button';
  replayLastBtn.disabled = true;
  const stopReplayBtn = createEl('button', 'dbg-btn dbg-btn-warn', '停止重播');
  stopReplayBtn.type = 'button';
  stopReplayBtn.disabled = true;
  replayBtnRow.appendChild(fileInput);
  replayBtnRow.appendChild(pickFileBtn);
  replayBtnRow.appendChild(replayLastBtn);
  replayBtnRow.appendChild(stopReplayBtn);
  slot.appendChild(replayBtnRow);

  const pasteArea = createEl('textarea', 'dbg-replay-textarea');
  pasteArea.placeholder = '或於此貼上錄製 JSON 文字，再點擊下方按鈕啟動重播…';
  pasteArea.spellcheck = false;
  slot.appendChild(pasteArea);

  const pasteBtnRow = createEl('div', 'dbg-btn-row');
  const loadPasteBtn = createEl('button', 'dbg-btn dbg-btn-primary', '載入貼上 JSON 並重播');
  loadPasteBtn.type = 'button';
  const clearPasteBtn = createEl('button', 'dbg-btn', '清空文字區');
  clearPasteBtn.type = 'button';
  pasteBtnRow.appendChild(loadPasteBtn);
  pasteBtnRow.appendChild(clearPasteBtn);
  slot.appendChild(pasteBtnRow);

  // 5. 重播進度與逐幀雜湊比對狀態
  const replayKv = createEl('div', 'dbg-kv-grid');
  replayKv.appendChild(createEl('span', 'dbg-k', '重播進度'));
  const replayProgressEl = createEl('span', 'dbg-v', '待機（0 / 0 F）');
  replayKv.appendChild(replayProgressEl);
  slot.appendChild(replayKv);

  const hashBox = createEl('div', 'dbg-hash-box');
  const hashHead = createEl('div', 'dbg-hash-head');
  hashHead.appendChild(createEl('span', 'dbg-k', '逐幀雜湊比對'));
  const hashBadgeEl = createEl('span', 'dbg-hash-badge idle', 'IDLE');
  hashHead.appendChild(hashBadgeEl);
  const hashDetailEl = createEl('div', 'dbg-hash-detail', 'IDLE（尚未啟動重播）');
  hashBox.appendChild(hashHead);
  hashBox.appendChild(hashDetailEl);
  slot.appendChild(hashBox);

  // 6. 操作訊息欄
  const msgEl = createEl(
    'div',
    'dbg-tuner-status',
    '按「開始錄製」將以指定種子從重置起點錄製輸入與調參事件。',
  );
  slot.appendChild(msgEl);

  const setMessage = (text: string, kind: 'normal' | 'ok' | 'err' = 'normal'): void => {
    msgEl.textContent = text;
    msgEl.className =
      kind === 'ok'
        ? 'dbg-tuner-status ok'
        : kind === 'err'
          ? 'dbg-tuner-status err'
          : 'dbg-tuner-status';
  };

  let latestRecording = false;
  let latestSeed = initialSeed;

  const parseSeedInput = (): number | null => {
    const raw = seedInput.value.trim();
    if (!STRICT_INT_PATTERN.test(raw)) {
      seedInput.value = String(latestSeed);
      setMessage(`無效種子「${raw}」：僅接受安全整數。`, 'err');
      return null;
    }
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed)) {
      seedInput.value = String(latestSeed);
      setMessage(`種子超出安全整數範圍：${raw}`, 'err');
      return null;
    }
    latestSeed = parsed;
    return parsed;
  };

  const triggerReplayFromJsonText = (rawText: string, sourceLabel: string): void => {
    const trimmed = rawText.trim();
    if (trimmed.length === 0) {
      setMessage(`請先提供有效的錄製 JSON（${sourceLabel}為空）。`, 'err');
      return;
    }
    try {
      const status = callbacks.onStartReplayJson(trimmed);
      setMessage(
        `已從${sourceLabel}啟動重播：共 ${status.totalFrames} 幀（seed ${status.seed ?? '-'}，調參 ${status.totalTunableCount} 筆），重播期間已鎖定鍵盤。`,
        'ok',
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setMessage(`載入重播失敗：${msg}`, 'err');
    }
  };

  // 綁定互動事件
  recordToggleBtn.addEventListener('click', () => {
    try {
      if (!latestRecording) {
        const seed = parseSeedInput();
        if (seed === null) {
          recordToggleBtn.blur();
          return;
        }
        callbacks.onStartRecording(seed);
        setMessage(`已自重置起點開始錄製（seed: ${seed}），操作與調參事件將即時寫入。`, 'ok');
      } else {
        const record = callbacks.onStopRecording();
        if (record !== null) {
          setMessage(
            `已停止錄製：共 ${record.inputs.length} 幀、${record.tunableEvents.length} 筆調參事件，可匯出 JSON 或直接重播。`,
            'ok',
          );
        } else {
          setMessage('錄製已停止。', 'normal');
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setMessage(`錄製操作失敗：${msg}`, 'err');
    }
    recordToggleBtn.blur();
  });

  downloadReplayBtn.addEventListener('click', () => {
    const record = callbacks.getLastRecord();
    if (record === null) {
      setMessage('尚無可匯出的錄製紀錄，請先完成一次錄製。', 'err');
      downloadReplayBtn.blur();
      return;
    }
    try {
      const filename = downloadReplayJson(record);
      setMessage(`已下載 ${filename}（${record.inputs.length} 幀・LF 換行）。`, 'ok');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setMessage(`匯出下載失敗：${msg}`, 'err');
    }
    downloadReplayBtn.blur();
  });

  copyReplayBtn.addEventListener('click', () => {
    const record = callbacks.getLastRecord();
    if (record === null) {
      setMessage('尚無可複製的錄製紀錄，請先完成一次錄製。', 'err');
      copyReplayBtn.blur();
      return;
    }
    void copyReplayJsonToClipboard(record).then((ok) => {
      if (ok) {
        setMessage(`已複製錄製 JSON 至剪貼簿（${record.inputs.length} 幀・LF 換行）。`, 'ok');
      } else {
        setMessage('瀏覽器不支援剪貼簿寫入，請改用「匯出下載 JSON」。', 'err');
      }
    });
    copyReplayBtn.blur();
  });

  pickFileBtn.addEventListener('click', () => {
    fileInput.click();
    pickFileBtn.blur();
  });

  fileInput.addEventListener('change', () => {
    const selected = fileInput.files?.[0];
    fileInput.value = '';
    if (selected === undefined) {
      return;
    }
    void selected
      .text()
      .then((content) => {
        triggerReplayFromJsonText(content, `檔案 ${selected.name}`);
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        setMessage(`讀取檔案失敗：${msg}`, 'err');
      });
  });

  loadPasteBtn.addEventListener('click', () => {
    triggerReplayFromJsonText(pasteArea.value, '貼上區');
    loadPasteBtn.blur();
  });

  clearPasteBtn.addEventListener('click', () => {
    pasteArea.value = '';
    setMessage('已清空貼上區。', 'normal');
    clearPasteBtn.blur();
  });

  replayLastBtn.addEventListener('click', () => {
    try {
      const status = callbacks.onReplayLastRecord();
      setMessage(
        `已啟動最近錄製重播：共 ${status.totalFrames} 幀（seed ${status.seed ?? '-'}），重播期間已鎖定鍵盤。`,
        'ok',
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setMessage(`重播最近錄製失敗：${msg}`, 'err');
    }
    replayLastBtn.blur();
  });

  stopReplayBtn.addEventListener('click', () => {
    callbacks.onStopReplay();
    setMessage('已停止重播並恢復鍵盤操作。', 'normal');
    stopReplayBtn.blur();
  });

  return {
    update(
      recorderStatus: RecorderStatus,
      replayStatus: ReplayPlaybackStatus,
      lastRecord: ReplayRecord | null,
    ): void {
      latestRecording = recorderStatus.recording;
      const isReplaying = replayStatus.active;
      const hasLastRecord = lastRecord !== null;

      // 標題模式標籤
      if (recorderStatus.recording) {
        modeLabelEl.textContent = '● 錄製中';
        modeLabelEl.className = 'dbg-v-red';
      } else if (isReplaying) {
        modeLabelEl.textContent = '▶ 重播中';
        modeLabelEl.className = 'dbg-v-cyan';
      } else if (replayStatus.completed && replayStatus.loaded) {
        modeLabelEl.textContent = '✓ 重播完成';
        modeLabelEl.className = 'dbg-v-green';
      } else {
        modeLabelEl.textContent = '待機';
        modeLabelEl.className = 'dbg-v-muted';
      }

      // 控制項鎖定狀態
      seedInput.disabled = recorderStatus.recording || isReplaying;
      recordToggleBtn.disabled = isReplaying;
      recordToggleBtn.textContent = recorderStatus.recording ? '停止錄製' : '開始錄製';
      recordToggleBtn.className = recorderStatus.recording
        ? 'dbg-btn dbg-btn-danger'
        : 'dbg-btn dbg-btn-primary';

      downloadReplayBtn.disabled = recorderStatus.recording || !hasLastRecord;
      copyReplayBtn.disabled = recorderStatus.recording || !hasLastRecord;
      pickFileBtn.disabled = recorderStatus.recording;
      loadPasteBtn.disabled = recorderStatus.recording;
      replayLastBtn.disabled = recorderStatus.recording || !hasLastRecord;
      stopReplayBtn.disabled = !isReplaying;

      // 錄製進度摘要
      if (recorderStatus.recording) {
        recSummaryEl.textContent = `錄製中：${recorderStatus.frameCount} F｜調參事件 ${recorderStatus.tunableEventCount} 筆｜seed ${recorderStatus.seed ?? '-'}`;
      } else if (lastRecord !== null) {
        recSummaryEl.textContent = `最近紀錄：${lastRecord.inputs.length} F｜調參事件 ${lastRecord.tunableEvents.length} 筆｜seed ${lastRecord.seed}`;
      } else {
        recSummaryEl.textContent = '尚未錄製';
      }

      // 重播進度摘要
      if (isReplaying) {
        replayProgressEl.textContent = `${replayStatus.currentFrame} / ${replayStatus.totalFrames} F｜調參 ${replayStatus.appliedTunableCount}/${replayStatus.totalTunableCount}（鍵盤已鎖定）`;
      } else if (replayStatus.loaded && replayStatus.completed) {
        replayProgressEl.textContent = `已完成 ${replayStatus.currentFrame} / ${replayStatus.totalFrames} F｜調參 ${replayStatus.appliedTunableCount}/${replayStatus.totalTunableCount}`;
      } else if (replayStatus.loaded) {
        replayProgressEl.textContent = `已停止於 ${replayStatus.currentFrame} / ${replayStatus.totalFrames} F`;
      } else {
        replayProgressEl.textContent = '待機（0 / 0 F）';
      }

      // 逐幀雜湊比對狀態（IDLE / MATCH / MISMATCH）
      const hashSummary = formatReplayHashSummary(replayStatus);
      hashBadgeEl.textContent = hashSummary.badge;
      const badgeClass =
        hashSummary.badge === 'MATCH'
          ? 'match'
          : hashSummary.badge === 'MISMATCH'
            ? 'mismatch'
            : 'idle';
      hashBadgeEl.className = `dbg-hash-badge ${badgeClass}`;
      hashBox.className = `dbg-hash-box ${badgeClass}`;
      hashDetailEl.textContent = hashSummary.detailText;
    },

    destroy(): void {
      slot.textContent = '';
    },
  };
}

/**
 * 將 T-15 H1–H3 遙測與匯出面板掛載至除錯疊層預留之 telemetrySlot（不遮擋 1200×600 畫布）。
 * 僅做唯讀遙測顯示、啟停開關與 JSON／CSV 匯出接線，絕不修改任何模擬狀態。
 */
export function mountTelemetryPanel(
  slot: HTMLElement,
  callbacks: TelemetryPanelCallbacks,
): TelemetryPanelHandle {
  ensureOverlayStyles();

  // 清空插槽舊內容避免重複掛載
  slot.textContent = '';

  const titleRow = createEl('div', 'dbg-section-title');
  titleRow.appendChild(createEl('span', undefined, 'H1–H3 遙測與匯出（T-15）'));
  const statusBadgeEl = createEl('span', 'dbg-v-green', '● 收集中');
  titleRow.appendChild(statusBadgeEl);
  slot.appendChild(titleRow);

  // 1. 操作按鈕列：啟停開關、匯出 JSON、匯出 CSV、清除歷史
  const toolbar = createEl('div', 'dbg-btn-row');
  const toggleEnabledBtn = createEl('button', 'dbg-btn dbg-btn-active', '停用遙測');
  toggleEnabledBtn.type = 'button';
  const exportJsonBtn = createEl('button', 'dbg-btn dbg-btn-primary', '匯出 JSON');
  exportJsonBtn.type = 'button';
  const exportCsvBtn = createEl('button', 'dbg-btn', '匯出 CSV');
  exportCsvBtn.type = 'button';
  const clearHistoryBtn = createEl('button', 'dbg-btn dbg-btn-warn', '清除歷史');
  clearHistoryBtn.type = 'button';
  toolbar.appendChild(toggleEnabledBtn);
  toolbar.appendChild(exportJsonBtn);
  toolbar.appendChild(exportCsvBtn);
  toolbar.appendChild(clearHistoryBtn);
  slot.appendChild(toolbar);

  // 2. 當前輪 H1–H3 關鍵指標
  const kvGrid = createEl('div', 'dbg-kv-grid');
  const addKv = (label: string, valueClass = 'dbg-v'): HTMLElement => {
    kvGrid.appendChild(createEl('span', 'dbg-k', label));
    const valEl = createEl('span', valueClass, '-');
    kvGrid.appendChild(valEl);
    return valEl;
  };

  const valRound = addKv('輪次狀態');
  const valSwaps = addKv('換位次數', 'dbg-v dbg-v-cyan');
  const valSwapSources = addKv('換位來源');
  const valDashes = addKv('衝刺統計');
  const valHitsChain = addKv('受擊 / 連鎖', 'dbg-v dbg-v-amber');
  const valH2 = addKv('H2 換位占比', 'dbg-v dbg-v-green');
  const valH3 = addKv('H3 換位幀數', 'dbg-v dbg-v-purple');
  const valHpDamage = addKv('血量 / 傷害');
  slot.appendChild(kvGrid);

  // 3. 每招吃招與迴避明細
  slot.appendChild(createEl('div', 'dbg-k', '本輪每招吃招／成功迴避明細：'));
  const perMoveEl = createEl('div', 'dbg-log-list', '（尚無資料）');
  slot.appendChild(perMoveEl);

  // 4. 累積輪次彙總
  slot.appendChild(createEl('div', 'dbg-k', '已累積輪次彙總（含本輪）：'));
  const overallEl = createEl('div', 'dbg-log-list', '（尚無資料）');
  slot.appendChild(overallEl);

  // 5. 操作回饋訊息欄
  const msgEl = createEl(
    'div',
    'dbg-tuner-status',
    '遙測事件獨立於 SimState 與雜湊；重置（R 或死亡）時自動封存已完成輪次。',
  );
  slot.appendChild(msgEl);

  const setMessage = (text: string, kind: 'normal' | 'ok' | 'err' = 'normal'): void => {
    msgEl.textContent = text;
    msgEl.className =
      kind === 'ok'
        ? 'dbg-tuner-status ok'
        : kind === 'err'
          ? 'dbg-tuner-status err'
          : 'dbg-tuner-status';
  };

  let latestEnabled = true;
  let lastPerMoveText = '';
  let lastOverallText = '';

  toggleEnabledBtn.addEventListener('click', () => {
    const nextEnabled = !latestEnabled;
    callbacks.onSetEnabled(nextEnabled);
    latestEnabled = nextEnabled;
    setMessage(
      nextEnabled ? '已啟用 H1–H3 遙測收集。' : '已停用遙測收集（不影響模擬與狀態雜湊）。',
      nextEnabled ? 'ok' : 'normal',
    );
    toggleEnabledBtn.blur();
  });

  exportJsonBtn.addEventListener('click', () => {
    try {
      const snap = callbacks.getSnapshot();
      const filename = downloadTelemetryJson(snap);
      setMessage(
        `已下載 ${filename}（已封存 ${snap.completedRounds.length} 輪・LF 換行）。`,
        'ok',
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setMessage(`匯出 JSON 失敗：${msg}`, 'err');
    }
    exportJsonBtn.blur();
  });

  exportCsvBtn.addEventListener('click', () => {
    try {
      const snap = callbacks.getSnapshot();
      const filename = downloadTelemetryCsv(snap);
      setMessage(
        `已下載 ${filename}（已封存 ${snap.completedRounds.length} 輪＋本輪・LF 換行）。`,
        'ok',
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setMessage(`匯出 CSV 失敗：${msg}`, 'err');
    }
    exportCsvBtn.blur();
  });

  clearHistoryBtn.addEventListener('click', () => {
    callbacks.onClearHistory();
    setMessage('已清除所有遙測歷史輪次並將本輪歸零。', 'normal');
    clearHistoryBtn.blur();
  });

  return {
    update(snapshot: TelemetrySnapshot): void {
      latestEnabled = snapshot.enabled;
      const summary = formatTelemetryPanelSummary(snapshot);

      statusBadgeEl.textContent = summary.statusLabel;
      statusBadgeEl.className = snapshot.enabled ? 'dbg-v-green' : 'dbg-v-muted';
      toggleEnabledBtn.textContent = snapshot.enabled ? '停用遙測' : '啟用遙測';
      toggleEnabledBtn.className = snapshot.enabled ? 'dbg-btn dbg-btn-active' : 'dbg-btn';

      valRound.textContent = summary.roundText;
      valSwaps.textContent = summary.swapsText;
      valSwapSources.textContent = summary.swapSourcesText;
      valDashes.textContent = summary.dashesText;
      valHitsChain.textContent = summary.hitsChainText;
      valH2.textContent = summary.h2Text;
      valH3.textContent = summary.h3Text;
      valHpDamage.textContent = summary.hpDamageText;

      const nextPerMoveText = summary.perMoveLines.join('\n');
      if (nextPerMoveText !== lastPerMoveText) {
        lastPerMoveText = nextPerMoveText;
        perMoveEl.textContent = nextPerMoveText;
      }

      if (summary.overallText !== lastOverallText) {
        lastOverallText = summary.overallText;
        overallEl.textContent = summary.overallText;
      }
    },

    destroy(): void {
      slot.textContent = '';
    },
  };
}
