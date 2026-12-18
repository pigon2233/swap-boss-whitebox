// tests/recorder-ui.test.ts｜T-14 驗收：錄製與重播操作介面核心邏輯測試。
// 涵蓋：
// 1. 錄製含雙槽換位（I/O：SWAP_1／SWAP_2）與中途調參的操作 → 匯出 LF JSON → 解析並以 ReplayPlaybackController 逐幀重播 → 100% MATCH；
// 2. 故意竄改錄製檔某幀雜湊或 initialHash 後重播 → 正確回報 MISMATCH 與首個不一致幀號及期望／實際雜湊；
// 3. 開錄前已調參（frame 0 調參事件）→ 重置回預設設定後重播仍 100% MATCH；
// 4. 固定 60Hz 主迴圈 advanceOneFrame / advanceReplayOneFrame 接線、慢動作重播、停止／重置控制與格式顯示摘要。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createFrameControlState,
  pauseFrameControl,
  requestFrameStepOnce,
  setFrameSpeedDivisor,
} from '../src/debug/frame-control';
import { formatReplayHashSummary } from '../src/debug/overlay';
import {
  buildReplayExportFilename,
  exportReplayJson,
  importReplayJson,
  InputRecorder,
  ReplayPlaybackController,
  resolveReplayInitialConfig,
} from '../src/debug/recorder';
import { applyTunableChange, createTunerState } from '../src/debug/tuner';
import { advanceOneFrame, advanceReplayOneFrame } from '../src/main';
import { createKeyboardLatch, handleKeyDown, handleKeyUp } from '../src/render/input-keyboard';
import { parseTunablesJson, type TunablesConfig } from '../src/sim/config';
import { pxToFixed } from '../src/sim/fixed';
import { hashConfig, hashSimState } from '../src/sim/hash';
import { INPUT_BITS, INPUT_MASK_NONE, type InputMask } from '../src/sim/input';
import {
  clonePlainData,
  createReplayRecord,
  INITIAL_HASH_MISMATCH_INDEX,
  type ReplayRecord,
} from '../src/sim/replay';
import { createInitialSimState, type SpawnPoint } from '../src/sim/state';
import { step } from '../src/sim/step';
import { createRoomFromConfig } from '../src/sim/world';

const TUNABLES_RAW = readFileSync(resolve(process.cwd(), 'config/tunables.json'), 'utf8');
const TEST_SPAWN: SpawnPoint = { x: pxToFixed(100), y: pxToFixed(500) };

function loadDefaultConfig(): TunablesConfig {
  return parseTunablesJson(TUNABLES_RAW);
}

function fakeKeyEvent(code: string): KeyboardEvent {
  return { code } as KeyboardEvent;
}

/** 建立一個固定與原始雜湊不同的 16 位十六進位竄改雜湊。 */
function tamperHash(original: string): string {
  const flipped = original.startsWith('0') ? 'f' : '0';
  return `${flipped}${original.slice(1)}`;
}

/**
 * 錄製一段完整操作：含放置 #1、走位、中途調參（縮短放點冷卻與換位間隔）、放置 #2、
 * 走位、按 SWAP_1（I 鍵）傳送至 #1、按 SWAP_2（O 鍵）傳送至 #2。
 */
