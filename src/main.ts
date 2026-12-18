// src/main.ts｜T-07 白盒入口：參數檔載入、模擬狀態與世界建立、固定 60Hz 迴圈、Canvas 2D 渲染與鍵盤輸入鎖存。
// 模擬層（src/sim/）為純函式；渲染層（src/render/）只讀狀態、不回寫；本檔只做組裝與 DOM 橋接。
// 真實時間差直接以整數微秒餵給累加器（requestAnimationFrame 時間戳取整為整數微秒），避免亞毫秒截斷流失。

import tunablesRaw from '../config/tunables.json?raw';
import { createSceneRenderer, type SceneRenderer } from './render/scene';
import {
  clearLatchFrameFlag,
  consumeStepInput,
  createKeyboardLatch,
  handleKeyDown,
  handleKeyUp,
  type KeyboardLatchState,
} from './render/input-keyboard';
import { parseTunablesJson, type TunablesConfig } from './sim/config';
import { assertSafeInteger, pxToFixed } from './sim/fixed';
import {
  advanceLoopMicroseconds,
  createLoopState,
  type LoopState,
} from './sim/loop';
import { createInitialSimState, type SimState } from './sim/state';
import { step } from './sim/step';
import { createRoomFromConfig, type WorldData } from './sim/world';

/** 預設可重現種子（供重播紀錄使用；本卡不實作錄製）。 */
const DEFAULT_SEED = 12345;

/** 每畫面最多補步上限（與 loop.ts 的 DEFAULT_MAX_STEPS_PER_FRAME 一致）。 */
const MAX_STEPS_PER_FRAME = 5;

/** 出生點（像素整數；站立於地面頂面上方）。 */
const SPAWN_X_PX = 100;
const SPAWN_Y_PX = 500;

/** 畫布尺寸（像素整數；對應房間 1200×600 px）。 */
const CANVAS_WIDTH = 1200;
const CANVAS_HEIGHT = 600;

/** 取得 Canvas 2D 渲染器；找不到元素時拋出明確錯誤。 */
function createRenderer(): SceneRenderer {
  const canvas = document.querySelector<HTMLCanvasElement>('canvas#game-canvas');
  if (canvas === null) {
    throw new Error('找不到 <canvas id="game-canvas"> 元素');
  }
  return createSceneRenderer(canvas, CANVAS_WIDTH, CANVAS_HEIGHT);
}

/** 建立初始模擬狀態（出生點座標由像素換算為定點整數）。 */
function createSimulation(config: TunablesConfig, world: WorldData): SimState {
  const spawn = { x: pxToFixed(SPAWN_X_PX), y: pxToFixed(SPAWN_Y_PX) };
  return createInitialSimState(config, DEFAULT_SEED, spawn, world);
}

/**
 * 單次畫面推進：以整數微秒餵累加器，執行本畫面應有的固定模擬步。
 * 輸入鎖存消費規則（GDD 10.6 與 T-07 驗收條件）：
 * - 每跑一個 step 都從鎖存器消費一次輸入：第 1 步拿到 heldMask | latchedMask 並清掉 latchedMask；
 *   同畫面若補跑第 2 步則只拿到 heldMask，不會重複觸發已放開的點按。
 * - 若 stepsToRun === 0（尚未累積滿一幀 16.67ms），絕不可消費鎖存器，
 *   latchedMask 必須保留到下一次真正執行 step 時才消費。
 * 回傳新狀態、新迴圈狀態與清除幀旗標後的鎖存器。
 */
function advanceOneFrame(
  state: SimState,
  loop: LoopState,
  deltaUs: number,
  config: TunablesConfig,
  world: WorldData,
  latch: KeyboardLatchState,
): { state: SimState; loop: LoopState; latch: KeyboardLatchState } {
  const advance = advanceLoopMicroseconds(loop, deltaUs);

  let current = state;
  let currentLatch = latch;
  for (let i = 0; i < advance.stepsToRun; i++) {
    const consumed = consumeStepInput(currentLatch);
    current = step(current, consumed.mask, config, { world }).state;
    currentLatch = consumed.latch;
  }

  return {
    state: current,
    loop: advance.loop,
    latch: clearLatchFrameFlag(currentLatch),
  };
}

/**
 * 入口主函式：讀參數 → 建世界與初始狀態 → 綁定鍵盤事件 → 啟動 requestAnimationFrame 迴圈。
 */
export function startGame(): void {
  const config = parseTunablesJson(tunablesRaw);
  const world = createRoomFromConfig(config);
  const renderer = createRenderer();
  let state = createSimulation(config, world);
  let loop = createLoopState(config.meta.fps, MAX_STEPS_PER_FRAME);
  let latch: KeyboardLatchState = createKeyboardLatch();

  // 鍵盤事件：渲染層維護鎖存器；模擬層只讀整數遮罩（GDD 第 10.6 節）。
  document.addEventListener('keydown', (event) => {
    latch = handleKeyDown(latch, event);
  });
  document.addEventListener('keyup', (event) => {
    latch = handleKeyUp(latch, event);
  });

  // requestAnimationFrame 迴圈：時間差取整為整數微秒 → 累加器（不經毫秒截斷）→ 固定步 → 渲染。
  let lastTimestampUs: number | null = null;

  const tick = (timestamp: number): void => {
    const safeTimestampUs = assertSafeInteger(Math.round(timestamp * 1000), 'timestampUs');
    if (lastTimestampUs !== null) {
      const rawDeltaUs = assertSafeInteger(safeTimestampUs - lastTimestampUs, 'deltaUs');
      const deltaUs = rawDeltaUs < 0 ? 0 : rawDeltaUs;
      const advanced = advanceOneFrame(
        state,
        loop,
        deltaUs,
        config,
        world,
        latch,
      );
      state = advanced.state;
      loop = advanced.loop;
      latch = advanced.latch;
    }
    lastTimestampUs = safeTimestampUs;

    // 渲染：只讀 state 與 world，不回寫（GDD 第 9.1 節）。
    renderer.draw(state, world);

    requestAnimationFrame(tick);
  };

  requestAnimationFrame(tick);
}

// 模組載入即啟動（初始化失敗直接拋出供除錯）。
startGame();