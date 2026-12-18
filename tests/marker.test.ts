// tests/marker.test.ts｜T-09 驗收：放置紀錄點與紀錄點管理（按下當幀生成＋15F 後搖、FIFO 上限 2 個不論剩餘次數、
// 每點 usesLeft = 2、放置冷卻 180F 戰鬥倒數、脫戰冷卻立即重置且不進冷卻、後搖可被衝刺取消、
// Hazard 區禁止放點、空中放點無效、Dead 與白盒重置清除紀錄點、渲染唯讀顯示位置與剩餘次數）。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildMarkerRenderDescriptors,
  drawSceneFrame,
  MARKER_SLOT_COLORS,
} from '../src/render/scene';
import { parseTunablesJson, type TunablesConfig } from '../src/sim/config';
import { divFloor, pxToFixed } from '../src/sim/fixed';
import { hashSimState } from '../src/sim/hash';
import { INPUT_BITS, INPUT_MASK_NONE, type InputMask } from '../src/sim/input';
import { extractStateTransitions, formatStateTransitionLines } from '../src/sim/log';
import {
  applyMarkerSwapExchange,
  createMarkerPoint,
  getPlayerMarkerFootPosition,
  INITIAL_MARKER_ID,
  isPlaceMarkerReady,
  placeMarkerInFixedSlot,
  removeMarkerById,
} from '../src/sim/marker';
import { createInitialSimState, resetWhiteboxState, type SimState } from '../src/sim/state';
import { step, type StepOptions } from '../src/sim/step';
import {
  createAabb,
  createHazardZone,
  createRoomBounds,
  createSolidRect,
  createWorld,
  type HazardZone,
  type WorldData,
} from '../src/sim/world';
import { createFakeHitOnPlayer } from './helpers/fake-hit';

const root = fileURLToPath(new URL('..', import.meta.url));
const goldenRaw = readFileSync(resolve(root, 'tests/fixtures/golden-tunables.json'), 'utf8');
const goldenConfig = parseTunablesJson(goldenRaw);

/** 建立寬敞的測試用白盒平地房間。 */
function createMarkerTestWorld(hazards: readonly HazardZone[] = []): {
  world: WorldData;
  floorTopY: number;
  spawnX: number;
  spawnY: number;
} {
  const bounds = createRoomBounds(0, 0, pxToFixed(1200), pxToFixed(600));
  const floorTopY = pxToFixed(550);
  const floor = createSolidRect(
    'floor',
    'floor',
    createAabb(0, floorTopY, pxToFixed(1200), pxToFixed(50)),
  );
  const world = createWorld(bounds, [floor], hazards);
  const spawnX = pxToFixed(300);
  const spawnY = floorTopY - goldenConfig.player.hitbox.height;
  return { world, floorTopY, spawnX, spawnY };
}

/** 深度凍結工具，確保純函式與唯讀渲染絕不修改傳入物件。 */
function deepFreeze<T>(obj: T): T {
  if (obj !== null && typeof obj === 'object') {
    Object.freeze(obj);
    for (const value of Object.values(obj as Record<string, unknown>)) {
      deepFreeze(value);
    }
  }
  return obj;
}

/** 連續執行輸入序列並記錄逐幀狀態與轉換日誌。 */
function runFrames(
  initial: SimState,
  masks: readonly InputMask[],
  config: TunablesConfig,
  options: StepOptions,
): {
  state: SimState;
  states: SimState[];
  transitionLines: string[];
} {
  let state = initial;
  const states: SimState[] = [];
  const transitionLines: string[] = [];
  for (let i = 0; i < masks.length; i++) {
    const res = step(state, masks[i], config, options);
    state = res.state;
    states.push(state);
    transitionLines.push(...formatStateTransitionLines(extractStateTransitions(res.events)));
  }
  return { state, states, transitionLines };
}

