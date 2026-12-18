// tests/boss.test.ts｜T-12 驗收：資料驅動的五招原型木樁 Boss、排程權重與不連出、固定雙槽位抹點不改號、
// 平 A 對 Boss 扣血與不硬直不擊退、Boss 攻擊命中玩家與 2 格大招、重置回復、Hitstop 同步凍結與白盒預兆渲染。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BOSS_MOVE_LABELS,
  BOSS_PHASE_LABELS,
  BOSS_VISUAL_COLORS,
  buildBossHudDescriptor,
  drawSceneFrame,
} from '../src/render/scene';
import {
  BOSS_TARGET_ID,
  computeFloorSweepBox,
  computeLandingTrapBox,
  computeTripleDashBox,
  getBossFootCenter,
  type BossState,
} from '../src/sim/boss/boss';
import {
  getAllBossMoveSpecs,
  SCHEDULABLE_BOSS_MOVES,
  type BossMoveId,
} from '../src/sim/boss/moves';
import { selectNextBossMove } from '../src/sim/boss/scheduler';
import { parseTunablesJson, type TunablesConfig } from '../src/sim/config';
import { doesCircleOverlapAabbInt } from '../src/sim/damage';
import { divFloor, pxToFixed } from '../src/sim/fixed';
import { hashSimState } from '../src/sim/hash';
import { INPUT_BITS, INPUT_MASK_NONE, type InputMask } from '../src/sim/input';
import { createMarkerPoint, getPlayerMarkerFootPosition } from '../src/sim/marker';
import { createRngState } from '../src/sim/rng';
import { createInitialSimState, type SimState } from '../src/sim/state';
import { step } from '../src/sim/step';
import { createAabb, createRoomFromConfig, type WorldData } from '../src/sim/world';

const root = fileURLToPath(new URL('..', import.meta.url));
const goldenRaw = readFileSync(resolve(root, 'tests/fixtures/golden-tunables.json'), 'utf8');
const goldenConfig = parseTunablesJson(goldenRaw);

/** 建立標準白盒房間與站於地板左側的玩家初始狀態。 */
function createBossArena(
  seed = 12345,
  playerSpawnXPx = 200,
  config: TunablesConfig = goldenConfig,
): {
  readonly world: WorldData;
  readonly state: SimState;
  readonly floorTopY: number;
} {
  const world = createRoomFromConfig(config);
  const floorTopY = config.room.floor.y;
  const spawn = {
    x: pxToFixed(playerSpawnXPx),
    y: floorTopY - config.player.hitbox.height,
  };
  const state = createInitialSimState(config, seed, spawn, world);
  return { world, state, floorTopY };
}

/** 建立只抽指定單一招式的測試設定（權重陣列僅該招為 1，其餘為 0），用來精準驗證單招時間軸與判定。 */
function createSingleMoveConfig(
  move: Exclude<BossMoveId, 'ultimate_recovery'>,
  overrides?: Partial<TunablesConfig['boss']>,
): TunablesConfig {
  const idx = SCHEDULABLE_BOSS_MOVES.indexOf(move);
  const weights = SCHEDULABLE_BOSS_MOVES.map((_, i) => (i === idx ? 1 : 0));
  return {
    ...structuredClone(goldenConfig),
    boss: {
      ...structuredClone(goldenConfig.boss),
      scheduleWeights: weights,
      ...(overrides ?? {}),
    },
  };
}

/** 深度凍結工具：確保模擬層與唯讀渲染層絕不修改傳入狀態。 */
function deepFreeze<T>(obj: T): T {
  if (obj !== null && typeof obj === 'object') {
    Object.freeze(obj);
    for (const value of Object.values(obj as Record<string, unknown>)) {
      deepFreeze(value);
    }
  }
  return obj;
}

describe('T-12 Boss 資料驅動規格、開場等待 60F 與排程規則（GDD 第 10.7 節）', () => {
  it('五招資料完整讀取自 TunablesConfig，無寫死遊戲數值', () => {
    const specs = getAllBossMoveSpecs(goldenConfig);

    expect(specs.floor_sweep).toMatchObject({
      telegraphFrames: 48,
      activeFrames: 30,
      recoveryFrames: 12,
      damage: 2,
      hitboxHeight: pxToFixed(48),
      followUpMove: 'ultimate_recovery',
      countsAsLastMove: true,
    });
    expect(specs.triple_dash).toMatchObject({
      telegraphFrames: 36,
      activeFrames: 12,
      segmentCount: 3,
      segmentGapFrames: 8,
      recoveryFrames: 24,
      damage: 1,
      hitboxWidth: pxToFixed(72),
      hitboxHeight: pxToFixed(64),
      dashSpeed: pxToFixed(12),
      followUpMove: null,
      countsAsLastMove: true,
    });
    expect(specs.marker_wipe_wave).toMatchObject({
      telegraphFrames: 42,
      activeFrames: 4,
      recoveryFrames: 30,
      damage: 1,
      radius: pxToFixed(200),
      markerEffect: 'wipe_in_radius',
      countsAsLastMove: true,
    });
    expect(specs.landing_trap).toMatchObject({
      telegraphFrames: 36,
      activeFrames: 24,
      recoveryFrames: 24,
      damage: 2,
      hitboxWidth: pxToFixed(80),
      hitboxHeight: pxToFixed(80),
      markerEffect: 'target_latest_marker',
      countsAsLastMove: true,
    });
    expect(specs.ultimate_recovery).toMatchObject({
      telegraphFrames: 0,
      activeFrames: 0,
      recoveryFrames: 90,
      damage: 0,
      countsAsLastMove: false,
    });
  });

  it('開場精確等待 60F，第 61 幀（索引 60）立即進入第一招前搖第 1 幀', () => {
    const { world, state: initial } = createBossArena(101);
    expect(initial.boss.hp).toBe(40);
    expect(initial.boss.maxHp).toBe(40);
    expect(initial.boss.width).toBe(pxToFixed(64));
    expect(initial.boss.height).toBe(pxToFixed(96));
    expect(initial.boss.x).toBe(goldenConfig.boss.spawnX);
    expect(initial.boss.y).toBe(goldenConfig.room.floor.y - goldenConfig.boss.hitbox.height);
    expect(initial.boss.phase).toBe('opening');
    expect(initial.boss.currentMove).toBeNull();

    let s = initial;
    for (let f = 0; f < goldenConfig.boss.openingWaitFrames; f++) {
      s = step(s, INPUT_MASK_NONE, goldenConfig, { world }).state;
      expect(s.boss.phase).toBe('opening');
      expect(s.boss.currentMove).toBeNull();
      expect(s.boss.phaseFrame).toBe(f + 1);
    }

    // 第 61 個模擬步（索引 60）：立刻進入第一招前搖第 1 幀
    s = step(s, INPUT_MASK_NONE, goldenConfig, { world }).state;
    expect(s.boss.phase).toBe('telegraph');
    expect(s.boss.currentMove).not.toBeNull();
    expect(s.boss.currentMove).not.toBe('ultimate_recovery');
    expect(s.boss.phaseFrame).toBe(1);
  });

  it('排程遵守 3:3:2:2 權重分佈、不得連續抽到同一招、floor_sweep 後固定接 ultimate_recovery 且不覆寫上一招紀錄，同種子完全一致', () => {
    const runSchedule = (seed: number, draws: number): BossMoveId[] => {
      let rng = createRngState(seed);
      let completed: BossMoveId | null = null;
      let lastScheduled: BossMoveId | null = null;
      const seq: BossMoveId[] = [];
      for (let i = 0; i < draws; i++) {
        const res = selectNextBossMove(completed, lastScheduled, rng, goldenConfig);
        seq.push(res.move);
        completed = res.move;
        lastScheduled = res.nextLastScheduledMove;
        rng = res.rng;
      }
      return seq;
    };

    const seqA = runSchedule(202612, 400);
    const seqB = runSchedule(202612, 400);
    expect(seqA).toEqual(seqB);

    // 1. floor_sweep 後必然緊接 ultimate_recovery，且 ultimate_recovery 絕不會憑空出現
    for (let i = 0; i < seqA.length; i++) {
      if (seqA[i] === 'floor_sweep' && i + 1 < seqA.length) {
        expect(seqA[i + 1]).toBe('ultimate_recovery');
      }
      if (seqA[i] === 'ultimate_recovery') {
        expect(i).toBeGreaterThan(0);
        expect(seqA[i - 1]).toBe('floor_sweep');
      }
    }

    // 2. 排除 ultimate_recovery 後，任意相鄰兩次主招式絕不相同（含 floor_sweep -> ultimate_recovery -> 不可再接 floor_sweep）
    const mainMoves = seqA.filter((m) => m !== 'ultimate_recovery');
    for (let i = 1; i < mainMoves.length; i++) {
      expect(mainMoves[i]).not.toBe(mainMoves[i - 1]);
    }

    // 3. 驗證開場首抽在大量不同種子下符合 3:3:2:2 權重比例趨勢（前兩招顯著多於後兩招，且四招皆出現）
    const firstMoveCounts: Record<BossMoveId, number> = {
      floor_sweep: 0,
      triple_dash: 0,
      marker_wipe_wave: 0,
      landing_trap: 0,
      ultimate_recovery: 0,
    };
    const sampleSeeds = 1000;
    for (let seed = 1; seed <= sampleSeeds; seed++) {
      const picked = selectNextBossMove(null, null, createRngState(seed), goldenConfig);
      firstMoveCounts[picked.move] += 1;
    }
    expect(firstMoveCounts.ultimate_recovery).toBe(0);
    expect(firstMoveCounts.floor_sweep).toBeGreaterThan(220);
    expect(firstMoveCounts.triple_dash).toBeGreaterThan(220);
    expect(firstMoveCounts.marker_wipe_wave).toBeGreaterThan(130);
    expect(firstMoveCounts.landing_trap).toBeGreaterThan(130);
    expect(firstMoveCounts.floor_sweep + firstMoveCounts.triple_dash).toBeGreaterThan(
      firstMoveCounts.marker_wipe_wave + firstMoveCounts.landing_trap,
    );
  });
});

