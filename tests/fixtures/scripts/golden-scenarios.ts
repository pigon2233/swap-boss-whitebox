// tests/fixtures/scripts/golden-scenarios.ts｜黃金測試共用場景載入器與重播執行器（GDD 第 9.2、10.9 節）。
// 硬規則：黃金測試只讀取凍結設定 tests/fixtures/golden-tunables.json，絕不讀取 config/tunables.json。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  normalizeLineEndings,
  parseTunablesJson,
  type TunablesConfig,
} from '../../../src/sim/config';
import { createDamageSource, type DamageSource } from '../../../src/sim/damage';
import { assertSafeInteger, pxToFixed } from '../../../src/sim/fixed';
import { hashConfig } from '../../../src/sim/hash';
import {
  createInputMask,
  type InputFlags,
  type InputMask,
} from '../../../src/sim/input';
import {
  clonePlainData,
  createReplayRecord,
  replaySimulation,
  type ReplayRecord,
  type ReplayRunResult,
  type ReplayTunableEvent,
} from '../../../src/sim/replay';
import type { SimState } from '../../../src/sim/state';
import {
  aabbCenterX,
  createAabb,
  createRoomBounds,
  createSolidRect,
  createWorld,
  type WorldData,
} from '../../../src/sim/world';

const PROJECT_ROOT = fileURLToPath(new URL('../../..', import.meta.url));

/** 凍結黃金設定檔路徑（不讀 config/tunables.json）。 */
export const GOLDEN_TUNABLES_PATH = resolve(
  PROJECT_ROOT,
  'tests/fixtures/golden-tunables.json',
);

/** 固定輸入腳本目錄。 */
export const SCRIPTS_DIR = resolve(PROJECT_ROOT, 'tests/fixtures/scripts');

/** 黃金測試快照輸出目錄。 */
export const GOLDEN_DIR = resolve(PROJECT_ROOT, 'tests/golden');

/** 黃金場景固定清單。 */
export const GOLDEN_SCENARIO_IDS = [
  'movement-parkour',
  'damage-and-reset',
  'tunables-midrun',
] as const;

export type GoldenScenarioId = (typeof GOLDEN_SCENARIO_IDS)[number];

type ScriptKeyName = keyof InputFlags;

interface ScriptSegment {
  readonly frames: number;
  readonly keys: readonly ScriptKeyName[];
}

interface ScheduledHitSpec {
  readonly frame: number;
  readonly damage: number;
  readonly attackInstanceId: number;
  readonly sourceOffsetXPx: number;
}

interface TunablePatchSpec {
  readonly frame: number;
  readonly playerMove?: Partial<TunablesConfig['player']['move']>;
}

interface ScriptFixtureFile {
  readonly scenarioId: GoldenScenarioId;
  readonly description: string;
  readonly seed: number;
  readonly spawnPx: {
    readonly x: number;
    readonly y: number;
  };
  readonly segments: readonly ScriptSegment[];
  readonly scheduledHits: readonly ScheduledHitSpec[];
  readonly tunablePatches: readonly TunablePatchSpec[];
}

/** 存於 tests/golden/<scenarioId>.golden.json 的黃金雜湊快照格式。 */
export interface GoldenSnapshot {
  readonly version: number;
  readonly scenarioId: GoldenScenarioId;
  readonly description: string;
  readonly seed: number;
  readonly configHash: string;
  readonly finalConfigHash: string;
  readonly frameCount: number;
  readonly initialHash: string;
  readonly finalHash: string;
  readonly frameHashes: readonly string[];
  readonly transitionLines: readonly string[];
}

export interface LoadedGoldenScenario {
  readonly id: GoldenScenarioId;
  readonly description: string;
  readonly world: WorldData;
  readonly initialConfig: TunablesConfig;
  readonly record: ReplayRecord;
  readonly getDamageSources?: (
    frame: number,
    state: SimState,
  ) => readonly DamageSource[] | undefined;
}