describe('放置紀錄點基礎規則：按下當幀生成、腳下座標、usesLeft 與 15F 後搖（GDD 第 3、8、10.6 節）', () => {
  it('按下 PLACE_MARKER 當幀立即在玩家腳下生成紀錄點（usesLeft = 2），之後精確 15F 後搖，第 16 幀回 Idle', () => {
    const { world, floorTopY, spawnX, spawnY } = createMarkerTestWorld();
    const initial = createInitialSimState(goldenConfig, 101, { x: spawnX, y: spawnY }, world);

    // 幀 0 按下放點鍵，之後連續 16 幀無輸入（共 17 幀）
    const masks: InputMask[] = [
      INPUT_BITS.PLACE_MARKER,
      ...Array<InputMask>(16).fill(INPUT_MASK_NONE),
    ];
    const run = runFrames(initial, masks, goldenConfig, { world });

    // 幀 0（按下當幀）：立即生成紀錄點於腳下，進入 PlaceMarker
    const expectedFootX = spawnX + divFloor(goldenConfig.player.hitbox.width, 2);
    const expectedFootY = floorTopY;
    expect(run.states[0].markers).toEqual([
      {
        id: 1,
        slot: 1,
        x: expectedFootX,
        y: expectedFootY,
        usesLeft: goldenConfig.marker.usesLeft,
        placedFrame: 0,
      },
    ]);
    expect(run.states[0].nextMarkerId).toBe(2);
    expect(run.states[0].player.state).toBe('PlaceMarker');
    expect(run.states[0].player.stateFrame).toBe(1);

    // 幀 0..14（共 15F）：全程處於 PlaceMarker 後搖
    for (let f = 0; f < goldenConfig.marker.placeRecoveryFrames; f++) {
      expect(run.states[f].player.state).toBe('PlaceMarker');
      expect(run.states[f].markers).toHaveLength(1);
    }

    // 幀 15（第 16 幀）：後搖結束退出回 Idle，紀錄點維持保留
    expect(run.states[15].player.state).toBe('Idle');
    expect(run.states[15].markers).toHaveLength(1);
    expect(run.transitionLines).toEqual([
      'F0 Idle -> PlaceMarker (place_marker)',
      'F15 PlaceMarker -> Idle (place_marker_end)',
    ]);
  });

  it('持續按住 PLACE_MARKER 不會重複產生按下邊緣或重覆放置（即使脫戰且後搖結束）', () => {
    const { world, spawnX, spawnY } = createMarkerTestWorld();
    const base = createInitialSimState(goldenConfig, 102, { x: spawnX, y: spawnY }, world);
    const outOfCombat: SimState = { ...base, inCombat: false };

    // 連續 25 幀按住 PLACE_MARKER，只應於幀 0 放置一次
    const masks = Array<InputMask>(25).fill(INPUT_BITS.PLACE_MARKER);
    const run = runFrames(outOfCombat, masks, goldenConfig, { world });

    expect(run.states[0].markers).toHaveLength(1);
    expect(run.state.markers).toHaveLength(1);
    expect(run.state.markers[0].id).toBe(1);
    expect(run.state.player.state).toBe('Idle');
  });

  it('跑步中按下放點：紀錄點固定在按下當幀腳下位置，後搖期間水平速度自然減速停住', () => {
    const { world, spawnX, spawnY } = createMarkerTestWorld();
    const initial = createInitialSimState(goldenConfig, 103, { x: spawnX, y: spawnY }, world);

    // 先向右跑 8 幀達滿跑速 1024
    const afterRun = runFrames(initial, Array<InputMask>(8).fill(INPUT_BITS.RIGHT), goldenConfig, {
      world,
    }).state;
    expect(afterRun.player.state).toBe('Run');
    expect(afterRun.player.vx).toBe(goldenConfig.player.move.maxRunSpeed);

    const expectedFoot = getPlayerMarkerFootPosition(afterRun.player);

    // 按下放點後跑完 15F 後搖
    const afterPlace = runFrames(
      afterRun,
      [INPUT_BITS.PLACE_MARKER, ...Array<InputMask>(15).fill(INPUT_MASK_NONE)],
      goldenConfig,
      { world },
    );

    // 紀錄點座標固定為按下當幀腳下，不隨玩家減速滑行移動
    expect(afterPlace.states[0].markers[0].x).toBe(expectedFoot.x);
    expect(afterPlace.states[0].markers[0].y).toBe(expectedFoot.y);
    expect(afterPlace.state.markers[0].x).toBe(expectedFoot.x);
    expect(afterPlace.state.markers[0].y).toBe(expectedFoot.y);
    expect(afterPlace.state.player.x).toBeGreaterThan(afterRun.player.x);
    expect(afterPlace.state.player.vx).toBe(0);
    expect(afterPlace.state.player.state).toBe('Idle');
  });
});

