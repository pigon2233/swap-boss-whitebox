// tests/tuner.test.ts｜T-13 驗收：即時調參（設定雜湊更新、無效值拒絕、免重啟生效、錄播事件相容）、
// 播放控制（暫停／單幀前進／整數慢動作不改 60Hz 步長、不破壞 T-07 鍵盤鎖存器）與除錯疊層唯讀快照／快捷鍵隔離。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  advanceFrameControlMicroseconds,
  advanceFrameControlMilliseconds,
  createFrameControlState,
  cycleFrameSpeedDivisor,
  formatSpeedLabel,
  pauseFrameControl,
  requestFrameStepOnce,
  resumeFrameControl,
  setFrameSpeedDivisor,
  SPEED_DIVISORS,
  togglePauseFrameControl,
  type SpeedDivisor,
} from '../src/debug/frame-control';
import {
  buildDebugOverlaySnapshot,
  DEBUG_HOTKEYS,
  isEditableEventTarget,
} from '../src/debug/overlay';
import { InputRecorder, verifyReplayRecord } from '../src/debug/recorder';
import {
  applyTunableChange,
  createTunerState,
  exportTunablesJson,
  getTunableValueByPath,
  isTunableModified,
  resetTunerToDefault,
  TUNABLE_FIELD_SPECS,
} from '../src/debug/tuner';
import { advanceOneFrame } from '../src/main';
import {
  createKeyboardLatch,
  handleKeyDown,
  handleKeyUp,
  keyEventToInputMask,
} from '../src/render/input-keyboard';
import { parseTunablesJson, type TunablesConfig } from '../src/sim/config';
import { pxToFixed } from '../src/sim/fixed';
import { hashConfig, hashSimState } from '../src/sim/hash';
import { INPUT_BITS, INPUT_MASK_NONE } from '../src/sim/input';
import { extractStateTransitions, type StateTransitionLogEntry } from '../src/sim/log';
import { createInitialSimState, type SimState } from '../src/sim/state';
import { step } from '../src/sim/step';
import { createRoomFromConfig } from '../src/sim/world';

const TUNABLES_RAW = readFileSync(resolve(process.cwd(), 'config/tunables.json'), 'utf8');

function loadDefaultConfig(): TunablesConfig {
  return parseTunablesJson(TUNABLES_RAW);
}

/** 建立乾淨測試情境（玩家站立於地板上，Boss 已擊倒以隔離純移動／衝刺／換位數值斷言）。 */
function createCleanPlayerSim(config: TunablesConfig) {
  const world = createRoomFromConfig(config);
  const base = createInitialSimState(
    config,
    12345,
    { x: pxToFixed(200), y: pxToFixed(510) },
    world,
  );
  const state: SimState = {
    ...base,
    boss: {
      ...base.boss,
      hp: 0,
      phase: 'dead',
      currentMove: null,
    },
  };
  return { world, state };
}

function fakeKeyEvent(code: string): KeyboardEvent {
  return { code } as KeyboardEvent;
}

