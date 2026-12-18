// tests/replay.test.ts｜T-06 驗收：輸入錄製、確定性重播、調參事件重播、黃金雜湊測試，以及 hashSimState 全欄位覆蓋與未來欄位防護。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  exportReplayJson,
  importReplayJson,
  InputRecorder,
  verifyReplayRecord,
} from '../src/debug/recorder';
import type { BufferedAction, InputBufferState } from '../src/sim/buffer';
import type { TunablesConfig } from '../src/sim/config';
import { pxToFixed } from '../src/sim/fixed';
import { hashConfig, hashSimState } from '../src/sim/hash';
import { INPUT_BITS, INPUT_MASK_NONE, type InputMask } from '../src/sim/input';
import {
  extractStateTransitions,
  formatStateTransitionLines,
  type StateTransitionLogEntry,
} from '../src/sim/log';
import {
  clonePlainData,
  createReplayRecord,
  isReplayRunIdentical,
  parseReplayRecordJson,
  replaySimulation,
  serializeReplayRecord,
  verifyReplayHashes,
} from '../src/sim/replay';
import { nextRng, type RngState } from '../src/sim/rng';
import { createAttackHitbox, type AttackHitbox } from '../src/sim/hitbox';
import { createMarkerPoint, type MarkerPoint } from '../src/sim/marker';
import {
  createInitialSimState,
  type BossMoveId,
  type BossPhase,
  type BossState,
  type PlayerDashState,
  type PlayerMeleeState,
  type PlayerState,
  type PlayerSwapState,
  type SimState,
  type SpawnPoint,
} from '../src/sim/state';
import { step } from '../src/sim/step';
import {
  createGoldenTestWorld,
  getGoldenSnapshotPath,
  GOLDEN_SCENARIO_IDS,
  loadFrozenGoldenConfig,
  loadGoldenScenario,
  readGoldenSnapshot,
  runGoldenScenario,
  SCRIPTS_DIR,
} from './fixtures/scripts/golden-scenarios';

const { config: frozenGoldenConfig } = loadFrozenGoldenConfig();

// ============================================================================
// 一、黃金雜湊測試（使用凍結的 tests/fixtures/golden-tunables.json）
// ============================================================================

describe('黃金雜湊測試（tests/golden/*.golden.json，使用凍結 golden-tunables.json）', () => {
  for (const scenarioId of GOLDEN_SCENARIO_IDS) {
    it(`黃金場景「${scenarioId}」逐幀雜湊與狀態轉換日誌須與已存黃金檔完全一致`, () => {
      const expected = readGoldenSnapshot(scenarioId);
      const { scenario, run } = runGoldenScenario(scenarioId);

      // 設定檔雜湊須與凍結 golden-tunables.json 一致
      expect(run.initialConfigHash).toBe(hashConfig(frozenGoldenConfig));
      expect(run.initialConfigHash).toBe(expected.configHash);
      expect(run.finalConfigHash).toBe(expected.finalConfigHash);
      expect(run.seed).toBe(expected.seed);
      expect(run.frameHashes.length).toBe(expected.frameCount);
      expect(run.frameHashes.length).toBe(scenario.record.inputs.length);

      // 逐幀雜湊完全一致（精準回報分岔幀）
      const mismatches = verifyReplayHashes(
        expected.initialHash,
        expected.frameHashes,
        run.initialHash,
        run.frameHashes,
      );
      expect(mismatches).toEqual([]);

      const actualFinalHash =
        run.frameHashes.length > 0
          ? run.frameHashes[run.frameHashes.length - 1]
          : run.initialHash;
      expect(actualFinalHash).toBe(expected.finalHash);

      // 狀態轉換日誌逐行一致
      expect(run.transitionLines).toEqual(expected.transitionLines);
    });
  }

  it('所有黃金快照檔與固定輸入腳本 JSON 皆採 LF 換行（無 CRLF）', () => {
    for (const scenarioId of GOLDEN_SCENARIO_IDS) {
      const goldenRaw = readFileSync(getGoldenSnapshotPath(scenarioId), 'utf8');
      expect(goldenRaw.includes('\r')).toBe(false);

      const scriptRaw = readFileSync(resolve(SCRIPTS_DIR, `${scenarioId}.json`), 'utf8');
      expect(scriptRaw.includes('\r')).toBe(false);
    }
  });
});

// ============================================================================
// 二、確定性重播一致性（同一紀錄重播兩次逐幀雜湊與狀態日誌逐行一致）
// ============================================================================