describe('場上上限 2 個與 FIFO 移除最舊點（不論剩餘次數，GDD 第 3、8 節）', () => {
  it('放置第 3 個紀錄點時移除最舊點（即使最舊點 usesLeft = 2 多於較新點 usesLeft = 1）', () => {
    const { world, spawnX, spawnY } = createMarkerTestWorld();
    const base = createInitialSimState(goldenConfig, 201, { x: spawnX, y: spawnY }, world);
    // 脫戰方便快速連放測試 FIFO 行為
    let state: SimState = { ...base, inCombat: false };

    // 1. 放第 1 個點（id = 1，固定槽位 #1）
    state = step(state, INPUT_BITS.PLACE_MARKER, goldenConfig, { world }).state;
    const marker1Pos = { x: state.markers[0].x, y: state.markers[0].y };
    expect(state.markers).toHaveLength(1);
    expect(state.markers[0].id).toBe(1);
    expect(state.markers[0].slot).toBe(1);
    expect(state.markers[0].usesLeft).toBe(2);

    // 2. 等後搖結束並往右移動一段距離，放第 2 個點（id = 2，固定槽位 #2）
    state = runFrames(
      state,
      [...Array<InputMask>(15).fill(INPUT_MASK_NONE), ...Array<InputMask>(10).fill(INPUT_BITS.RIGHT)],
      goldenConfig,
      { world },
    ).state;
    state = step(state, INPUT_BITS.PLACE_MARKER, goldenConfig, { world }).state;
    expect(state.markers).toHaveLength(2);
    expect(state.markers[0].id).toBe(1);
    expect(state.markers[0].slot).toBe(1);
    expect(state.markers[1].id).toBe(2);
    expect(state.markers[1].slot).toBe(2);
    const marker2Pos = { x: state.markers[1].x, y: state.markers[1].y };
    expect(marker2Pos.x).toBeGreaterThan(marker1Pos.x);

    // 3. 刻意將較新的第 2 個點 usesLeft 降為 1（模擬已換位過 1 次），而最舊的第 1 個點仍是 2（剩餘次數較多）
    state = {
      ...state,
      markers: [
        createMarkerPoint(
          state.markers[0].id,
          state.markers[0].x,
          state.markers[0].y,
          2,
          state.markers[0].placedFrame,
          1,
        ),
        createMarkerPoint(
          state.markers[1].id,
          state.markers[1].x,
          state.markers[1].y,
          1,
          state.markers[1].placedFrame,
          2,
        ),
      ],
    };

    // 4. 等後搖結束並再往右走，放第 3 個點（id = 3）
    state = runFrames(
      state,
      [...Array<InputMask>(15).fill(INPUT_MASK_NONE), ...Array<InputMask>(10).fill(INPUT_BITS.RIGHT)],
      goldenConfig,
      { world },
    ).state;
    const expectedMarker3Foot = getPlayerMarkerFootPosition(state.player);
    state = step(state, INPUT_BITS.PLACE_MARKER, goldenConfig, { world }).state;

    // 嚴格 FIFO：移除最舊的 id = 1（#1），新點 id = 3 沿用被覆蓋的 #1 槽位；未動的 id = 2 絕不改號（維持 #2）！
    expect(state.markers).toHaveLength(goldenConfig.marker.maxCount);
    expect(state.markers[0].id).toBe(2);
    expect(state.markers[0].slot).toBe(2);
    expect(state.markers[0].x).toBe(marker2Pos.x);
    expect(state.markers[0].y).toBe(marker2Pos.y);
    expect(state.markers[0].usesLeft).toBe(1);
    expect(state.markers[1].id).toBe(3);
    expect(state.markers[1].slot).toBe(1);
    expect(state.markers[1].x).toBe(expectedMarker3Foot.x);
    expect(state.markers[1].y).toBe(expectedMarker3Foot.y);
    expect(state.markers[1].usesLeft).toBe(goldenConfig.marker.usesLeft);
  });

  it('T-11F 固定雙槽位防錯亂：連續 FIFO 覆蓋交替沿用原槽位、同幀比 id、耗盡與抹點清除絕不改號', () => {
    const y = pxToFixed(550);

    // 1. 空場放點 → #1；再放點 → #2；第 3 顆覆蓋最舊 (#1) 沿用 #1（#2 不變）；第 4 顆覆蓋最舊 (#2) 沿用 #2（#1 不變）
    const p1 = placeMarkerInFixedSlot([], 1, pxToFixed(100), y, 2, 10, 2);
    expect(p1.placedMarker.slot).toBe(1);
    expect(p1.removed).toEqual([]);

    const p2 = placeMarkerInFixedSlot(p1.markers, 2, pxToFixed(200), y, 2, 20, 2);
    expect(p2.placedMarker.slot).toBe(2);
    expect(p2.markers.map((m) => [m.id, m.slot])).toEqual([
      [1, 1],
      [2, 2],
    ]);

    const p3 = placeMarkerInFixedSlot(p2.markers, 3, pxToFixed(300), y, 2, 30, 2);
    expect(p3.removed.map((m) => [m.id, m.slot])).toEqual([[1, 1]]);
    expect(p3.placedMarker.slot).toBe(1);
    expect(p3.markers.map((m) => [m.id, m.slot])).toEqual([
      [2, 2],
      [3, 1],
    ]);

    const p4 = placeMarkerInFixedSlot(p3.markers, 4, pxToFixed(400), y, 2, 40, 2);
    expect(p4.removed.map((m) => [m.id, m.slot])).toEqual([[2, 2]]);
    expect(p4.placedMarker.slot).toBe(2);
    expect(p4.markers.map((m) => [m.id, m.slot])).toEqual([
      [3, 1],
      [4, 2],
    ]);

    // 2. 同幀放置（placedFrame 相同）比 id 較小者較早：id=5(#2) 早於 id=6(#1) → 覆蓋 id=5 並沿用 #2，id=6 維持 #1
    const sameFrameMarkers = [
      createMarkerPoint(6, pxToFixed(600), y, 2, 50, 1),
      createMarkerPoint(5, pxToFixed(500), y, 2, 50, 2),
    ];
    const pTie = placeMarkerInFixedSlot(sameFrameMarkers, 7, pxToFixed(700), y, 2, 60, 2);
    expect(pTie.removed.map((m) => [m.id, m.slot])).toEqual([[5, 2]]);
    expect(pTie.placedMarker.slot).toBe(2);
    expect(pTie.markers.map((m) => [m.id, m.slot])).toEqual([
      [6, 1],
      [7, 2],
    ]);

    // 3. #1 耗盡消失（usesLeft 1 -> 0）：只移除 #1，#2 絕不改號成 #1；再放新點補入空出的 #1 槽位
    const oneUseEach = [
      createMarkerPoint(10, pxToFixed(100), y, 1, 70, 1),
      createMarkerPoint(11, pxToFixed(200), y, 2, 80, 2),
    ];
    const exhausted1 = applyMarkerSwapExchange(oneUseEach, 10, pxToFixed(150), y);
    expect(exhausted1.destroyed).toBe(true);
    expect(exhausted1.markers.map((m) => [m.id, m.slot])).toEqual([[11, 2]]);

    const refill1 = placeMarkerInFixedSlot(exhausted1.markers, 12, pxToFixed(250), y, 2, 90, 2);
    expect(refill1.placedMarker.slot).toBe(1);
    expect(refill1.markers.map((m) => [m.id, m.slot])).toEqual([
      [11, 2],
      [12, 1],
    ]);

    // 4. 模擬 Boss 抹點清除 #2：只移除 #2，#1 絕不改號；再放新點補入 #2
    const erased2 = removeMarkerById(refill1.markers, 11);
    expect(erased2.map((m) => [m.id, m.slot])).toEqual([[12, 1]]);
    const refill2 = placeMarkerInFixedSlot(erased2, 13, pxToFixed(350), y, 2, 100, 2);
    expect(refill2.placedMarker.slot).toBe(2);
    expect(refill2.markers.map((m) => [m.id, m.slot])).toEqual([
      [12, 1],
      [13, 2],
    ]);
  });
});