/** 載入凍結的 tests/fixtures/golden-tunables.json。 */
export function loadFrozenGoldenConfig(): { raw: string; config: TunablesConfig } {
  const raw = readFileSync(GOLDEN_TUNABLES_PATH, 'utf8');
  const config = parseTunablesJson(raw);
  return { raw, config };
}

/**
 * 建立固定黃金測試白盒房間（純整數定點，平地＋2 座不同高度平台＋左右牆面）。
 * 與日後 T-07 視覺房間解耦，避免白盒房間調整意外破壞既有基礎移動黃金測試。
 */
export function createGoldenTestWorld(): WorldData {
  const bounds = createRoomBounds(0, 0, pxToFixed(1200), pxToFixed(600));
  const floor = createSolidRect(
    'golden-floor',
    'floor',
    createAabb(0, pxToFixed(550), pxToFixed(1200), pxToFixed(50)),
  );
  const lowPlatform = createSolidRect(
    'golden-platform-low',
    'platform',
    createAabb(pxToFixed(220), pxToFixed(450), pxToFixed(180), pxToFixed(20)),
  );
  const highPlatform = createSolidRect(
    'golden-platform-high',
    'platform',
    createAabb(pxToFixed(420), pxToFixed(340), pxToFixed(160), pxToFixed(20)),
  );
  const rightWall = createSolidRect(
    'golden-wall-right',
    'wall',
    createAabb(pxToFixed(700), pxToFixed(100), pxToFixed(40), pxToFixed(450)),
  );
  const leftWall = createSolidRect(
    'golden-wall-left',
    'wall',
    createAabb(pxToFixed(40), pxToFixed(100), pxToFixed(40), pxToFixed(450)),
  );

  return createWorld(bounds, [floor, lowPlatform, highPlatform, rightWall, leftWall]);
}

function expandSegmentsToMasks(segments: readonly ScriptSegment[]): InputMask[] {
  const masks: InputMask[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const frames = assertSafeInteger(seg.frames, `segments[${i}].frames`);
    if (frames < 0) {
      throw new Error(`腳本區段幀數不可為負數：${frames}`);
    }
    const flags: Record<string, boolean> = {};
    for (let j = 0; j < seg.keys.length; j++) {
      flags[seg.keys[j]] = true;
    }
    const mask = createInputMask(flags as InputFlags);
    for (let f = 0; f < frames; f++) {
      masks.push(mask);
    }
  }
  return masks;
}

function buildTunableEventsFromPatches(
  baseConfig: TunablesConfig,
  patches: readonly TunablePatchSpec[],
): ReplayTunableEvent[] {
  const events: ReplayTunableEvent[] = [];
  let runningConfig = clonePlainData(baseConfig);

  for (let i = 0; i < patches.length; i++) {
    const patch = patches[i];
    const nextConfig: TunablesConfig = {
      ...clonePlainData(runningConfig),
      player: {
        ...clonePlainData(runningConfig.player),
        move: {
          ...clonePlainData(runningConfig.player.move),
          ...(patch.playerMove ?? {}),
        },
      },
    };
    runningConfig = nextConfig;
    events.push({
      frame: patch.frame,
      config: nextConfig,
      configHash: hashConfig(nextConfig),
    });
  }

  return events;
}

function createScheduledDamageProvider(
  hits: readonly ScheduledHitSpec[],
): ((frame: number, state: SimState) => readonly DamageSource[] | undefined) | undefined {
  if (hits.length === 0) {
    return undefined;
  }
  const byFrame = new Map<number, ScheduledHitSpec[]>();
  for (let i = 0; i < hits.length; i++) {
    const hit = hits[i];
    const list = byFrame.get(hit.frame) ?? [];
    list.push(hit);
    byFrame.set(hit.frame, list);
  }

  return (frame: number, state: SimState): readonly DamageSource[] | undefined => {
    const list = byFrame.get(frame);
    if (list === undefined || list.length === 0) {
      return undefined;
    }
    const playerBox = {
      x: state.player.x,
      y: state.player.y,
      width: state.player.width,
      height: state.player.height,
    };
    const playerCenterX = aabbCenterX(playerBox);
    return list.map((spec) =>
      createDamageSource(
        playerBox,
        spec.damage,
        spec.attackInstanceId,
        playerCenterX + pxToFixed(spec.sourceOffsetXPx),
      ),
    );
  };
}

