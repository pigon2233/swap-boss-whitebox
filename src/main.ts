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
  resumeFrameControl,
  setFrameSpeedDivisor,
  togglePauseFrameControl,
  type FrameControlState,
  type SpeedDivisor,
} from './debug/frame-control';
import {
  createDebugOverlay,
  isEditableEventTarget,
  mountRecorderPanel,
  mountTelemetryPanel,
  type DebugOverlayHandle,
} from './debug/overlay';
import {
  importReplayJson,
  InputRecorder,
  ReplayPlaybackController,
  resolveReplayInitialConfig,
  type ReplayPlaybackStatus,
  type ReplayPlaybackStepResult,
} from './debug/recorder';
import {
  createTelemetryCollector,
  type TelemetryCollector,
} from './debug/telemetry';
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
import { hashConfig } from './sim/hash';
import type { InputMask } from './sim/input';
import { extractStateTransitions, type StateTransitionLogEntry } from './sim/log';
import { clonePlainData, type ReplayRecord, type ReplayTunableEvent } from './sim/replay';
import { createInitialSimState, type SimState, type SpawnPoint } from './sim/state';
import { step, type StepResult } from './sim/step';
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

/** 執行期除錯掛載控制柄（整合 T-13 疊層、T-14 錄播與 T-15 遙測）。 */
export interface WhiteboxRuntimeHandle {
  readonly overlay: DebugOverlayHandle;
  readonly recorder: InputRecorder;
  readonly replayController: ReplayPlaybackController;
  readonly telemetry: TelemetryCollector;
  setOnTunableChange(callback: ((event: ReplayTunableEvent) => void) | null): void;
}