describe('放置冷卻 180F（戰鬥倒數）與脫戰立即重置／不進冷卻（GDD 第 3、8 節）', () => {
  it('戰鬥中放置進入 180F 冷卻：第 179 幀仍無法放點，第 180 幀精確就緒可再次放點', () => {
    const { world, spawnX, spawnY } = createMarkerTestWorld();
    const initial = createInitialSimState(goldenConfig, 301, { x: spawnX, y: spawnY }, world);
    // 單測 180F 放置冷卻計時，隔離木樁 Boss 以免受擊頓幀偏移冷卻幀數
    let state: SimState = {
      ...initial,
      boss: { ...initial.boss, hp: 0, phase: 'dead' },
    };
    expect(state.inCombat).toBe(true);
    expect(isPlaceMarkerReady(state.player, state.inCombat)).toBe(true);

    // 幀 0 放第 1 個點：設冷卻 180F，幀 0 末倒數成 179
    state = step(state, INPUT_BITS.PLACE_MARKER, goldenConfig, { world }).state;
    expect(state.frame).toBe(1);
    expect(state.markers).toHaveLength(1);
    expect(state.player.placeMarkerCooldownFrames).toBe(goldenConfig.marker.cooldownFrames - 1);
    expect(isPlaceMarkerReady(state.player, state.inCombat)).toBe(false);

    // 推進 178 幀到達幀 179 開始前（共跑完 179 幀，冷卻剩 1）
    state = runFrames(state, Array<InputMask>(178).fill(INPUT_MASK_NONE), goldenConfig, {
      world,
    }).state;
    expect(state.frame).toBe(179);
    expect(state.player.state).toBe('Idle');
    expect(state.player.placeMarkerCooldownFrames).toBe(1);

    // 幀 179 按下放點鍵 → 冷卻尚餘 1F，放點無效（仍只有 1 個點、維持 Idle），幀末冷卻歸 0
    const blocked = step(state, INPUT_BITS.PLACE_MARKER, goldenConfig, { world }).state;
    expect(blocked.frame).toBe(180);
    expect(blocked.markers).toHaveLength(1);
    expect(blocked.player.state).toBe('Idle');
    expect(blocked.player.placeMarkerCooldownFrames).toBe(0);
    expect(isPlaceMarkerReady(blocked.player, blocked.inCombat)).toBe(true);

    // 先以幀 179 不按鍵到達幀 180（使幀 180 產生按下邊緣）
    const readyAt180 = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
    expect(readyAt180.frame).toBe(180);
    expect(readyAt180.player.placeMarkerCooldownFrames).toBe(0);

    // 幀 180 按下放點鍵 → 精確滿 180F，成功放置第 2 個點並再度進入 180F 冷卻
    const placedSecond = step(readyAt180, INPUT_BITS.PLACE_MARKER, goldenConfig, { world }).state;
    expect(placedSecond.markers).toHaveLength(2);
    expect(placedSecond.markers[1].id).toBe(2);
    expect(placedSecond.player.state).toBe('PlaceMarker');
    expect(placedSecond.player.placeMarkerCooldownFrames).toBe(
      goldenConfig.marker.cooldownFrames - 1,
    );
  });

  it('脫戰（inCombat === false）時殘留冷卻立即重置為 0，且放點不進冷卻', () => {
    const { world, spawnX, spawnY } = createMarkerTestWorld();
    let state = createInitialSimState(goldenConfig, 302, { x: spawnX, y: spawnY }, world);

    // 1. 戰鬥中放點進入 180F 冷卻，跑完 15F 後搖（冷卻仍剩 164F）
    state = runFrames(
      state,
      [INPUT_BITS.PLACE_MARKER, ...Array<InputMask>(15).fill(INPUT_MASK_NONE)],
      goldenConfig,
      { world },
    ).state;
    expect(state.player.state).toBe('Idle');
    expect(state.player.placeMarkerCooldownFrames).toBe(164);

    // 2. 切為脫戰（inCombat = false）不按鍵跑 1 幀：冷卻立即歸 0（重置）
    const afterLeaveCombat = step({ ...state, inCombat: false }, INPUT_MASK_NONE, goldenConfig, {
      world,
    }).state;
    expect(afterLeaveCombat.player.placeMarkerCooldownFrames).toBe(0);
    expect(isPlaceMarkerReady(afterLeaveCombat.player, true)).toBe(true);

    // 3. 戰鬥冷卻中切為脫戰「當幀」直接按放點：立即就緒可放點，且放點後冷卻為 0（不進冷卻）
    const immediateOutOfCombatPlace = step(
      { ...state, inCombat: false },
      INPUT_BITS.PLACE_MARKER,
      goldenConfig,
      { world },
    ).state;
    expect(immediateOutOfCombatPlace.markers).toHaveLength(2);
    expect(immediateOutOfCombatPlace.player.state).toBe('PlaceMarker');
    expect(immediateOutOfCombatPlace.player.placeMarkerCooldownFrames).toBe(0);

    // 4. 等後搖結束再放一次（仍脫戰），冷卻依舊為 0
    const afterRecovery = runFrames(
      immediateOutOfCombatPlace,
      Array<InputMask>(15).fill(INPUT_MASK_NONE),
      goldenConfig,
      { world },
    ).state;
    const thirdPlace = step(afterRecovery, INPUT_BITS.PLACE_MARKER, goldenConfig, { world }).state;
    expect(thirdPlace.markers).toHaveLength(2);
    expect(thirdPlace.markers[1].id).toBe(3);
    expect(thirdPlace.player.placeMarkerCooldownFrames).toBe(0);
  });
});