describe('確定性重播一致性', () => {
  for (const scenarioId of GOLDEN_SCENARIO_IDS) {
    it(`場景「${scenarioId}」同一份紀錄重播兩次，逐幀雜湊與狀態日誌逐行一致`, () => {
      const scenario = loadGoldenScenario(scenarioId);

      const runA = replaySimulation(scenario.record, scenario.initialConfig, {
        world: scenario.world,
        getDamageSources: scenario.getDamageSources,
      });
      const runB = replaySimulation(scenario.record, scenario.initialConfig, {
        world: scenario.world,
        getDamageSources: scenario.getDamageSources,
      });

      expect(isReplayRunIdentical(runA, runB)).toBe(true);
      expect(runA.initialHash).toBe(runB.initialHash);
      expect(runA.frameHashes).toEqual(runB.frameHashes);
      expect(runA.transitionLines).toEqual(runB.transitionLines);
      expect(runA.finalState).toEqual(runB.finalState);
    });
  }

  it('ReplayRecord 經正規化序列化與匯出／匯入（含 CRLF 轉換）後重播結果完全一致', () => {
    const scenario = loadGoldenScenario('movement-parkour');
    const baseline = replaySimulation(scenario.record, scenario.initialConfig, {
      world: scenario.world,
    });

    // 1. 模擬層確定性序列化往返
    const canonicalStr = serializeReplayRecord(scenario.record);
    const parsedFromCanonical = parseReplayRecordJson(canonicalStr);
    const replayFromCanonical = replaySimulation(parsedFromCanonical, scenario.initialConfig, {
      world: scenario.world,
    });
    expect(isReplayRunIdentical(baseline, replayFromCanonical)).toBe(true);

    // 2. 除錯錄製層匯出 JSON（故意轉成 CRLF）再匯入重播
    const exportedLf = exportReplayJson(scenario.record, true);
    expect(exportedLf.includes('\r')).toBe(false);
    const exportedCrlf = exportedLf.replace(/\n/g, '\r\n');
    const imported = importReplayJson(exportedCrlf);
    const replayFromImported = replaySimulation(imported, scenario.initialConfig, {
      world: scenario.world,
    });
    expect(isReplayRunIdentical(baseline, replayFromImported)).toBe(true);
  });

  it('重播起始設定檔雜湊與紀錄不符時預設應拒絕並拋錯', () => {
    const scenario = loadGoldenScenario('movement-parkour');
    const alteredConfig: TunablesConfig = {
      ...clonePlainData(scenario.initialConfig),
      player: {
        ...clonePlainData(scenario.initialConfig.player),
        hp: scenario.initialConfig.player.hp + 1,
      },
    };
    expect(() =>
      replaySimulation(scenario.record, alteredConfig, { world: scenario.world }),
    ).toThrow(/設定檔雜湊不符/);
  });
});

// ============================================================================
// 三、即時錄製器與含調參事件的重播一致性（GDD 第 10.9 節）
// ============================================================================

describe('即時錄製器與含調參事件的重播（GDD 第 10.9 節）', () => {
  it('錄製期間於指定幀動態調參，匯出載入後重播結果與當時執行逐幀雜湊與日誌完全一致', () => {
    const world = createGoldenTestWorld();
    const spawn = { x: pxToFixed(200), y: pxToFixed(510) };
    const seed = 9001;
    const initialConfig = clonePlainData(frozenGoldenConfig);

    // 準備兩次中途調參設定
    const tunedConfigA: TunablesConfig = {
      ...clonePlainData(initialConfig),
      player: {
        ...clonePlainData(initialConfig.player),
        move: {
          ...clonePlainData(initialConfig.player.move),
          maxRunSpeed: 1536,
          groundAccel: 256,
        },
      },
    };
    const tunedConfigB: TunablesConfig = {
      ...clonePlainData(tunedConfigA),
      player: {
        ...clonePlainData(tunedConfigA.player),
        move: {
          ...clonePlainData(tunedConfigA.player.move),
          jumpVelocity: -2048,
          gravity: 96,
        },
      },
    };

    const masks: InputMask[] = [
      ...Array<InputMask>(15).fill(INPUT_BITS.RIGHT),
      ...Array<InputMask>(15).fill(INPUT_BITS.RIGHT),
      ...Array<InputMask>(5).fill(INPUT_MASK_NONE),
      INPUT_BITS.RIGHT | INPUT_BITS.JUMP,
      ...Array<InputMask>(19).fill(INPUT_BITS.RIGHT | INPUT_BITS.JUMP),
      ...Array<InputMask>(15).fill(INPUT_BITS.LEFT),
    ];

    // 模擬實際遊玩過程並以 InputRecorder 同步錄製
    let liveState = createInitialSimState(initialConfig, seed, spawn, world);
    const liveInitialHash = hashSimState(liveState);
    const liveFrameHashes: string[] = [];
    const liveTransitions: StateTransitionLogEntry[] = [];

    const recorder = new InputRecorder();
    recorder.start({
      seed,
      config: initialConfig,
      spawn,
      initialState: liveState,
    });
    expect(recorder.getStatus().recording).toBe(true);

    let activeConfig = initialConfig;
    for (let f = 0; f < masks.length; f++) {
      if (f === 15) {
        activeConfig = tunedConfigA;
        recorder.recordTunableChange(f, tunedConfigA);
      }
      if (f === 35) {
        activeConfig = tunedConfigB;
        recorder.recordTunableChangeAtNextFrame(tunedConfigB);
      }

      const res = step(liveState, masks[f], activeConfig, { world });
      liveState = res.state;
      liveFrameHashes.push(hashSimState(liveState));
      recorder.recordFrame(masks[f], liveState);

      const frameTransitions = extractStateTransitions(res.events);
      for (let j = 0; j < frameTransitions.length; j++) {
        liveTransitions.push(frameTransitions[j]);
      }
    }

    const recorded = recorder.stop();
    expect(recorder.getStatus().recording).toBe(false);
    expect(recorder.getLastRecord()).toEqual(recorded);
    expect(recorded.tunableEvents.length).toBe(2);
    expect(recorded.tunableEvents[0].frame).toBe(15);
    expect(recorded.tunableEvents[1].frame).toBe(35);

    // 匯出 JSON 再匯入並以起始設定重播驗證
    const rawJson = exportReplayJson(recorded);
    const loadedRecord = importReplayJson(rawJson);
    const report = verifyReplayRecord(loadedRecord, initialConfig, { world });

    expect(report.hasExpectedHashes).toBe(true);
    expect(report.matched).toBe(true);
    expect(report.mismatches).toEqual([]);
    expect(report.run.initialHash).toBe(liveInitialHash);
    expect(report.run.frameHashes).toEqual(liveFrameHashes);
    expect(report.run.transitionLines).toEqual(formatStateTransitionLines(liveTransitions));
    expect(report.run.finalState).toEqual(liveState);
    expect(report.run.appliedTunableFrames).toEqual([15, 35]);
    expect(report.run.finalConfigHash).toBe(hashConfig(tunedConfigB));

    // 對照驗證：若移除調參事件以起始設定重播，前 15 幀完全相同，第 15 幀（索引 15）起必產生分岔
    const withoutTuning = createReplayRecord({
      seed: loadedRecord.seed,
      configHash: loadedRecord.configHash,
      spawn: loadedRecord.spawn,
      inputs: loadedRecord.inputs,
      tunableEvents: [],
    });
    const untunedRun = replaySimulation(withoutTuning, initialConfig, { world });
    expect(untunedRun.frameHashes.slice(0, 15)).toEqual(report.run.frameHashes.slice(0, 15));
    expect(untunedRun.frameHashes[15]).not.toBe(report.run.frameHashes[15]);
  });

  it('同幀連續記錄多筆調參事件時，重播依序套用並由最後一筆生效', () => {
    const world = createGoldenTestWorld();
    const spawn = { x: pxToFixed(200), y: pxToFixed(510) };
    const initialConfig = clonePlainData(frozenGoldenConfig);

    const firstEdit: TunablesConfig = {
      ...clonePlainData(initialConfig),
      player: {
        ...clonePlainData(initialConfig.player),
        move: {
          ...clonePlainData(initialConfig.player.move),
          groundAccel: 512,
        },
      },
    };
    const secondEdit: TunablesConfig = {
      ...clonePlainData(initialConfig),
      player: {
        ...clonePlainData(initialConfig.player),
        move: {
          ...clonePlainData(initialConfig.player.move),
          groundAccel: 384,
        },
      },
    };

    const recorder = new InputRecorder();
    let liveState = createInitialSimState(initialConfig, 77, spawn, world);
    recorder.start({ seed: 77, config: initialConfig, spawn, initialState: liveState });

    // 第 0 幀步進前連調兩次，實際由 secondEdit (groundAccel = 384) 生效
    recorder.recordTunableChange(0, firstEdit);
    recorder.recordTunableChange(0, secondEdit);

    const res = step(liveState, INPUT_BITS.RIGHT, secondEdit, { world });
    liveState = res.state;
    recorder.recordFrame(INPUT_BITS.RIGHT, liveState);

    const record = recorder.stop();
    const report = verifyReplayRecord(record, initialConfig, { world });
    expect(report.matched).toBe(true);
    expect(report.run.finalState.player.vx).toBe(384);
    expect(report.run.appliedTunableFrames).toEqual([0, 0]);
  });
});