function recordDualSlotSwapAndTunableSession(seed = 20261219) {
  const baseConfig = loadDefaultConfig();
  const world = createRoomFromConfig(baseConfig);
  let tuner = createTunerState(baseConfig);
  let state = createInitialSimState(baseConfig, seed, TEST_SPAWN, world);

  const recorder = new InputRecorder();
  recorder.start({
    seed,
    config: baseConfig,
    spawn: TEST_SPAWN,
    initialState: state,
  });

  const runFrames = (count: number, mask: InputMask): void => {
    for (let i = 0; i < count; i++) {
      const res = step(state, mask, tuner.currentConfig, { world });
      state = res.state;
      recorder.recordFrame(mask, state);
    }
  };

  // 1. 跑 6 幀後進行第 1 筆中途調參：將放點冷卻由預設 180F 縮短為 5F（以便在同場快速佈置 #1/#2 雙槽）
  runFrames(6, INPUT_MASK_NONE);
  const tuneCooldownFrame = state.frame;
  const tune1 = applyTunableChange(tuner, 'marker.cooldownFrames', 5, tuneCooldownFrame);
  tuner = tune1.state;
  recorder.recordTunableChange(tune1.event.frame, tune1.event.config);

  // 2. 確保落地後放置 #1 紀錄點（驗證新冷卻 5F 立即生效）
  runFrames(6, INPUT_MASK_NONE);
  expect(state.player.onGround).toBe(true);

  runFrames(1, INPUT_BITS.PLACE_MARKER);
  expect(state.markers.length).toBe(1);
  expect(state.markers[0].slot).toBe(1);
  expect(state.player.placeMarkerCooldownFrames).toBeLessThanOrEqual(5);

  // 3. 向右移動 20 幀（走完 15F 放點後搖並拉開與 #1 的距離），此時 5F 放點冷卻已歸零
  runFrames(20, INPUT_BITS.RIGHT);
  expect(state.player.placeMarkerCooldownFrames).toBe(0);
  expect(state.player.state).not.toBe('PlaceMarker');

  // 4. 放置 #2 紀錄點，場上同時具備固定雙槽 #1 與 #2
  runFrames(1, INPUT_BITS.PLACE_MARKER);
  expect(state.markers.length).toBe(2);
  expect(state.markers.map((m) => m.slot)).toEqual([1, 2]);

  // 5. 第 2 筆中途調參：將換位間隔改為 4F，並同步寫入錄製器
  const tune2 = applyTunableChange(tuner, 'swap.intervalFrames', 4, state.frame);
  tuner = tune2.state;
  recorder.recordTunableChange(tune2.event.frame, tune2.event.config);

  // 6. 再向右移動 18 幀（走完放點後搖並遠離 #1 與 #2）
  runFrames(18, INPUT_BITS.RIGHT);

  // 7. 按下 SWAP_1（I 鍵）傳送至 #1，跑完 4F 傳送並觀察 #1 usesLeft 遞減
  const marker1Before = state.markers.find((m) => m.slot === 1)!;
  runFrames(1, INPUT_BITS.SWAP_1);
  expect(state.player.state).toBe('Swap');
  runFrames(4, INPUT_MASK_NONE);
  const marker1After = state.markers.find((m) => m.slot === 1)!;
  expect(marker1After.usesLeft).toBe(marker1Before.usesLeft - 1);

  // 8. 改按 SWAP_2（O 鍵）傳送至 #2（此時已過調參後之 4F 換位間隔），驗證 #2 usesLeft 遞減
  const marker2Before = state.markers.find((m) => m.slot === 2)!;
  runFrames(1, INPUT_BITS.SWAP_2);
  expect(state.player.state).toBe('Swap');
  runFrames(6, INPUT_MASK_NONE);
  const marker2After = state.markers.find((m) => m.slot === 2)!;
  expect(marker2After.usesLeft).toBe(marker2Before.usesLeft - 1);

  // 9. 再多跑 20 幀讓木樁 Boss 開始排程出招，一起納入逐幀確定性雜湊驗證
  runFrames(20, INPUT_BITS.LEFT);

  const record = recorder.stop();
  return {
    baseConfig,
    world,
    record,
    finalState: state,
    finalConfigHash: tuner.currentConfigHash,
    tuneFrame: tuneCooldownFrame,
  };
}

