// src/main.ts｜白盒入口：參數檔載入、模擬狀態與世界建立、固定 60Hz 迴圈、Canvas 2D 渲染、
// 鍵盤輸入鎖存，以及 T-13 除錯疊層／播放控制／瀏覽器即時調參串接（GDD 第 9.1、9.2、9.4、10.6 節）。
// 模擬層（src/sim/）為純函式；渲染層（src/render/）只讀狀態、不回寫；本檔只做組裝與 DOM 橋接。
// 真實時間差直接以整數微秒餵給累加器（requestAnimationFrame 時間戳取整為整數微秒），避免亞毫秒截斷流失。

import tunablesRaw from '../config/tunables.json?raw';
import {
  advanceFrameControlMicroseconds,
  createFrameControlState,
  cycleFrameSpeedDivisor,
  requestFrameStepOnce,
  setFrameSpeedDivisor,
  togglePauseFrameControl,
  type FrameControlState,
  type SpeedDivisor,
} from './debug/frame-control';
import {
  createDebugOverlay,
  isEditableEventTarget,
  type DebugOverlayHandle,
} from './debug/overlay';
import {
  applyTunableChange,
  createTunerState,
  isRenderReloadRequiredPath,
  resetTunerToDefault,
  type TunerState,
} from './debug/tuner';
import {
  clearLatchFrameFlag,
  consumeStepInput,
  createKeyboardLatch,
  handleKeyDown,
  handleKeyUp,
  type KeyboardLatchState,
} from './render/input-keyboard';
import { createSceneRenderer, type SceneRenderer } from './render/scene';
import { parseTunablesJson, type TunablesConfig } from './sim/config';
import { assertSafeInteger, pxToFixed } from './sim/fixed';
import { extractStateTransitions, type StateTransitionLogEntry } from './sim/log';
import type { ReplayTunableEvent } from './sim/replay';
import { createInitialSimState, type SimState } from './sim/state';
import { step } from './sim/step';
import { createRoomFromConfig, type WorldData } from './sim/world';

/** 預設可重現種子（供重播紀錄使用）。 */
const DEFAULT_SEED = 12345;

/** 每畫面最多補步上限（與 loop.ts 的 DEFAULT_MAX_STEPS_PER_FRAME 一致）。 */
const MAX_STEPS_PER_FRAME = 5;

/** 出生點（像素整數；站立於地面頂面上方）。 */
const SPAWN_X_PX = 100;
const SPAWN_Y_PX = 500;

/** 畫布尺寸（像素整數；對應房間 1200×600 px）。 */
const CANVAS_WIDTH = 1200;
const CANVAS_HEIGHT = 600;

/** 除錯疊層保留的最近狀態轉換日誌筆數上限（結構 UI 常數）。 */
const MAX_STORED_TRANSITIONS = 64;

/** 啟動選項（預留給 T-14 錄製器與 T-15 遙測掛載，不影響預設瀏覽器啟動）。 */
export interface StartGameOptions {
  /** 調參變更生效時的回呼（預留供 T-14 InputRecorder.recordTunableChange 串接）。 */
  readonly onTunableChange?: (event: ReplayTunableEvent) => void;
}

/** 執行期除錯掛載控制柄（預留給後續 T-14 錄播與 T-15 遙測擴充）。 */
export interface WhiteboxRuntimeHandle {
  readonly overlay: DebugOverlayHandle;
  setOnTunableChange(callback: ((event: ReplayTunableEvent) => void) | null): void;
}

/** 取得畫布元素；找不到元素時拋出明確錯誤。 */
function getGameCanvas(): HTMLCanvasElement {
  const canvas = document.querySelector<HTMLCanvasElement>('canvas#game-canvas');
  if (canvas === null) {
    throw new Error('找不到 <canvas id="game-canvas"> 元素');
  }
  return canvas;
}

/** 取得 Canvas 2D 渲染器，並套用目前設定檔（例如 cameraZoomPercent 與 Boss 視覺尺寸）。 */
function createRenderer(canvas: HTMLCanvasElement, config: TunablesConfig): SceneRenderer {
  return createSceneRenderer(canvas, CANVAS_WIDTH, CANVAS_HEIGHT, { config });
}

/** 建立初始模擬狀態（出生點座標由像素換算為定點整數）。 */
function createSimulation(config: TunablesConfig, world: WorldData): SimState {
  const spawn = { x: pxToFixed(SPAWN_X_PX), y: pxToFixed(SPAWN_Y_PX) };
  return createInitialSimState(config, DEFAULT_SEED, spawn, world);
}