describe('T-12 五招原型精確幀數、判定幾何與特殊效果（GDD 第 5、10.7 節）', () => {
  it('全場地板掃擊（floor_sweep）：48F 前搖 / 30F 判定 / 12F 後搖 → 固定接 90F ultimate_recovery；地板吃 2 格傷，高於 48px 平台完全安全', () => {
    const cfg = createSingleMoveConfig('floor_sweep', { openingWaitFrames: 0 });
    const world = createRoomFromConfig(cfg);
    const floorTopY = cfg.room.floor.y;

    // 情境 A：玩家站在低平台（頂面 450px，高於地板 550px 共 100px > 48px）→ 全程不受傷，且驗證 48/30/12 + 90 幀數
    const platform0 = cfg.room.platforms[0];
    let safeState = createInitialSimState(
      cfg,
      301,
      {
        x: platform0.x + pxToFixed(20),
        y: platform0.y - cfg.player.hitbox.height,
      },
      world,
    );

    const phases: string[] = [];
    const moves: (BossMoveId | null)[] = [];
    for (let f = 0; f < 48 + 30 + 12 + 90; f++) {
      safeState = step(safeState, INPUT_MASK_NONE, cfg, { world }).state;
      phases.push(safeState.boss.phase);
      moves.push(safeState.boss.currentMove);
      expect(safeState.player.hp).toBe(cfg.player.hp);
    }

    expect(moves.slice(0, 90)).toEqual(Array(90).fill('floor_sweep'));
    expect(phases.slice(0, 48)).toEqual(Array(48).fill('telegraph'));
    expect(phases.slice(48, 78)).toEqual(Array(30).fill('active'));
    expect(phases.slice(78, 90)).toEqual(Array(12).fill('recovery'));
    expect(moves.slice(90, 180)).toEqual(Array(90).fill('ultimate_recovery'));
    expect(phases.slice(90, 180)).toEqual(Array(90).fill('recovery'));
    expect(safeState.boss.lastScheduledMove).toBe('floor_sweep');

    // 檢查判定框高度精確為地板頂面上方 48px
    const sweepBox = computeFloorSweepBox(world, cfg);
    expect(sweepBox.x).toBe(world.bounds.x);
    expect(sweepBox.width).toBe(world.bounds.width);
    expect(sweepBox.height).toBe(pxToFixed(48));
    expect(sweepBox.y).toBe(floorTopY - pxToFixed(48));

    // 情境 B：玩家站在剛好高出地板 48px 的安全邊界（腳底 y = floorTopY - 48px）→ 嚴格不重疊、0 傷害
    const exactSafeY = floorTopY - pxToFixed(48) - cfg.player.hitbox.height;
    const baseGround = createInitialSimState(
      cfg,
      302,
      { x: pxToFixed(300), y: floorTopY - cfg.player.hitbox.height },
      world,
    );
    // 推進 48 幀至前搖末，下一幀進入判定第 1 幀
    let preActive = baseGround;
    for (let f = 0; f < 48; f++) {
      preActive = step(preActive, INPUT_MASK_NONE, cfg, { world }).state;
    }
    expect(preActive.boss.phase).toBe('telegraph');
    expect(preActive.boss.phaseFrame).toBe(48);

    // 地板上玩家於判定第 1 幀吃 2 格傷害、觸發 6F 受擊頓幀、進入 HurtStun
    const groundHit = step(preActive, INPUT_MASK_NONE, cfg, { world }).state;
    expect(groundHit.boss.phase).toBe('active');
    expect(groundHit.player.hp).toBe(cfg.player.hp - 2);
    expect(groundHit.player.state).toBe('HurtStun');
    expect(groundHit.hitstopFrames).toBe(cfg.feedback.hitstopHurtFrames);

    // 48px 高度邊界懸浮狀態（vy = -128 抵銷 1 幀重力保持在 exactSafeY）不受傷
    const hoveringSafe: SimState = {
      ...preActive,
      player: {
        ...preActive.player,
        state: 'Air',
        y: exactSafeY,
        vy: -cfg.player.move.gravity,
        onGround: false,
      },
    };
    const hoverAfter = step(hoveringSafe, INPUT_MASK_NONE, cfg, { world }).state;
    expect(hoverAfter.boss.phase).toBe('active');
    expect(hoverAfter.player.hp).toBe(cfg.player.hp);
  });

  it('連三段突進（triple_dash）：36F 前搖 / 3 段(12F 判定、段間 8F) / 24F 後搖；三段各自獨立 AttackInstanceID，每幀 12px 衝向玩家且遇牆停止', () => {
    const cfg = createSingleMoveConfig('triple_dash', { openingWaitFrames: 0 });
    const world = createRoomFromConfig(cfg);
    // 玩家站在高台（安全躲避）觀察完整三段時間軸、位移與 AttackInstanceID
    const highPlat = cfg.room.platforms[1];
    let s = createInitialSimState(
      cfg,
      401,
      { x: highPlat.x + pxToFixed(20), y: highPlat.y - cfg.player.hitbox.height },
      world,
    );

    const phases: string[] = [];
    const segIndices: number[] = [];
    const activeIdsBySegment = new Map<number, Set<number>>();
    const xs: number[] = [];

    const totalFrames = 36 + 12 + 8 + 12 + 8 + 12 + 24;
    for (let f = 0; f < totalFrames; f++) {
      s = step(s, INPUT_MASK_NONE, cfg, { world }).state;
      phases.push(s.boss.phase);
      segIndices.push(s.boss.segmentIndex);
      xs.push(s.boss.x);
      if (s.boss.phase === 'active') {
        const set = activeIdsBySegment.get(s.boss.segmentIndex) ?? new Set<number>();
        set.add(s.boss.attackInstanceId);
        activeIdsBySegment.set(s.boss.segmentIndex, set);
      }
    }

    // 驗證精確階段幀數：36 telegraph / 12 active(#1) / 8 gap / 12 active(#2) / 8 gap / 12 active(#3) / 24 recovery
    expect(phases.slice(0, 36)).toEqual(Array(36).fill('telegraph'));
    expect(phases.slice(36, 48)).toEqual(Array(12).fill('active'));
    expect(phases.slice(48, 56)).toEqual(Array(8).fill('segment_gap'));
    expect(phases.slice(56, 68)).toEqual(Array(12).fill('active'));
    expect(phases.slice(68, 76)).toEqual(Array(8).fill('segment_gap'));
    expect(phases.slice(76, 88)).toEqual(Array(12).fill('active'));
    expect(phases.slice(88, 112)).toEqual(Array(24).fill('recovery'));

    // 驗證第 1 段每幀精確向左移動 12px（3072 定點單位），且前方判定框為 72×64px 隨 Boss 移動
    expect(xs[35] - xs[36]).toBe(pxToFixed(12));
    expect(xs[36] - xs[37]).toBe(pxToFixed(12));
    const dashBox = computeTripleDashBox(s.boss, cfg);
    expect(dashBox.width).toBe(pxToFixed(72));
    expect(dashBox.height).toBe(pxToFixed(64));

    // 三段各自擁有唯一且彼此獨立的 AttackInstanceID
    expect(activeIdsBySegment.get(1)?.size).toBe(1);
    expect(activeIdsBySegment.get(2)?.size).toBe(1);
    expect(activeIdsBySegment.get(3)?.size).toBe(1);
    const id1 = [...activeIdsBySegment.get(1)!][0];
    const id2 = [...activeIdsBySegment.get(2)!][0];
    const id3 = [...activeIdsBySegment.get(3)!][0];
    expect(new Set([id1, id2, id3]).size).toBe(3);

    // 驗證「遇牆停止」：將 Boss 置於左牆附近，朝左衝刺撞上左牆後立即停在左牆右緣不穿牆
    const leftWallRightX = cfg.room.walls[0].x + cfg.room.walls[0].width;
    const nearWallBase = createInitialSimState(
      cfg,
      402,
      { x: leftWallRightX + pxToFixed(5), y: highPlat.y - cfg.player.hitbox.height },
      world,
    );
    let wallRun: SimState = {
      ...nearWallBase,
      boss: {
        ...nearWallBase.boss,
        x: leftWallRightX + pxToFixed(18),
      },
    };
    for (let f = 0; f < 36 + 12; f++) {
      wallRun = step(wallRun, INPUT_MASK_NONE, cfg, { world }).state;
    }
    expect(wallRun.boss.x).toBe(leftWallRightX);

    // 驗證段傷害為 1 格
    let hitCheck = createInitialSimState(
      cfg,
      403,
      {
        x: cfg.boss.spawnX - pxToFixed(40),
        y: cfg.room.floor.y - cfg.player.hitbox.height,
      },
      world,
    );
    for (let f = 0; f < 37; f++) {
      hitCheck = step(hitCheck, INPUT_MASK_NONE, cfg, { world }).state;
    }
    expect(hitCheck.player.hp).toBe(cfg.player.hp - 1);
  });

  it('抹點震波（marker_wipe_wave）：42F 前搖 / 4F 判定 / 30F 後搖；判定第 1 幀以 BigInt 平方距離清除半徑 200px 內紀錄點且倖存點維持原 slot 不改號', () => {
    const cfg = createSingleMoveConfig('marker_wipe_wave', { openingWaitFrames: 0 });
    const world = createRoomFromConfig(cfg);
    const floorTopY = cfg.room.floor.y;
    const base = createInitialSimState(
      cfg,
      501,
      { x: pxToFixed(200), y: floorTopY - cfg.player.hitbox.height },
      world,
    );

    const foot = getBossFootCenter(base.boss);
    const radius = cfg.boss.moves.markerEraser.radius; // 200px = 51200

    // #1 放在半徑內（恰好在圓周內側 200px 處），#2 放在半徑外 201px 處（驗證 #1 被抹除後 #2 絕不改號成 #1！）
    const m1Inside = createMarkerPoint(1, foot.x - radius, foot.y, 2, 0, 1);
    const m2Outside = createMarkerPoint(2, foot.x - radius - pxToFixed(1), foot.y, 2, 1, 2);

    let s: SimState = {
      ...base,
      nextMarkerId: 3,
      markers: [m1Inside, m2Outside],
    };

    const phases: string[] = [];
    for (let f = 0; f < 42; f++) {
      s = step(s, INPUT_MASK_NONE, cfg, { world }).state;
      phases.push(s.boss.phase);
      // 前搖 42F 期間尚未清除任何紀錄點
      expect(s.markers).toHaveLength(2);
    }
    expect(phases).toEqual(Array(42).fill('telegraph'));

    // 第 43 幀（判定第 1 幀）：立即清除半徑內 #1，倖存 #2 嚴格維持 slot === 2！
    s = step(s, INPUT_MASK_NONE, cfg, { world }).state;
    expect(s.boss.phase).toBe('active');
    expect(s.boss.markerWipeApplied).toBe(true);
    expect(s.markers).toHaveLength(1);
    expect(s.markers[0].id).toBe(2);
    expect(s.markers[0].slot).toBe(2);

    // 確認剩餘 3F active 與 30F recovery 精確幀數
    const restPhases: string[] = [];
    for (let f = 0; f < 3 + 30; f++) {
      s = step(s, INPUT_MASK_NONE, cfg, { world }).state;
      restPhases.push(s.boss.phase);
    }
    expect(restPhases.slice(0, 3)).toEqual(Array(3).fill('active'));
    expect(restPhases.slice(3, 33)).toEqual(Array(30).fill('recovery'));

    // 驗證玩家在半徑內吃 1 格傷害，在圓外切正方形角落（dx=150px, dy=150px → 距離 ~212px > 200px）不吃傷！
    let preWave = base;
    for (let f = 0; f < 42; f++) {
      preWave = step(preWave, INPUT_MASK_NONE, cfg, { world }).state;
    }
    // 玩家在半徑內（距圓心 100px）→ 吃 1 格傷害
    const insideState: SimState = {
      ...preWave,
      player: {
        ...preWave.player,
        x: foot.x - pxToFixed(100),
        y: floorTopY - cfg.player.hitbox.height,
      },
    };
    const insideAfter = step(insideState, INPUT_MASK_NONE, cfg, { world }).state;
    expect(insideAfter.player.hp).toBe(cfg.player.hp - 1);

    // 玩家在圓外切框內但圓外（右下角距圓心 x=-150px, y=-150px → 150^2+150^2 = 45000 > 200^2 = 40000）→ 不受傷！
    const cornerOutside: SimState = {
      ...preWave,
      player: {
        ...preWave.player,
        state: 'Air',
        onGround: false,
        x: foot.x - pxToFixed(150) - cfg.player.hitbox.width,
        y: foot.y - pxToFixed(150) - cfg.player.hitbox.height,
        vy: -cfg.player.move.gravity,
      },
    };
    const cornerAfter = step(cornerOutside, INPUT_MASK_NONE, cfg, { world }).state;
    expect(cornerAfter.player.hp).toBe(cfg.player.hp);
  });

  it('落點陷阱（landing_trap）：36F 前搖 / 24F 判定 / 24F 後搖；有紀錄點鎖定最新點、無紀錄點鎖玩家位置、鎖定後不追蹤且造成 2 格傷害', () => {
    const cfg = createSingleMoveConfig('landing_trap', { openingWaitFrames: 0 });
    const world = createRoomFromConfig(cfg);
    const floorTopY = cfg.room.floor.y;

    // 情境 A：場上有 2 顆紀錄點，鎖定最新放置的那顆（依 placedFrame／id），即使之後玩家移開也不追蹤
    const baseA = createInitialSimState(
      cfg,
      601,
      { x: pxToFixed(200), y: floorTopY - cfg.player.hitbox.height },
      world,
    );
    const olderMarker = createMarkerPoint(1, pxToFixed(300), floorTopY, 2, 10, 1);
    const newerMarker = createMarkerPoint(2, pxToFixed(620), floorTopY, 2, 25, 2);
    let sA: SimState = {
      ...baseA,
      nextMarkerId: 3,
      markers: [olderMarker, newerMarker],
    };

    const phases: string[] = [];
    for (let f = 0; f < 36 + 24 + 24; f++) {
      // 玩家刻意往左遠離，驗證鎖定目標不動
      sA = step(sA, INPUT_BITS.LEFT, cfg, { world }).state;
      phases.push(sA.boss.phase);
      expect(sA.boss.targetX).toBe(newerMarker.x);
      expect(sA.boss.targetY).toBe(newerMarker.y);
    }
    expect(phases.slice(0, 36)).toEqual(Array(36).fill('telegraph'));
    expect(phases.slice(36, 60)).toEqual(Array(24).fill('active'));
    expect(phases.slice(60, 84)).toEqual(Array(24).fill('recovery'));
    expect(sA.player.hp).toBe(cfg.player.hp);

    const trapBox = computeLandingTrapBox(sA.boss, cfg);
    expect(trapBox).toEqual({
      x: newerMarker.x - divFloor(pxToFixed(80), 2),
      y: newerMarker.y - divFloor(pxToFixed(80), 2),
      width: pxToFixed(80),
      height: pxToFixed(80),
    });

    // 情境 B：場上無紀錄點 → 前搖第 1 幀鎖定該幀玩家腳下中心，玩家不動於第 37 幀吃 2 格大招傷害；若玩家跑離則閃過
    const baseB = createInitialSimState(
      cfg,
      602,
      { x: pxToFixed(420), y: floorTopY - cfg.player.hitbox.height },
      world,
    );
    const lockedFoot = getPlayerMarkerFootPosition(baseB.player);

    let stillB = baseB;
    for (let f = 0; f < 37; f++) {
      stillB = step(stillB, INPUT_MASK_NONE, cfg, { world }).state;
    }
    expect(stillB.boss.targetX).toBe(lockedFoot.x);
    expect(stillB.boss.targetY).toBe(lockedFoot.y);
    expect(stillB.boss.phase).toBe('active');
    expect(stillB.player.hp).toBe(cfg.player.hp - 2);
    expect(stillB.hitstopFrames).toBe(cfg.feedback.hitstopHurtFrames);

    // 鎖定後玩家立刻向左跑開：目標點固定在 lockedFoot 不追蹤，完美閃過
    let escapedB = baseB;
    for (let f = 0; f < 37; f++) {
      escapedB = step(escapedB, INPUT_BITS.LEFT, cfg, { world }).state;
    }
    expect(escapedB.boss.targetX).toBe(lockedFoot.x);
    expect(escapedB.boss.targetY).toBe(lockedFoot.y);
    expect(escapedB.player.hp).toBe(cfg.player.hp);
  });
});

