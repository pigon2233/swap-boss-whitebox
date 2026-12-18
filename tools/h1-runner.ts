// tools/h1-runner.ts｜H1 批次驗證工具（GDD 第 7.2、7.3、10.8 節）。
// 設計硬規則：
// - 完全不修改 src/sim/**，透過既有純函式 step()、createInitialSimState()、createRoomFromConfig() 與 T-15 TelemetryCollector 驅動。
// - 支援兩大模式：
//   1. 原型矩陣模式（4 套候選佈局 × 5 個 Boss 原型 × N 輪，seed = baseSeed + i）
//   2. 標準隨機排程模式（4 套候選佈局 × N 輪，使用 config.boss.scheduleWeights = [3, 3, 2, 2]，驗證不同種子產生不同出招順序）
// - 100% 確定性：同種子同佈局兩次執行結果完全一致；所有除法與比率安全防呆，零 NaN／Infinity。

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  aggregateTelemetryRounds,
  createTelemetryCollector,
  TELEMETRY_BOSS_MOVES,
  type TelemetryAggregateSummary,
  type TelemetryRoundReport,
} from '../src/debug/telemetry';
import { getBossMoveSpec, type BossMoveId } from '../src/sim/boss/moves';
import { parseTunablesJson, type TunablesConfig } from '../src/sim/config';
import { assertSafeInteger } from '../src/sim/fixed';
import { createMarkerPoint, type MarkerPoint, type MarkerSlot } from '../src/sim/marker';
import {
  assertSimStateIntegers,
  createInitialSimState,
  type SimState,
} from '../src/sim/state';
import { step } from '../src/sim/step';
import { createRoomFromConfig, type WorldData } from '../src/sim/world';
import { decideH1PlayerInput } from '../tests/fixtures/h1-script';

/** H1 候選佈局單一紀錄點規格（座標為定點整數，1px = 256 單位）。 */
export interface H1LayoutMarkerSpec {
  readonly slot: MarkerSlot;
  readonly x: number;
  readonly y: number;
  readonly label: string;
}

/** H1 單一候選佈局規格（玩家起始站位＋兩個固定槽位紀錄點）。 */
export interface H1CandidateLayout {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly playerSpawn: {
    readonly x: number;
    readonly y: number;
  };
  readonly markers: readonly H1LayoutMarkerSpec[];
}

/** H1 批次驗證設定檔結構（對應 tests/fixtures/h1-layouts.json）。 */
export interface H1LayoutsFixture {
  readonly version: number;
  readonly note: string;
  readonly baseSeed: number;
  readonly roundsPerCase: number;
  readonly prototypeDurationFrames: number;
  readonly standardDurationFrames: number;
  readonly layouts: readonly H1CandidateLayout[];
}

/** 玩家反應腳本函式簽章（純唯讀 SimState → InputMask）。 */
export type H1PlayerScriptFn = (state: SimState, config: TunablesConfig) => number;

/** 單輪模擬執行結果。 */
export interface H1SingleRoundResult {
  readonly roundIndex: number;
  readonly seed: number;
  readonly layoutId: string;
  readonly mode: 'prototype' | 'standard';
  readonly targetPrototype: BossMoveId | null;
  readonly framesSimulated: number;
  readonly bossMoveSequence: readonly BossMoveId[];
  readonly telemetry: TelemetryRoundReport;
}

/** 原型矩陣單一儲存格（單一佈局 × 單一 Boss 原型 × N 輪彙總）。 */
export interface H1PrototypeCellResult {
  readonly layoutId: string;
  readonly layoutName: string;
  readonly prototype: BossMoveId;
  readonly roundsCount: number;
  readonly baseSeed: number;
  readonly rounds: readonly H1SingleRoundResult[];
  readonly summary: TelemetryAggregateSummary;
  /** 該儲存格 10 輪合計所有受擊次數。 */
  readonly totalHitsTaken: number;
  /** 該儲存格 10 輪中由該目標原型招式本身造成的命中次數（ultimate_recovery 依 GDD §10.7 恆為 0）。 */
  readonly prototypeHitsTaken: number;
  /** 該儲存格 10 輪合計總扣血。 */
  readonly totalDamageTaken: number;
  /** 該儲存格 10 輪合計連鎖吃招次數。 */
  readonly totalChainHits: number;
  /** 該儲存格 10 輪中有受傷的輪數。 */
  readonly damagedRounds: number;
  /** 該儲存格 10 輪中零受傷的輪數。 */
  readonly zeroDamageRounds: number;
  /** 該儲存格 10 輪彙總之 H2 換位占比（0..1）。 */
  readonly h2SwapDodgeRatio: number;
  /** 該儲存格 10 輪彙總之 H2 換位占比百分比（0..100）。 */
  readonly h2SwapDodgePercent: number;
  /** 該儲存格 10 輪對 Boss 累計造成傷害（可觀測 ultimate_recovery 輸出窗口效益）。 */
  readonly totalBossDamageDealt: number;
}