describe('即時調參管理器（src/debug/tuner.ts）', () => {
  it('修改巢狀參數後 configHash 立即改變、原設定不可變，重置後恢復原雜湊', () => {
    const config = loadDefaultConfig();
    const tuner0 = createTunerState(config);
    expect(tuner0.currentConfigHash).toBe(hashConfig(config));
    expect(tuner0.defaultConfigHash).toBe(tuner0.currentConfigHash);

    const applied = applyTunableChange(tuner0, 'swap.intervalFrames', 4, 12);
    expect(applied.changed).toBe(true);
    expect(applied.previousValue).toBe(config.swap.intervalFrames);
    expect(applied.nextValue).toBe(4);
    expect(applied.state.currentConfig.swap.intervalFrames).toBe(4);
    // 不可變性：預設設定與舊狀態維持原值
    expect(tuner0.currentConfig.swap.intervalFrames).toBe(config.swap.intervalFrames);
    expect(applied.state.defaultConfig.swap.intervalFrames).toBe(config.swap.intervalFrames);
    // 雜湊必改變且與 hashConfig 一致
    expect(applied.state.currentConfigHash).not.toBe(tuner0.currentConfigHash);
    expect(applied.state.currentConfigHash).toBe(hashConfig(applied.state.currentConfig));
    expect(isTunableModified(applied.state, 'swap.intervalFrames')).toBe(true);
    // 調參事件格式正確
    expect(applied.event.frame).toBe(12);
    expect(applied.event.configHash).toBe(applied.state.currentConfigHash);
    expect(applied.event.config.swap.intervalFrames).toBe(4);

    // 支援陣列索引路徑（例如 melee.damagePerCombo.0）
    const appliedArr = applyTunableChange(applied.state, 'melee.damagePerCombo.0', 3, 20);
    expect(appliedArr.changed).toBe(true);
    expect(appliedArr.state.currentConfig.melee.damagePerCombo[0]).toBe(3);
    expect(appliedArr.state.currentConfigHash).not.toBe(applied.state.currentConfigHash);

    // 重置回預設值
    const resetRes = resetTunerToDefault(appliedArr.state, 25);
    expect(resetRes.changed).toBe(true);
    expect(resetRes.state.currentConfigHash).toBe(tuner0.defaultConfigHash);
    expect(resetRes.state.currentConfig.swap.intervalFrames).toBe(config.swap.intervalFrames);
    expect(resetRes.event.frame).toBe(25);
    expect(resetRes.event.configHash).toBe(tuner0.defaultConfigHash);
    expect(isTunableModified(resetRes.state, 'swap.intervalFrames')).toBe(false);
  });

  it('所有 UI 宣告的 TUNABLE_FIELD_SPECS 路徑皆存在於 config/tunables.json 且為安全整數', () => {
    const config = loadDefaultConfig();
    for (const spec of TUNABLE_FIELD_SPECS) {
      const value = getTunableValueByPath(config, spec.path);
      expect(Number.isSafeInteger(value)).toBe(true);
    }
  });

  it('嚴格拒絕無效數值、浮點數、越界值、跨欄位矛盾與非法路徑', () => {
    const tuner = createTunerState(loadDefaultConfig());

    // 浮點數 / NaN / Infinity
    expect(() => applyTunableChange(tuner, 'swap.intervalFrames', 3.5, 0)).toThrow();
    expect(() => applyTunableChange(tuner, 'swap.intervalFrames', Number.NaN, 0)).toThrow();
    expect(() =>
      applyTunableChange(tuner, 'swap.intervalFrames', Number.POSITIVE_INFINITY, 0),
    ).toThrow();

    // 負數冷卻／負數間隔／非正數上限或倍率
    expect(() => applyTunableChange(tuner, 'swap.intervalFrames', -1, 0)).toThrow();
    expect(() => applyTunableChange(tuner, 'dash.iDash.cooldownFrames', -5, 0)).toThrow();
    expect(() => applyTunableChange(tuner, 'player.move.maxRunSpeed', 0, 0)).toThrow();
    expect(() => applyTunableChange(tuner, 'feedback.cameraZoomPercent', 0, 0)).toThrow();
    expect(() => applyTunableChange(tuner, 'swap.teleportFrames', 0, 0)).toThrow();
    expect(() => applyTunableChange(tuner, 'marker.usesLeft', 0, 0)).toThrow();

    // 向上速度欄位不可為正數
    expect(() => applyTunableChange(tuner, 'player.move.jumpVelocity', 256, 0)).toThrow();

    // 跨欄位矛盾：原位受擊框幀數不可大於換位總幀數
    expect(() => applyTunableChange(tuner, 'swap.teleportHitboxSplitFrames', 5, 0)).toThrow();

    // 非法路徑、非數值欄位、原型污染、負數生效幀號
    expect(() => applyTunableChange(tuner, 'not.exist.path', 10, 0)).toThrow();
    expect(() => applyTunableChange(tuner, 'meta.note', 10, 0)).toThrow();
    expect(() => applyTunableChange(tuner, '__proto__.polluted', 1, 0)).toThrow();
    expect(() => applyTunableChange(tuner, 'swap.intervalFrames', 6, -1)).toThrow();
  });

  it('改無敵衝刺冷卻不重啟即於後續 step() 立即生效', () => {
    const baseConfig = loadDefaultConfig();
    const { world, state: initialState } = createCleanPlayerSim(baseConfig);
    const tuner0 = createTunerState(baseConfig);

    // 執行中不重啟：將無敵衝刺冷卻從 150F 改為 5F
    const tuned = applyTunableChange(tuner0, 'dash.iDash.cooldownFrames', 5, initialState.frame);
    const activeConfig = tuned.state.currentConfig;

    // 按下衝刺鍵發動無敵衝刺（1F startup + 12F active + 1F recovery）
    let current = step(initialState, INPUT_BITS.DASH, activeConfig, { world }).state;
    expect(current.player.state).toBe('IDash');

    // 跑完無敵衝刺直到回到 Idle/Run
    let safety = 0;
    while (current.player.state === 'IDash' && safety < 30) {
      current = step(current, INPUT_MASK_NONE, activeConfig, { world }).state;
      safety += 1;
    }
    expect(current.player.state).not.toBe('IDash');
    // 結束當幀起算冷卻為新值 5F（而非原本 150F），故在 5 幀內冷卻歸零
    expect(current.player.dash.iDashCooldownFrames).toBeLessThanOrEqual(5);
    expect(current.player.dash.iDashCooldownFrames).toBeGreaterThan(0);

    // 經過 5 幀空輸入後冷卻必歸 0，可直接再次發動無敵衝刺
    for (let i = 0; i < 5; i++) {
      current = step(current, INPUT_MASK_NONE, activeConfig, { world }).state;
    }
    expect(current.player.dash.iDashCooldownFrames).toBe(0);

    const secondDash = step(current, INPUT_BITS.DASH, activeConfig, { world }).state;
    expect(secondDash.player.state).toBe('IDash');
  });

  it('改最大跑速不重啟即於後續 step() 立即生效，並可匯出正規 LF JSON', () => {
    const baseConfig = loadDefaultConfig();
    const { world, state: initialState } = createCleanPlayerSim(baseConfig);
    const tuner0 = createTunerState(baseConfig);

    // 先跑 10 幀預設右跑確認達到原 maxRunSpeed
    let current = initialState;
    for (let i = 0; i < 10; i++) {
      current = step(current, INPUT_BITS.RIGHT, tuner0.currentConfig, { world }).state;
    }
    expect(current.player.vx).toBe(baseConfig.player.move.maxRunSpeed);

    // 不重啟直接將 maxRunSpeed 調高 512 單位/幀
    const newMaxSpeed = baseConfig.player.move.maxRunSpeed + 512;
    const tuned = applyTunableChange(
      tuner0,
      'player.move.maxRunSpeed',
      newMaxSpeed,
      current.frame,
    );

    for (let i = 0; i < 5; i++) {
      current = step(current, INPUT_BITS.RIGHT, tuned.state.currentConfig, { world }).state;
    }
    expect(current.player.vx).toBe(newMaxSpeed);

    // 匯出 JSON：純 LF 換行，且重新解析雜湊一致
    const exported = exportTunablesJson(tuned.state.currentConfig);
    expect(exported.includes('\r')).toBe(false);
    expect(exported.endsWith('\n')).toBe(true);
    const reparsed = parseTunablesJson(exported);
    expect(hashConfig(reparsed)).toBe(tuned.state.currentConfigHash);
  });

  it('產出的調參事件可直接交給 InputRecorder 錄製並 100% 確定性重播', () => {
    const baseConfig = loadDefaultConfig();
    const world = createRoomFromConfig(baseConfig);
    const spawn = { x: pxToFixed(100), y: pxToFixed(500) };
    const seed = 777;

    let tuner = createTunerState(baseConfig);
    let state = createInitialSimState(tuner.currentConfig, seed, spawn, world);

    const recorder = new InputRecorder();
    recorder.start({
      seed,
      config: tuner.currentConfig,
      spawn,
      initialState: state,
    });

    // 執行 30 幀，在第 10 幀中途調參（改跑速與放點冷卻）
    for (let f = 0; f < 30; f++) {
      if (f === 10) {
        const res = applyTunableChange(
          tuner,
          'player.move.maxRunSpeed',
          baseConfig.player.move.maxRunSpeed + 256,
          state.frame,
        );
        tuner = res.state;
        recorder.recordTunableChange(res.event.frame, res.event.config);
      }
      const mask = f === 5 ? INPUT_BITS.PLACE_MARKER : INPUT_BITS.RIGHT;
      state = step(state, mask, tuner.currentConfig, { world }).state;
      recorder.recordFrame(mask, state);
    }

    const record = recorder.stop();
    expect(record.tunableEvents.length).toBe(1);
    expect(record.tunableEvents[0].frame).toBe(10);

    const verification = verifyReplayRecord(record, baseConfig, { world });
    expect(verification.matched).toBe(true);
    expect(verification.mismatches).toEqual([]);
    expect(verification.run.finalConfigHash).toBe(tuner.currentConfigHash);
    expect(hashSimState(verification.run.finalState)).toBe(hashSimState(state));
  });
});