/** 判斷兩份設定是否改變了需要重建渲染器之視覺參數。 */
function didRenderConfigChange(prev: TunablesConfig, next: TunablesConfig): boolean {
  return (
    prev.feedback.cameraZoomPercent !== next.feedback.cameraZoomPercent ||
    prev.boss.moves.floorSweep.hitboxHeight !== next.boss.moves.floorSweep.hitboxHeight ||
    prev.boss.moves.tripleCharge.hitbox.width !== next.boss.moves.tripleCharge.hitbox.width ||
    prev.boss.moves.tripleCharge.hitbox.height !== next.boss.moves.tripleCharge.hitbox.height ||
    prev.boss.moves.markerEraser.radius !== next.boss.moves.markerEraser.radius ||
    prev.boss.moves.trapDrop.hitbox.width !== next.boss.moves.trapDrop.hitbox.width ||
    prev.boss.moves.trapDrop.hitbox.height !== next.boss.moves.trapDrop.hitbox.height
  );
}

/**
 * 單次畫面推進：以整數微秒餵給播放控制器（委派給固定 60Hz 累加器），執行本畫面應有的固定模擬步。
 * 輸入鎖存消費規則（GDD 10.6 與 T-07 驗收條件）：
 * - 每跑一個 step 都從鎖存器消費一次輸入：第 1 步拿到 heldMask | latchedMask 並清掉 latchedMask；
 *   同畫面若補跑第 2 步則只拿到 heldMask，不會重複觸發已放開的點按。
 * - 若 stepsToRun === 0（暫停、慢動作尚未累積滿門檻、或高刷新螢幕未滿 16.67ms），
 *   絕不可消費鎖存器，latchedMask 必須保留到下一次真正執行 step 時才消費。
 */
export function advanceOneFrame(
  state: SimState,
  frameControl: FrameControlState,
  deltaUs: number,
  config: TunablesConfig,
  world: WorldData,
  latch: KeyboardLatchState,
): {
  readonly state: SimState;
  readonly frameControl: FrameControlState;
  readonly latch: KeyboardLatchState;
  readonly transitions: readonly StateTransitionLogEntry[];
  readonly stepsExecuted: number;
} {
  const advance = advanceFrameControlMicroseconds(frameControl, deltaUs);

  let current = state;
  let currentLatch = latch;
  const transitions: StateTransitionLogEntry[] = [];

  for (let i = 0; i < advance.stepsToRun; i++) {
    const consumed = consumeStepInput(currentLatch);
    const result = step(current, consumed.mask, config, { world });
    current = result.state;
    currentLatch = consumed.latch;

    const stepTransitions = extractStateTransitions(result.events);
    for (let j = 0; j < stepTransitions.length; j++) {
      transitions.push(stepTransitions[j]);
    }
  }

  return {
    state: current,
    frameControl: advance.control,
    latch: clearLatchFrameFlag(currentLatch),
    transitions,
    stepsExecuted: advance.stepsToRun,
  };
}

/**
 * 入口主函式：讀參數 → 建世界、初始狀態、播放控制器與除錯疊層 → 綁定鍵盤事件 → 啟動 requestAnimationFrame 迴圈。
 */