/** advanceOneFrame 額外掛勾選項（供 T-14 錄製器與 T-15 遙測逐固定步接收輸出）。 */
export interface AdvanceOneFrameOptions {
  readonly onStepExecuted?: (
    inputMask: InputMask,
    stateAfterStep: SimState,
    stepResult: StepResult,
  ) => void;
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
function createSimulation(
  config: TunablesConfig,
  world: WorldData,
  seed: number = DEFAULT_SEED,
  spawn: SpawnPoint = { x: pxToFixed(SPAWN_X_PX), y: pxToFixed(SPAWN_Y_PX) },
): SimState {
  return createInitialSimState(config, seed, spawn, world);
}

/** 重播期間同步更新 TunerState 的目前設定與雜湊（不更動 defaultConfig）。 */
function syncTunerStateConfig(tuner: TunerState, nextConfig: TunablesConfig): TunerState {
  const cloned = clonePlainData(nextConfig);
  return {
    ...tuner,
    currentConfig: cloned,
    currentConfigHash: hashConfig(cloned),
  };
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
  options?: AdvanceOneFrameOptions,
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
  const onStepExecuted = options?.onStepExecuted;

  for (let i = 0; i < advance.stepsToRun; i++) {
    const consumed = consumeStepInput(currentLatch);
    const result = step(current, consumed.mask, config, { world });
    current = result.state;
    currentLatch = consumed.latch;

    if (onStepExecuted !== undefined) {
      onStepExecuted(consumed.mask, current, result);
    }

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
 * 單次畫面重播推進：沿用同一個固定 60Hz 播放控制器（完整支援 F2 暫停、F3 單步與 F4 慢動作），
 * 逐幀由 ReplayPlaybackController 驅動 step、套用調參事件並比對狀態雜湊。
 */
export function advanceReplayOneFrame(
  controller: ReplayPlaybackController,
  frameControl: FrameControlState,
  deltaUs: number,
): {
  readonly frameControl: FrameControlState;
  readonly stepsExecuted: number;
  readonly lastStep: ReplayPlaybackStepResult | null;
  readonly transitions: readonly StateTransitionLogEntry[];
  readonly configChanged: boolean;
  readonly latestConfig: TunablesConfig | null;
} {
  const advance = advanceFrameControlMicroseconds(frameControl, deltaUs);
  const transitions: StateTransitionLogEntry[] = [];
  let stepsExecuted = 0;
  let lastStep: ReplayPlaybackStepResult | null = null;
  let configChanged = false;
  let latestConfig: TunablesConfig | null = null;

  for (let i = 0; i < advance.stepsToRun; i++) {
    const stepRes = controller.stepNext();
    if (stepRes === null) {
      break;
    }
    stepsExecuted += 1;
    lastStep = stepRes;
    if (stepRes.configChanged) {
      configChanged = true;
      latestConfig = stepRes.activeConfig;
    }
    for (let j = 0; j < stepRes.transitions.length; j++) {
      transitions.push(stepRes.transitions[j]);
    }
    if (stepRes.completed) {
      break;
    }
  }

  return {
    frameControl: advance.control,
    stepsExecuted,
    lastStep,
    transitions,
    configChanged,
    latestConfig,
  };
}

/**
 * 入口主函式：讀參數 → 建世界、初始狀態、播放控制器與除錯疊層 → 綁定鍵盤事件 → 啟動 requestAnimationFrame 迴圈。
 */
export function startGame(options?: StartGameOptions): WhiteboxRuntimeHandle {
  const initialConfig = parseTunablesJson(tunablesRaw);
  const defaultSpawn: SpawnPoint = { x: pxToFixed(SPAWN_X_PX), y: pxToFixed(SPAWN_Y_PX) };
  let tunerState: TunerState = createTunerState(initialConfig);
  const world = createRoomFromConfig(tunerState.currentConfig);
  const canvas = getGameCanvas();
  let renderer = createRenderer(canvas, tunerState.currentConfig);
  let state = createSimulation(tunerState.currentConfig, world, DEFAULT_SEED, defaultSpawn);
  let frameControl: FrameControlState = createFrameControlState(
    tunerState.currentConfig.meta.fps,
    MAX_STEPS_PER_FRAME,
  );
  let latch: KeyboardLatchState = createKeyboardLatch();
  let recentTransitions: StateTransitionLogEntry[] = [];
  let onTunableChangeCallback: ((event: ReplayTunableEvent) => void) | null =
    options?.onTunableChange ?? null;

  const recorder = new InputRecorder();
  const replayController = new ReplayPlaybackController();
  const telemetry = createTelemetryCollector(tunerState.currentConfig, {
    seed: DEFAULT_SEED,
  });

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

  const recordTunableIfRecording = (event: ReplayTunableEvent): void => {
    if (recorder.getStatus().recording) {
      recorder.recordTunableChange(event.frame, event.config);
    }
  };

  const startReplayFromRecord = (record: ReplayRecord): ReplayPlaybackStatus => {
    if (recorder.getStatus().recording) {
      throw new Error('錄製進行中無法啟動重播，請先點擊「停止錄製」');
    }
    const resolved = resolveReplayInitialConfig(
      record,
      tunerState.defaultConfig,
      tunerState.currentConfig,
    );
    const status = replayController.start({
      record,
      initialConfig: resolved.config,
      world,
    });
    const initialReplayState = replayController.getState();
    const initialReplayConfig = replayController.getActiveConfig();
    if (initialReplayState !== null && initialReplayConfig !== null) {
      state = initialReplayState;
      tunerState = syncTunerStateConfig(tunerState, initialReplayConfig);
      renderer = createRenderer(canvas, tunerState.currentConfig);
      recentTransitions = [];
      latch = createKeyboardLatch();
      if (frameControl.paused) {
        frameControl = resumeFrameControl(frameControl);
      }
    }
    return status;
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
        if (replayController.isPlaying()) {
          throw new Error('重播期間已鎖定即時調參，請先停止重播');
        }
        const applied = applyTunableChange(tunerState, path, value, state.frame);
        tunerState = applied.state;
        if (applied.changed) {
          if (isRenderReloadRequiredPath(path)) {
            renderer = createRenderer(canvas, tunerState.currentConfig);
          }
          recordTunableIfRecording(applied.event);
          if (onTunableChangeCallback !== null) {
            onTunableChangeCallback(applied.event);
          }
        }
      },
      onResetTunables: () => {
        if (replayController.isPlaying()) {
          throw new Error('重播期間已鎖定即時調參，請先停止重播');
        }
        const prevConfig = tunerState.currentConfig;
        const resetResult = resetTunerToDefault(tunerState, state.frame);
        tunerState = resetResult.state;
        if (resetResult.changed) {
          if (didRenderConfigChange(prevConfig, tunerState.currentConfig)) {
            renderer = createRenderer(canvas, tunerState.currentConfig);
          }
          recordTunableIfRecording(resetResult.event);
          if (onTunableChangeCallback !== null) {
            onTunableChangeCallback(resetResult.event);
          }
        }
      },
    },
    tunerState,
  );

  // T-14：在除錯疊層預留的 recorderSlot 掛載錄製與重播操作面板
  const recorderPanel = mountRecorderPanel(
    overlay.recorderSlot,
    {
      onStartRecording: (seed: number) => {
        if (replayController.isPlaying()) {
          throw new Error('重播期間無法開始錄製，請先停止重播');
        }
        const safeSeed = assertSafeInteger(seed, 'recordingSeed');
        if (replayController.getStatus().loaded) {
          replayController.reset();
        }
        // 以專案預設設定、明確種子與出生點建立乾淨的 frame 0 起點，確保重播起點 100% 一致；
        // 若開錄前已改過即時調參，則立即於 frame 0 寫入一筆調參事件，跨頁面重整亦可精準重播。
        const baseConfig = tunerState.defaultConfig;
        const freshState = createSimulation(baseConfig, world, safeSeed, defaultSpawn);
        state = freshState;
        recentTransitions = [];
        latch = createKeyboardLatch();
        renderer = createRenderer(canvas, tunerState.currentConfig);

        recorder.start({
          seed: safeSeed,
          config: baseConfig,
          spawn: defaultSpawn,
          initialState: freshState,
        });
        if (tunerState.currentConfigHash !== tunerState.defaultConfigHash) {
          recorder.recordTunableChange(0, tunerState.currentConfig);
        }
      },
      onStopRecording: () => {
        if (!recorder.getStatus().recording) {
          return null;
        }
        return recorder.stop();
      },
      onStartReplayJson: (rawJson: string) => {
        const parsedRecord = importReplayJson(rawJson);
        return startReplayFromRecord(parsedRecord);
      },
      onReplayLastRecord: () => {
        const last = recorder.getLastRecord();
        if (last === null) {
          throw new Error('尚未有可重播的錄製紀錄');
        }
        return startReplayFromRecord(last);
      },
      onStopReplay: () => {
        replayController.stop();
        latch = createKeyboardLatch();
      },
      getLastRecord: () => recorder.getLastRecord(),
    },
    DEFAULT_SEED,
  );

  // T-15：在除錯疊層預留的 telemetrySlot 掛載 H1–H3 遙測與匯出面板
  const telemetryPanel = mountTelemetryPanel(overlay.telemetrySlot, {
    onSetEnabled: (enabled) => {
      telemetry.setEnabled(enabled);
    },
    onClearHistory: () => {
      telemetry.clearHistory();
    },
    getSnapshot: () => telemetry.getSnapshot(),
  });

  // 鍵盤事件：
  // 1. 可編輯表單元素聚焦時絕不攔截任何按鍵（避免編輯調參數字或貼上重播 JSON 誤觸遊戲／除錯鍵）。
  // 2. 先交給除錯快捷鍵（F1/`、F2、F3、F4），未攔截再檢查是否處於重播鎖定。
  // 3. 重播期間鎖住所有遊戲鍵盤輸入避免干擾重播；非重播時交給遊戲鍵盤鎖存器。
  document.addEventListener('keydown', (event) => {
    if (isEditableEventTarget(event.target)) {
      return;
    }
    if (overlay.handleKeyDown(event)) {
      return;
    }
    if (replayController.isPlaying()) {
      return;
    }
    latch = handleKeyDown(latch, event);
  });

  // keyup 一律釋放對應按住位元，避免切換焦點至輸入框時殘留卡鍵；重播中維持清空。
  document.addEventListener('keyup', (event) => {
    if (replayController.isPlaying()) {
      latch = createKeyboardLatch();
      return;
    }
    latch = handleKeyUp(latch, event);
  });

  // 視窗失焦時清空鍵盤鎖存器，防止切視窗卡鍵。
  window.addEventListener('blur', () => {
    latch = createKeyboardLatch();
  });

  // requestAnimationFrame 迴圈：時間差取整為整數微秒 → 播放控制器（固定 60Hz 累加器）→ 固定步／重播步 → 渲染 → 除錯疊層。
  let lastTimestampUs: number | null = null;

  const tick = (timestamp: number): void => {
    const safeTimestampUs = assertSafeInteger(Math.round(timestamp * 1000), 'timestampUs');
    if (lastTimestampUs !== null) {
      const rawDeltaUs = assertSafeInteger(safeTimestampUs - lastTimestampUs, 'deltaUs');
      const deltaUs = rawDeltaUs < 0 ? 0 : rawDeltaUs;

      if (replayController.isPlaying()) {
        const replayAdv = advanceReplayOneFrame(replayController, frameControl, deltaUs);
        frameControl = replayAdv.frameControl;
        if (replayAdv.lastStep !== null) {
          state = replayAdv.lastStep.state;
          appendRecentTransitions(replayAdv.transitions);
          if (replayAdv.configChanged && replayAdv.latestConfig !== null) {
            const prevCfg = tunerState.currentConfig;
            tunerState = syncTunerStateConfig(tunerState, replayAdv.latestConfig);
            if (didRenderConfigChange(prevCfg, replayAdv.latestConfig)) {
              renderer = createRenderer(canvas, replayAdv.latestConfig);
            }
          }
          if (replayAdv.lastStep.completed) {
            latch = createKeyboardLatch();
          }
        }
      } else {
        const advanced = advanceOneFrame(
          state,
          frameControl,
          deltaUs,
          tunerState.currentConfig,
          world,
          latch,
          {
            onStepExecuted: (mask, nextState, stepResult) => {
              if (recorder.getStatus().recording) {
                recorder.recordFrame(mask, nextState);
              }
              if (telemetry.isEnabled()) {
                telemetry.consumeStep(stepResult, tunerState.currentConfig);
              }
            },
          },
        );
        state = advanced.state;
        frameControl = advanced.frameControl;
        latch = advanced.latch;
        appendRecentTransitions(advanced.transitions);
      }
    }
    lastTimestampUs = safeTimestampUs;

    // 渲染：只讀 state 與 world，不回寫（GDD 第 9.1 節）。
    renderer.draw(state, world);

    // 除錯疊層與錄播面板：只讀狀態快照，收合時僅更新右上角輕量徽章（GDD 第 9.4 節）。
    const recorderStatus = recorder.getStatus();
    const replayStatus = replayController.getStatus();
    const extraBadgeText = recorderStatus.recording
      ? `● REC ${recorderStatus.frameCount}F`
      : replayStatus.active
        ? `▶ REPLAY ${replayStatus.currentFrame}/${replayStatus.totalFrames}F [${replayStatus.hashStatus}]`
        : null;

    overlay.update(state, frameControl, tunerState, recentTransitions, extraBadgeText);
    if (overlay.isOpen()) {
      recorderPanel.update(recorderStatus, replayStatus, recorder.getLastRecord());
      telemetryPanel.update(telemetry.getSnapshot());
    }

    requestAnimationFrame(tick);
  };

  requestAnimationFrame(tick);

  return {
    overlay,
    recorder,
    replayController,
    telemetry,
    setOnTunableChange(callback: ((event: ReplayTunableEvent) => void) | null): void {
      onTunableChangeCallback = callback;
    },
  };
}

// 瀏覽器模組載入即啟動（非瀏覽器測試環境導入本檔純函式時不自動觸發 DOM 初始化）。
if (typeof document !== 'undefined') {
  startGame();
}