/** 載入指定黃金場景的固定腳本與凍結設定。 */
export function loadGoldenScenario(scenarioId: GoldenScenarioId): LoadedGoldenScenario {
  const { config: initialConfig } = loadFrozenGoldenConfig();
  const scriptPath = resolve(SCRIPTS_DIR, `${scenarioId}.json`);
  const scriptRaw = readFileSync(scriptPath, 'utf8');
  const fixture = JSON.parse(normalizeLineEndings(scriptRaw)) as ScriptFixtureFile;

  if (fixture.scenarioId !== scenarioId) {
    throw new Error(`腳本 scenarioId 不符：檔案為 ${fixture.scenarioId}，預期 ${scenarioId}`);
  }

  const world = createGoldenTestWorld();
  const inputs = expandSegmentsToMasks(fixture.segments);
  const tunableEvents = buildTunableEventsFromPatches(initialConfig, fixture.tunablePatches);
  const spawn = {
    x: pxToFixed(fixture.spawnPx.x),
    y: pxToFixed(fixture.spawnPx.y),
  };

  const record = createReplayRecord({
    seed: fixture.seed,
    configHash: hashConfig(initialConfig),
    spawn,
    inputs,
    tunableEvents,
  });

  return {
    id: scenarioId,
    description: fixture.description,
    world,
    initialConfig,
    record,
    getDamageSources: createScheduledDamageProvider(fixture.scheduledHits),
  };
}

/** 執行單一黃金場景並回傳重播結果。 */
export function runGoldenScenario(scenarioId: GoldenScenarioId): {
  scenario: LoadedGoldenScenario;
  run: ReplayRunResult;
} {
  const scenario = loadGoldenScenario(scenarioId);
  const run = replaySimulation(scenario.record, scenario.initialConfig, {
    world: scenario.world,
    getDamageSources: scenario.getDamageSources,
  });
  return { scenario, run };
}

/** 建立黃金雜湊快照物件。 */
export function buildGoldenSnapshot(scenarioId: GoldenScenarioId): GoldenSnapshot {
  const { scenario, run } = runGoldenScenario(scenarioId);
  const finalHash =
    run.frameHashes.length > 0 ? run.frameHashes[run.frameHashes.length - 1] : run.initialHash;
  return {
    version: scenario.record.version,
    scenarioId: scenario.id,
    description: scenario.description,
    seed: run.seed,
    configHash: run.initialConfigHash,
    finalConfigHash: run.finalConfigHash,
    frameCount: run.frameHashes.length,
    initialHash: run.initialHash,
    finalHash,
    frameHashes: run.frameHashes,
    transitionLines: run.transitionLines,
  };
}

/** 取得黃金快照檔案絕對路徑。 */
export function getGoldenSnapshotPath(scenarioId: GoldenScenarioId): string {
  return resolve(GOLDEN_DIR, `${scenarioId}.golden.json`);
}

/** 讀取已儲存的黃金快照檔。 */
export function readGoldenSnapshot(scenarioId: GoldenScenarioId): GoldenSnapshot {
  const raw = readFileSync(getGoldenSnapshotPath(scenarioId), 'utf8');
  return JSON.parse(normalizeLineEndings(raw)) as GoldenSnapshot;
}

/** 將黃金快照格式化為 LF 換行的穩定 JSON 字串。 */
export function formatGoldenSnapshotJson(snapshot: GoldenSnapshot): string {
  return `${normalizeLineEndings(JSON.stringify(snapshot, null, 2))}\n`;
}