// ============================================================================
// 四、hashSimState 全欄位覆蓋與日後新增欄位防護（總指揮 2026-12-18 追加）
// ============================================================================

/**
 * 編譯期鍵窮舉守衛：
 * 若未來卡片在 SimState、RngState、InputBufferState、SpawnPoint 或 PlayerState 新增任何欄位
 * 而未同步更新本測試與 hashSimState，npm run typecheck 將立即編譯失敗。
 */
type ExactKeyMap<T> = { readonly [K in keyof T]-?: true };

const EXPECTED_SIM_STATE_KEYS: ExactKeyMap<SimState> = {
  frame: true,
  hitstopFrames: true,
  hitstopJumpReleased: true,
  rng: true,
  prevInputMask: true,
  inputBuffer: true,
  inCombat: true,
  nextAttackInstanceId: true,
  nextMarkerId: true,
  markers: true,
  spawn: true,
  player: true,
  boss: true,
};

const EXPECTED_BOSS_STATE_KEYS: ExactKeyMap<BossState> = {
  x: true,
  y: true,
  width: true,
  height: true,
  facing: true,
  hp: true,
  maxHp: true,
  phase: true,
  phaseFrame: true,
  currentMove: true,
  lastScheduledMove: true,
  segmentIndex: true,
  attackInstanceId: true,
  targetX: true,
  targetY: true,
  markerWipeApplied: true,
  hitByAttackInstanceIds: true,
};

const EXPECTED_RNG_STATE_KEYS: ExactKeyMap<RngState> = {
  seed: true,
  state: true,
};

const EXPECTED_INPUT_BUFFER_KEYS: ExactKeyMap<InputBufferState> = {
  action: true,
  ttl: true,
  pressedFrame: true,
};

const EXPECTED_SPAWN_POINT_KEYS: ExactKeyMap<SpawnPoint> = {
  x: true,
  y: true,
};

const EXPECTED_MARKER_POINT_KEYS: ExactKeyMap<MarkerPoint> = {
  id: true,
  slot: true,
  x: true,
  y: true,
  usesLeft: true,
  placedFrame: true,
};

const EXPECTED_PLAYER_MELEE_KEYS: ExactKeyMap<PlayerMeleeState> = {
  phase: true,
  direction: true,
  comboStep: true,
  attackInstanceId: true,
  comboQueued: true,
  downBounceApplied: true,
  hitTargetIds: true,
};

const EXPECTED_PLAYER_DASH_KEYS: ExactKeyMap<PlayerDashState> = {
  phase: true,
  direction: true,
  iDashCooldownFrames: true,
  normalDashCooldownFrames: true,
  airNormalDashUsesLeft: true,
};

const EXPECTED_PLAYER_SWAP_KEYS: ExactKeyMap<PlayerSwapState> = {
  intervalFrames: true,
  targetMarkerId: true,
  originX: true,
  originY: true,
  originFootX: true,
  originFootY: true,
  targetX: true,
  targetY: true,
  savedVx: true,
  savedVy: true,
  movedToTarget: true,
  hazardHitApplied: true,
  pendingHit: true,
  pendingHitFatal: true,
  pendingKnockbackDir: true,
};