describe('T-12 Boss 受擊不硬直、死亡停招、玩家受擊管線、重置與頓幀同步凍結', () => {
  it('玩家三段平 A（1/1/2）與下劈命中 Boss：扣血、單次揮刀防多段命中、不硬直不擊退、觸發 3F/5F Hitstop 與下劈回彈，歸零進 dead 停招', () => {
    const cfg = createSingleMoveConfig('floor_sweep', { openingWaitFrames: 0 });
    const world = createRoomFromConfig(cfg);
    const floorTopY = cfg.room.floor.y;

    // 將玩家站在 Boss 左側緊鄰處面向右，方便直接三段橫劈命中 Boss
    const nearBossX = cfg.boss.spawnX - cfg.player.hitbox.width - pxToFixed(10);
    let s = createInitialSimState(
      cfg,
      701,
      { x: nearBossX, y: floorTopY - cfg.player.hitbox.height },
      world,
    );
    const bossStartX = s.boss.x;
    const bossStartY = s.boss.y;

    const startup = cfg.melee.startupFrames;
    const active = cfg.melee.activeFrames;
    const recovery = cfg.melee.recoveryFrames;
    const total = startup + active + recovery;
    const h12 = cfg.feedback.hitstopMeleeFrames;
    const h3 = cfg.feedback.hitstopFinisherFrames;

    // 執行完整 3 段平 A 連擊
    const seg2Start = total + h12;
    const seg3Start = seg2Start + total + h12;
    const masks = Array<InputMask>(seg3Start + total + h3 + 1).fill(INPUT_MASK_NONE);
    masks[0] = INPUT_BITS.ATTACK;
    masks[startup + active + h12 + 1] = INPUT_BITS.ATTACK;
    masks[seg2Start + startup + active + h12 + 1] = INPUT_BITS.ATTACK;

    let totalHits = 0;
    const hitDamages: number[] = [];
    for (let f = 0; f < masks.length; f++) {
      const res = step(s, masks[f], cfg, { world });
      s = res.state;
      for (const h of res.attackHits) {
        if (h.targetId === BOSS_TARGET_ID) {
          totalHits += 1;
          hitDamages.push(h.damage);
        }
      }
      if (f === startup) {
        // 第 1 段命中：扣 1 血、3F 頓幀、Boss 位置與招式階段皆不被硬直／擊退打斷
        expect(s.boss.hp).toBe(39);
        expect(s.hitstopFrames).toBe(h12);
        expect(s.boss.x).toBe(bossStartX);
        expect(s.boss.y).toBe(bossStartY);
        expect(s.boss.phase).toBe('telegraph');
      }
      if (f === seg3Start + startup) {
        // 第 3 段命中：收尾扣 2 血、5F 頓幀
        expect(s.hitstopFrames).toBe(h3);
      }
    }

    // 三段各自只結算一次（防多段命中），總扣血 1 + 1 + 2 = 4 → 40 - 4 = 36
    expect(totalHits).toBe(3);
    expect(hitDamages).toEqual([1, 1, 2]);
    expect(s.boss.hp).toBe(36);
    expect(s.boss.x).toBe(bossStartX);
    expect(s.boss.y).toBe(bossStartY);

    // 驗證下劈命中 Boss 觸發回彈與重置空中衝刺次數
    const airAboveBoss: SimState = {
      ...createInitialSimState(
        cfg,
        702,
        {
          x: cfg.boss.spawnX + pxToFixed(20),
          y: cfg.room.floor.y - cfg.boss.hitbox.height - cfg.player.hitbox.height - pxToFixed(12),
        },
        world,
      ),
    };
    let pogoState: SimState = {
      ...airAboveBoss,
      player: {
        ...airAboveBoss.player,
        dash: { ...airAboveBoss.player.dash, airNormalDashUsesLeft: 0 },
      },
    };
    for (let f = 0; f <= startup; f++) {
      pogoState = step(pogoState, f === 0 ? INPUT_BITS.DOWN | INPUT_BITS.ATTACK : INPUT_MASK_NONE, cfg, {
        world,
      }).state;
    }
    expect(pogoState.boss.hp).toBe(39);
    expect(pogoState.player.vy).toBe(cfg.melee.downHitBounceVelocity);
    expect(pogoState.player.dash.airNormalDashUsesLeft).toBe(cfg.dash.normalDash.airUses);

    // 驗證 Boss 血量剩 1 時被擊殺進入 dead 並永久停止出招
    let lethalState: SimState = {
      ...createInitialSimState(
        cfg,
        703,
        { x: nearBossX, y: floorTopY - cfg.player.hitbox.height },
        world,
      ),
      boss: {
        ...s.boss,
        hp: 1,
        hitByAttackInstanceIds: [],
      },
    };
    for (let f = 0; f <= startup; f++) {
      lethalState = step(lethalState, f === 0 ? INPUT_BITS.ATTACK : INPUT_MASK_NONE, cfg, {
        world,
      }).state;
    }
    expect(lethalState.boss.hp).toBe(0);
    expect(lethalState.boss.phase).toBe('dead');
    expect(lethalState.boss.currentMove).toBeNull();

    // 繼續跑 120 幀，Boss 始終維持 dead 不再出招
    for (let f = 0; f < 120; f++) {
      lethalState = step(lethalState, INPUT_MASK_NONE, cfg, { world }).state;
      expect(lethalState.boss.phase).toBe('dead');
      expect(lethalState.boss.currentMove).toBeNull();
      expect(lethalState.boss.phaseFrame).toBe(0);
    }
  });

  it('Boss 攻擊接入既有受擊管線：防同 ID 重複命中、無敵幀免疫、4F 傳送 F1-2 原位／F3-4 目標點判定', () => {
    const cfg = createSingleMoveConfig('landing_trap', { openingWaitFrames: 0 });
    const world = createRoomFromConfig(cfg);
    const floorTopY = cfg.room.floor.y;

    // 準備玩家在 x=300，紀錄點 #1 在 x=600（落點陷阱將鎖定 #1 x=600）
    const base = createInitialSimState(
      cfg,
      801,
      { x: pxToFixed(300), y: floorTopY - cfg.player.hitbox.height },
      world,
    );
    let preActive: SimState = {
      ...base,
      nextMarkerId: 2,
      markers: [createMarkerPoint(1, pxToFixed(600), floorTopY, 2, 0, 1)],
    };
    for (let f = 0; f < 36; f++) {
      preActive = step(preActive, INPUT_MASK_NONE, cfg, { world }).state;
    }
    expect(preActive.boss.phase).toBe('telegraph');
    expect(preActive.boss.targetX).toBe(pxToFixed(600));

    // 1. 無敵幀免疫（例如開無敵衝刺）：即使站在陷阱中心也不扣血
    const invulnOnTrap: SimState = {
      ...preActive,
      player: {
        ...preActive.player,
        x: pxToFixed(590),
        invulnFrames: 10,
      },
    };
    const afterInvuln = step(invulnOnTrap, INPUT_MASK_NONE, cfg, { world }).state;
    expect(afterInvuln.boss.phase).toBe('active');
    expect(afterInvuln.player.hp).toBe(cfg.player.hp);

    // 2. 4F 換位 F1-2 原位安全（x=300 遠離陷阱 x=600），第 3 幀移至目標點 x=600 恰好落進陷阱吃 2 格傷！
    let swapState = preActive;
    swapState = step(swapState, INPUT_BITS.SWAP_1, cfg, { world }).state; // Swap F1（原位安全）
    expect(swapState.player.state).toBe('Swap');
    expect(swapState.player.hp).toBe(cfg.player.hp);

    swapState = step(swapState, INPUT_MASK_NONE, cfg, { world }).state; // Swap F2（原位安全）
    expect(swapState.player.hp).toBe(cfg.player.hp);

    swapState = step(swapState, INPUT_MASK_NONE, cfg, { world }).state; // Swap F3（移至陷阱中心 → 扣 2 格血＋6F Hitstop）
    expect(swapState.player.state).toBe('Swap');
    expect(swapState.player.hp).toBe(cfg.player.hp - 2);
    expect(swapState.hitstopFrames).toBe(cfg.feedback.hitstopHurtFrames);

    // 跑完 6F Hitstop 與 Swap F4：同一 AttackInstanceID 絕不重複扣血，第 5 幀進入 HurtStun
    for (let f = 0; f < cfg.feedback.hitstopHurtFrames + 1; f++) {
      swapState = step(swapState, INPUT_MASK_NONE, cfg, { world }).state;
      expect(swapState.player.hp).toBe(cfg.player.hp - 2);
    }
    swapState = step(swapState, INPUT_MASK_NONE, cfg, { world }).state;
    expect(swapState.player.state).toBe('HurtStun');
    expect(swapState.player.hp).toBe(cfg.player.hp - 2);
  });

  it('Hitstop 頓幀凍結期間：Boss 計時器、突進位移與招式推進與玩家同步凍結，不吃玩家 6F 緩衝', () => {
    const cfg = createSingleMoveConfig('triple_dash', { openingWaitFrames: 0 });
    const world = createRoomFromConfig(cfg);
    const highPlat = cfg.room.platforms[1];
    let s = createInitialSimState(
      cfg,
      901,
      { x: highPlat.x + pxToFixed(20), y: highPlat.y - cfg.player.hitbox.height },
      world,
    );

    // 推進到 triple_dash active 第 2 幀（Boss 正在高速移動中）
    for (let f = 0; f < 38; f++) {
      s = step(s, INPUT_MASK_NONE, cfg, { world }).state;
    }
    expect(s.boss.phase).toBe('active');
    const frozenBossSnapshot: BossState = structuredClone(s.boss);

    // 注入 4F Hitstop，頓幀第 1 幀按下 JUMP，後續放開
    let frozen: SimState = { ...s, hitstopFrames: 4 };
    for (let h = 1; h <= 4; h++) {
      frozen = step(frozen, h === 1 ? INPUT_BITS.JUMP : INPUT_MASK_NONE, cfg, { world }).state;
      expect(frozen.hitstopFrames).toBe(4 - h);
      expect(frozen.boss).toEqual(frozenBossSnapshot);
      expect(frozen.inputBuffer.action).toBe('jump');
    }

    // 頓幀結束後第 1 個活動幀：Boss 恢復突進移動與計時推進，玩家消費緩衝立刻起跳
    const resumed = step(frozen, INPUT_MASK_NONE, cfg, { world }).state;
    expect(resumed.boss.x).not.toBe(frozenBossSnapshot.x);
    expect(resumed.boss.phaseFrame).toBe(frozenBossSnapshot.phaseFrame + 1);
    expect(resumed.player.vy).toBe(cfg.player.move.jumpVelocity);
  });

  it('按 R 或玩家死亡自動重置時：Boss 回復滿血 40、回到出生座標、opening 60F 狀態且同種子重跑完全一致', () => {
    const cfg = createSingleMoveConfig('floor_sweep', { openingWaitFrames: 60 });
    const world = createRoomFromConfig(cfg);
    const floorTopY = cfg.room.floor.y;
    const base = createInitialSimState(
      cfg,
      1001,
      { x: pxToFixed(300), y: floorTopY - cfg.player.hitbox.height },
      world,
    );

    // 1. 先推進並將 Boss 改為殘血位移狀態，按 R 立即重置
    let mid: SimState = {
      ...base,
      boss: {
        ...base.boss,
        x: pxToFixed(500),
        hp: 12,
        phase: 'active',
        phaseFrame: 9,
        currentMove: 'triple_dash',
        lastScheduledMove: 'triple_dash',
        hitByAttackInstanceIds: [1, 2, 3],
      },
    };
    const afterR = step(mid, INPUT_BITS.RESET, cfg, { world }).state;
    expect(afterR.boss).toEqual(base.boss);
    expect(afterR.boss.hp).toBe(40);
    expect(afterR.boss.phase).toBe('opening');
    expect(afterR.boss.phaseFrame).toBe(0);

    // 2. 玩家死亡（Dead 滿 60F 自動重置）後 Boss 同樣回復滿血與 opening 60F 狀態
    let dying: SimState = {
      ...mid,
      player: {
        ...mid.player,
        state: 'Dead',
        stateFrame: cfg.whitebox.deathResetFrames - 1,
        hp: 0,
      },
    };
    const afterDeathReset = step(dying, INPUT_MASK_NONE, cfg, { world }).state;
    expect(afterDeathReset.player.state).toBe('Idle');
    expect(afterDeathReset.boss).toEqual(base.boss);
  });

  it('白盒渲染（src/render/scene.ts）：繪製 Boss 本體、血條 HUD、招式階段標籤與五招預兆／判定框且嚴格唯讀不回寫', () => {
    const { world, state: initial } = createBossArena(1101);
    const drawnTexts: string[] = [];
    const filledColors: string[] = [];
    const strokedColors: string[] = [];

    const mockCtxState = {
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      font: '',
      textAlign: 'left',
      textBaseline: 'alphabetic',
      setLineDash(): void {},
      beginPath(): void {},
      moveTo(): void {},
      lineTo(): void {},
      arc(): void {},
      fill(): void {
        filledColors.push(mockCtxState.fillStyle);
      },
      stroke(): void {
        strokedColors.push(mockCtxState.strokeStyle);
      },
      fillRect(): void {
        filledColors.push(mockCtxState.fillStyle);
      },
      strokeRect(): void {
        strokedColors.push(mockCtxState.strokeStyle);
      },
      fillText(text: string): void {
        drawnTexts.push(text);
      },
    };
    const mockCtx = mockCtxState as unknown as CanvasRenderingContext2D;

    const testCases: ReadonlyArray<{
      readonly label: string;
      readonly bossPatch: Partial<BossState>;
      readonly expectedText: string;
      readonly expectedColor: string;
    }> = [
      {
        label: '開戰待機',
        bossPatch: { phase: 'opening', currentMove: null },
        expectedText: BOSS_PHASE_LABELS.opening,
        expectedColor: BOSS_VISUAL_COLORS.openingFill,
      },
      {
        label: '地板掃擊前搖',
        bossPatch: { phase: 'telegraph', currentMove: 'floor_sweep', phaseFrame: 12 },
        expectedText: `${BOSS_MOVE_LABELS.floor_sweep} · ${BOSS_PHASE_LABELS.telegraph}`,
        expectedColor: BOSS_VISUAL_COLORS.telegraphAreaStroke,
      },
      {
        label: '地板掃擊判定',
        bossPatch: { phase: 'active', currentMove: 'floor_sweep', phaseFrame: 3 },
        expectedText: `${BOSS_MOVE_LABELS.floor_sweep} · ${BOSS_PHASE_LABELS.active}`,
        expectedColor: BOSS_VISUAL_COLORS.activeHitboxFill,
      },
      {
        label: '連三段突進前搖閃爍',
        bossPatch: { phase: 'telegraph', currentMove: 'triple_dash', phaseFrame: 2 },
        expectedText: `${BOSS_MOVE_LABELS.triple_dash} · ${BOSS_PHASE_LABELS.telegraph}`,
        expectedColor: BOSS_VISUAL_COLORS.dashArrowStroke,
      },
      {
        label: '抹點震波前搖警戒圈',
        bossPatch: { phase: 'telegraph', currentMove: 'marker_wipe_wave', phaseFrame: 15 },
        expectedText: `${BOSS_MOVE_LABELS.marker_wipe_wave} · ${BOSS_PHASE_LABELS.telegraph}`,
        expectedColor: BOSS_VISUAL_COLORS.telegraphAccentStroke,
      },
      {
        label: '落點陷阱前搖十字準心',
        bossPatch: {
          phase: 'telegraph',
          currentMove: 'landing_trap',
          phaseFrame: 10,
          targetX: pxToFixed(500),
          targetY: goldenConfig.room.floor.y,
        },
        expectedText: `${BOSS_MOVE_LABELS.landing_trap} · ${BOSS_PHASE_LABELS.telegraph}`,
        expectedColor: BOSS_VISUAL_COLORS.trapCrosshairStroke,
      },
      {
        label: '已擊倒',
        bossPatch: { hp: 0, phase: 'dead', currentMove: null },
        expectedText: BOSS_PHASE_LABELS.dead,
        expectedColor: BOSS_VISUAL_COLORS.deadFill,
      },
    ];

    for (const tc of testCases) {
      drawnTexts.length = 0;
      filledColors.length = 0;
      strokedColors.length = 0;

      const s: SimState = {
        ...initial,
        boss: {
          ...initial.boss,
          ...tc.bossPatch,
        },
      };
      const frozenState = deepFreeze(structuredClone(s));
      const frozenWorld = deepFreeze(structuredClone(world));
      const hashBefore = hashSimState(frozenState);

      const hud = buildBossHudDescriptor(frozenState);
      expect(hud.statusText).toBe(tc.expectedText);

      drawSceneFrame(mockCtx, frozenState, frozenWorld, 1200, 600, { config: goldenConfig });
      expect(hashSimState(frozenState)).toBe(hashBefore);
      expect(drawnTexts).toContain(hud.hpText);
      expect(drawnTexts).toContain(tc.expectedText);
      expect([...filledColors, ...strokedColors]).toContain(tc.expectedColor);
    }
  });
});