/** 標準隨機排程模式下單一佈局之 N 輪彙總結果。 */
export interface H1StandardLayoutResult {
  readonly layoutId: string;
  readonly layoutName: string;
  readonly roundsCount: number;
  readonly baseSeed: number;
  readonly rounds: readonly H1SingleRoundResult[];
  readonly summary: TelemetryAggregateSummary;
  readonly distinctMoveSequenceCount: number;
  readonly damagedRounds: number;
  readonly zeroDamageRounds: number;
}

/** H1 假說通過判定（嚴格依 GDD 第 7.2、10.8 節）。 */
export interface H1Verdict {
  /** 嚴格五原型判定：沒有任何單一套佈局零受傷通殺全部 5 原型，且 5 原型列各自至少有一套佈局於測試中受傷。 */
  readonly passed: boolean;
  /** 四個具傷害判定原型（排除 0 傷害無判定框之 ultimate_recovery）是否皆至少有一套佈局受傷。 */
  readonly passedDamagingPrototypes: boolean;
  /** 條件 A：沒有任何單一套佈局能在 N 輪中零受傷通過全部 5 個原型。 */
  readonly noSingleLayoutZeroDamageAllFive: boolean;
  /** 條件 B（全 5 原型列）：每個原型列至少有一套佈局在 N 輪測試中有受傷（totalHitsTaken > 0）。 */
  readonly everyPrototypeHasFailureLayout: boolean;
  /** 條件 B'（4 攻擊原型本身命中）：floor_sweep／triple_dash／marker_wipe_wave／landing_trap 各自至少有一套佈局被該招本身命中。 */
  readonly everyDamagingPrototypeHasFailureLayout: boolean;
  /** 零受傷通殺全部 5 個原型的佈局 ID 清單（空陣列表示無最優無解佈點）。 */
  readonly zeroDamageLayouts: readonly string[];
  /** 在全部 4 套佈局中 0 受傷的原型 ID 清單。 */
  readonly zeroFailurePrototypes: readonly BossMoveId[];
  /** 在全部 4 套佈局中 0 命中的具傷害原型 ID 清單。 */
  readonly zeroFailureDamagingPrototypes: readonly BossMoveId[];
  /** 人類可讀之判定摘要說明（繁體中文）。 */
  readonly summaryText: string;
}

/** 完整 H1 批次驗證報告。 */
export interface H1BatchReport {
  readonly baseSeed: number;
  readonly roundsPerCase: number;
  readonly prototypeDurationFrames: number;
  readonly standardDurationFrames: number;
  readonly layouts: readonly H1CandidateLayout[];
  readonly prototypes: readonly BossMoveId[];
  readonly prototypeMatrix: readonly H1PrototypeCellResult[];
  readonly standardSchedule: readonly H1StandardLayoutResult[];
  readonly verdict: H1Verdict;
  readonly standardVerdict: H1Verdict;
}

/** 執行 H1 批次驗證的可選參數（未提供時由 fixtures／config 讀取預設值）。 */
export interface RunH1BatchOptions {
  readonly config?: TunablesConfig;
  readonly fixture?: H1LayoutsFixture;
  readonly baseSeed?: number;
  readonly roundsPerCase?: number;
  readonly prototypeDurationFrames?: number;
  readonly standardDurationFrames?: number;
  readonly playerScript?: H1PlayerScriptFn;
}

/** 具備傷害判定框的四個攻擊原型固定清單（ultimate_recovery 依 GDD §10.7 為 0 傷害無判定框）。 */
export const DAMAGING_BOSS_PROTOTYPES: readonly BossMoveId[] = [
  'floor_sweep',
  'triple_dash',
  'marker_wipe_wave',
  'landing_trap',
];

/** Boss 五招繁體中文顯示名稱（供結果表輸出）。 */
export const BOSS_MOVE_LABELS: Readonly<Record<BossMoveId, string>> = {
  floor_sweep: '全場地板掃擊',
  triple_dash: '連三段突進',
  marker_wipe_wave: '抹點震波',
  landing_trap: '落點陷阱',
  ultimate_recovery: '大招收招硬直',
};

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(CURRENT_DIR, '..');
const DEFAULT_TUNABLES_PATH = resolve(PROJECT_ROOT, 'config', 'tunables.json');
const DEFAULT_LAYOUTS_PATH = resolve(PROJECT_ROOT, 'tests', 'fixtures', 'h1-layouts.json');