describe('放置後搖取消規則：可被衝刺取消（GDD 第 2.1、8、10.6 節）', () => {
  it('PlaceMarker 後搖中按衝刺立即取消進入 IDash／NormalDash，已生成的紀錄點保留且冷卻照常倒數', () => {
    const { world, spawnX, spawnY } = createMarkerTestWorld();
    const initial = createInitialSimState(goldenConfig, 401, { x: spawnX, y: spawnY }, world);

    // 幀 0 放點，幀 1..2 後搖中，幀 3 按衝刺取消後搖
    const run = runFrames(
      initial,
      [
        INPUT_BITS.PLACE_MARKER,
        INPUT_MASK_NONE,
        INPUT_MASK_NONE,
        INPUT_BITS.RIGHT | INPUT_BITS.DASH,
      ],
      goldenConfig,
      { world },
    );

    expect(run.states[0].player.state).toBe('PlaceMarker');
    expect(run.states[2].player.state).toBe('PlaceMarker');
    expect(run.states[3].player.state).toBe('IDash');
    expect(run.states[3].markers).toHaveLength(1);
    expect(run.states[3].markers[0].id).toBe(1);
    expect(run.states[3].player.placeMarkerCooldownFrames).toBe(
      goldenConfig.marker.cooldownFrames - 4,
    );
    expect(run.transitionLines).toEqual([
      'F0 Idle -> PlaceMarker (place_marker)',
      'F3 PlaceMarker -> IDash (dash_cancel_place_marker)',
    ]);

    // 驗證無敵衝刺冷卻中也可由一般衝刺取消 PlaceMarker 後搖
    const iDashOnCd: SimState = {
      ...initial,
      player: {
        ...initial.player,
        dash: {
          ...initial.player.dash,
          iDashCooldownFrames: 100,
        },
      },
    };
    const normalDashCancel = runFrames(
      iDashOnCd,
      [INPUT_BITS.PLACE_MARKER, INPUT_BITS.DASH],
      goldenConfig,
      { world },
    );
    expect(normalDashCancel.states[1].player.state).toBe('NormalDash');
    expect(normalDashCancel.states[1].markers).toHaveLength(1);
    expect(normalDashCancel.transitionLines).toEqual([
      'F0 Idle -> PlaceMarker (place_marker)',
      'F1 PlaceMarker -> NormalDash (dash_cancel_place_marker)',
    ]);
  });

  it('PlaceMarker 後搖中按跳躍或平 A 不會取消後搖，僅進 6F 緩衝並於後搖結束當幀消費', () => {
    const { world, spawnX, spawnY } = createMarkerTestWorld();
    const initial = createInitialSimState(goldenConfig, 402, { x: spawnX, y: spawnY }, world);

    // 幀 0 放點；幀 12（距後搖結束第 15 幀為 3 幀，在 6F 緩衝內）按跳躍
    const masks: InputMask[] = [
      INPUT_BITS.PLACE_MARKER,
      ...Array<InputMask>(11).fill(INPUT_MASK_NONE),
      INPUT_BITS.JUMP,
      ...Array<InputMask>(3).fill(INPUT_MASK_NONE),
    ];
    const run = runFrames(initial, masks, goldenConfig, { world });

    // 幀 12..14 仍維持 PlaceMarker（未被跳躍取消）
    expect(run.states[12].player.state).toBe('PlaceMarker');
    expect(run.states[13].player.state).toBe('PlaceMarker');
    expect(run.states[14].player.state).toBe('PlaceMarker');
    // 幀 15 後搖結束當幀立即消費尚未過期的跳躍緩衝起跳進入 Air
    expect(run.states[15].player.state).toBe('Air');
    expect(run.states[15].player.vy).toBe(goldenConfig.player.move.jumpVelocity);
  });
});