const EXPECTED_PLAYER_STATE_KEYS: ExactKeyMap<PlayerState> = {
  state: true,
  stateFrame: true,
  x: true,
  y: true,
  vx: true,
  vy: true,
  width: true,
  height: true,
  facing: true,
  hp: true,
  invulnFrames: true,
  onGround: true,
  onWallLeft: true,
  onWallRight: true,
  coyoteFrames: true,
  jumpCutApplied: true,
  wallJumpLockFrames: true,
  wallJumpLockDir: true,
  hitAttackInstanceIds: true,
  melee: true,
  dash: true,
  activeHitboxes: true,
  placeMarkerCooldownFrames: true,
  swap: true,
};

/** 遞迴收集物件所有葉節點與陣列欄位路徑（供執行期偵測任何漏測或新增欄位）。 */
function collectStateFieldPaths(value: unknown, prefix = ''): string[] {
  if (Array.isArray(value)) {
    return [prefix];
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const paths: string[] = [];
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const nextPrefix = prefix === '' ? key : `${prefix}.${key}`;
      const nested = collectStateFieldPaths(record[key], nextPrefix);
      for (let j = 0; j < nested.length; j++) {
        paths.push(nested[j]);
      }
    }
    return paths;
  }
  return [prefix];
}

/** 找出物件中未出現在測試清單裡的欄位路徑（非空表示有新增欄位未納入雜湊測試）。 */
function findUntestedFieldPaths(
  stateObj: unknown,
  testedPaths: readonly string[],
): string[] {
  const actualPaths = collectStateFieldPaths(stateObj);
  const testedSet = new Set(testedPaths);
  return actualPaths.filter((p) => !testedSet.has(p));
}