/** 從磁碟讀取並驗證 config/tunables.json。 */
export function loadDefaultTunablesConfig(path = DEFAULT_TUNABLES_PATH): TunablesConfig {
  const raw = readFileSync(path, { encoding: 'utf8' });
  return parseTunablesJson(raw);
}

/** 驗證 H1 佈局設定檔內所有數值皆為安全整數且槽位合法。 */
export function validateH1LayoutsFixture(fixture: H1LayoutsFixture): H1LayoutsFixture {
  assertSafeInteger(fixture.version, 'h1Layouts.version');
  assertSafeInteger(fixture.baseSeed, 'h1Layouts.baseSeed');
  const rounds = assertSafeInteger(fixture.roundsPerCase, 'h1Layouts.roundsPerCase');
  const protoFrames = assertSafeInteger(
    fixture.prototypeDurationFrames,
    'h1Layouts.prototypeDurationFrames',
  );
  const stdFrames = assertSafeInteger(
    fixture.standardDurationFrames,
    'h1Layouts.standardDurationFrames',
  );

  if (rounds <= 0) {
    throw new Error(`h1Layouts.roundsPerCase 必須為正整數，實際值：${rounds}`);
  }
  if (protoFrames <= 0 || stdFrames <= 0) {
    throw new Error(
      `模擬幀數必須為正整數：prototype=${protoFrames}, standard=${stdFrames}`,
    );
  }
  if (fixture.layouts.length === 0) {
    throw new Error('h1Layouts.layouts 不可為空');
  }

  for (let i = 0; i < fixture.layouts.length; i++) {
    const layout = fixture.layouts[i];
    assertSafeInteger(layout.playerSpawn.x, `layouts[${i}].playerSpawn.x`);
    assertSafeInteger(layout.playerSpawn.y, `layouts[${i}].playerSpawn.y`);
    if (layout.markers.length !== 2) {
      throw new Error(
        `佈局 ${layout.id} 必須定義 2 顆紀錄點（#1 與 #2），實際數量：${layout.markers.length}`,
      );
    }
    const seenSlots = new Set<number>();
    for (let j = 0; j < layout.markers.length; j++) {
      const m = layout.markers[j];
      if (m.slot !== 1 && m.slot !== 2) {
        throw new Error(`佈局 ${layout.id} 紀錄點槽位必須為 1 或 2，實際值：${String(m.slot)}`);
      }
      if (seenSlots.has(m.slot)) {
        throw new Error(`佈局 ${layout.id} 包含重複槽位 #${m.slot}`);
      }
      seenSlots.add(m.slot);
      assertSafeInteger(m.x, `layouts[${i}].markers[${j}].x`);
      assertSafeInteger(m.y, `layouts[${i}].markers[${j}].y`);
    }
  }

  return fixture;
}

/** 從磁碟讀取並驗證 tests/fixtures/h1-layouts.json。 */
export function loadH1LayoutsFixture(path = DEFAULT_LAYOUTS_PATH): H1LayoutsFixture {
  const raw = readFileSync(path, { encoding: 'utf8' });
  const parsed = JSON.parse(raw) as H1LayoutsFixture;
  return validateH1LayoutsFixture(parsed);
}

/**
 * 依據候選佈局建立批次初始 SimState（GDD 第 10.8 節）：
 * - 直接設定玩家起始站位與 #1／#2 兩顆固定槽位紀錄點，不消耗放置冷卻（placeMarkerCooldownFrames = 0）。
 * - 若 targetPrototype === 'ultimate_recovery'，將初始 Boss 置於 floor_sweep 後搖到期邊界，
 *   使第 0 幀經由既有排程器合法轉入 ultimate_recovery（90F 收招硬直）並發出標準遙測事件，
 *   之後再依標準權重與該輪 seed 接續後續招式。
 */
export function createH1InitialState(
  layout: H1CandidateLayout,
  seed: number,
  config: TunablesConfig,
  world: WorldData,
  targetPrototype: BossMoveId | null,
): SimState {
  const base = createInitialSimState(
    config,
    seed,
    { x: layout.playerSpawn.x, y: layout.playerSpawn.y },
    world,
  );

  // 依槽位 1 → 2 固定順序建立初始雙紀錄點（#2 id=2 > #1 id=1，故落點陷阱預設鎖定 #2）
  const sortedMarkers = [...layout.markers].sort((a, b) => a.slot - b.slot);
  const initialMarkers: MarkerPoint[] = [];
  for (let i = 0; i < sortedMarkers.length; i++) {
    const spec = sortedMarkers[i];
    initialMarkers.push(
      createMarkerPoint(
        i + 1,
        spec.x,
        spec.y,
        config.marker.usesLeft,
        0,
        spec.slot,
      ),
    );
  }

  let boss = base.boss;
  if (targetPrototype === 'ultimate_recovery') {
    const floorSweepSpec = getBossMoveSpec('floor_sweep', config);
    boss = {
      ...base.boss,
      phase: 'recovery',
      phaseFrame: floorSweepSpec.recoveryFrames,
      currentMove: 'floor_sweep',
      lastScheduledMove: 'floor_sweep',
      segmentIndex: 0,
      attackInstanceId: 0,
      targetX: 0,
      targetY: 0,
      markerWipeApplied: false,
    };
  }

  const nextState: SimState = {
    ...base,
    markers: initialMarkers,
    nextMarkerId: initialMarkers.length + 1,
    boss,
  };
  assertSimStateIntegers(nextState);
  return nextState;
}