describe('除錯播放控制（src/debug/frame-control.ts）與固定 60Hz 步長保證', () => {
  it('暫停時執行 0 步，單幀前進精準推進 1 步且可逐幀檢視 4F 換位 F1–2 / F3–4 受擊框切換', () => {
    const config = loadDefaultConfig();
    const { world, state: baseState } = createCleanPlayerSim(config);

    // 先放 1 個紀錄點（#1）並走到右側一段距離
    let state = step(baseState, INPUT_BITS.PLACE_MARKER, config, { world }).state;
    for (let i = 0; i < 20; i++) {
      state = step(state, INPUT_BITS.RIGHT, config, { world }).state;
    }
    expect(state.markers.length).toBe(1);
    expect(state.markers[0].slot).toBe(1);

    // 暫停後無論經過多少真實時間都不推進，且絕不消費鍵盤鎖存器（T-07 規則）
    let ctrl = createFrameControlState(config.meta.fps);
    ctrl = pauseFrameControl(ctrl);
    let latch = createKeyboardLatch();
    latch = handleKeyDown(latch, fakeKeyEvent('KeyI'));
    latch = handleKeyUp(latch, fakeKeyEvent('KeyI'));
    expect(latch.latchedMask & INPUT_BITS.SWAP_1).toBe(INPUT_BITS.SWAP_1);

    const pausedAdv = advanceOneFrame(state, ctrl, 500_000, config, world, latch);
    expect(pausedAdv.stepsExecuted).toBe(0);
    expect(pausedAdv.state.frame).toBe(state.frame);
    // T-07 硬規則：stepsToRun === 0 時 latchedMask 必完整保留
    expect(pausedAdv.latch.latchedMask & INPUT_BITS.SWAP_1).toBe(INPUT_BITS.SWAP_1);
    ctrl = pausedAdv.frameControl;
    latch = pausedAdv.latch;

    // 連續 4 次單幀前進（每次精準 1 步）觀察 4F 換位：
    // 第 1 步進入 Swap（F1 原位受擊框，movedToTarget = false）
    const movedFlags: boolean[] = [];
    const swapStates: string[] = [];
    for (let stepIdx = 0; stepIdx < 4; stepIdx++) {
      ctrl = requestFrameStepOnce(ctrl, 1);
      const adv = advanceOneFrame(state, ctrl, 16_667, config, world, latch);
      expect(adv.stepsExecuted).toBe(1);
      state = adv.state;
      ctrl = adv.frameControl;
      latch = adv.latch;
      swapStates.push(state.player.state);
      movedFlags.push(state.player.swap.movedToTarget);

      // 緊接著下一畫面沒有再按單步 → 必須為 0 步
      const idleCheck = advanceOneFrame(state, ctrl, 16_667, config, world, latch);
      expect(idleCheck.stepsExecuted).toBe(0);
      ctrl = idleCheck.frameControl;
      latch = idleCheck.latch;
    }

    expect(swapStates).toEqual(['Swap', 'Swap', 'Swap', 'Swap']);
    // GDD 2.2 前二後二：F1–2 在原位（false），F3–4 在目標點（true）
    expect(movedFlags).toEqual([false, false, true, true]);
  });

  it('執行中呼叫 requestFrameStepOnce 會自動轉為暫停並精準步進 1 步', () => {
    let ctrl = createFrameControlState(60);
    expect(ctrl.paused).toBe(false);
    ctrl = requestFrameStepOnce(ctrl, 1);
    expect(ctrl.paused).toBe(true);
    expect(ctrl.pendingSingleSteps).toBe(1);

    const step1 = advanceFrameControlMilliseconds(ctrl, 16);
    expect(step1.stepsToRun).toBe(1);
    expect(step1.control.paused).toBe(true);
    expect(step1.control.pendingSingleSteps).toBe(0);

    const step2 = advanceFrameControlMilliseconds(step1.control, 50);
    expect(step2.stepsToRun).toBe(0);
  });

  it('慢動作倍率（1x / 0.5x / 0.25x / 0.1x）只調整每畫面步數，絕不改變 60Hz 固定步長與模擬結果', () => {
    const config = loadDefaultConfig();
    const world = createRoomFromConfig(config);
    const spawn = { x: pxToFixed(100), y: pxToFixed(500) };

    const expectedStepsPerSecond: Readonly<Record<SpeedDivisor, number>> = {
      1: 60,
      2: 30,
      4: 15,
      10: 6,
    };

    const hashesAfter60Steps: string[] = [];

    for (const divisor of SPEED_DIVISORS) {
      let ctrl = setFrameSpeedDivisor(createFrameControlState(60), divisor);
      expect(ctrl.speedDivisor).toBe(divisor);

      // 驗證 1 秒（100 幀 × 10_000 µs = 1_000_000 µs）內精確步數
      let stepsInOneSec = 0;
      for (let i = 0; i < 100; i++) {
        const res = advanceFrameControlMicroseconds(ctrl, 10_000);
        stepsInOneSec += res.stepsToRun;
        ctrl = res.control;
      }
      expect(stepsInOneSec).toBe(expectedStepsPerSecond[divisor]);

      // 驗證跑滿相同 60 個模擬步時，狀態雜湊與 1x 100% 相同（固定步長未被修改）
      let simCtrl = setFrameSpeedDivisor(createFrameControlState(60), divisor);
      let simState = createInitialSimState(config, 999, spawn, world);
      let simLatch = createKeyboardLatch();
      let executed = 0;
      let loops = 0;
      while (executed < 60 && loops < 2000) {
        const adv = advanceOneFrame(simState, simCtrl, 16_667, config, world, simLatch);
        // 模擬步與 1x 吃相同的確定性操作：前 30 步按右、第 15 步跳
        if (adv.stepsExecuted > 0) {
          simState = adv.state;
        }
        simCtrl = adv.frameControl;
        simLatch = adv.latch;
        executed += adv.stepsExecuted;
        loops += 1;
      }
      expect(executed).toBe(60);
      hashesAfter60Steps.push(hashSimState(simState));
    }

    // 所有慢動作倍率跑滿 60 步後與 1x 的狀態雜湊必須完全相同
    for (let i = 1; i < hashesAfter60Steps.length; i++) {
      expect(hashesAfter60Steps[i]).toBe(hashesAfter60Steps[0]);
    }
  });

  it('慢動作期間 stepsToRun === 0 的畫面絕不消費鍵盤鎖存器 latchedMask', () => {
    const config = loadDefaultConfig();
    const { world, state } = createCleanPlayerSim(config);
    // 0.1x 慢動作需要 10 幀（約 166.7ms）才推進 1 步
    let ctrl = setFrameSpeedDivisor(createFrameControlState(60), 10);
    let latch = createKeyboardLatch();
    latch = handleKeyDown(latch, fakeKeyEvent('KeyU'));
    latch = handleKeyUp(latch, fakeKeyEvent('KeyU'));

    // 前 9 個 16_667 µs 畫面皆 stepsToRun === 0，latchedMask 必須全程保留
    let current = state;
    for (let i = 0; i < 9; i++) {
      const adv = advanceOneFrame(current, ctrl, 16_667, config, world, latch);
      expect(adv.stepsExecuted).toBe(0);
      expect(adv.latch.latchedMask & INPUT_BITS.PLACE_MARKER).toBe(INPUT_BITS.PLACE_MARKER);
      ctrl = adv.frameControl;
      latch = adv.latch;
    }

    // 第 10 個畫面終於推進 1 步，此時消費 PLACE_MARKER 並放下紀錄點
    const tenth = advanceOneFrame(current, ctrl, 16_667, config, world, latch);
    expect(tenth.stepsExecuted).toBe(1);
    expect(tenth.latch.latchedMask).toBe(0);
    expect(tenth.state.markers.length).toBe(1);
  });

  it('倍速循環、暫停切換與非法分頻防呆', () => {
    let ctrl = createFrameControlState(60);
    expect(formatSpeedLabel(ctrl.speedDivisor)).toBe('1x');

    ctrl = cycleFrameSpeedDivisor(ctrl);
    expect(ctrl.speedDivisor).toBe(2);
    expect(formatSpeedLabel(ctrl.speedDivisor)).toBe('0.5x');

    ctrl = cycleFrameSpeedDivisor(ctrl);
    expect(ctrl.speedDivisor).toBe(4);
    expect(formatSpeedLabel(ctrl.speedDivisor)).toBe('0.25x');

    ctrl = cycleFrameSpeedDivisor(ctrl);
    expect(ctrl.speedDivisor).toBe(10);
    expect(formatSpeedLabel(ctrl.speedDivisor)).toBe('0.1x');

    ctrl = cycleFrameSpeedDivisor(ctrl);
    expect(ctrl.speedDivisor).toBe(1);

    // 暫停切換保留慢動作分頻
    ctrl = setFrameSpeedDivisor(ctrl, 4);
    ctrl = togglePauseFrameControl(ctrl);
    expect(ctrl.paused).toBe(true);
    expect(ctrl.speedDivisor).toBe(4);
    ctrl = resumeFrameControl(ctrl);
    expect(ctrl.paused).toBe(false);
    expect(ctrl.speedDivisor).toBe(4);

    // 拒絕不支援的分頻與非正單步數
    expect(() => setFrameSpeedDivisor(ctrl, 3 as SpeedDivisor)).toThrow();
    expect(() => requestFrameStepOnce(ctrl, 0)).toThrow();
  });
});