describe('T-14 錄製與重播控制器（src/debug/recorder.ts）', () => {
  it('錄製含 I/O 雙槽換位與中途調參 → 匯出 LF JSON → 解析並逐幀重播 → 100% MATCH', () => {
    const session = recordDualSlotSwapAndTunableSession(20261219);

    expect(session.record.inputs.length).toBeGreaterThan(50);
    expect(session.record.tunableEvents.length).toBe(2);
    expect(session.record.frameHashes?.length).toBe(session.record.inputs.length);
    expect(buildReplayExportFilename(session.record)).toBe(
      `replay-seed20261219-${session.record.inputs.length}f.json`,
    );

    // 1. 匯出為 LF 換行 JSON，並驗證無 \r 且結尾換行
    const exportedJson = exportReplayJson(session.record, true);
    expect(exportedJson.includes('\r')).toBe(false);
    expect(exportedJson.endsWith('\n')).toBe(true);

    // 2. 模擬跨平台 CRLF 貼上／讀檔後解析
    const importedRecord = importReplayJson(exportedJson.replace(/\n/g, '\r\n'));

    // 3. 以純 TypeScript ReplayPlaybackController 逐幀重播
    const controller = new ReplayPlaybackController();
    expect(controller.getStatus().hashStatus).toBe('IDLE');
    expect(formatReplayHashSummary(controller.getStatus()).badge).toBe('IDLE');

    const startStatus = controller.start({
      record: importedRecord,
      initialConfig: session.baseConfig,
      world: session.world,
    });
    expect(startStatus.active).toBe(true);
    expect(startStatus.loaded).toBe(true);
    expect(startStatus.hashStatus).toBe('MATCH');
    expect(startStatus.totalFrames).toBe(session.record.inputs.length);
    expect(startStatus.expectedFrames).toBe(session.record.inputs.length);
    expect(startStatus.firstMismatch).toBeNull();

    let sawConfigChange = false;
    let sawSwapState = false;
    let steppedCount = 0;

    while (controller.isPlaying()) {
      const stepRes = controller.stepNext();
      expect(stepRes).not.toBeNull();
      if (stepRes === null) {
        break;
      }
      steppedCount += 1;
      expect(stepRes.frameMatched).toBe(true);
      expect(stepRes.actualHash).toBe(stepRes.expectedHash);
      if (stepRes.configChanged) {
        sawConfigChange = true;
      }
      if (stepRes.state.player.state === 'Swap') {
        sawSwapState = true;
      }
    }

    // 重播完成後再呼叫 stepNext 回傳 null
    expect(controller.stepNext()).toBeNull();

    const finalStatus = controller.getStatus();
    expect(steppedCount).toBe(session.record.inputs.length);
    expect(sawConfigChange).toBe(true);
    expect(sawSwapState).toBe(true);
    expect(finalStatus.active).toBe(false);
    expect(finalStatus.completed).toBe(true);
    expect(finalStatus.hashStatus).toBe('MATCH');
    expect(finalStatus.checkedFrames).toBe(session.record.inputs.length);
    expect(finalStatus.expectedFrames).toBe(session.record.inputs.length);
    expect(finalStatus.mismatchCount).toBe(0);
    expect(finalStatus.firstMismatch).toBeNull();
    expect(finalStatus.appliedTunableCount).toBe(2);
    expect(finalStatus.activeConfigHash).toBe(session.finalConfigHash);
    expect(hashSimState(controller.getState()!)).toBe(hashSimState(session.finalState));

    const summary = formatReplayHashSummary(finalStatus);
    expect(summary.badge).toBe('MATCH');
    expect(summary.detailText).toContain(`${session.record.inputs.length} / ${session.record.inputs.length}`);
  });

  it('故意竄改錄製檔某幀雜湊後重播 → 正確回報 MISMATCH 與首個不一致幀號及期望／實際雜湊', () => {
    const session = recordDualSlotSwapAndTunableSession(8888);
    const exportedJson = exportReplayJson(session.record, true);
    const parsed = importReplayJson(exportedJson);
    const tamperedFrameHashes = [...(parsed.frameHashes ?? [])];

    const firstTamperIdx = 17;
    const secondTamperIdx = 25;
    const realHashAtFirst = tamperedFrameHashes[firstTamperIdx];
    const fakeHashAtFirst = tamperHash(realHashAtFirst);
    tamperedFrameHashes[firstTamperIdx] = fakeHashAtFirst;
    tamperedFrameHashes[secondTamperIdx] = tamperHash(tamperedFrameHashes[secondTamperIdx]);

    const tamperedRecord = importReplayJson(
      JSON.stringify({
        ...clonePlainData(parsed),
        frameHashes: tamperedFrameHashes,
      }),
    );
    const controller = new ReplayPlaybackController();
    controller.start({
      record: tamperedRecord,
      initialConfig: session.baseConfig,
      world: session.world,
    });

    // 第 0..16 幀必須維持 MATCH
    for (let i = 0; i < firstTamperIdx; i++) {
      const res = controller.stepNext();
      expect(res?.frameMatched).toBe(true);
      expect(controller.getStatus().hashStatus).toBe('MATCH');
    }

    // 第 17 幀偵測到首個 MISMATCH
    const mismatchStep = controller.stepNext();
    expect(mismatchStep).not.toBeNull();
    expect(mismatchStep!.frameIndex).toBe(firstTamperIdx);
    expect(mismatchStep!.frameMatched).toBe(false);
    expect(mismatchStep!.expectedHash).toBe(fakeHashAtFirst);
    expect(mismatchStep!.actualHash).toBe(realHashAtFirst);

    const statusAtFirstMismatch = controller.getStatus();
    expect(statusAtFirstMismatch.hashStatus).toBe('MISMATCH');
    expect(statusAtFirstMismatch.mismatchCount).toBe(1);
    expect(statusAtFirstMismatch.firstMismatch).toEqual({
      frameIndex: firstTamperIdx,
      expectedHash: fakeHashAtFirst,
      actualHash: realHashAtFirst,
    });

    // 繼續跑完整份紀錄，第 25 幀增加 mismatchCount，但 firstMismatch 必須保持首個不一致幀 17
    while (controller.isPlaying()) {
      controller.stepNext();
    }
    const endStatus = controller.getStatus();
    expect(endStatus.hashStatus).toBe('MISMATCH');
    expect(endStatus.mismatchCount).toBe(2);
    expect(endStatus.firstMismatch).toEqual({
      frameIndex: firstTamperIdx,
      expectedHash: fakeHashAtFirst,
      actualHash: realHashAtFirst,
    });

    const summary = formatReplayHashSummary(endStatus);
    expect(summary.badge).toBe('MISMATCH');
    expect(summary.detailText).toContain(`第 ${firstTamperIdx} 幀`);
    expect(summary.detailText).toContain(fakeHashAtFirst);
    expect(summary.detailText).toContain(realHashAtFirst);
  });

  it('故意竄改 initialHash 後重播 → 啟動當下即回報 MISMATCH 與 INITIAL_HASH_MISMATCH_INDEX (-1)', () => {
    const session = recordDualSlotSwapAndTunableSession(4242);
    const realInitialHash = session.record.initialHash!;
    const fakeInitialHash = tamperHash(realInitialHash);

    const tamperedRecord: ReplayRecord = {
      ...session.record,
      initialHash: fakeInitialHash,
    };

    const controller = new ReplayPlaybackController();
    const startStatus = controller.start({
      record: tamperedRecord,
      initialConfig: session.baseConfig,
      world: session.world,
    });

    expect(startStatus.hashStatus).toBe('MISMATCH');
    expect(startStatus.mismatchCount).toBe(1);
    expect(startStatus.firstMismatch).toEqual({
      frameIndex: INITIAL_HASH_MISMATCH_INDEX,
      expectedHash: fakeInitialHash,
      actualHash: realInitialHash,
    });

    // 即使後續幀皆相符，仍必須維持 MISMATCH 且首個不一致為 initialHash (-1)
    controller.stepNext();
    const afterStepStatus = controller.getStatus();
    expect(afterStepStatus.hashStatus).toBe('MISMATCH');
    expect(afterStepStatus.firstMismatch?.frameIndex).toBe(INITIAL_HASH_MISMATCH_INDEX);

    const summary = formatReplayHashSummary(afterStepStatus);
    expect(summary.badge).toBe('MISMATCH');
    expect(summary.detailText).toContain('起始狀態 initialHash');
  });

  it('開錄前已先修改即時調參（frame 0 補錄調參事件）→ 重置回預設設定後重播仍 100% MATCH', () => {
    const defaultConfig = loadDefaultConfig();
    const world = createRoomFromConfig(defaultConfig);
    const seed = 7777;

    // 模擬使用者先改跑速，再點擊「開始錄製」
    const tuned = applyTunableChange(
      createTunerState(defaultConfig),
      'player.move.maxRunSpeed',
      defaultConfig.player.move.maxRunSpeed + 256,
      0,
    );
    const currentConfig = tuned.state.currentConfig;

    // 與 src/main.ts onStartRecording 相同策略：基準起點用 defaultConfig + frame 0 寫入 currentConfig
    let state = createInitialSimState(defaultConfig, seed, TEST_SPAWN, world);
    const recorder = new InputRecorder();
    recorder.start({
      seed,
      config: defaultConfig,
      spawn: TEST_SPAWN,
      initialState: state,
    });
    recorder.recordTunableChange(0, currentConfig);

    for (let f = 0; f < 20; f++) {
      state = step(state, INPUT_BITS.RIGHT, currentConfig, { world }).state;
      recorder.recordFrame(INPUT_BITS.RIGHT, state);
    }
    const record = recorder.stop();
    const jsonText = exportReplayJson(record);

    // 模擬重整頁面回到預設設定後載入該 JSON
    const parsed = importReplayJson(jsonText);
    const resolved = resolveReplayInitialConfig(parsed, defaultConfig, defaultConfig);
    expect(resolved.source).toBe('default');

    const controller = new ReplayPlaybackController();
    controller.start({
      record: parsed,
      initialConfig: resolved.config,
      world,
    });
    while (controller.isPlaying()) {
      controller.stepNext();
    }

    const status = controller.getStatus();
    expect(status.hashStatus).toBe('MATCH');
    expect(status.appliedTunableCount).toBe(1);
    expect(status.activeConfigHash).toBe(hashConfig(currentConfig));
    expect(hashSimState(controller.getState()!)).toBe(hashSimState(state));
  });

  it('resolveReplayInitialConfig 支援比對當前調參設定，且設定雜湊皆不符時明確拒絕', () => {
    const defaultConfig = loadDefaultConfig();
    const tuned = applyTunableChange(
      createTunerState(defaultConfig),
      'swap.intervalFrames',
      4,
      0,
    ).state.currentConfig;

    const recordWithTunedBase = createReplayRecord({
      seed: 1,
      configHash: hashConfig(tuned),
      spawn: TEST_SPAWN,
      inputs: [INPUT_MASK_NONE],
    });

    // 若目前調參符合 record.configHash，可正常解析
    const matchedCurrent = resolveReplayInitialConfig(
      recordWithTunedBase,
      defaultConfig,
      tuned,
    );
    expect(matchedCurrent.source).toBe('current');

    // 若預設與目前設定皆不符，必須拒絕並拋錯
    expect(() =>
      resolveReplayInitialConfig(recordWithTunedBase, defaultConfig, defaultConfig),
    ).toThrow(/雜湊不符/);
  });

  it('固定 60Hz 主迴圈 advanceOneFrame 錄製與 advanceReplayOneFrame 慢動作／單步重播 100% 一致', () => {
    const config = loadDefaultConfig();
    const world = createRoomFromConfig(config);
    const seed = 31415;

    let state = createInitialSimState(config, seed, TEST_SPAWN, world);
    const recorder = new InputRecorder();
    recorder.start({
      seed,
      config,
      spawn: TEST_SPAWN,
      initialState: state,
    });

    // 1. 暫停時經過任意時間（stepsToRun === 0）絕不錄入假幀，且保留鎖存輸入
    let ctrl = pauseFrameControl(createFrameControlState(config.meta.fps));
    let latch = handleKeyDown(createKeyboardLatch(), fakeKeyEvent('KeyU'));
    latch = handleKeyUp(latch, fakeKeyEvent('KeyU'));

    const pausedAdv = advanceOneFrame(state, ctrl, 100_000, config, world, latch, {
      onStepExecuted: (mask, nextState) => recorder.recordFrame(mask, nextState),
    });
    expect(pausedAdv.stepsExecuted).toBe(0);
    expect(recorder.getStatus().frameCount).toBe(0);
    ctrl = pausedAdv.frameControl;
    latch = pausedAdv.latch;

    // 2. 切回 1x 執行並單畫面補跑 2 步（33_334 µs），精準錄入 2 幀
    ctrl = createFrameControlState(config.meta.fps);
    const burstAdv = advanceOneFrame(state, ctrl, 33_334, config, world, latch, {
      onStepExecuted: (mask, nextState) => recorder.recordFrame(mask, nextState),
    });
    expect(burstAdv.stepsExecuted).toBe(2);
    expect(recorder.getStatus().frameCount).toBe(2);
    state = burstAdv.state;
    ctrl = burstAdv.frameControl;
    latch = burstAdv.latch;

    // 再按右跑 18 步（共 20 幀）
    latch = handleKeyDown(latch, fakeKeyEvent('KeyD'));
    for (let i = 0; i < 18; i++) {
      const adv = advanceOneFrame(state, ctrl, 16_667, config, world, latch, {
        onStepExecuted: (mask, nextState) => recorder.recordFrame(mask, nextState),
      });
      state = adv.state;
      ctrl = adv.frameControl;
      latch = adv.latch;
    }

    const record = recorder.stop();
    expect(record.inputs.length).toBe(20);

    // 3. 以 0.5x 慢動作＋單步前進搭配 advanceReplayOneFrame 跑完整份重播
    const playback = new ReplayPlaybackController();
    playback.start({ record, initialConfig: config, world });

    let replayCtrl = setFrameSpeedDivisor(createFrameControlState(config.meta.fps), 2);
    // 先用單步前進 2 次
    for (let i = 0; i < 2; i++) {
      replayCtrl = requestFrameStepOnce(replayCtrl, 1);
      const stepAdv = advanceReplayOneFrame(playback, replayCtrl, 16_667);
      expect(stepAdv.stepsExecuted).toBe(1);
      replayCtrl = stepAdv.frameControl;
    }
    expect(playback.getStatus().currentFrame).toBe(2);

    // 再切回 0.5x 連續跑完剩餘幀
    replayCtrl = setFrameSpeedDivisor(createFrameControlState(config.meta.fps), 2);
    let safety = 0;
    while (playback.isPlaying() && safety < 200) {
      const adv = advanceReplayOneFrame(playback, replayCtrl, 16_667);
      replayCtrl = adv.frameControl;
      safety += 1;
    }

    const finalStatus = playback.getStatus();
    expect(finalStatus.completed).toBe(true);
    expect(finalStatus.hashStatus).toBe('MATCH');
    expect(finalStatus.checkedFrames).toBe(20);
    expect(hashSimState(playback.getState()!)).toBe(hashSimState(state));
  });

  it('支援中途 stop()、reset() 回 IDLE，以及不含預期雜湊的紀錄正常重播並維持 IDLE', () => {
    const config = loadDefaultConfig();
    const world = createRoomFromConfig(config);

    // 不含 initialHash / frameHashes 之純輸入紀錄
    const noHashRecord = createReplayRecord({
      seed: 99,
      configHash: hashConfig(config),
      spawn: TEST_SPAWN,
      inputs: [INPUT_BITS.RIGHT, INPUT_BITS.RIGHT, INPUT_BITS.RIGHT, INPUT_MASK_NONE],
    });

    const controller = new ReplayPlaybackController();
    const started = controller.start({
      record: noHashRecord,
      initialConfig: config,
      world,
    });
    expect(started.active).toBe(true);
    expect(started.hasExpectedHashes).toBe(false);
    expect(started.hashStatus).toBe('IDLE');
    expect(formatReplayHashSummary(started).detailText).toContain('未附預期雜湊');

    // 跑 2 幀後手動停止
    controller.stepNext();
    controller.stepNext();
    const stopped = controller.stop();
    expect(stopped.active).toBe(false);
    expect(stopped.completed).toBe(false);
    expect(stopped.currentFrame).toBe(2);
    expect(controller.stepNext()).toBeNull();

    // 重置回初始空閒狀態
    const resetStatus = controller.reset();
    expect(resetStatus.loaded).toBe(false);
    expect(resetStatus.active).toBe(false);
    expect(resetStatus.hashStatus).toBe('IDLE');
    expect(resetStatus.totalFrames).toBe(0);
    expect(controller.getState()).toBeNull();
  });
});