/**
 * 依據指定目標原型建構單招強制排程用 TunablesConfig（純函式，不修改原設定）：
 * - floor_sweep / triple_dash / marker_wipe_wave / landing_trap：透過既有 config.boss.scheduleWeights
 *   指定單一招式為正權重 1、其餘為 0（scheduler.ts 內建排除後總權重為 0 時自動退回原權重）。
 * - ultimate_recovery：沿用原始排程權重，使 90F 收招硬直結束後依 seed 接續隨機招式。
 */
export function buildConfigForPrototype(
  baseConfig: TunablesConfig,
  prototype: BossMoveId,
): TunablesConfig {
  if (prototype === 'ultimate_recovery') {
    return baseConfig;
  }

  const weightsMap: Readonly<Record<Exclude<BossMoveId, 'ultimate_recovery'>, readonly number[]>> = {
    floor_sweep: [1, 0, 0, 0],
    triple_dash: [0, 1, 0, 0],
    marker_wipe_wave: [0, 0, 1, 0],
    landing_trap: [0, 0, 0, 1],
  };

  return {
    ...baseConfig,
    boss: {
      ...baseConfig.boss,
      scheduleWeights: weightsMap[prototype],
    },
  };
}

/**
 * 執行單一輪次模擬並透過 T-15 TelemetryCollector 收集完整遙測報告（純確定性）。
 * - 玩家死亡（進入 Dead）或 Boss 被擊敗（phase === 'dead'）時結束該輪並封存，避免白盒自動重置清空原始測試佈局。
 */
export function runH1SingleRound(params: {
  readonly roundIndex: number;
  readonly seed: number;
  readonly layout: H1CandidateLayout;
  readonly config: TunablesConfig;
  readonly world: WorldData;
  readonly durationFrames: number;
  readonly mode: 'prototype' | 'standard';
  readonly targetPrototype: BossMoveId | null;
  readonly playerScript: H1PlayerScriptFn;
}): H1SingleRoundResult {
  const {
    roundIndex,
    seed,
    layout,
    config,
    world,
    durationFrames,
    mode,
    targetPrototype,
    playerScript,
  } = params;

  const effectiveConfig =
    mode === 'prototype' && targetPrototype !== null
      ? buildConfigForPrototype(config, targetPrototype)
      : config;

  let simState = createH1InitialState(layout, seed, effectiveConfig, world, targetPrototype);
  const collector = createTelemetryCollector(effectiveConfig, { seed });
  const bossMoveSequence: BossMoveId[] = [];
  let framesSimulated = 0;

  for (let f = 0; f < durationFrames; f++) {
    const inputMask = playerScript(simState, effectiveConfig);
    const stepResult = step(simState, inputMask, effectiveConfig, { world });
    collector.consumeStep(stepResult, effectiveConfig);

    for (let i = 0; i < stepResult.telemetryEvents.length; i++) {
      const ev = stepResult.telemetryEvents[i];
      if (ev.type === 'boss_move_started') {
        bossMoveSequence.push(ev.move);
      }
    }

    simState = stepResult.state;
    framesSimulated = f + 1;

    if (simState.player.state === 'Dead' || simState.boss.phase === 'dead') {
      break;
    }
  }

  const archived = collector.archiveCurrentRound('manual_archive');
  return {
    roundIndex,
    seed,
    layoutId: layout.id,
    mode,
    targetPrototype,
    framesSimulated,
    bossMoveSequence,
    telemetry: archived,
  };
}