export function startGame(options?: StartGameOptions): WhiteboxRuntimeHandle {
  const initialConfig = parseTunablesJson(tunablesRaw);
  let tunerState: TunerState = createTunerState(initialConfig);
  const world = createRoomFromConfig(tunerState.currentConfig);
  const canvas = getGameCanvas();
  let renderer = createRenderer(canvas, tunerState.currentConfig);
  let state = createSimulation(tunerState.currentConfig, world);
  let frameControl: FrameControlState = createFrameControlState(
    tunerState.currentConfig.meta.fps,
    MAX_STEPS_PER_FRAME,
  );
  let latch: KeyboardLatchState = createKeyboardLatch();
  let recentTransitions: StateTransitionLogEntry[] = [];
  let onTunableChangeCallback: ((event: ReplayTunableEvent) => void) | null =
    options?.onTunableChange ?? null;

  const appendRecentTransitions = (incoming: readonly StateTransitionLogEntry[]): void => {
    if (incoming.length === 0) {
      return;
    }
    const merged = [...recentTransitions, ...incoming];
    recentTransitions =
      merged.length > MAX_STORED_TRANSITIONS
        ? merged.slice(merged.length - MAX_STORED_TRANSITIONS)
        : merged;
  };

  const overlay = createDebugOverlay(
    {
      onTogglePause: () => {
        frameControl = togglePauseFrameControl(frameControl);
      },
      onStepOnce: () => {
        frameControl = requestFrameStepOnce(frameControl, 1);
      },
      onSetSpeedDivisor: (divisor: SpeedDivisor) => {
        frameControl = setFrameSpeedDivisor(frameControl, divisor);
      },
      onCycleSpeed: () => {
        frameControl = cycleFrameSpeedDivisor(frameControl);
      },
      onApplyTunable: (path: string, value: number) => {
        const applied = applyTunableChange(tunerState, path, value, state.frame);
        tunerState = applied.state;
        if (applied.changed) {
          if (isRenderReloadRequiredPath(path)) {
            renderer = createRenderer(canvas, tunerState.currentConfig);
          }
          if (onTunableChangeCallback !== null) {
            onTunableChangeCallback(applied.event);
          }
        }
      },
      onResetTunables: () => {
        const prevConfig = tunerState.currentConfig;
        const resetResult = resetTunerToDefault(tunerState, state.frame);
        tunerState = resetResult.state;
        if (resetResult.changed) {
          if (didRenderConfigChange(prevConfig, tunerState.currentConfig)) {
            renderer = createRenderer(canvas, tunerState.currentConfig);
          }
          if (onTunableChangeCallback !== null) {
            onTunableChangeCallback(resetResult.event);
          }
        }
      },
    },
    tunerState,
  );

  // 鍵盤事件：
  // 1. 可編輯表單元素聚焦時絕不攔截任何按鍵（避免編輯調參數字誤觸遊戲或除錯快捷鍵）。
  // 2. 先交給除錯快捷鍵（F1/`、F2、F3、F4），未攔截再交給遊戲鍵盤鎖存器（兩者按鍵零重疊）。
  document.addEventListener('keydown', (event) => {
    if (isEditableEventTarget(event.target)) {
      return;
    }
    if (overlay.handleKeyDown(event)) {
      return;
    }
    latch = handleKeyDown(latch, event);
  });

  // keyup 一律釋放對應按住位元，避免切換焦點至調參輸入框時殘留卡鍵。
  document.addEventListener('keyup', (event) => {
    latch = handleKeyUp(latch, event);
  });

  // 視窗失焦時清空鍵盤鎖存器，防止切視窗卡鍵。
  window.addEventListener('blur', () => {
    latch = createKeyboardLatch();
  });

  // requestAnimationFrame 迴圈：時間差取整為整數微秒 → 播放控制器（固定 60Hz 累加器）→ 固定步 → 渲染 → 除錯疊層。
  let lastTimestampUs: number | null = null;

  const tick = (timestamp: number): void => {
    const safeTimestampUs = assertSafeInteger(Math.round(timestamp * 1000), 'timestampUs');
    if (lastTimestampUs !== null) {
      const rawDeltaUs = assertSafeInteger(safeTimestampUs - lastTimestampUs, 'deltaUs');
      const deltaUs = rawDeltaUs < 0 ? 0 : rawDeltaUs;
      const advanced = advanceOneFrame(
        state,
        frameControl,
        deltaUs,
        tunerState.currentConfig,
        world,
        latch,
      );
      state = advanced.state;
      frameControl = advanced.frameControl;
      latch = advanced.latch;
      appendRecentTransitions(advanced.transitions);
    }
    lastTimestampUs = safeTimestampUs;

    // 渲染：只讀 state 與 world，不回寫（GDD 第 9.1 節）。
    renderer.draw(state, world);

    // 除錯疊層：只讀狀態快照，收合時僅更新右上角輕量徽章（GDD 第 9.4 節）。
    overlay.update(state, frameControl, tunerState, recentTransitions);

    requestAnimationFrame(tick);
  };

  requestAnimationFrame(tick);

  return {
    overlay,
    setOnTunableChange(callback: ((event: ReplayTunableEvent) => void) | null): void {
      onTunableChangeCallback = callback;
    },
  };
}

// 瀏覽器模組載入即啟動（非瀏覽器測試環境導入本檔純函式時不自動觸發 DOM 初始化）。
if (typeof document !== 'undefined') {
  startGame();
}