describe('T-12 第二輪核心玩法邏輯審查回歸（對抗式邊界驗證）', () => {
  it('防多段命中：0 傷害平 A 不觸發頓幀；下劈第 3 段收尾觸發 5F 頓幀與回彈；連三段突進無敵為 0 時同段僅扣 1 次、不同段可再次命中', () => {
    const cfg = createSingleMoveConfig('triple_dash', { openingWaitFrames: 60 });
    const world = createRoomFromConfig(cfg);
    const floorTopY = cfg.room.floor.y;
    const startup = cfg.melee.startupFrames;
    const active = cfg.melee.activeFrames;
    const recovery = cfg.melee.recoveryFrames;
    const total = startup + active + recovery;

    // 1. 0 傷害平 A 命中 Boss：不扣血且依 GDD 10.10 不觸發 Hitstop
    const zeroDamageCfg: TunablesConfig = {
      ...structuredClone(cfg),
      melee: {
        ...structuredClone(cfg.melee),
        damagePerCombo: [0, 0, 0],
      },
    };
    const nearBossX = cfg.boss.spawnX - cfg.player.hitbox.width - pxToFixed(10);
    let zeroS = createInitialSimState(
      zeroDamageCfg,
      1201,
      { x: nearBossX, y: floorTopY - cfg.player.hitbox.height },
      world,
    );
    for (let f = 0; f < total; f++) {
      zeroS = step(zeroS, f === 0 ? INPUT_BITS.ATTACK : INPUT_MASK_NONE, zeroDamageCfg, {
        world,
      }).state;
      expect(zeroS.hitstopFrames).toBe(0);
      expect(zeroS.boss.hp).toBe(zeroDamageCfg.boss.hp);
    }

    // 2. 兩次獨立平 A（非連段）之間皆能正常各自命中一次、每揮 4F 判定只扣一次血
    let swingS = createInitialSimState(
      cfg,
      1202,
      { x: nearBossX, y: floorTopY - cfg.player.hitbox.height },
      world,
    );
    let bossHits = 0;
    const h12 = cfg.feedback.hitstopMeleeFrames;
    for (let swing = 0; swing < 2; swing++) {
      for (let f = 0; f < total + h12 + 2; f++) {
        const res = step(swingS, f === 0 ? INPUT_BITS.ATTACK : INPUT_MASK_NONE, cfg, { world });
        swingS = res.state;
        bossHits += res.attackHits.filter((h) => h.targetId === BOSS_TARGET_ID).length;
      }
    }
    expect(bossHits).toBe(2);
    expect(swingS.boss.hp).toBe(cfg.boss.hp - 2);

    // 3. 第 3 段下劈命中 Boss：扣 2 血、觸發 5F 收尾頓幀、下劈回彈與重置空中衝刺次數
    const pogoFinisherStart: SimState = {
      ...createInitialSimState(
        cfg,
        1203,
        {
          x: cfg.boss.spawnX + pxToFixed(20),
          y: floorTopY - cfg.boss.hitbox.height - cfg.player.hitbox.height - pxToFixed(12),
        },
        world,
      ),
    };
    let pogo3: SimState = {
      ...pogoFinisherStart,
      player: {
        ...pogoFinisherStart.player,
        state: 'MeleeAttack',
        stateFrame: total,
        onGround: false,
        dash: { ...pogoFinisherStart.player.dash, airNormalDashUsesLeft: 0 },
        melee: {
          phase: 'recovery',
          direction: 'horizontal',
          comboStep: 2,
          attackInstanceId: 90,
          comboQueued: true,
          downBounceApplied: false,
          hitTargetIds: [],
        },
      },
    };
    // 幀 0 接第 3 段並按住 DOWN → 進入第 3 段下劈；第 startup 幀命中 Boss
    for (let f = 0; f <= startup; f++) {
      pogo3 = step(pogo3, INPUT_BITS.DOWN, cfg, { world }).state;
    }
    expect(pogo3.boss.hp).toBe(cfg.boss.hp - 2);
    expect(pogo3.hitstopFrames).toBe(cfg.feedback.hitstopFinisherFrames);
    expect(pogo3.player.vy).toBe(cfg.melee.downHitBounceVelocity);
    expect(pogo3.player.dash.airNormalDashUsesLeft).toBe(cfg.dash.normalDash.airUses);

    // 4. Boss 連三段突進：關閉受擊無敵（hitInvulnFrames = 0、hurtStunFrames = 1、hitstop = 1）
    // 驗證純 AttackInstanceID 去重：同段重疊多幀只扣 1 次血，不同段（#1 -> #2 -> #3）可再次命中！
    const noInvulnCfg: TunablesConfig = {
      ...createSingleMoveConfig('triple_dash', { openingWaitFrames: 0 }),
      damage: {
        ...structuredClone(cfg.damage),
        hitInvulnFrames: 0,
        hurtStunFrames: 1,
        knockbackHorizontalSpeed: 0,
        knockbackVerticalSpeed: 0,
      },
      feedback: {
        ...structuredClone(cfg.feedback),
        hitstopHurtFrames: 1,
      },
    };
    // 將玩家固定放在左牆旁地板、Boss 從左牆旁向右或直接貼近玩家，確保三段皆重疊玩家
    const leftWallRightX = noInvulnCfg.room.walls[0].x + noInvulnCfg.room.walls[0].width;
    let dashMulti = createInitialSimState(
      noInvulnCfg,
      1204,
      { x: leftWallRightX + pxToFixed(4), y: floorTopY - noInvulnCfg.player.hitbox.height },
      world,
    );
    dashMulti = {
      ...dashMulti,
      boss: {
        ...dashMulti.boss,
        x: leftWallRightX + pxToFixed(20),
      },
      player: {
        ...dashMulti.player,
        hp: 10,
      },
    };

    const hitIdsOrder: number[] = [];
    const totalDashMoveFrames = 36 + 12 + 8 + 12 + 8 + 12 + 24 + 5;
    for (let f = 0; f < totalDashMoveFrames; f++) {
      const prevLen = dashMulti.player.hitAttackInstanceIds.length;
      dashMulti = step(dashMulti, INPUT_MASK_NONE, noInvulnCfg, { world }).state;
      if (dashMulti.player.hitAttackInstanceIds.length > prevLen) {
        hitIdsOrder.push(
          dashMulti.player.hitAttackInstanceIds[dashMulti.player.hitAttackInstanceIds.length - 1],
        );
      }
    }
    // 三段各自精準命中 1 次（共 3 次、3 個獨立 AttackInstanceID、扣 3 滴血）
    expect(hitIdsOrder).toHaveLength(3);
    expect(new Set(hitIdsOrder).size).toBe(3);
    expect(dashMulti.player.hp).toBe(7);
  });

  it('4F 換位受擊框拆分（F1-2 原位／F3-4 目標點）× 全場地板掃擊、連三段突進與抹點震波（圓形判定）皆精準生效，且第 5 幀正確結算硬直／擊退／65F 無敵', () => {
    const floorTopY = goldenConfig.room.floor.y;
    const plat0 = goldenConfig.room.platforms[0];
    const platSafeFootY = plat0.y;
    const platSafeTopY = plat0.y - goldenConfig.player.hitbox.height;
    const groundTopY = floorTopY - goldenConfig.player.hitbox.height;

    // 情境 A：全場地板掃擊 — 玩家在高台（安全），#1 在地板（危險）：F1-2 安全、F3 移至地板吃 2 傷＋6F 頓幀、F5 進硬直／擊退／65F 無敵
    const sweepCfg = createSingleMoveConfig('floor_sweep', { openingWaitFrames: 0 });
    const world = createRoomFromConfig(sweepCfg);
    let sweepPre: SimState = {
      ...createInitialSimState(
        sweepCfg,
        1301,
        { x: plat0.x + pxToFixed(20), y: platSafeTopY },
        world,
      ),
      nextMarkerId: 2,
      markers: [createMarkerPoint(1, pxToFixed(400), floorTopY, 2, 0, 1)],
    };
    for (let f = 0; f < 48; f++) {
      sweepPre = step(sweepPre, INPUT_MASK_NONE, sweepCfg, { world }).state;
    }
    let sSweep = step(sweepPre, INPUT_BITS.SWAP_1, sweepCfg, { world }).state; // Swap F1（高台安全）
    expect(sSweep.player.hp).toBe(sweepCfg.player.hp);
    sSweep = step(sSweep, INPUT_MASK_NONE, sweepCfg, { world }).state; // Swap F2（高台安全）
    expect(sSweep.player.hp).toBe(sweepCfg.player.hp);
    sSweep = step(sSweep, INPUT_MASK_NONE, sweepCfg, { world }).state; // Swap F3（落地吃掃擊 -2 HP + 6F Hitstop）
    expect(sSweep.player.state).toBe('Swap');
    expect(sSweep.player.hp).toBe(sweepCfg.player.hp - 2);
    expect(sSweep.hitstopFrames).toBe(sweepCfg.feedback.hitstopHurtFrames);
    for (let h = 0; h < sweepCfg.feedback.hitstopHurtFrames; h++) {
      sSweep = step(sSweep, INPUT_MASK_NONE, sweepCfg, { world }).state;
      expect(sSweep.player.hp).toBe(sweepCfg.player.hp - 2);
    }
    sSweep = step(sSweep, INPUT_MASK_NONE, sweepCfg, { world }).state; // Swap F4（同 ID 不重複扣血）
    expect(sSweep.player.state).toBe('Swap');
    expect(sSweep.player.hp).toBe(sweepCfg.player.hp - 2);
    sSweep = step(sSweep, INPUT_MASK_NONE, sweepCfg, { world }).state; // Swap F5（進 HurtStun、擊退、65F 無敵）
    expect(sSweep.player.state).toBe('HurtStun');
    expect(sSweep.player.invulnFrames).toBe(sweepCfg.damage.hitInvulnFrames - 1);
    expect(sSweep.player.vx).toBeLessThan(0); // Boss 在右側，向左擊退

    // 情境 B：全場地板掃擊 — 玩家在地板（危險），#1 在高台（安全），於前搖倒數第 2 幀按換位 → F3 剛好於掃擊第 1 幀落到高台零受傷！
    let sweepEscape: SimState = {
      ...createInitialSimState(
        sweepCfg,
        1302,
        { x: pxToFixed(400), y: groundTopY },
        world,
      ),
      nextMarkerId: 2,
      markers: [createMarkerPoint(1, plat0.x + pxToFixed(40), platSafeFootY, 2, 0, 1)],
    };
    for (let f = 0; f < 46; f++) {
      sweepEscape = step(sweepEscape, INPUT_MASK_NONE, sweepCfg, { world }).state;
    }
    sweepEscape = step(sweepEscape, INPUT_BITS.SWAP_1, sweepCfg, { world }).state; // F1（電報 F47）
    sweepEscape = step(sweepEscape, INPUT_MASK_NONE, sweepCfg, { world }).state; // F2（電報 F48）
    sweepEscape = step(sweepEscape, INPUT_MASK_NONE, sweepCfg, { world }).state; // F3（掃擊 F1，已上高台！）
    expect(sweepEscape.boss.phase).toBe('active');
    expect(sweepEscape.player.hp).toBe(sweepCfg.player.hp);
    expect(sweepEscape.player.y).toBe(platSafeTopY);

    // 情境 C：抹點震波（圓形判定）— 玩家原位在圓外（x=200）、#1 在圓內（距 Boss 腳心 100px）：
    // F1-2 原位安全、F3 移入圓內吃 1 傷＋6F 頓幀、F5 進硬直／擊退／65F 無敵
    const wipeCfg = createSingleMoveConfig('marker_wipe_wave', { openingWaitFrames: 0 });
    let wipePre = createInitialSimState(
      wipeCfg,
      1303,
      { x: pxToFixed(200), y: groundTopY },
      world,
    );
    const bossFoot = getBossFootCenter(wipePre.boss);
    // 先放一個距 Boss 圓心 250px 的點（不會在 F1 被抹掉），同時測試圓內點於 active F1 之後傳送
    // 讓玩家在 active F1 前 1 幀發動換位：F1（telegraph F42）安全、F2（active F1 原位在圓外安全且抹掉 #1）、F3（active F2 抵達目標圓內吃 1 傷！）
    wipePre = {
      ...wipePre,
      nextMarkerId: 2,
      markers: [createMarkerPoint(1, bossFoot.x - pxToFixed(100), floorTopY, 2, 0, 1)],
    };
    for (let f = 0; f < 41; f++) {
      wipePre = step(wipePre, INPUT_MASK_NONE, wipeCfg, { world }).state;
    }
    let sWipe = step(wipePre, INPUT_BITS.SWAP_1, wipeCfg, { world }).state; // Swap F1 / telegraph F42
    expect(sWipe.player.hp).toBe(wipeCfg.player.hp);
    sWipe = step(sWipe, INPUT_MASK_NONE, wipeCfg, { world }).state; // Swap F2 / active F1（原位在圓外安全！）
    expect(sWipe.boss.phase).toBe('active');
    expect(sWipe.player.hp).toBe(wipeCfg.player.hp);
    sWipe = step(sWipe, INPUT_MASK_NONE, wipeCfg, { world }).state; // Swap F3 / active F2（目標點在圓內，吃 1 傷＋6F 頓幀！）
    expect(sWipe.player.state).toBe('Swap');
    expect(sWipe.player.hp).toBe(wipeCfg.player.hp - 1);
    expect(sWipe.hitstopFrames).toBe(wipeCfg.feedback.hitstopHurtFrames);
    for (let h = 0; h < wipeCfg.feedback.hitstopHurtFrames + 1; h++) {
      sWipe = step(sWipe, INPUT_MASK_NONE, wipeCfg, { world }).state;
    }
    sWipe = step(sWipe, INPUT_MASK_NONE, wipeCfg, { world }).state; // Swap F5
    expect(sWipe.player.state).toBe('HurtStun');
    expect(sWipe.player.invulnFrames).toBe(wipeCfg.damage.hitInvulnFrames - 1);
    expect(sWipe.player.vx).toBeLessThan(0);

    // 情境 D：抹點震波 — 玩家原位在圓內（距 Boss 100px）、#1 在圓外（x=200）：Swap F1（原位圓內）當場吃 1 傷＋6F 頓幀
    let wipeOriginPre = createInitialSimState(
      wipeCfg,
      1304,
      { x: bossFoot.x - pxToFixed(100), y: groundTopY },
      world,
    );
    wipeOriginPre = {
      ...wipeOriginPre,
      nextMarkerId: 2,
      markers: [createMarkerPoint(1, pxToFixed(200), floorTopY, 2, 0, 1)],
    };
    for (let f = 0; f < 42; f++) {
      wipeOriginPre = step(wipeOriginPre, INPUT_MASK_NONE, wipeCfg, { world }).state;
    }
    const sWipeOrigin = step(wipeOriginPre, INPUT_BITS.SWAP_1, wipeCfg, { world }).state; // Swap F1 / active F1
    expect(sWipeOrigin.player.state).toBe('Swap');
    expect(sWipeOrigin.player.hp).toBe(wipeCfg.player.hp - 1);
    expect(sWipeOrigin.hitstopFrames).toBe(wipeCfg.feedback.hitstopHurtFrames);

    // 情境 E：連三段突進 — 玩家原位在高台（安全）、#1 在 Boss 前方突進路徑上：F1-2 安全、F3 移入突進判定框吃 1 傷＋6F 頓幀
    const dashCfg = createSingleMoveConfig('triple_dash', { openingWaitFrames: 0 });
    let dashPre: SimState = {
      ...createInitialSimState(
        dashCfg,
        1305,
        { x: plat0.x + pxToFixed(20), y: platSafeTopY },
        world,
      ),
      nextMarkerId: 2,
      markers: [createMarkerPoint(1, dashCfg.boss.spawnX - pxToFixed(50), floorTopY, 2, 0, 1)],
    };
    for (let f = 0; f < 36; f++) {
      dashPre = step(dashPre, INPUT_MASK_NONE, dashCfg, { world }).state;
    }
    let sDash = step(dashPre, INPUT_BITS.SWAP_1, dashCfg, { world }).state; // F1（高台安全）
    expect(sDash.player.hp).toBe(dashCfg.player.hp);
    sDash = step(sDash, INPUT_MASK_NONE, dashCfg, { world }).state; // F2（高台安全）
    expect(sDash.player.hp).toBe(dashCfg.player.hp);
    sDash = step(sDash, INPUT_MASK_NONE, dashCfg, { world }).state; // F3（落進 Boss 前方突進判定框！）
    expect(sDash.player.state).toBe('Swap');
    expect(sDash.player.hp).toBe(dashCfg.player.hp - 1);
    expect(sDash.hitstopFrames).toBe(dashCfg.feedback.hitstopHurtFrames);
  });

  it('Hitstop 頓幀同步凍結：Boss 五階段（opening／telegraph／active／segment_gap／recovery）全數凍結，且不吃 hitstopJumpReleased 與 6F 緩衝', () => {
    const cfg = createSingleMoveConfig('triple_dash', { openingWaitFrames: 10 });
    const world = createRoomFromConfig(cfg);
    const highPlat = cfg.room.platforms[1];
    const base = createInitialSimState(
      cfg,
      1401,
      { x: highPlat.x + pxToFixed(20), y: highPlat.y - cfg.player.hitbox.height },
      world,
    );

    // 1. 驗證 Boss 在 opening / telegraph / active / segment_gap / recovery 五個階段於 hitstopFrames > 0 時 100% 凍結
    const phasesToVerify: ReadonlyArray<BossState['phase']> = [
      'opening',
      'telegraph',
      'active',
      'segment_gap',
      'recovery',
    ];
    for (const phase of phasesToVerify) {
      const seeded: SimState = {
        ...base,
        hitstopFrames: 3,
        boss: {
          ...base.boss,
          phase,
          phaseFrame: 2,
          currentMove: phase === 'opening' ? null : 'triple_dash',
          segmentIndex: phase === 'active' || phase === 'segment_gap' ? 1 : 0,
          attackInstanceId: phase === 'active' ? 5 : 0,
        },
      };
      const snap = structuredClone(seeded.boss);
      let s = seeded;
      for (let h = 0; h < 3; h++) {
        s = step(s, INPUT_MASK_NONE, cfg, { world }).state;
        expect(s.boss).toEqual(snap);
      }
      // 結束後第 1 個活動幀立即恢復計時
      const resumed = step(s, INPUT_MASK_NONE, cfg, { world }).state;
      expect(resumed.boss.phaseFrame).toBe(snap.phaseFrame + 1);
    }

    // 2. 起跳上升中砍中 Boss 觸發 3F 頓幀 → 頓幀中放開 JUMP 鍵 → 頓幀結束第 1 幀 Boss 同步恢復且玩家立即套用可變跳高截斷！
    const nearBossX = cfg.boss.spawnX - cfg.player.hitbox.width - pxToFixed(10);
    let jumpHit = createInitialSimState(
      cfg,
      1402,
      { x: nearBossX, y: cfg.room.floor.y - cfg.player.hitbox.height },
      world,
    );
    // 幀 0 起跳並按住 JUMP；幀 1 空中按住 JUMP＋ATTACK
    jumpHit = step(jumpHit, INPUT_BITS.JUMP, cfg, { world }).state;
    jumpHit = step(jumpHit, INPUT_BITS.JUMP | INPUT_BITS.ATTACK, cfg, { world }).state;
    for (let f = 0; f < cfg.melee.startupFrames; f++) {
      jumpHit = step(jumpHit, INPUT_BITS.JUMP, cfg, { world }).state;
    }
    expect(jumpHit.hitstopFrames).toBe(cfg.feedback.hitstopMeleeFrames); // 3F
    const frozenBoss = structuredClone(jumpHit.boss);
    const frozenVy = jumpHit.player.vy;
    expect(frozenVy).toBeLessThan(cfg.player.move.jumpCutVelocity);

    // 頓幀第 1 幀放開 JUMP，第 2..3 幀不按鍵：Boss 凍結、玩家 vy 凍結、hitstopJumpReleased = true
    for (let h = 0; h < cfg.feedback.hitstopMeleeFrames; h++) {
      jumpHit = step(jumpHit, INPUT_MASK_NONE, cfg, { world }).state;
      expect(jumpHit.boss).toEqual(frozenBoss);
      expect(jumpHit.player.vy).toBe(frozenVy);
      expect(jumpHit.hitstopJumpReleased).toBe(true);
    }

    // 頓幀結束第 1 個活動幀：玩家補套用可變跳高截斷至 jumpCutVelocity，且 Boss 同步推進！
    const afterFreeze = step(jumpHit, INPUT_MASK_NONE, cfg, { world }).state;
    expect(afterFreeze.hitstopJumpReleased).toBe(false);
    expect(afterFreeze.player.vy).toBe(cfg.player.move.jumpCutVelocity);
    expect(afterFreeze.player.jumpCutApplied).toBe(true);
    expect(afterFreeze.boss.phaseFrame).toBe(frozenBoss.phaseFrame + 1);
  });

  it('抹點震波 × 固定雙槽位：清 #1 留 #2 不改號、再按放點 U 補回 #1；判定第 2-4 幀絕不續清點；大座標 2^40 BigInt 圓形判定精確', () => {
    const cfg = createSingleMoveConfig('marker_wipe_wave', { openingWaitFrames: 0 });
    const world = createRoomFromConfig(cfg);
    const floorTopY = cfg.room.floor.y;
    const base = createInitialSimState(
      cfg,
      1501,
      { x: pxToFixed(200), y: floorTopY - cfg.player.hitbox.height },
      world,
    );
    const foot = getBossFootCenter(base.boss);
    const radius = cfg.boss.moves.markerEraser.radius;

    // #1 在 200px 圓內，#2 在 201px 圓外
    let s: SimState = {
      ...base,
      nextMarkerId: 3,
      markers: [
        createMarkerPoint(1, foot.x - radius, floorTopY, 2, 0, 1),
        createMarkerPoint(2, foot.x - radius - pxToFixed(1), floorTopY, 2, 1, 2),
      ],
    };
    for (let f = 0; f < 42; f++) {
      s = step(s, INPUT_MASK_NONE, cfg, { world }).state;
    }
    // 判定第 1 幀：清 #1、留 #2（slot === 2）
    s = step(s, INPUT_MASK_NONE, cfg, { world }).state;
    expect(s.boss.phase).toBe('active');
    expect(s.boss.markerWipeApplied).toBe(true);
    expect(s.markers).toHaveLength(1);
    expect(s.markers[0].slot).toBe(2);

    // 確認按 SWAP_1（空槽 #1）完全無效（no-op，絕不退回傳送 #2）
    const tryEmptySlot1 = step(s, INPUT_BITS.SWAP_1, cfg, { world }).state;
    expect(tryEmptySlot1.player.state).not.toBe('Swap');

    // 判定第 2 幀直接注入一顆圓內紀錄點（或模擬第 2 幀於圓內放點）：驗證 active 第 2..4 幀絕不再次清點！
    let sActive2: SimState = {
      ...s,
      markers: [
        ...s.markers,
        createMarkerPoint(99, foot.x - pxToFixed(50), floorTopY, 2, s.frame, 1),
      ],
    };
    for (let f = 0; f < 3; f++) {
      sActive2 = step(sActive2, INPUT_MASK_NONE, cfg, { world }).state;
      expect(sActive2.boss.phase).toBe('active');
      expect(sActive2.markers.some((m) => m.id === 99)).toBe(true);
    }

    // 接著由原本只留 #2 的狀態按下放點鍵（U）：精準補進空的 #1 槽位，#2 仍維持 slot === 2！
    const afterPlaceU = step(s, INPUT_BITS.PLACE_MARKER, cfg, { world }).state;
    expect(afterPlaceU.markers).toHaveLength(2);
    const slot1 = afterPlaceU.markers.find((m) => m.slot === 1);
    const slot2 = afterPlaceU.markers.find((m) => m.slot === 2);
    expect(slot1).toBeDefined();
    expect(slot2).toBeDefined();
    expect(slot2!.id).toBe(2);
    expect(slot1!.id).toBe(3);

    // 大座標 2^40 BigInt 圓形與 AABB 最近點判定精確（零浮點、零溢位）
    const bigOffset = 2 ** 40;
    const cx = bigOffset + pxToFixed(500);
    const cy = pxToFixed(550);
    const r = pxToFixed(200);
    // 恰好在半徑 200px 圓周外 1 定點單位（1/256 px）：必須判定不重疊
    const justOutside = createAabb(cx - r - pxToFixed(20) - 1, cy - pxToFixed(40), pxToFixed(20), pxToFixed(40));
    expect(doesCircleOverlapAabbInt(cx, cy, r, justOutside)).toBe(false);
    // 恰好貼齊半徑 200px 圓周：必須判定重疊
    const exactTouch = createAabb(cx - r - pxToFixed(20), cy - pxToFixed(40), pxToFixed(20), pxToFixed(40));
    expect(doesCircleOverlapAabbInt(cx, cy, r, exactTouch)).toBe(true);
  });

  it('連三段突進遇右牆停止不穿牆且不卡死；實戰 step 中 floor_sweep → ultimate_recovery 後絕不連出 floor_sweep', () => {
    // 1. 右牆停止與完整跑完 3 段＋24F 後搖不卡死（在右牆旁高處放置安全平台讓玩家位於 Boss 右側上方）
    const dashCfg = createSingleMoveConfig('triple_dash', { openingWaitFrames: 0 });
    const rightWallLeftX = dashCfg.room.walls[1].x;
    const highPlat = dashCfg.room.platforms[1];
    const rightPlatCfg: TunablesConfig = {
      ...structuredClone(dashCfg),
      room: {
        ...structuredClone(dashCfg.room),
        platforms: [
          ...dashCfg.room.platforms,
          {
            x: rightWallLeftX - pxToFixed(60),
            y: highPlat.y,
            width: pxToFixed(60),
            height: highPlat.height,
          },
        ],
      },
    };
    const rightWorld = createRoomFromConfig(rightPlatCfg);
    const maxBossX = rightWallLeftX - rightPlatCfg.boss.hitbox.width;
    let rightWallRun = createInitialSimState(
      rightPlatCfg,
      1601,
      {
        x: rightWallLeftX - rightPlatCfg.player.hitbox.width - pxToFixed(4),
        y: highPlat.y - rightPlatCfg.player.hitbox.height,
      },
      rightWorld,
    );
    rightWallRun = {
      ...rightWallRun,
      boss: {
        ...rightWallRun.boss,
        x: maxBossX - pxToFixed(18),
      },
    };
    const totalDash = 36 + 12 + 8 + 12 + 8 + 12 + 24;
    for (let f = 0; f < totalDash; f++) {
      rightWallRun = step(rightWallRun, INPUT_MASK_NONE, rightPlatCfg, { world: rightWorld }).state;
      expect(rightWallRun.boss.x).toBeLessThanOrEqual(maxBossX);
    }
    expect(rightWallRun.boss.x).toBe(maxBossX);
    expect(rightWallRun.boss.phase).toBe('recovery');
    expect(rightWallRun.boss.phaseFrame).toBe(24);
    // 再推 1 幀：不卡死，順利切換下一招前搖
    const nextMoveAfterWall = step(rightWallRun, INPUT_MASK_NONE, rightPlatCfg, {
      world: rightWorld,
    }).state;
    expect(nextMoveAfterWall.boss.phase).toBe('telegraph');
    expect(nextMoveAfterWall.boss.phaseFrame).toBe(1);

    // 2. 完整 step 迴圈驗證多組種子下 floor_sweep → ultimate_recovery 後的下一招絕不為 floor_sweep
    const world = createRoomFromConfig(dashCfg);
    const normalCfg: TunablesConfig = {
      ...structuredClone(goldenConfig),
      boss: {
        ...structuredClone(goldenConfig.boss),
        openingWaitFrames: 0,
      },
    };
    let observedSweepFollowUps = 0;
    for (let seed = 1; seed <= 30; seed++) {
      let s = createInitialSimState(
        normalCfg,
        seed,
        { x: highPlat.x + pxToFixed(20), y: highPlat.y - normalCfg.player.hitbox.height },
        world,
      );
      let prevMove: BossMoveId | null = null;
      let sawUltimateAfterSweep = false;
      for (let f = 0; f < 400; f++) {
        s = step(s, INPUT_MASK_NONE, normalCfg, { world }).state;
        const cur = s.boss.currentMove;
        if (cur !== prevMove) {
          if (sawUltimateAfterSweep && cur !== null) {
            expect(cur).not.toBe('floor_sweep');
            observedSweepFollowUps += 1;
            sawUltimateAfterSweep = false;
          }
          if (prevMove === 'floor_sweep') {
            expect(cur).toBe('ultimate_recovery');
            sawUltimateAfterSweep = true;
          }
          prevMove = cur;
        }
      }
    }
    expect(observedSweepFollowUps).toBeGreaterThan(5);
  });

  it('重置乾淨度（R 與死亡 60F 自動重置）連同 RNG 完全歸位並重現相同出招序列；連三段突進前搖紅光精確閃爍 3 次', () => {
    const world = createRoomFromConfig(goldenConfig);
    const highPlat = goldenConfig.room.platforms[1];
    const base = createInitialSimState(
      goldenConfig,
      1701,
      { x: highPlat.x + pxToFixed(20), y: highPlat.y - goldenConfig.player.hitbox.height },
      world,
    );

    // 跑 250 幀取得基準 Boss 出招與位置軌跡
    const traceBoss = (start: SimState, frames: number): Array<{ move: BossMoveId | null; phase: BossState['phase']; x: number }> => {
      let s = start;
      const out: Array<{ move: BossMoveId | null; phase: BossState['phase']; x: number }> = [];
      for (let f = 0; f < frames; f++) {
        s = step(s, INPUT_MASK_NONE, goldenConfig, { world }).state;
        out.push({ move: s.boss.currentMove, phase: s.boss.phase, x: s.boss.x });
      }
      return out;
    };

    const baselineTrace = traceBoss(base, 220);

    // 先跑 220 幀讓 Boss 推進多招並改動狀態／RNG，再按 R 重置 → 重跑 220 幀軌跡 100% 一致
    let dirty = base;
    for (let f = 0; f < 220; f++) {
      dirty = step(dirty, INPUT_MASK_NONE, goldenConfig, { world }).state;
    }
    expect(dirty.rng.state).not.toBe(base.rng.state);
    const afterR = step(dirty, INPUT_BITS.RESET, goldenConfig, { world }).state;
    expect(afterR.boss).toEqual(base.boss);
    expect(afterR.rng).toEqual(base.rng);
    expect(traceBoss(afterR, 220)).toEqual(baselineTrace);

    // 同樣測試死亡 60F 自動重置後 RNG 與 Boss 軌跡 100% 一致
    let deadRun: SimState = {
      ...dirty,
      player: {
        ...dirty.player,
        state: 'Dead',
        stateFrame: goldenConfig.whitebox.deathResetFrames - 1,
        hp: 0,
      },
    };
    const afterAuto = step(deadRun, INPUT_MASK_NONE, goldenConfig, { world }).state;
    expect(afterAuto.boss).toEqual(base.boss);
    expect(afterAuto.rng).toEqual(base.rng);
    expect(traceBoss(afterAuto, 220)).toEqual(baselineTrace);

    // 驗證連三段突進前搖 36F（phaseFrame 1..36）於 scene.ts 渲染紅光恰好閃爍 3 次（無第 36 幀殘閃）
    let flashCount = 0;
    let prevFlashing = false;
    const flashMockState = {
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      font: '',
      textAlign: 'left',
      textBaseline: 'alphabetic',
      sawDashFlash: false,
      setLineDash(): void {},
      beginPath(): void {},
      moveTo(): void {},
      lineTo(): void {},
      arc(): void {},
      fill(): void {},
      stroke(): void {},
      fillRect(): void {
        if (flashMockState.fillStyle === BOSS_VISUAL_COLORS.dashFlashFill) {
          flashMockState.sawDashFlash = true;
        }
      },
      strokeRect(): void {},
      fillText(): void {},
    };
    const flashCtx = flashMockState as unknown as CanvasRenderingContext2D;
    for (let pf = 1; pf <= goldenConfig.boss.moves.tripleCharge.telegraphFrames; pf++) {
      flashMockState.sawDashFlash = false;
      const sFrame: SimState = {
        ...base,
        boss: {
          ...base.boss,
          phase: 'telegraph',
          currentMove: 'triple_dash',
          phaseFrame: pf,
        },
      };
      drawSceneFrame(flashCtx, sFrame, world, 1200, 600, { config: goldenConfig });
      if (flashMockState.sawDashFlash && !prevFlashing) {
        flashCount += 1;
      }
      prevFlashing = flashMockState.sawDashFlash;
    }
    expect(flashCount).toBe(3);
    expect(prevFlashing).toBe(false);
  });
});