/** 嚴格依 GDD 第 7.2 與 10.8 節判定原型矩陣 H1 通過結果。 */
export function evaluateH1PrototypeVerdict(
  layouts: readonly H1CandidateLayout[],
  prototypes: readonly BossMoveId[],
  cells: readonly H1PrototypeCellResult[],
): H1Verdict {
  const zeroDamageLayouts: string[] = [];
  for (let i = 0; i < layouts.length; i++) {
    const layout = layouts[i];
    let layoutTotalHits = 0;
    for (let c = 0; c < cells.length; c++) {
      if (cells[c].layoutId === layout.id) {
        layoutTotalHits += cells[c].totalHitsTaken;
      }
    }
    if (layoutTotalHits === 0) {
      zeroDamageLayouts.push(layout.id);
    }
  }

  const zeroFailurePrototypes: BossMoveId[] = [];
  for (let p = 0; p < prototypes.length; p++) {
    const proto = prototypes[p];
    let protoAnyFailure = false;
    for (let c = 0; c < cells.length; c++) {
      if (cells[c].prototype === proto && cells[c].totalHitsTaken > 0) {
        protoAnyFailure = true;
        break;
      }
    }
    if (!protoAnyFailure) {
      zeroFailurePrototypes.push(proto);
    }
  }

  const zeroFailureDamagingPrototypes: BossMoveId[] = [];
  for (let p = 0; p < DAMAGING_BOSS_PROTOTYPES.length; p++) {
    const proto = DAMAGING_BOSS_PROTOTYPES[p];
    let protoAnyDirectHit = false;
    for (let c = 0; c < cells.length; c++) {
      if (cells[c].prototype === proto && cells[c].prototypeHitsTaken > 0) {
        protoAnyDirectHit = true;
        break;
      }
    }
    if (!protoAnyDirectHit) {
      zeroFailureDamagingPrototypes.push(proto);
    }
  }

  const noSingleLayoutZeroDamageAllFive = zeroDamageLayouts.length === 0;
  const everyPrototypeHasFailureLayout = zeroFailurePrototypes.length === 0;
  const everyDamagingPrototypeHasFailureLayout = zeroFailureDamagingPrototypes.length === 0;
  const passed = noSingleLayoutZeroDamageAllFive && everyPrototypeHasFailureLayout;
  const passedDamagingPrototypes =
    noSingleLayoutZeroDamageAllFive && everyDamagingPrototypeHasFailureLayout;

  const reasons: string[] = [];
  if (!noSingleLayoutZeroDamageAllFive) {
    reasons.push(`存在零受傷通殺佈局：${zeroDamageLayouts.join(', ')}`);
  }
  if (!everyPrototypeHasFailureLayout) {
    reasons.push(`以下原型在全部佈局皆 0 受傷：${zeroFailurePrototypes.join(', ')}`);
  }
  if (!everyDamagingPrototypeHasFailureLayout) {
    reasons.push(
      `以下具傷害判定原型在全部佈局皆 0 命中：${zeroFailureDamagingPrototypes.join(', ')}`,
    );
  }

  const summaryText = passed
    ? 'H1 通過：沒有任何單一套候選佈局能於 10 輪零受傷通過全部 5 個原型，且全部 5 個原型列皆至少有一套佈局受傷。'
    : `H1 未通過：${reasons.join('；')}。`;

  return {
    passed,
    passedDamagingPrototypes,
    noSingleLayoutZeroDamageAllFive,
    everyPrototypeHasFailureLayout,
    everyDamagingPrototypeHasFailureLayout,
    zeroDamageLayouts,
    zeroFailurePrototypes,
    zeroFailureDamagingPrototypes,
    summaryText,
  };
}

/** 依標準隨機排程結果（每套佈局 10 輪完整戰鬥循環）評估 H1 表現。 */
export function evaluateH1StandardVerdict(
  standardResults: readonly H1StandardLayoutResult[],
): H1Verdict {
  const zeroDamageLayouts: string[] = [];
  for (let i = 0; i < standardResults.length; i++) {
    if (standardResults[i].summary.totalHitsTaken === 0) {
      zeroDamageLayouts.push(standardResults[i].layoutId);
    }
  }

  const zeroFailurePrototypes: BossMoveId[] = [];
  for (let p = 0; p < TELEMETRY_BOSS_MOVES.length; p++) {
    const moveId = TELEMETRY_BOSS_MOVES[p];
    let anyHit = false;
    for (let i = 0; i < standardResults.length; i++) {
      if (standardResults[i].summary.perMove[moveId].hitsTaken > 0) {
        anyHit = true;
        break;
      }
    }
    if (!anyHit) {
      zeroFailurePrototypes.push(moveId);
    }
  }

  const zeroFailureDamagingPrototypes: BossMoveId[] = [];
  for (let p = 0; p < DAMAGING_BOSS_PROTOTYPES.length; p++) {
    const moveId = DAMAGING_BOSS_PROTOTYPES[p];
    let anyHit = false;
    for (let i = 0; i < standardResults.length; i++) {
      if (standardResults[i].summary.perMove[moveId].hitsTaken > 0) {
        anyHit = true;
        break;
      }
    }
    if (!anyHit) {
      zeroFailureDamagingPrototypes.push(moveId);
    }
  }

  const noSingleLayoutZeroDamageAllFive = zeroDamageLayouts.length === 0;
  const everyPrototypeHasFailureLayout = zeroFailurePrototypes.length === 0;
  const everyDamagingPrototypeHasFailureLayout = zeroFailureDamagingPrototypes.length === 0;
  const passed = noSingleLayoutZeroDamageAllFive && everyPrototypeHasFailureLayout;
  const passedDamagingPrototypes =
    noSingleLayoutZeroDamageAllFive && everyDamagingPrototypeHasFailureLayout;

  const summaryText = passedDamagingPrototypes
    ? '標準隨機排程：無零受傷通殺佈局，且 4 個具傷害原型皆至少造成一套佈局吃招（ultimate_recovery 為 0 傷害收招硬直）。'
    : `標準隨機排程未達標：零受傷佈局=[${zeroDamageLayouts.join(', ')}]，0 命中具傷害原型=[${zeroFailureDamagingPrototypes.join(', ')}]。`;

  return {
    passed,
    passedDamagingPrototypes,
    noSingleLayoutZeroDamageAllFive,
    everyPrototypeHasFailureLayout,
    everyDamagingPrototypeHasFailureLayout,
    zeroDamageLayouts,
    zeroFailurePrototypes,
    zeroFailureDamagingPrototypes,
    summaryText,
  };
}