describe('hashSimState 全欄位覆蓋與未來新增欄位防護', () => {
  /** 建立所有巢狀與陣列欄位皆處於可獨立微調狀態的基準 SimState。 */
  function createRichBaseState(): SimState {
    const initial = createInitialSimState(frozenGoldenConfig, 12345, {
      x: pxToFixed(180),
      y: pxToFixed(420),
    });
    return {
      ...initial,
      frame: 25,
      hitstopFrames: 3,
      prevInputMask: INPUT_BITS.RIGHT,
      inputBuffer: {
        action: 'jump',
        ttl: 4,
        pressedFrame: 22,
      },
      inCombat: true,
      nextAttackInstanceId: 7,
      nextMarkerId: 4,
      markers: [
        createMarkerPoint(1, pxToFixed(190), pxToFixed(460), 2, 5, 1),
        createMarkerPoint(2, pxToFixed(320), pxToFixed(460), 1, 18, 2),
      ],
      spawn: {
        x: pxToFixed(180),
        y: pxToFixed(420),
      },
      player: {
        ...initial.player,
        state: 'Air',
        stateFrame: 7,
        x: pxToFixed(210),
        y: pxToFixed(390),
        vx: 512,
        vy: -768,
        facing: 1,
        hp: 4,
        invulnFrames: 15,
        onGround: false,
        onWallLeft: false,
        onWallRight: true,
        coyoteFrames: 3,
        jumpCutApplied: false,
        wallJumpLockFrames: 5,
        wallJumpLockDir: 1,
        hitAttackInstanceIds: [101, 202],
        melee: {
          phase: 'active',
          direction: 'horizontal',
          comboStep: 2,
          attackInstanceId: 6,
          comboQueued: false,
          downBounceApplied: false,
          hitTargetIds: [11, 22],
        },
        dash: {
          phase: 'active',
          direction: 1,
          iDashCooldownFrames: 90,
          normalDashCooldownFrames: 10,
          airNormalDashUsesLeft: 1,
        },
        activeHitboxes: [
          createAttackHitbox(
            {
              x: pxToFixed(230),
              y: pxToFixed(394),
              width: pxToFixed(68),
              height: pxToFixed(32),
            },
            1,
            6,
            'horizontal',
            2,
          ),
        ],
        placeMarkerCooldownFrames: 120,
        swap: {
          intervalFrames: 6,
          targetMarkerId: 2,
          originX: pxToFixed(210),
          originY: pxToFixed(390),
          originFootX: pxToFixed(220),
          originFootY: pxToFixed(430),
          targetX: pxToFixed(310),
          targetY: pxToFixed(420),
          savedVx: 512,
          savedVy: -768,
          movedToTarget: false,
          hazardHitApplied: false,
          pendingHit: true,
          pendingHitFatal: false,
          pendingKnockbackDir: -1,
        },
      },
      boss: {
        ...initial.boss,
        x: pxToFixed(880),
        y: pxToFixed(454),
        width: pxToFixed(64),
        height: pxToFixed(96),
        facing: -1,
        hp: 32,
        maxHp: 40,
        phase: 'active',
        phaseFrame: 5,
        currentMove: 'triple_dash',
        lastScheduledMove: 'floor_sweep',
        segmentIndex: 2,
        attackInstanceId: 12,
        targetX: pxToFixed(320),
        targetY: pxToFixed(550),
        markerWipeApplied: false,
        hitByAttackInstanceIds: [1, 2],
      },
    };
  }

  /**
   * 逐一單點修改 SimState 全部葉節點與陣列欄位（含 T-08 新增之平 A、雙模衝刺與作用中判定框欄位）。
   * 每一條 mutation 只修改目標單一欄位，驗證該欄位必定進入 hashSimState。
   */
  const FIELD_MUTATIONS: Readonly<Record<string, (base: SimState) => SimState>> = {
    frame: (b) => ({ ...b, frame: b.frame + 1 }),
    hitstopFrames: (b) => ({ ...b, hitstopFrames: b.hitstopFrames + 1 }),
    hitstopJumpReleased: (b) => ({ ...b, hitstopJumpReleased: !b.hitstopJumpReleased }),
    'rng.seed': (b) => ({ ...b, rng: { ...b.rng, seed: b.rng.seed + 1 } }),
    'rng.state': (b) => ({ ...b, rng: nextRng(b.rng).rng }),
    prevInputMask: (b) => ({ ...b, prevInputMask: INPUT_BITS.LEFT }),
    'inputBuffer.action': (b) => ({
      ...b,
      inputBuffer: { ...b.inputBuffer, action: 'swap1' },
    }),
    'inputBuffer.ttl': (b) => ({
      ...b,
      inputBuffer: { ...b.inputBuffer, ttl: b.inputBuffer.ttl + 1 },
    }),
    'inputBuffer.pressedFrame': (b) => ({
      ...b,
      inputBuffer: { ...b.inputBuffer, pressedFrame: b.inputBuffer.pressedFrame + 1 },
    }),
    inCombat: (b) => ({ ...b, inCombat: !b.inCombat }),
    nextAttackInstanceId: (b) => ({
      ...b,
      nextAttackInstanceId: b.nextAttackInstanceId + 1,
    }),
    nextMarkerId: (b) => ({
      ...b,
      nextMarkerId: b.nextMarkerId + 1,
    }),
    markers: (b) => ({
      ...b,
      markers: [
        createMarkerPoint(
          b.markers[0].id,
          b.markers[0].x + 1,
          b.markers[0].y,
          b.markers[0].usesLeft,
          b.markers[0].placedFrame,
          b.markers[0].slot,
        ),
        b.markers[1],
      ],
    }),
    'spawn.x': (b) => ({ ...b, spawn: { ...b.spawn, x: b.spawn.x + 1 } }),
    'spawn.y': (b) => ({ ...b, spawn: { ...b.spawn, y: b.spawn.y + 1 } }),
    'player.state': (b) => ({ ...b, player: { ...b.player, state: 'Run' } }),
    'player.stateFrame': (b) => ({
      ...b,
      player: { ...b.player, stateFrame: b.player.stateFrame + 1 },
    }),
    'player.x': (b) => ({ ...b, player: { ...b.player, x: b.player.x + 1 } }),
    'player.y': (b) => ({ ...b, player: { ...b.player, y: b.player.y + 1 } }),
    'player.vx': (b) => ({ ...b, player: { ...b.player, vx: b.player.vx + 1 } }),
    'player.vy': (b) => ({ ...b, player: { ...b.player, vy: b.player.vy + 1 } }),
    'player.width': (b) => ({
      ...b,
      player: { ...b.player, width: b.player.width + 1 },
    }),
    'player.height': (b) => ({
      ...b,
      player: { ...b.player, height: b.player.height + 1 },
    }),
    'player.facing': (b) => ({
      ...b,
      player: { ...b.player, facing: b.player.facing === 1 ? -1 : 1 },
    }),
    'player.hp': (b) => ({ ...b, player: { ...b.player, hp: b.player.hp - 1 } }),
    'player.invulnFrames': (b) => ({
      ...b,
      player: { ...b.player, invulnFrames: b.player.invulnFrames + 1 },
    }),
    'player.onGround': (b) => ({
      ...b,
      player: { ...b.player, onGround: !b.player.onGround },
    }),
    'player.onWallLeft': (b) => ({
      ...b,
      player: { ...b.player, onWallLeft: !b.player.onWallLeft },
    }),
    'player.onWallRight': (b) => ({
      ...b,
      player: { ...b.player, onWallRight: !b.player.onWallRight },
    }),
    'player.coyoteFrames': (b) => ({
      ...b,
      player: { ...b.player, coyoteFrames: b.player.coyoteFrames + 1 },
    }),
    'player.jumpCutApplied': (b) => ({
      ...b,
      player: { ...b.player, jumpCutApplied: !b.player.jumpCutApplied },
    }),
    'player.wallJumpLockFrames': (b) => ({
      ...b,
      player: { ...b.player, wallJumpLockFrames: b.player.wallJumpLockFrames + 1 },
    }),
    'player.wallJumpLockDir': (b) => ({
      ...b,
      player: { ...b.player, wallJumpLockDir: -1 },
    }),
    'player.hitAttackInstanceIds': (b) => ({
      ...b,
      player: { ...b.player, hitAttackInstanceIds: [101, 203] },
    }),
    'player.melee.phase': (b) => ({
      ...b,
      player: { ...b.player, melee: { ...b.player.melee, phase: 'recovery' } },
    }),
    'player.melee.direction': (b) => ({
      ...b,
      player: { ...b.player, melee: { ...b.player.melee, direction: 'up' } },
    }),
    'player.melee.comboStep': (b) => ({
      ...b,
      player: { ...b.player, melee: { ...b.player.melee, comboStep: b.player.melee.comboStep + 1 } },
    }),
    'player.melee.attackInstanceId': (b) => ({
      ...b,
      player: {
        ...b.player,
        melee: { ...b.player.melee, attackInstanceId: b.player.melee.attackInstanceId + 1 },
      },
    }),
    'player.melee.comboQueued': (b) => ({
      ...b,
      player: {
        ...b.player,
        melee: { ...b.player.melee, comboQueued: !b.player.melee.comboQueued },
      },
    }),
    'player.melee.downBounceApplied': (b) => ({
      ...b,
      player: {
        ...b.player,
        melee: { ...b.player.melee, downBounceApplied: !b.player.melee.downBounceApplied },
      },
    }),
    'player.melee.hitTargetIds': (b) => ({
      ...b,
      player: { ...b.player, melee: { ...b.player.melee, hitTargetIds: [11, 23] } },
    }),
    'player.dash.phase': (b) => ({
      ...b,
      player: { ...b.player, dash: { ...b.player.dash, phase: 'recovery' } },
    }),
    'player.dash.direction': (b) => ({
      ...b,
      player: { ...b.player, dash: { ...b.player.dash, direction: -1 } },
    }),
    'player.dash.iDashCooldownFrames': (b) => ({
      ...b,
      player: {
        ...b.player,
        dash: { ...b.player.dash, iDashCooldownFrames: b.player.dash.iDashCooldownFrames + 1 },
      },
    }),
    'player.dash.normalDashCooldownFrames': (b) => ({
      ...b,
      player: {
        ...b.player,
        dash: {
          ...b.player.dash,
          normalDashCooldownFrames: b.player.dash.normalDashCooldownFrames + 1,
        },
      },
    }),
    'player.dash.airNormalDashUsesLeft': (b) => ({
      ...b,
      player: {
        ...b.player,
        dash: {
          ...b.player.dash,
          airNormalDashUsesLeft: b.player.dash.airNormalDashUsesLeft + 1,
        },
      },
    }),
    'player.activeHitboxes': (b) => ({
      ...b,
      player: {
        ...b.player,
        activeHitboxes: [
          createAttackHitbox(
            {
              ...b.player.activeHitboxes[0].box,
              x: b.player.activeHitboxes[0].box.x + 1,
            },
            b.player.activeHitboxes[0].damage,
            b.player.activeHitboxes[0].attackInstanceId,
            b.player.activeHitboxes[0].direction,
            b.player.activeHitboxes[0].comboStep,
          ),
        ],
      },
    }),
    'player.placeMarkerCooldownFrames': (b) => ({
      ...b,
      player: {
        ...b.player,
        placeMarkerCooldownFrames: b.player.placeMarkerCooldownFrames + 1,
      },
    }),
    'player.swap.intervalFrames': (b) => ({
      ...b,
      player: {
        ...b.player,
        swap: { ...b.player.swap, intervalFrames: b.player.swap.intervalFrames + 1 },
      },
    }),
    'player.swap.targetMarkerId': (b) => ({
      ...b,
      player: {
        ...b.player,
        swap: { ...b.player.swap, targetMarkerId: b.player.swap.targetMarkerId + 1 },
      },
    }),
    'player.swap.originX': (b) => ({
      ...b,
      player: {
        ...b.player,
        swap: { ...b.player.swap, originX: b.player.swap.originX + 1 },
      },
    }),
    'player.swap.originY': (b) => ({
      ...b,
      player: {
        ...b.player,
        swap: { ...b.player.swap, originY: b.player.swap.originY + 1 },
      },
    }),
    'player.swap.originFootX': (b) => ({
      ...b,
      player: {
        ...b.player,
        swap: { ...b.player.swap, originFootX: b.player.swap.originFootX + 1 },
      },
    }),
    'player.swap.originFootY': (b) => ({
      ...b,
      player: {
        ...b.player,
        swap: { ...b.player.swap, originFootY: b.player.swap.originFootY + 1 },
      },
    }),
    'player.swap.targetX': (b) => ({
      ...b,
      player: {
        ...b.player,
        swap: { ...b.player.swap, targetX: b.player.swap.targetX + 1 },
      },
    }),
    'player.swap.targetY': (b) => ({
      ...b,
      player: {
        ...b.player,
        swap: { ...b.player.swap, targetY: b.player.swap.targetY + 1 },
      },
    }),
    'player.swap.savedVx': (b) => ({
      ...b,
      player: {
        ...b.player,
        swap: { ...b.player.swap, savedVx: b.player.swap.savedVx + 1 },
      },
    }),
    'player.swap.savedVy': (b) => ({
      ...b,
      player: {
        ...b.player,
        swap: { ...b.player.swap, savedVy: b.player.swap.savedVy + 1 },
      },
    }),
    'player.swap.movedToTarget': (b) => ({
      ...b,
      player: {
        ...b.player,
        swap: { ...b.player.swap, movedToTarget: !b.player.swap.movedToTarget },
      },
    }),
    'player.swap.hazardHitApplied': (b) => ({
      ...b,
      player: {
        ...b.player,
        swap: { ...b.player.swap, hazardHitApplied: !b.player.swap.hazardHitApplied },
      },
    }),
    'player.swap.pendingHit': (b) => ({
      ...b,
      player: {
        ...b.player,
        swap: { ...b.player.swap, pendingHit: !b.player.swap.pendingHit },
      },
    }),
    'player.swap.pendingHitFatal': (b) => ({
      ...b,
      player: {
        ...b.player,
        swap: { ...b.player.swap, pendingHitFatal: !b.player.swap.pendingHitFatal },
      },
    }),
    'player.swap.pendingKnockbackDir': (b) => ({
      ...b,
      player: {
        ...b.player,
        swap: { ...b.player.swap, pendingKnockbackDir: 1 },
      },
    }),
    'boss.x': (b) => ({ ...b, boss: { ...b.boss, x: b.boss.x + 1 } }),
    'boss.y': (b) => ({ ...b, boss: { ...b.boss, y: b.boss.y + 1 } }),
    'boss.width': (b) => ({ ...b, boss: { ...b.boss, width: b.boss.width + 1 } }),
    'boss.height': (b) => ({ ...b, boss: { ...b.boss, height: b.boss.height + 1 } }),
    'boss.facing': (b) => ({
      ...b,
      boss: { ...b.boss, facing: b.boss.facing === 1 ? -1 : 1 },
    }),
    'boss.hp': (b) => ({ ...b, boss: { ...b.boss, hp: b.boss.hp - 1 } }),
    'boss.maxHp': (b) => ({ ...b, boss: { ...b.boss, maxHp: b.boss.maxHp + 1 } }),
    'boss.phase': (b) => ({ ...b, boss: { ...b.boss, phase: 'recovery' } }),
    'boss.phaseFrame': (b) => ({ ...b, boss: { ...b.boss, phaseFrame: b.boss.phaseFrame + 1 } }),
    'boss.currentMove': (b) => ({ ...b, boss: { ...b.boss, currentMove: 'landing_trap' } }),
    'boss.lastScheduledMove': (b) => ({
      ...b,
      boss: { ...b.boss, lastScheduledMove: 'marker_wipe_wave' },
    }),
    'boss.segmentIndex': (b) => ({
      ...b,
      boss: { ...b.boss, segmentIndex: b.boss.segmentIndex + 1 },
    }),
    'boss.attackInstanceId': (b) => ({
      ...b,
      boss: { ...b.boss, attackInstanceId: b.boss.attackInstanceId + 1 },
    }),
    'boss.targetX': (b) => ({ ...b, boss: { ...b.boss, targetX: b.boss.targetX + 1 } }),
    'boss.targetY': (b) => ({ ...b, boss: { ...b.boss, targetY: b.boss.targetY + 1 } }),
    'boss.markerWipeApplied': (b) => ({
      ...b,
      boss: { ...b.boss, markerWipeApplied: !b.boss.markerWipeApplied },
    }),
    'boss.hitByAttackInstanceIds': (b) => ({
      ...b,
      boss: { ...b.boss, hitByAttackInstanceIds: [1, 3] },
    }),
  };

  it('編譯期鍵集合與執行期 SimState 所有葉節點／陣列欄位完全一致（新增未納入雜湊欄位時必失敗）', () => {
    const initialState = createInitialSimState(frozenGoldenConfig, 1);
    const richBase = createRichBaseState();
    const testedPaths = Object.keys(FIELD_MUTATIONS).sort();

    // 確認所有層級型別鍵皆與真實狀態一致
    expect(Object.keys(initialState).sort()).toEqual(
      Object.keys(EXPECTED_SIM_STATE_KEYS).sort(),
    );
    expect(Object.keys(initialState.rng).sort()).toEqual(
      Object.keys(EXPECTED_RNG_STATE_KEYS).sort(),
    );
    expect(Object.keys(initialState.inputBuffer).sort()).toEqual(
      Object.keys(EXPECTED_INPUT_BUFFER_KEYS).sort(),
    );
    expect(Object.keys(initialState.spawn).sort()).toEqual(
      Object.keys(EXPECTED_SPAWN_POINT_KEYS).sort(),
    );
    expect(Object.keys(initialState.player).sort()).toEqual(
      Object.keys(EXPECTED_PLAYER_STATE_KEYS).sort(),
    );
    expect(Object.keys(initialState.player.melee).sort()).toEqual(
      Object.keys(EXPECTED_PLAYER_MELEE_KEYS).sort(),
    );
    expect(Object.keys(initialState.player.dash).sort()).toEqual(
      Object.keys(EXPECTED_PLAYER_DASH_KEYS).sort(),
    );
    expect(Object.keys(initialState.player.swap).sort()).toEqual(
      Object.keys(EXPECTED_PLAYER_SWAP_KEYS).sort(),
    );
    expect(Object.keys(richBase.markers[0]).sort()).toEqual(
      Object.keys(EXPECTED_MARKER_POINT_KEYS).sort(),
    );
    expect(Object.keys(initialState.boss).sort()).toEqual(
      Object.keys(EXPECTED_BOSS_STATE_KEYS).sort(),
    );

    // 執行期遞迴列舉真實 SimState（初始狀態與完整狀態），雙向斷言零遺漏、零幽靈鍵
    expect(collectStateFieldPaths(initialState).sort()).toEqual(testedPaths);
    expect(collectStateFieldPaths(richBase).sort()).toEqual(testedPaths);
    expect(findUntestedFieldPaths(initialState, testedPaths)).toEqual([]);
    expect(findUntestedFieldPaths(richBase, testedPaths)).toEqual([]);

    // 防呆反證：若日後新增欄位（例如 player.futureField）但未登記測試與雜湊，檢查器必回報該欄位
    const simulatedFutureState = {
      ...richBase,
      player: {
        ...richBase.player,
        futureField: 1,
      },
    };
    expect(findUntestedFieldPaths(simulatedFutureState, testedPaths)).toEqual([
      'player.futureField',
    ]);
  });

  it('逐一修改 SimState 與 PlayerState 每個欄位（含巢狀與陣列），每項改動都會改變雜湊且互不碰撞', () => {
    const base = createRichBaseState();
    const baseHash = hashSimState(base);
    const seenHashes = new Map<string, string>([[baseHash, '<base>']]);

    const fieldPaths = Object.keys(FIELD_MUTATIONS).sort();
    for (let i = 0; i < fieldPaths.length; i++) {
      const path = fieldPaths[i];
      const mutated = FIELD_MUTATIONS[path](base);
      const mutatedHash = hashSimState(mutated);

      expect(mutatedHash, `欄位「${path}」修改後雜湊未改變`).not.toBe(baseHash);
      expect(
        seenHashes.has(mutatedHash),
        `欄位「${path}」與「${seenHashes.get(mutatedHash) ?? ''}」產生雜湊碰撞`,
      ).toBe(false);
      seenHashes.set(mutatedHash, path);
    }

    expect(seenHashes.size).toBe(fieldPaths.length + 1);
  });

  it('陣列欄位 hitAttackInstanceIds 的空陣列、長度、元素值與順序改變皆產生不同雜湊', () => {
    const base = createRichBaseState();
    const arrayCases: readonly (readonly number[])[] = [
      [],
      [101],
      [102],
      [101, 202],
      [202, 101],
      [101, 202, 303],
    ];
    const hashes = arrayCases.map((ids) =>
      hashSimState({
        ...base,
        player: {
          ...base.player,
          hitAttackInstanceIds: ids,
        },
      }),
    );
    expect(new Set(hashes).size).toBe(arrayCases.length);
  });

  it('巢狀欄位 inputBuffer.action 所有合法動作值（含 swap1／swap2／null）皆產生不同雜湊', () => {
    const base = createRichBaseState();
    const actions: readonly BufferedAction[] = ['swap1', 'swap2', 'dash', 'jump', 'attack'];
    const hashes = actions.map((action) =>
      hashSimState({
        ...base,
        inputBuffer: {
          action,
          ttl: 4,
          pressedFrame: 22,
        },
      }),
    );
    const emptyBufferHash = hashSimState({
      ...base,
      inputBuffer: {
        action: null,
        ttl: 0,
        pressedFrame: -1,
      },
    });
    expect(new Set([emptyBufferHash, ...hashes]).size).toBe(actions.length + 1);
  });

  it('陣列欄位 activeHitboxes 的空陣列與各屬性（座標、尺寸、傷害、ID、方向、段數）改變皆產生不同雜湊', () => {
    const base = createRichBaseState();
    const hb = base.player.activeHitboxes[0];
    const hitboxCases: readonly (readonly AttackHitbox[])[] = [
      [],
      [hb],
      [{ ...hb, box: { ...hb.box, x: hb.box.x + 1 } }],
      [{ ...hb, box: { ...hb.box, y: hb.box.y + 1 } }],
      [{ ...hb, box: { ...hb.box, width: hb.box.width + 1 } }],
      [{ ...hb, box: { ...hb.box, height: hb.box.height + 1 } }],
      [{ ...hb, damage: hb.damage + 1 }],
      [{ ...hb, attackInstanceId: hb.attackInstanceId + 1 }],
      [{ ...hb, direction: 'down' }],
      [{ ...hb, comboStep: hb.comboStep + 1 }],
    ];
    const hashes = hitboxCases.map((activeHitboxes) =>
      hashSimState({
        ...base,
        player: {
          ...base.player,
          activeHitboxes,
        },
      }),
    );
    expect(new Set(hashes).size).toBe(hitboxCases.length);
  });

  it('陣列欄位 markers 的空陣列、長度、順序與各屬性（id、slot、x、y、usesLeft、placedFrame）改變皆產生不同雜湊', () => {
    const base = createRichBaseState();
    const m0 = base.markers[0];
    const m1 = base.markers[1];
    const markerCases: readonly (readonly MarkerPoint[])[] = [
      [],
      [m0],
      [m0, m1],
      [m1, m0],
      [{ ...m0, id: m0.id + 10 }, m1],
      [{ ...m0, slot: 2 }, m1],
      [{ ...m0, x: m0.x + 1 }, m1],
      [{ ...m0, y: m0.y + 1 }, m1],
      [{ ...m0, usesLeft: m0.usesLeft + 1 }, m1],
      [{ ...m0, placedFrame: m0.placedFrame + 1 }, m1],
    ];
    const hashes = markerCases.map((markers) =>
      hashSimState({
        ...base,
        markers,
      }),
    );
    expect(new Set(hashes).size).toBe(markerCases.length);
  });

  it('Boss 狀態枚舉欄位（phase／currentMove／lastScheduledMove）與 hitByAttackInstanceIds 陣列皆產生不同雜湊', () => {
    const base = createRichBaseState();
    const phases: readonly BossPhase[] = [
      'opening',
      'telegraph',
      'active',
      'segment_gap',
      'recovery',
      'dead',
    ];
    const phaseHashes = phases.map((phase) =>
      hashSimState({ ...base, boss: { ...base.boss, phase } }),
    );
    expect(new Set(phaseHashes).size).toBe(phases.length);

    const moves: readonly (BossMoveId | null)[] = [
      null,
      'floor_sweep',
      'triple_dash',
      'marker_wipe_wave',
      'landing_trap',
      'ultimate_recovery',
    ];
    const currentMoveHashes = moves.map((currentMove) =>
      hashSimState({ ...base, boss: { ...base.boss, currentMove } }),
    );
    expect(new Set(currentMoveHashes).size).toBe(moves.length);

    const lastMoveHashes = moves.map((lastScheduledMove) =>
      hashSimState({ ...base, boss: { ...base.boss, lastScheduledMove } }),
    );
    expect(new Set(lastMoveHashes).size).toBe(moves.length);

    const hitIdCases: readonly (readonly number[])[] = [[], [1], [2], [1, 2], [2, 1], [1, 2, 3]];
    const hitIdHashes = hitIdCases.map((hitByAttackInstanceIds) =>
      hashSimState({ ...base, boss: { ...base.boss, hitByAttackInstanceIds } }),
    );
    expect(new Set(hitIdHashes).size).toBe(hitIdCases.length);
  });
});