describe('Hazard 區與空中禁止放點（GDD 第 6 節漏洞 05、第 10.5、10.6 節）', () => {
  it('透過 step options 注入覆蓋玩家的 Hazard 區時禁止放點，不生成點、不進後搖、不耗冷卻；移出後可放點', () => {
    const { world, floorTopY, spawnX, spawnY } = createMarkerTestWorld();
    const initial = createInitialSimState(goldenConfig, 501, { x: spawnX, y: spawnY }, world);

    // 1. 注入覆蓋玩家身體的 Hazard 區（透過 step options.hazardZones）
    const bodyHazard = createHazardZone(
      'spikes-body',
      createAabb(spawnX - pxToFixed(10), floorTopY - pxToFixed(20), pxToFixed(40), pxToFixed(20)),
      1,
    );
    const blockedByBody = step(initial, INPUT_BITS.PLACE_MARKER, goldenConfig, {
      world,
      hazardZones: [bodyHazard],
    }).state;
    expect(blockedByBody.markers).toEqual([]);
    expect(blockedByBody.player.state).toBe('Idle');
    expect(blockedByBody.player.placeMarkerCooldownFrames).toBe(0);
    expect(blockedByBody.nextMarkerId).toBe(INITIAL_MARKER_ID);

    // 2. 注入位於腳底地板表面的 Hazard 區（邊界貼齊玩家腳底 y = floorTopY）
    const floorSurfaceHazard = createHazardZone(
      'spikes-floor',
      createAabb(spawnX - pxToFixed(10), floorTopY, pxToFixed(40), pxToFixed(16)),
      1,
    );
    const blockedBySurface = step(initial, INPUT_BITS.PLACE_MARKER, goldenConfig, {
      world,
      hazardZones: [floorSurfaceHazard],
    }).state;
    expect(blockedBySurface.markers).toEqual([]);
    expect(blockedBySurface.player.state).toBe('Idle');
    expect(blockedBySurface.player.placeMarkerCooldownFrames).toBe(0);

    // 3. 玩家遠離該 Hazard 區後即可正常放點
    const farHazard = createHazardZone(
      'spikes-far',
      createAabb(spawnX + pxToFixed(200), floorTopY - pxToFixed(20), pxToFixed(40), pxToFixed(20)),
      1,
    );
    const allowed = step(initial, INPUT_BITS.PLACE_MARKER, goldenConfig, {
      world,
      hazardZones: [farHazard],
    }).state;
    expect(allowed.markers).toHaveLength(1);
    expect(allowed.player.state).toBe('PlaceMarker');

    // 4. 透過 world.hazards 內建 Hazard 同樣禁止放點
    const worldWithHazard = createMarkerTestWorld([bodyHazard]).world;
    const blockedByWorldHazard = step(initial, INPUT_BITS.PLACE_MARKER, goldenConfig, {
      world: worldWithHazard,
    }).state;
    expect(blockedByWorldHazard.markers).toEqual([]);
    expect(blockedByWorldHazard.player.state).toBe('Idle');
  });

  it('空中放點無效：不生成紀錄點、不進 PlaceMarker、不進緩衝、不消耗冷卻；著地後正常放點', () => {
    const { world, spawnX, spawnY } = createMarkerTestWorld();
    let state = createInitialSimState(goldenConfig, 502, { x: spawnX, y: spawnY }, world);

    // 起跳進入空中
    state = step(state, INPUT_BITS.JUMP, goldenConfig, { world }).state;
    expect(state.player.state).toBe('Air');
    expect(state.player.onGround).toBe(false);

    // 空中按下放點鍵
    const airAttempt = step(state, INPUT_BITS.PLACE_MARKER, goldenConfig, { world }).state;
    expect(airAttempt.player.state).toBe('Air');
    expect(airAttempt.markers).toEqual([]);
    expect(airAttempt.player.placeMarkerCooldownFrames).toBe(0);
    expect(airAttempt.inputBuffer.action).toBeNull();
    expect(airAttempt.nextMarkerId).toBe(INITIAL_MARKER_ID);

    // 落回地面後放點成功
    let landed = airAttempt;
    for (let i = 0; i < 60 && !landed.player.onGround; i++) {
      landed = step(landed, INPUT_MASK_NONE, goldenConfig, { world }).state;
    }
    expect(landed.player.onGround).toBe(true);

    const groundPlace = step(landed, INPUT_BITS.PLACE_MARKER, goldenConfig, { world }).state;
    expect(groundPlace.markers).toHaveLength(1);
    expect(groundPlace.player.state).toBe('PlaceMarker');
  });
});