/**
 * 執行完整 H1 批次驗證（原型矩陣 4×5×10 ＋ 標準隨機排程 4×10）。
 */
export function runH1BatchVerification(options?: RunH1BatchOptions): H1BatchReport {
  const config = options?.config ?? loadDefaultTunablesConfig();
  const fixture = validateH1LayoutsFixture(options?.fixture ?? loadH1LayoutsFixture());
  const baseSeed = assertSafeInteger(options?.baseSeed ?? fixture.baseSeed, 'baseSeed');
  const roundsPerCase = assertSafeInteger(
    options?.roundsPerCase ?? config.whitebox.h1BatchRounds ?? fixture.roundsPerCase,
    'roundsPerCase',
  );
  const prototypeDurationFrames = assertSafeInteger(
    options?.prototypeDurationFrames ?? fixture.prototypeDurationFrames,
    'prototypeDurationFrames',
  );
  const standardDurationFrames = assertSafeInteger(
    options?.standardDurationFrames ?? fixture.standardDurationFrames,
    'standardDurationFrames',
  );
  const playerScript = options?.playerScript ?? decideH1PlayerInput;

  const world = createRoomFromConfig(config);
  const prototypes = TELEMETRY_BOSS_MOVES;

  // 1. 原型矩陣模式：每套候選佈局 × 5 個原型 × roundsPerCase 輪（seed = baseSeed + i）
  const prototypeMatrix: H1PrototypeCellResult[] = [];
  for (let l = 0; l < fixture.layouts.length; l++) {
    const layout = fixture.layouts[l];
    for (let p = 0; p < prototypes.length; p++) {
      const proto = prototypes[p];
      const rounds: H1SingleRoundResult[] = [];
      const reports: TelemetryRoundReport[] = [];
      let damagedRounds = 0;

      for (let i = 0; i < roundsPerCase; i++) {
        const seed = assertSafeInteger(baseSeed + i, 'roundSeed');
        const roundResult = runH1SingleRound({
          roundIndex: i + 1,
          seed,
          layout,
          config,
          world,
          durationFrames: prototypeDurationFrames,
          mode: 'prototype',
          targetPrototype: proto,
          playerScript,
        });
        rounds.push(roundResult);
        reports.push(roundResult.telemetry);
        if (roundResult.telemetry.totalHitsTaken > 0) {
          damagedRounds += 1;
        }
      }

      const summary = aggregateTelemetryRounds(reports);
      prototypeMatrix.push({
        layoutId: layout.id,
        layoutName: layout.name,
        prototype: proto,
        roundsCount: roundsPerCase,
        baseSeed,
        rounds,
        summary,
        totalHitsTaken: summary.totalHitsTaken,
        prototypeHitsTaken: summary.perMove[proto].hitsTaken,
        totalDamageTaken: summary.damageTakenTotal,
        totalChainHits: summary.chainHitCount,
        damagedRounds,
        zeroDamageRounds: roundsPerCase - damagedRounds,
        h2SwapDodgeRatio: summary.h2SwapDodgeRatio,
        h2SwapDodgePercent: summary.h2SwapDodgePercent,
        totalBossDamageDealt: summary.damageDealtTotal,
      });
    }
  }

  // 2. 標準隨機排程模式：每套候選佈局 × roundsPerCase 輪（使用 config.boss.scheduleWeights）
  const standardSchedule: H1StandardLayoutResult[] = [];
  for (let l = 0; l < fixture.layouts.length; l++) {
    const layout = fixture.layouts[l];
    const rounds: H1SingleRoundResult[] = [];
    const reports: TelemetryRoundReport[] = [];
    const sequenceSignatures = new Set<string>();
    let damagedRounds = 0;

    for (let i = 0; i < roundsPerCase; i++) {
      const seed = assertSafeInteger(baseSeed + i, 'standardRoundSeed');
      const roundResult = runH1SingleRound({
        roundIndex: i + 1,
        seed,
        layout,
        config,
        world,
        durationFrames: standardDurationFrames,
        mode: 'standard',
        targetPrototype: null,
        playerScript,
      });
      rounds.push(roundResult);
      reports.push(roundResult.telemetry);
      sequenceSignatures.add(roundResult.bossMoveSequence.join('>'));
      if (roundResult.telemetry.totalHitsTaken > 0) {
        damagedRounds += 1;
      }
    }

    const summary = aggregateTelemetryRounds(reports);
    standardSchedule.push({
      layoutId: layout.id,
      layoutName: layout.name,
      roundsCount: roundsPerCase,
      baseSeed,
      rounds,
      summary,
      distinctMoveSequenceCount: sequenceSignatures.size,
      damagedRounds,
      zeroDamageRounds: roundsPerCase - damagedRounds,
    });
  }

  const verdict = evaluateH1PrototypeVerdict(fixture.layouts, prototypes, prototypeMatrix);
  const standardVerdict = evaluateH1StandardVerdict(standardSchedule);

  return {
    baseSeed,
    roundsPerCase,
    prototypeDurationFrames,
    standardDurationFrames,
    layouts: fixture.layouts,
    prototypes,
    prototypeMatrix,
    standardSchedule,
    verdict,
    standardVerdict,
  };
}