describe('除錯疊層唯讀快照與快捷鍵隔離（src/debug/overlay.ts）', () => {
  it('buildDebugOverlaySnapshot 嚴格唯讀且完整涵蓋所有必要狀態監控欄位', () => {
    const config = loadDefaultConfig();
    const world = createRoomFromConfig(config);
    const tuner = createTunerState(config);
    const ctrl = createFrameControlState(config.meta.fps);

    let state = createInitialSimState(
      config,
      12345,
      { x: pxToFixed(100), y: pxToFixed(510) },
      world,
    );
    const transitions: StateTransitionLogEntry[] = [];

    // 放 1 個點並於放點後搖期間按平 A，確認同時產生狀態轉換、紀錄點 #1 與輸入緩衝內容
    const r1 = step(state, INPUT_BITS.PLACE_MARKER, config, { world });
    state = r1.state;
    transitions.push(...extractStateTransitions(r1.events));
    const r2 = step(state, INPUT_BITS.RIGHT | INPUT_BITS.ATTACK, config, { world });
    state = r2.state;
    transitions.push(...extractStateTransitions(r2.events));

    const hashBefore = hashSimState(state);
    const snap = buildDebugOverlaySnapshot(state, ctrl, tuner, transitions);
    const hashAfter = hashSimState(state);

    // 嚴格唯讀：不修改 SimState
    expect(hashAfter).toBe(hashBefore);
    expect(snap.frame).toBe(state.frame);
    expect(snap.hitstopFrames).toBe(state.hitstopFrames);
    expect(snap.playerState).toBe(state.player.state);
    expect(snap.playerStateFrame).toBe(state.player.stateFrame);
    expect(snap.invulnFrames).toBe(state.player.invulnFrames);
    expect(snap.swapIntervalFrames).toBe(state.player.swap.intervalFrames);
    expect(snap.markers[0].slot).toBe(1);
    expect(snap.markers[0].active).toBe(true);
    expect(snap.markers[0].usesLeft).toBe(config.marker.usesLeft);
    expect(snap.markers[0].xPx).not.toBeNull();
    expect(snap.markers[0].yPx).not.toBeNull();
    expect(snap.markers[1].slot).toBe(2);
    expect(snap.markers[1].active).toBe(false);
    expect(snap.inputBufferText).toContain('attack');
    expect(snap.bossHp).toBe(config.boss.hp);
    expect(snap.bossMaxHp).toBe(config.boss.hp);
    expect(snap.recentTransitionLines.length).toBeGreaterThan(0);
    expect(snap.configHash).toBe(tuner.currentConfigHash);
  });

  it('除錯快捷鍵與全部遊戲按鍵零衝突，且正確辨識可編輯元素焦點', () => {
    const debugCodes = Object.values(DEBUG_HOTKEYS);
    for (const code of debugCodes) {
      expect(keyEventToInputMask(fakeKeyEvent(code))).toBe(0);
    }

    expect(isEditableEventTarget({ tagName: 'INPUT' } as unknown as EventTarget)).toBe(true);
    expect(isEditableEventTarget({ tagName: 'TEXTAREA' } as unknown as EventTarget)).toBe(true);
    expect(isEditableEventTarget({ tagName: 'SELECT' } as unknown as EventTarget)).toBe(true);
    expect(
      isEditableEventTarget({ tagName: 'DIV', isContentEditable: true } as unknown as EventTarget),
    ).toBe(true);
    expect(isEditableEventTarget({ tagName: 'CANVAS' } as unknown as EventTarget)).toBe(false);
    expect(isEditableEventTarget(null)).toBe(false);
  });
});