describe('Dead 與白盒重置清除全部紀錄點（GDD 第 2.1、10.8 節與總指揮追加規則）', () => {
  it('致命傷進入 Dead 當幀立即清除全部紀錄點並重設冷卻與 ID（非致命傷保留紀錄點）', () => {
    const { world, spawnX, spawnY } = createMarkerTestWorld();
    let state = createInitialSimState(goldenConfig, 601, { x: spawnX, y: spawnY }, world);

    // 先在地面放置 2 個紀錄點（暫切脫戰快速放滿 2 個，再回戰鬥放第 2 個進入冷卻）
    state = step({ ...state, inCombat: false }, INPUT_BITS.PLACE_MARKER, goldenConfig, {
      world,
    }).state;
    state = runFrames(
      state,
      [...Array<InputMask>(15).fill(INPUT_MASK_NONE), ...Array<InputMask>(8).fill(INPUT_BITS.RIGHT)],
      goldenConfig,
      { world },
    ).state;
    state = step({ ...state, inCombat: true }, INPUT_BITS.PLACE_MARKER, goldenConfig, {
      world,
    }).state;
    expect(state.markers).toHaveLength(2);
    expect(state.player.placeMarkerCooldownFrames).toBeGreaterThan(0);

    // 1. 非致命傷（扣 1 血進 HurtStun）：紀錄點保留不清除
    const nonFatalHit = createFakeHitOnPlayer(state.player, {
      damage: 1,
      attackInstanceId: 9001,
    });
    const afterHurt = step(state, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [nonFatalHit],
    }).state;
    expect(afterHurt.player.state).toBe('HurtStun');
    expect(afterHurt.markers).toHaveLength(2);

    // 2. 等頓幀與無敵幀歸零後再給致命傷進入 Dead：當幀清除全部紀錄點並重設冷卻與 nextMarkerId
    const readyForFatal: SimState = {
      ...afterHurt,
      hitstopFrames: 0,
      player: {
        ...afterHurt.player,
        invulnFrames: 0,
      },
    };
    const fatalHit = createFakeHitOnPlayer(readyForFatal.player, {
      damage: readyForFatal.player.hp,
      attackInstanceId: 9002,
    });
    const afterDead = step(readyForFatal, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [fatalHit],
    }).state;
    expect(afterDead.player.state).toBe('Dead');
    expect(afterDead.player.hp).toBe(0);
    expect(afterDead.markers).toEqual([]);
    expect(afterDead.nextMarkerId).toBe(INITIAL_MARKER_ID);
    expect(afterDead.player.placeMarkerCooldownFrames).toBe(0);

    // 3. 受擊頓幀（hitstopHurtFrames）＋ Dead 滿 60F 自動重置後同樣無紀錄點、冷卻為 0
    const afterAutoReset = runFrames(
      afterDead,
      Array<InputMask>(
        goldenConfig.feedback.hitstopHurtFrames + goldenConfig.whitebox.deathResetFrames,
      ).fill(INPUT_MASK_NONE),
      goldenConfig,
      { world },
    ).state;
    expect(afterAutoReset.player.state).toBe('Idle');
    expect(afterAutoReset.player.hp).toBe(goldenConfig.player.hp);
    expect(afterAutoReset.markers).toEqual([]);
    expect(afterAutoReset.nextMarkerId).toBe(INITIAL_MARKER_ID);
    expect(afterAutoReset.player.placeMarkerCooldownFrames).toBe(0);
  });

  it('resetWhiteboxState 與 INPUT_BITS.RESET 皆清除全部紀錄點並重設冷卻與 nextMarkerId', () => {
    const { world, spawnX, spawnY } = createMarkerTestWorld();
    let state = createInitialSimState(goldenConfig, 602, { x: spawnX, y: spawnY }, world);

    // 放 1 個點並進入冷卻
    state = step(state, INPUT_BITS.PLACE_MARKER, goldenConfig, { world }).state;
    expect(state.markers).toHaveLength(1);
    expect(state.nextMarkerId).toBe(2);
    expect(state.player.placeMarkerCooldownFrames).toBe(goldenConfig.marker.cooldownFrames - 1);

    // 1. 直接呼叫 resetWhiteboxState（state.ts）
    const directReset = resetWhiteboxState(state, goldenConfig, world).state;
    expect(directReset.markers).toEqual([]);
    expect(directReset.nextMarkerId).toBe(INITIAL_MARKER_ID);
    expect(directReset.player.placeMarkerCooldownFrames).toBe(0);

    // 2. 透過 INPUT_BITS.RESET 經由 step 立即重置
    const inputReset = step(state, INPUT_BITS.RESET, goldenConfig, { world }).state;
    expect(inputReset.markers).toEqual([]);
    expect(inputReset.nextMarkerId).toBe(INITIAL_MARKER_ID);
    expect(inputReset.player.placeMarkerCooldownFrames).toBe(0);
    expect(inputReset.player.state).toBe('Idle');
  });
});

describe('渲染層唯讀顯示紀錄點位置與剩餘次數（src/render/scene.ts）', () => {
  it('buildMarkerRenderDescriptors 與 drawSceneFrame 顯示所有紀錄點位置與 usesLeft，且不回寫狀態', () => {
    const { world, floorTopY, spawnX, spawnY } = createMarkerTestWorld();
    const base = createInitialSimState(goldenConfig, 701, { x: spawnX, y: spawnY }, world);
    const stateWithMarkers: SimState = {
      ...base,
      nextMarkerId: 3,
      markers: [
        createMarkerPoint(1, pxToFixed(300), floorTopY, 2, 10, 1),
        createMarkerPoint(2, pxToFixed(600), floorTopY, 1, 25, 2),
      ],
    };

    const frozenState = deepFreeze(structuredClone(stateWithMarkers));
    const frozenWorld = deepFreeze(structuredClone(world));
    const hashBefore = hashSimState(frozenState);

    // 1. 驗證唯讀描述資料（含固定槽位 #1/#2 標註與高對比區分色）
    const descriptors = buildMarkerRenderDescriptors(frozenState, frozenWorld, 1200, 600);
    expect(descriptors).toHaveLength(2);
    expect(descriptors[0].id).toBe(1);
    expect(descriptors[0].slot).toBe(1);
    expect(descriptors[0].usesLeft).toBe(2);
    expect(descriptors[0].label).toBe('#1 ×2');
    expect(descriptors[0].fillStyle).toBe(MARKER_SLOT_COLORS[1].fill);
    expect(descriptors[0].anchorX).toBe(300);
    expect(descriptors[0].anchorY).toBe(550);

    expect(descriptors[1].id).toBe(2);
    expect(descriptors[1].slot).toBe(2);
    expect(descriptors[1].usesLeft).toBe(1);
    expect(descriptors[1].label).toBe('#2 ×1');
    expect(descriptors[1].fillStyle).toBe(MARKER_SLOT_COLORS[2].fill);
    expect(descriptors[1].anchorX).toBe(600);
    expect(descriptors[1].anchorY).toBe(550);

    // 2. 以 mock CanvasRenderingContext2D 驗證 drawSceneFrame 實際繪製雙槽高對比方塊與 #1/#2 標註文字
    const drawnTexts: Array<{ text: string; x: number; y: number; fillStyle: string }> = [];
    const filledRectColors: string[] = [];
    const mockCtxState = {
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 0,
      font: '',
      textAlign: 'left',
      textBaseline: 'alphabetic',
      fillRect(): void {
        filledRectColors.push(mockCtxState.fillStyle);
      },
      strokeRect(): void {
        // 僅驗證可正常呼叫
      },
      fillText(text: string, x: number, y: number): void {
        drawnTexts.push({ text, x, y, fillStyle: mockCtxState.fillStyle });
      },
    };
    const mockCtx = mockCtxState as unknown as CanvasRenderingContext2D;

    drawSceneFrame(mockCtx, frozenState, frozenWorld, 1200, 600);

    // 有繪製 #1 亮青與 #2 亮紫羅蘭填色，以及兩個紀錄點的 '#1 ×2' 與 '#2 ×1' 標註文字
    expect(filledRectColors).toContain(MARKER_SLOT_COLORS[1].fill);
    expect(filledRectColors).toContain(MARKER_SLOT_COLORS[2].fill);
    const label1 = drawnTexts.find((t) => t.text === '#1 ×2');
    const label2 = drawnTexts.find((t) => t.text === '#2 ×1');
    expect(label1).toBeDefined();
    expect(label2).toBeDefined();
    expect(label1?.x).toBe(descriptors[0].labelX);
    expect(label2?.x).toBe(descriptors[1].labelX);

    // 狀態未被回寫（深度凍結未拋錯且雜湊完全一致）
    expect(hashSimState(frozenState)).toBe(hashBefore);
  });
});