/** 將完整 H1 批次報告格式化為易讀之純文字／Markdown 表格（LF 換行）。 */
export function formatH1BatchReport(report: H1BatchReport): string {
  const lines: string[] = [];
  lines.push('================================================================================');
  lines.push('swap-boss-whitebox｜H1 批次驗證工具報告（GDD 第 7.2、10.8 節）');
  lines.push('================================================================================');
  lines.push(
    `種子範圍：seed = ${report.baseSeed}..${report.baseSeed + report.roundsPerCase - 1}（共 ${report.roundsPerCase} 輪／組合）`,
  );
  lines.push(
    `模擬長度：原型矩陣 ${report.prototypeDurationFrames}F（${(report.prototypeDurationFrames / 60).toFixed(1)}s）／標準排程 ${report.standardDurationFrames}F（${(report.standardDurationFrames / 60).toFixed(1)}s）`,
  );
  lines.push('');

  lines.push('## 一、每套佈局 × 每招原型受傷結果表（10 輪彙總）');
  lines.push(
    '| 候選佈局 | Boss 原型 | 受傷輪/總輪 | 命中次數(該招) | 總扣血 | 連鎖吃招 | H2 換位占比 | 換位次 | 對Boss傷害 |',
  );
  lines.push(
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  );

  for (let i = 0; i < report.prototypeMatrix.length; i++) {
    const cell = report.prototypeMatrix[i];
    const moveLabel = `${BOSS_MOVE_LABELS[cell.prototype]} (${cell.prototype})`;
    const layoutLabel = `${cell.layoutName} (${cell.layoutId})`;
    const hitText = `${cell.totalHitsTaken} (${cell.prototypeHitsTaken})`;
    const h2Text = `${cell.h2SwapDodgePercent.toFixed(1)}% (${cell.summary.dodgesByMethod.swap}/${cell.summary.dodgesTotal})`;
    lines.push(
      `| ${layoutLabel} | ${moveLabel} | ${cell.damagedRounds}/${cell.roundsCount} | ${hitText} | ${cell.totalDamageTaken} | ${cell.totalChainHits} | ${h2Text} | ${cell.summary.totalSwaps} | ${cell.totalBossDamageDealt} |`,
    );
  }
  lines.push('');

  lines.push('## 二、標準隨機排程結果表（權重 3:3:2:2，驗證不同種子產生不同出招順序）');
  lines.push(
    '| 候選佈局 | 不同出招序數 | 受傷輪/總輪 | 總命中 | 總扣血 | 連鎖吃招 | 各招吃招 (掃/突/抹/陷/收) | H2 換位占比 | H3 平均延遲 |',
  );
  lines.push(
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  );

  for (let i = 0; i < report.standardSchedule.length; i++) {
    const row = report.standardSchedule[i];
    const s = row.summary;
    const perMoveHits = [
      s.perMove.floor_sweep.hitsTaken,
      s.perMove.triple_dash.hitsTaken,
      s.perMove.marker_wipe_wave.hitsTaken,
      s.perMove.landing_trap.hitsTaken,
      s.perMove.ultimate_recovery.hitsTaken,
    ].join('/');
    const h2Text = `${s.h2SwapDodgePercent.toFixed(1)}% (${s.dodgesByMethod.swap}/${s.dodgesTotal})`;
    const h3Text = `${s.h3SwapLatency.avgFrames.toFixed(2)}F (n=${s.h3SwapLatency.count})`;
    lines.push(
      `| ${row.layoutName} (${row.layoutId}) | ${row.distinctMoveSequenceCount}/${row.roundsCount} | ${row.damagedRounds}/${row.roundsCount} | ${s.totalHitsTaken} | ${s.damageTakenTotal} | ${s.chainHitCount} | ${perMoveHits} | ${h2Text} | ${h3Text} |`,
    );
  }
  lines.push('');

  lines.push('## 三、H1 通過判定（嚴格依 GDD 第 7.2、10.8 節）');
  lines.push(
    `- 原型矩陣總判定（全 5 原型）：${report.verdict.passed ? '【通過 PASS】' : '【未通過 FAIL】'}`,
  );
  lines.push(
    `  - 條件 1（沒有任何單一套佈局零受傷通殺全部 5 原型）：${report.verdict.noSingleLayoutZeroDamageAllFive ? '通過' : '未通過'}（零受傷佈局：${report.verdict.zeroDamageLayouts.length === 0 ? '無' : report.verdict.zeroDamageLayouts.join(', ')}）`,
  );
  lines.push(
    `  - 條件 2（全部 5 個原型列各自至少有一套佈局受傷）：${report.verdict.everyPrototypeHasFailureLayout ? '通過' : '未通過'}（0 受傷原型：${report.verdict.zeroFailurePrototypes.length === 0 ? '無' : report.verdict.zeroFailurePrototypes.join(', ')}）`,
  );
  lines.push(
    `  - 補充檢核（4 個具傷害判定原型本身各自至少命中一套佈局）：${report.verdict.everyDamagingPrototypeHasFailureLayout ? '通過' : '未通過'}（0 命中具傷害原型：${report.verdict.zeroFailureDamagingPrototypes.length === 0 ? '無' : report.verdict.zeroFailureDamagingPrototypes.join(', ')}）`,
  );
  lines.push(`  - 判定摘要：${report.verdict.summaryText}`);
  lines.push(`- 標準排程交叉檢核：${report.standardVerdict.summaryText}`);
  lines.push('================================================================================');

  return `${lines.join('\n')}\n`;
}

/** 判斷目前模組是否為 CLI 直接執行入口（支援 node／tsx／vite-node --script 與 vite-node 直接執行，並排除 Vitest 測試環境）。 */
function isExecutedDirectly(): boolean {
  if (process.env.VITEST) {
    return false;
  }
  const normalizedSelf = resolve(fileURLToPath(import.meta.url)).toLowerCase();
  for (let i = 1; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (!arg || arg.startsWith('-')) {
      continue;
    }
    if (resolve(arg).toLowerCase() === normalizedSelf) {
      return true;
    }
  }
  const argv1 = process.argv[1]?.toLowerCase() ?? '';
  return argv1.includes('vite-node');
}

/** 解析簡易 CLI 參數（支援 --seed=<int>、--rounds=<int>、--json）。 */
function parseCliArgs(argv: readonly string[]): {
  readonly baseSeed?: number;
  readonly roundsPerCase?: number;
  readonly jsonOutput: boolean;
} {
  let baseSeed: number | undefined;
  let roundsPerCase: number | undefined;
  let jsonOutput = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      jsonOutput = true;
    } else if (arg.startsWith('--seed=')) {
      const val = Number(arg.slice('--seed='.length));
      if (!Number.isInteger(val)) {
        throw new Error(`--seed 必須為整數，實際值：${arg}`);
      }
      baseSeed = val;
    } else if (arg.startsWith('--rounds=')) {
      const val = Number(arg.slice('--rounds='.length));
      if (!Number.isInteger(val) || val <= 0) {
        throw new Error(`--rounds 必須為正整數，實際值：${arg}`);
      }
      roundsPerCase = val;
    }
  }

  return { baseSeed, roundsPerCase, jsonOutput };
}

function main(): void {
  const cli = parseCliArgs(process.argv.slice(1));
  const report = runH1BatchVerification({
    baseSeed: cli.baseSeed,
    roundsPerCase: cli.roundsPerCase,
  });
  if (cli.jsonOutput) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatH1BatchReport(report));
  }
}

if (isExecutedDirectly()) {
  main();
}