describe('參數驅動、純函式不變性與確定性重播', () => {
  it('修改 config.marker 參數（後搖／冷卻／上限／初始次數）立即生效，無寫死數值', () => {
    const { world, spawnX, spawnY } = createMarkerTestWorld();
    const customConfig: TunablesConfig = {
      ...structuredClone(goldenConfig),
      marker: {
        placeStartupFrames: 0,
        placeRecoveryFrames: 5,
        cooldownFrames: 10,
        maxCount: 3,
        usesLeft: 4,
      },
    };

    let state = createInitialSimState(customConfig, 801, { x: spawnX, y: spawnY }, world);
    // 幀 0 放點
    const run = runFrames(
      state,
      [INPUT_BITS.PLACE_MARKER, ...Array<InputMask>(10).fill(INPUT_MASK_NONE)],
      customConfig,
      { world },
    );

    // 初始 usesLeft 讀自 customConfig = 4
    expect(run.states[0].markers[0].usesLeft).toBe(4);
    // 5F 後搖：幀 4 仍在 PlaceMarker，幀 5 回 Idle
    expect(run.states[4].player.state).toBe('PlaceMarker');
    expect(run.states[5].player.state).toBe('Idle');
    // 10F 冷卻：幀 9 結束後歸 0（幀 10 可放）
    expect(run.states[8].player.placeMarkerCooldownFrames).toBe(1);
    expect(run.states[9].player.placeMarkerCooldownFrames).toBe(0);

    // 連續放 3 個點（脫戰），驗證 maxCount = 3 生效
    state = { ...run.states[9], inCombat: false };
    for (let i = 0; i < 2; i++) {
      state = runFrames(
        state,
        [INPUT_BITS.PLACE_MARKER, ...Array<InputMask>(5).fill(INPUT_MASK_NONE)],
        customConfig,
        { world },
      ).state;
    }
    expect(state.markers).toHaveLength(3);
  });

  it('深度凍結輸入狀態與設定執行放點流程絕不突變，且重複執行兩次逐幀雜湊完全一致', () => {
    const { world, floorTopY, spawnX, spawnY } = createMarkerTestWorld();
    const initial = createInitialSimState(goldenConfig, 802, { x: spawnX, y: spawnY }, world);
    const hazard = createHazardZone(
      'h-probe',
      createAabb(pxToFixed(800), floorTopY - pxToFixed(20), pxToFixed(40), pxToFixed(20)),
      1,
    );

    const masks: InputMask[] = [
      INPUT_BITS.PLACE_MARKER,
      INPUT_MASK_NONE,
      INPUT_BITS.RIGHT | INPUT_BITS.DASH,
      ...Array<InputMask>(20).fill(INPUT_BITS.RIGHT),
      INPUT_BITS.PLACE_MARKER,
    ];

    const runOnce = () => {
      let s = initial;
      const hashes: string[] = [];
      for (let i = 0; i < masks.length; i++) {
        const frozenS = deepFreeze(structuredClone(s));
        const frozenCfg = deepFreeze(structuredClone(goldenConfig));
        const frozenWorld = deepFreeze(structuredClone(world));
        const frozenHazards = deepFreeze([structuredClone(hazard)]);
        const res = step(frozenS, masks[i], frozenCfg, {
          world: frozenWorld,
          hazardZones: frozenHazards,
        });
        s = res.state;
        hashes.push(hashSimState(s));
      }
      return hashes;
    };

    expect(runOnce()).toEqual(runOnce());
  });
});
