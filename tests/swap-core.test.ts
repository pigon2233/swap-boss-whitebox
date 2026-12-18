// tests/swap-core.test.ts｜T-10／T-11F 驗收測試：4F 換位核心（專屬雙鍵固定槽位 #1/#2 選點、空槽 no-op、
// 共用 8F 換位間隔、第 3 幀紀錄點移動、8 向 16px 推擠優先順序與上限、推擠失敗取消、速度保留與朝向不變、
// usesLeft 歸零銷毀且另一點不改號、第 1–2 幀原位／第 3–4 幀目標點受擊、Hazard 落點受傷延後硬直與擊退、
// 傳送中致命傷跑完 4F 後第 5 幀進 Dead，以及渲染層唯讀換位視覺提示）。

import { describe, expect, it } from 'vitest';
import {
  buildSwapRenderDescriptor,
  drawSceneFrame,
  resolvePlayerVisualStyle,
  SWAP_VISUAL_COLORS,
} from '../src/render/scene';
import { createDamageSource } from '../src/sim/damage';
import { pxToFixed } from '../src/sim/fixed';
import { hashSimState } from '../src/sim/hash';
import { INPUT_BITS, INPUT_MASK_NONE } from '../src/sim/input';
import { extractStateTransitions } from '../src/sim/log';
import {
  createMarkerPoint,
  getPlayerMarkerFootPosition,
  type MarkerPoint,
} from '../src/sim/marker';
import { createInitialSimState, type SimState } from '../src/sim/state';
import { step } from '../src/sim/step';
import {
  findSwapPushOutPosition,
  selectSwapTargetMarkerBySlot,
  SWAP_PUSH_DIRECTIONS,
} from '../src/sim/swap';
import {
  createAabb,
  createHazardZone,
  createRoomBounds,
  createSolidRect,
  createWorld,
  type SolidRect,
  type WorldData,
} from '../src/sim/world';
import { loadFrozenGoldenConfig } from './fixtures/scripts/golden-scenarios';
import { createFakeHit } from './helpers/fake-hit';

const { config: goldenConfig } = loadFrozenGoldenConfig();

/** 在指定座標建立與玩家尺寸相同的假傷害來源。 */
function createFakeHitAt(
  x: number,
  y: number,
  damage: number,
  attackInstanceId: number,
) {
  return createFakeHit({
    box: createAabb(
      x,
      y,
      goldenConfig.player.hitbox.width,
      goldenConfig.player.hitbox.height,
    ),
    damage,
    attackInstanceId,
  });
}

/** 建立平坦測試房間（無多餘障礙物，方便精準驗證選點、推擠、時序與受擊）。 */
function createSwapTestRoom(extraSolids: readonly SolidRect[] = []): {
  readonly world: WorldData;
  readonly floorTopY: number;
  readonly spawnX: number;
  readonly spawnY: number;
} {
  const roomW = pxToFixed(1200);
  const roomH = pxToFixed(600);
  const floorTopY = pxToFixed(550);
  const bounds = createRoomBounds(0, 0, roomW, roomH);
  const floor = createSolidRect(
    'floor',
    'floor',
    createAabb(0, floorTopY, roomW, pxToFixed(50)),
  );
  const world = createWorld(bounds, [floor, ...extraSolids], []);
  const spawnX = pxToFixed(300);
  const spawnY = floorTopY - goldenConfig.player.hitbox.height;
  return { world, floorTopY, spawnX, spawnY };
}

/** 輔助在 SimState 中直接注入紀錄點（供測試各種選點與推擠幾何情境）。 */
function withMarkers(state: SimState, markers: readonly MarkerPoint[]): SimState {
  let maxId = 0;
  for (let i = 0; i < markers.length; i++) {
    if (markers[i].id > maxId) {
      maxId = markers[i].id;
    }
  }
  return {
    ...state,
    markers,
    nextMarkerId: maxId + 1,
  };
}

/** 深度凍結物件（驗證純函式與渲染層不回寫任何欄位）。 */
function deepFreeze<T>(obj: T): T {
  if (obj !== null && typeof obj === 'object') {
    Object.freeze(obj);
    const values = Object.values(obj as Record<string, unknown>);
    for (let i = 0; i < values.length; i++) {
      deepFreeze(values[i]);
    }
  }
  return obj;
}

describe('專屬雙鍵固定槽位換位（#1 與 #2、空槽 no-op、共用 8F 間隔、耗盡不改號，GDD v0.12 第 10.5 節）', () => {
  it('selectSwapTargetMarkerBySlot 只選取對應槽位，該槽位為空回傳 null 絕不退回另一顆點', () => {
    const y = pxToFixed(550);
    const m1 = createMarkerPoint(1, pxToFixed(500), y, 2, 10, 1);
    const m2 = createMarkerPoint(2, pxToFixed(800), y, 2, 20, 2);

    expect(selectSwapTargetMarkerBySlot([], 1)).toBeNull();
    expect(selectSwapTargetMarkerBySlot([], 2)).toBeNull();
    expect(selectSwapTargetMarkerBySlot([m1], 1)?.id).toBe(1);
    expect(selectSwapTargetMarkerBySlot([m1], 2)).toBeNull();
    expect(selectSwapTargetMarkerBySlot([m2], 1)).toBeNull();
    expect(selectSwapTargetMarkerBySlot([m2], 2)?.id).toBe(2);
    expect(selectSwapTargetMarkerBySlot([m1, m2], 1)?.id).toBe(1);
    expect(selectSwapTargetMarkerBySlot([m1, m2], 2)?.id).toBe(2);
    // 即使清單順序為 [#2, #1]，仍精準對應固定槽位
    expect(selectSwapTargetMarkerBySlot([m2, m1], 1)?.id).toBe(1);
    expect(selectSwapTargetMarkerBySlot([m2, m1], 2)?.id).toBe(2);
  });

  it('空槽按對應換位鍵為嚴格 no-op：不進入 Swap、絕不傳送另一顆點、不消耗 8F 間隔', () => {
    const { world, floorTopY, spawnX, spawnY } = createSwapTestRoom();
    const initial = createInitialSimState(goldenConfig, 1001, { x: spawnX, y: spawnY }, world);

    // 1. 場上完全無點：SWAP_1 與 SWAP_2 皆為 no-op
    const empty1 = step(initial, INPUT_BITS.SWAP_1, goldenConfig, { world }).state;
    expect(empty1.player.state).toBe('Idle');
    expect(empty1.player.x).toBe(spawnX);
    expect(empty1.player.swap.intervalFrames).toBe(0);

    const empty2 = step(initial, INPUT_BITS.SWAP_2, goldenConfig, { world }).state;
    expect(empty2.player.state).toBe('Idle');
    expect(empty2.player.x).toBe(spawnX);
    expect(empty2.player.swap.intervalFrames).toBe(0);

    // 2. 場上僅有 #1：按 SWAP_2 絕不退回傳送 #1，維持 Idle 且間隔為 0
    const onlySlot1 = withMarkers(initial, [
      createMarkerPoint(1, pxToFixed(700), floorTopY, 2, 1, 1),
    ]);
    const miss2 = step(onlySlot1, INPUT_BITS.SWAP_2, goldenConfig, { world }).state;
    expect(miss2.player.state).toBe('Idle');
    expect(miss2.player.x).toBe(spawnX);
    expect(miss2.player.swap.intervalFrames).toBe(0);

    // 3. 場上僅有 #2：按 SWAP_1 絕不退回傳送 #2，維持 Idle 且間隔為 0
    const onlySlot2 = withMarkers(initial, [
      createMarkerPoint(2, pxToFixed(800), floorTopY, 2, 2, 2),
    ]);
    const miss1 = step(onlySlot2, INPUT_BITS.SWAP_1, goldenConfig, { world }).state;
    expect(miss1.player.state).toBe('Idle');
    expect(miss1.player.x).toBe(spawnX);
    expect(miss1.player.swap.intervalFrames).toBe(0);
  });

  it('雙槽皆存在時：SWAP_1 只傳 #1、SWAP_2 只傳 #2（不受方向鍵影響），兩槽共用 8F 間隔且耗盡後另一槽絕不改號', () => {
    const { world, floorTopY, spawnX, spawnY } = createSwapTestRoom();
    const initial = createInitialSimState(goldenConfig, 1002, { x: spawnX, y: spawnY }, world);
    const m1X = pxToFixed(150);
    const m2X = pxToFixed(900);
    const stateBoth = withMarkers(initial, [
      createMarkerPoint(1, m1X, floorTopY, 1, 5, 1), // #1 僅剩 1 次
      createMarkerPoint(2, m2X, floorTopY, 2, 10, 2), // #2 剩 2 次
    ]);

    // 按住 RIGHT（指向右側 #2）但按 SWAP_1 → 依然精準傳送左側 #1！
    let s = step(stateBoth, INPUT_BITS.RIGHT | INPUT_BITS.SWAP_1, goldenConfig, { world }).state;
    expect(s.player.state).toBe('Swap');
    expect(s.player.swap.targetMarkerId).toBe(1);
    expect(s.player.swap.intervalFrames).toBe(7);

    // 跑完第 2..4 幀與第 5..7 幀（來到幀 7，共用間隔仍剩 1F）
    for (let i = 0; i < 6; i++) {
      s = step(s, INPUT_MASK_NONE, goldenConfig, { world }).state;
    }
    expect(s.frame).toBe(7);
    expect(s.player.state).toBe('Idle');
    expect(s.player.swap.intervalFrames).toBe(1);
    // #1 已於第 3 幀耗盡消失，場上僅剩 #2 且 #2 絕不改號（slot 維持 2）！
    expect(s.markers).toHaveLength(1);
    expect(s.markers[0].id).toBe(2);
    expect(s.markers[0].slot).toBe(2);

    // 幀 7 按住 LEFT（指向左方）＋ SWAP_2：受共用 8F 間隔阻擋（不進入 Swap，正常向左奔跑），寫入 swap2 緩衝（TTL=6），間隔歸 0
    s = step(s, INPUT_BITS.LEFT | INPUT_BITS.SWAP_2, goldenConfig, { world }).state;
    expect(s.frame).toBe(8);
    expect(s.player.state).toBe('Run');
    expect(s.player.swap.intervalFrames).toBe(0);
    expect(s.inputBuffer.action).toBe('swap2');

    // 幀 8（滿 8F 共用間隔）：緩衝中的 swap2 自動消耗並傳送至 #2！
    s = step(s, INPUT_MASK_NONE, goldenConfig, { world }).state;
    expect(s.player.state).toBe('Swap');
    expect(s.player.swap.targetMarkerId).toBe(2);
    expect(s.inputBuffer.action).toBeNull();

    // 驗證 #1 已消失時按 SWAP_1 必為 no-op（待本次換位與 8F 間隔結束後再按 SWAP_1）
    for (let i = 0; i < 8; i++) {
      s = step(s, INPUT_MASK_NONE, goldenConfig, { world }).state;
    }
    expect(s.player.swap.intervalFrames).toBe(0);
    expect(s.markers).toHaveLength(1);
    expect(s.markers[0].slot).toBe(2);
    const afterMissSlot1 = step(s, INPUT_BITS.SWAP_1, goldenConfig, { world }).state;
    expect(afterMissSlot1.player.state).not.toBe('Swap');
    expect(afterMissSlot1.player.swap.intervalFrames).toBe(0);
  });
});

describe('4F 傳送時間軸、第 3 幀紀錄點移動、usesLeft 消耗銷毀與 8F 換位間隔', () => {
  it('第 1–2 幀玩家與受擊框在原位、紀錄點不動；第 3 幀玩家移至目標點、紀錄點才移到原位並扣 usesLeft；第 5 幀恢復操作', () => {
    const { world, floorTopY, spawnX, spawnY } = createSwapTestRoom();
    const initial = createInitialSimState(goldenConfig, 1003, { x: spawnX, y: spawnY }, world);
    const originFoot = getPlayerMarkerFootPosition(initial.player);

    const targetFootX = pxToFixed(700);
    const targetFootY = floorTopY;
    const expectedTargetX = targetFootX - pxToFixed(10);
    const expectedTargetY = floorTopY - goldenConfig.player.hitbox.height;
    const marker = createMarkerPoint(1, targetFootX, targetFootY, 2, 5);
    let state = withMarkers(initial, [marker]);

    // 第 1 幀（按下換位）：進入 Swap，玩家留在原位，紀錄點不動，不給予無敵幀
    const r1 = step(state, INPUT_BITS.SWAP_1, goldenConfig, { world });
    state = r1.state;
    expect(state.player.state).toBe('Swap');
    expect(state.player.stateFrame).toBe(1);
    expect(state.player.x).toBe(spawnX);
    expect(state.player.y).toBe(spawnY);
    expect(state.player.invulnFrames).toBe(0);
    expect(state.player.activeHitboxes).toEqual([]);
    expect(state.player.swap.movedToTarget).toBe(false);
    expect(state.markers).toHaveLength(1);
    expect(state.markers[0].x).toBe(targetFootX);
    expect(state.markers[0].y).toBe(targetFootY);
    expect(state.markers[0].usesLeft).toBe(2);
    expect(extractStateTransitions(r1.events)[0]).toMatchObject({
      from: 'Idle',
      to: 'Swap',
      reason: 'swap',
    });

    // 第 2 幀：玩家仍在原位，紀錄點仍不動
    state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
    expect(state.player.state).toBe('Swap');
    expect(state.player.stateFrame).toBe(2);
    expect(state.player.x).toBe(spawnX);
    expect(state.player.y).toBe(spawnY);
    expect(state.player.swap.movedToTarget).toBe(false);
    expect(state.markers[0].x).toBe(targetFootX);
    expect(state.markers[0].y).toBe(targetFootY);
    expect(state.markers[0].usesLeft).toBe(2);

    // 第 3 幀：玩家移至目標點，且紀錄點同步移到玩家原位並 usesLeft 2 -> 1
    state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
    expect(state.player.state).toBe('Swap');
    expect(state.player.stateFrame).toBe(3);
    expect(state.player.x).toBe(expectedTargetX);
    expect(state.player.y).toBe(expectedTargetY);
    expect(state.player.swap.movedToTarget).toBe(true);
    expect(state.markers).toHaveLength(1);
    expect(state.markers[0].id).toBe(1);
    expect(state.markers[0].x).toBe(originFoot.x);
    expect(state.markers[0].y).toBe(originFoot.y);
    expect(state.markers[0].usesLeft).toBe(1);

    // 第 4 幀：停在目標點
    state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
    expect(state.player.state).toBe('Swap');
    expect(state.player.stateFrame).toBe(4);
    expect(state.player.x).toBe(expectedTargetX);
    expect(state.player.y).toBe(expectedTargetY);

    // 第 5 幀：傳送結束，依落點著地回到 Idle
    const r5 = step(state, INPUT_MASK_NONE, goldenConfig, { world });
    state = r5.state;
    expect(state.player.state).toBe('Idle');
    expect(state.player.onGround).toBe(true);
    expect(state.player.x).toBe(expectedTargetX);
    expect(state.player.y).toBe(expectedTargetY);
    expect(extractStateTransitions(r5.events)[0]).toMatchObject({
      from: 'Swap',
      to: 'Idle',
      reason: 'swap_end',
    });
  });

  it('兩次成功換位間隔精確為 8F（自換位開始幀起算），第 2 次換位後 usesLeft 歸零並銷毀紀錄點', () => {
    const { world, floorTopY, spawnX, spawnY } = createSwapTestRoom();
    const initial = createInitialSimState(goldenConfig, 1004, { x: spawnX, y: spawnY }, world);
    const marker = createMarkerPoint(1, pxToFixed(700), floorTopY, 2, 0);
    let state = withMarkers(initial, [marker]);

    // 幀 0：發動第 1 次換位（intervalFrames 8 -> 幀末 7）
    state = step(state, INPUT_BITS.SWAP_1, goldenConfig, { world }).state;
    expect(state.frame).toBe(1);
    expect(state.player.state).toBe('Swap');
    expect(state.player.swap.intervalFrames).toBe(7);

    // 跑完第 2..4 幀與第 5..7 幀（來到模擬幀 7，距離幀 0 僅 7 幀）
    for (let i = 0; i < 6; i++) {
      state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
    }
    expect(state.frame).toBe(7);
    expect(state.player.state).toBe('Idle');
    expect(state.player.swap.intervalFrames).toBe(1);
    expect(state.markers).toHaveLength(1);
    expect(state.markers[0].usesLeft).toBe(1);

    // 模擬幀 7（距開始僅 7F）：按下換位仍受 8F 間隔阻擋，無法於幀 7 發動（進入 6F 緩衝）
    state = step(state, INPUT_BITS.SWAP_1, goldenConfig, { world }).state;
    expect(state.frame).toBe(8);
    expect(state.player.state).toBe('Idle');
    expect(state.player.swap.intervalFrames).toBe(0);
    expect(state.inputBuffer.action).toBe('swap1');

    // 模擬幀 8（距開始恰好 8F）：緩衝中的換位立即發動第 2 次換位！
    state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
    expect(state.frame).toBe(9);
    expect(state.player.state).toBe('Swap');
    expect(state.player.stateFrame).toBe(1);
    expect(state.inputBuffer.action).toBeNull();
    // 第 1–2 幀紀錄點仍在（usesLeft = 1）
    expect(state.markers).toHaveLength(1);
    expect(state.markers[0].usesLeft).toBe(1);

    // 第 2 幀：點仍在
    state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
    expect(state.markers).toHaveLength(1);

    // 第 3 幀：第 2 次換位成功，玩家回到原位，該紀錄點 usesLeft 1 -> 0 立即銷毀
    state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
    expect(state.player.x).toBe(spawnX);
    expect(state.player.y).toBe(spawnY);
    expect(state.markers).toEqual([]);

    // 跑完第 4、5 幀後穩定回到 Idle
    state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
    state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
    expect(state.player.state).toBe('Idle');
    expect(state.markers).toEqual([]);
  });
});

describe('速度完整保留、暫停重力、朝向不變與依落點決定著地狀態', () => {
  it('從 Air 帶著 (vx, vy) 換位至空中點：4F 期間暫停重力凍結速度，第 5 幀還原完整速度、維持原朝向並進入 Air', () => {
    const { world, spawnX, spawnY } = createSwapTestRoom();
    const initial = createInitialSimState(goldenConfig, 1005, { x: spawnX, y: spawnY }, world);

    // 構造空中狀態：朝右 facing=1、vx=640、vy=-1280，於空中遠處左方放置目標點
    const startX = pxToFixed(500);
    const startY = pxToFixed(300);
    const airTargetFootX = pxToFixed(200);
    const airTargetFootY = pxToFixed(260);
    const airTargetTopX = airTargetFootX - pxToFixed(10);
    const airTargetTopY = airTargetFootY - goldenConfig.player.hitbox.height;

    let state: SimState = withMarkers(
      {
        ...initial,
        player: {
          ...initial.player,
          state: 'Air',
          x: startX,
          y: startY,
          vx: 640,
          vy: -1280,
          facing: 1,
          onGround: false,
        },
      },
      [createMarkerPoint(1, airTargetFootX, airTargetFootY, 2, 1)],
    );

    // 按住 LEFT + SWAP 選左方的點：換位後朝向仍須維持 facing = 1
    state = step(state, INPUT_BITS.LEFT | INPUT_BITS.SWAP_1, goldenConfig, { world }).state;
    expect(state.player.state).toBe('Swap');
    expect(state.player.x).toBe(startX);
    expect(state.player.y).toBe(startY);
    expect(state.player.vx).toBe(0);
    expect(state.player.vy).toBe(0);
    expect(state.player.facing).toBe(1);

    // 第 2 幀：暫停重力，位置與凍結速度完全不動
    state = step(state, INPUT_BITS.LEFT, goldenConfig, { world }).state;
    expect(state.player.x).toBe(startX);
    expect(state.player.y).toBe(startY);
    expect(state.player.vx).toBe(0);
    expect(state.player.vy).toBe(0);

    // 第 3 幀：移至空中目標點，紀錄點移到玩家原空中腳底
    state = step(state, INPUT_BITS.LEFT, goldenConfig, { world }).state;
    expect(state.player.x).toBe(airTargetTopX);
    expect(state.player.y).toBe(airTargetTopY);
    expect(state.player.onGround).toBe(false);
    expect(state.player.vx).toBe(0);
    expect(state.player.vy).toBe(0);

    // 第 4 幀：暫停重力，仍固定於空中目標點
    state = step(state, INPUT_BITS.LEFT, goldenConfig, { world }).state;
    expect(state.player.x).toBe(airTargetTopX);
    expect(state.player.y).toBe(airTargetTopY);
    expect(state.player.vy).toBe(0);

    // 第 5 幀：還原完整速度 (640, -1280)、朝向仍為 1（不因按住 LEFT 改朝向）、進入 Air 並移動一步
    state = step(state, INPUT_BITS.LEFT, goldenConfig, { world }).state;
    expect(state.player.state).toBe('Air');
    expect(state.player.facing).toBe(1);
    expect(state.player.vx).toBe(640);
    expect(state.player.vy).toBe(-1280);
    expect(state.player.x).toBe(airTargetTopX + 640);
    expect(state.player.y).toBe(airTargetTopY - 1280);
  });

  it('從 Run（地面跑速）換位至地面點後第 5 幀進入 Run 並保留完整水平速度', () => {
    const { world, floorTopY, spawnX, spawnY } = createSwapTestRoom();
    const initial = createInitialSimState(goldenConfig, 1006, { x: spawnX, y: spawnY }, world);
    const targetFootX = pxToFixed(600);
    const expectedTargetX = targetFootX - pxToFixed(10);

    let state: SimState = withMarkers(
      {
        ...initial,
        player: {
          ...initial.player,
          state: 'Run',
          vx: 1024,
          vy: 0,
          facing: 1,
          onGround: true,
        },
      },
      [createMarkerPoint(1, targetFootX, floorTopY, 2, 1)],
    );

    state = step(state, INPUT_BITS.SWAP_1, goldenConfig, { world }).state;
    for (let i = 0; i < 3; i++) {
      state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
    }
    expect(state.player.state).toBe('Swap');

    // 第 5 幀：進入 Run，保留完整 vx = 1024
    state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
    expect(state.player.state).toBe('Run');
    expect(state.player.onGround).toBe(true);
    expect(state.player.vx).toBe(1024);
    expect(state.player.vy).toBe(0);
    expect(state.player.facing).toBe(1);
    expect(state.player.x).toBe(expectedTargetX + 1024);
  });
});

describe('第 3 幀 8 向 16px 推擠順序、上限與推擠失敗取消（GDD 第 10.5 節）', () => {
  it('推擠方向順序嚴格為 N → S → E → W → NE → NW → SE → SW，且外層按 d = 1..16px 遞增', () => {
    expect(SWAP_PUSH_DIRECTIONS.map((d) => d.name)).toEqual([
      'N',
      'S',
      'E',
      'W',
      'NE',
      'NW',
      'SE',
      'SW',
    ]);

    const w = goldenConfig.player.hitbox.width; // 20px
    const h = goldenConfig.player.hitbox.height; // 40px
    const bounds = createRoomBounds(0, 0, pxToFixed(1000), pxToFixed(600));
    const tx = pxToFixed(400);
    const ty = pxToFixed(300);

    // 情境 1：中心放一塊 1×1px 的實心微磚在玩家正中央偏上／正中無法只靠 1px 脫離；
    // 改放一塊實心覆蓋目標盒底部 1px（y = ty + h - 1px），往 N 推 1px 即可脫離，且 S/E/W 仍重疊 → 選 N, d=1
    const bottomEdgeBlock = createSolidRect(
      'block-bottom',
      'wall',
      createAabb(tx - pxToFixed(50), ty + h - pxToFixed(1), pxToFixed(120), pxToFixed(20)),
    );
    const resN = findSwapPushOutPosition(
      tx,
      ty,
      w,
      h,
      createWorld(bounds, [bottomEdgeBlock]),
      goldenConfig,
    );
    expect(resN).toEqual({
      x: tx,
      y: ty - pxToFixed(1),
      direction: 'N',
      distancePx: 1,
    });

    // 情境 2：N、S 皆於 d=1 可脫離（例如目標盒上方與下方各差 1px？不可能單磚同時 N/S 都脫離除非磚高度 0；
    // 改以「封住 N、允許 S、E、W」：上方有天花板阻擋 N，下方 1px 即可脫離頂部薄障礙 → 選 S 優先於 E/W）
    const topThinBlock = createSolidRect(
      'top-thin',
      'wall',
      createAabb(tx - pxToFixed(50), ty - pxToFixed(19), pxToFixed(120), pxToFixed(20)),
    );
    const resS = findSwapPushOutPosition(
      tx,
      ty,
      w,
      h,
      createWorld(bounds, [topThinBlock]),
      goldenConfig,
    );
    expect(resS).toEqual({
      x: tx,
      y: ty + pxToFixed(1),
      direction: 'S',
      distancePx: 1,
    });

    // 情境 3：E 與 W 同樣在 d=3px 可脫離（左牆與右牆？單一高柱寬 6px，左緣在 tx + w - 3px 無法讓 W 3px 脫離，
    // 改為左右各有空間但上下封頂，中間一根細柱涵蓋 [tx, tx+w]，無法只靠 3px 移出；
    // 要讓 E 與 W 在 d=1 同時可行：在目標盒內放兩根柱子是不可能的，正確構造是目標盒與左右各 1px 牆壁重疊？
    // 只要把一塊實心放成「覆蓋上方與下方且只露 E 與 W 1px」：上下封死，目標盒只與中間寬 2px 的細柱？不行，玩家寬 20px。
    // 正確構造同 d 下 E 與 W 都無重疊是不可能的（因凸盒向右移 1 與向左移 1 都脫離需空隙 > 20px），
    // 但可以測試「N/S 被封死，E 在 d=2 可脫離、W 需 d=10」以及「N/S/E 被封死，W 在 d=2 可脫離」與「NE 優先於 NW/SE/SW」！
    const ceiling = createSolidRect('ceil', 'wall', createAabb(0, ty - pxToFixed(20), pxToFixed(1000), pxToFixed(20)));
    const floor = createSolidRect('flr', 'wall', createAabb(0, ty + h, pxToFixed(1000), pxToFixed(20)));
    const leftEncroach = createSolidRect(
      'left-encroach',
      'wall',
      createAabb(tx - pxToFixed(18), ty, pxToFixed(20), h),
    );
    const resE = findSwapPushOutPosition(
      tx,
      ty,
      w,
      h,
      createWorld(bounds, [ceiling, floor, leftEncroach]),
      goldenConfig,
    );
    expect(resE).toEqual({
      x: tx + pxToFixed(2),
      y: ty,
      direction: 'E',
      distancePx: 2,
    });

    const rightEncroach = createSolidRect(
      'right-encroach',
      'wall',
      createAabb(tx + w - pxToFixed(2), ty, pxToFixed(20), h),
    );
    const resW = findSwapPushOutPosition(
      tx,
      ty,
      w,
      h,
      createWorld(bounds, [ceiling, floor, rightEncroach]),
      goldenConfig,
    );
    expect(resW).toEqual({
      x: tx - pxToFixed(2),
      y: ty,
      direction: 'W',
      distancePx: 2,
    });

    // 情境 4：四正方向 N/S/E/W 在 d=1 皆被擋住，僅對角方向在 d=1 可脫離 → 驗證 NE → NW → SE → SW
    // 用 4 塊 L 形邊角封住 N/S/E/W，只留 NE 偏移 (+1px, -1px) 與 SW 偏移 (-1px, +1px) 可同時無重疊：
    // 單純阻塞 N/S/E/W 並讓 NE(+2,-2) 乾淨可脫離：
    // 玩家在 (tx, ty)，左邊牆延伸到 tx+2 且 y=[ty-100, ty+h+100]（但 y <= ty-2 處縮回至 tx），
    // 下方地延伸到 ty+h-2 且 x=[tx-100, tx+w+100]（但 x >= tx+2 處縮回至 ty+h-2）：
    // 更簡潔：直接放兩塊實心：
    // 1) 下方實心從 y = ty + h - 2 開始（擋住原位、S、E、W、SE、SW，必須 dy <= -2）
    // 2) 左側實心到 x = tx + 2 結束（擋住原位、N、S、W、NW、SW，必須 dx >= +2）
    // → 同時需要 dx >= +2 且 dy <= -2 → d=2 唯一解為 NE (+2, -2)！
    const bottom2 = createSolidRect(
      'bottom-2',
      'wall',
      createAabb(0, ty + h - pxToFixed(2), pxToFixed(1000), pxToFixed(40)),
    );
    const left2 = createSolidRect(
      'left-2',
      'wall',
      createAabb(0, 0, tx + pxToFixed(2), pxToFixed(600)),
    );
    const resNE = findSwapPushOutPosition(
      tx,
      ty,
      w,
      h,
      createWorld(bounds, [bottom2, left2]),
      goldenConfig,
    );
    expect(resNE).toEqual({
      x: tx + pxToFixed(2),
      y: ty - pxToFixed(2),
      direction: 'NE',
      distancePx: 2,
    });

    // 同理：右側實心從 x = tx + w - 2 開始 + 上方實心到 y = ty + 2 結束 → d=2 解為 SW (-2, +2)
    const right2 = createSolidRect(
      'right-2',
      'wall',
      createAabb(tx + w - pxToFixed(2), 0, pxToFixed(400), pxToFixed(600)),
    );
    const top2 = createSolidRect(
      'top-2',
      'wall',
      createAabb(0, 0, pxToFixed(1000), ty + pxToFixed(2)),
    );
    const resSW = findSwapPushOutPosition(
      tx,
      ty,
      w,
      h,
      createWorld(bounds, [right2, top2]),
      goldenConfig,
    );
    expect(resSW).toEqual({
      x: tx - pxToFixed(2),
      y: ty + pxToFixed(2),
      direction: 'SW',
      distancePx: 2,
    });

    // 情境 5：恰好 d = 16px 可脫離（成功），d = 17px 才可脫離（超出 16px 上限 → 失敗 null）
    const exact16Block = createSolidRect(
      'exact-16',
      'wall',
      createAabb(0, ty + h - pxToFixed(16), pxToFixed(1000), pxToFixed(100)),
    );
    const res16 = findSwapPushOutPosition(
      tx,
      ty,
      w,
      h,
      createWorld(bounds, [exact16Block]),
      goldenConfig,
    );
    expect(res16).toEqual({
      x: tx,
      y: ty - pxToFixed(16),
      direction: 'N',
      distancePx: 16,
    });

    const over16Block = createSolidRect(
      'over-16',
      'wall',
      createAabb(0, ty + h - pxToFixed(17), pxToFixed(1000), pxToFixed(100)),
    );
    const res17 = findSwapPushOutPosition(
      tx,
      ty,
      w,
      h,
      createWorld(bounds, [over16Block]),
      goldenConfig,
    );
    expect(res17).toBeNull();

    // 情境 6：NW 與 SE 驗證，以及 d=1 優先於 d=2（即使 d=2 是 N）
    const rightForNw = createSolidRect(
      'right-nw',
      'wall',
      createAabb(tx + w - pxToFixed(2), 0, pxToFixed(400), pxToFixed(600)),
    );
    const bottomForNw = createSolidRect(
      'bottom-nw',
      'wall',
      createAabb(0, ty + h - pxToFixed(2), pxToFixed(1000), pxToFixed(40)),
    );
    expect(
      findSwapPushOutPosition(tx, ty, w, h, createWorld(bounds, [rightForNw, bottomForNw]), goldenConfig),
    ).toEqual({
      x: tx - pxToFixed(2),
      y: ty - pxToFixed(2),
      direction: 'NW',
      distancePx: 2,
    });

    const leftForSe = createSolidRect(
      'left-se',
      'wall',
      createAabb(0, 0, tx + pxToFixed(2), pxToFixed(600)),
    );
    const topForSe = createSolidRect(
      'top-se',
      'wall',
      createAabb(0, 0, pxToFixed(1000), ty + pxToFixed(2)),
    );
    expect(
      findSwapPushOutPosition(tx, ty, w, h, createWorld(bounds, [leftForSe, topForSe]), goldenConfig),
    ).toEqual({
      x: tx + pxToFixed(2),
      y: ty + pxToFixed(2),
      direction: 'SE',
      distancePx: 2,
    });

    // d=1 的 SW (-1, +1) 優先於 d=2 的 N (0, -2)：
    // 放 1×1px 的針點位於玩家左下角外緣附近不行；改用：
    // 玩家 (tx, ty) 寬 20 高 40：
    // - 頂部實心到 y = ty + 1（需要 dy >= +1，封死 N/E/W/NE/NW，且讓 d=1 的 S/SE/SW 垂直可行）
    // - 右側實心從 x = tx + w - 1 開始且向下延伸覆蓋 y >= ty（封死 S/E/SE，要求 dx <= -1）
    // → d=1 唯一可行方向為 SW (-1, +1)，遠早於任何 d=2 解！
    const top1 = createSolidRect(
      'top-1',
      'wall',
      createAabb(0, 0, pxToFixed(1000), ty + pxToFixed(1)),
    );
    const right1 = createSolidRect(
      'right-1',
      'wall',
      createAabb(tx + w - pxToFixed(1), ty, pxToFixed(400), pxToFixed(300)),
    );
    expect(
      findSwapPushOutPosition(tx, ty, w, h, createWorld(bounds, [top1, right1]), goldenConfig),
    ).toEqual({
      x: tx - pxToFixed(1),
      y: ty + pxToFixed(1),
      direction: 'SW',
      distancePx: 1,
    });
  });

  it('推擠失敗觸發換位取消：第 3 幀還原原位、狀態與凍結速度，不消耗 usesLeft，不計入 8F 間隔', () => {
    // 在目標點周圍放一塊巨型實心磚（寬 200px × 高 200px），16px 8 向推擠必失敗
    const giantSolid = createSolidRect(
      'giant-block',
      'wall',
      createAabb(pxToFixed(600), pxToFixed(350), pxToFixed(200), pxToFixed(200)),
    );
    const { world, spawnX, spawnY } = createSwapTestRoom([giantSolid]);
    const initial = createInitialSimState(goldenConfig, 1007, { x: spawnX, y: spawnY }, world);

    // 玩家在空中帶著 (vx=768, vy=-512)、朝向 facing=-1 發動換位
    const originX = pxToFixed(250);
    const originY = pxToFixed(320);
    const blockedMarker = createMarkerPoint(1, pxToFixed(700), pxToFixed(450), 2, 10, 1);
    const safeMarker = createMarkerPoint(2, pxToFixed(150), pxToFixed(450), 2, 5, 2);

    let state: SimState = withMarkers(
      {
        ...initial,
        player: {
          ...initial.player,
          state: 'Air',
          x: originX,
          y: originY,
          vx: 768,
          vy: -512,
          facing: -1,
          onGround: false,
        },
      },
      [safeMarker, blockedMarker], // blockedMarker 較新，無方向輸入會選中它
    );

    // 第 1 幀：發動換位（選中 blockedMarker）
    state = step(state, INPUT_BITS.SWAP_1, goldenConfig, { world }).state;
    expect(state.player.state).toBe('Swap');
    expect(state.player.swap.targetMarkerId).toBe(1);
    expect(state.player.swap.intervalFrames).toBe(7);

    // 第 2 幀：仍在原位
    state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
    expect(state.player.state).toBe('Swap');

    // 第 3 幀：推擠失敗 → 取消換位！
    const cancelRes = step(state, INPUT_MASK_NONE, goldenConfig, { world });
    state = cancelRes.state;
    expect(state.player.state).toBe('Air');
    expect(state.player.x).toBe(originX);
    expect(state.player.y).toBe(originY);
    expect(state.player.vx).toBe(768);
    expect(state.player.vy).toBe(-512);
    expect(state.player.facing).toBe(-1);
    expect(state.player.swap.intervalFrames).toBe(0); // 不計入 8F 間隔
    expect(state.inputBuffer.action).toBeNull(); // 該次換位輸入視為已消耗

    // 紀錄點完全不動、usesLeft 不減
    expect(state.markers).toHaveLength(2);
    const m1 = state.markers.find((m) => m.id === 1);
    expect(m1?.x).toBe(pxToFixed(700));
    expect(m1?.y).toBe(pxToFixed(450));
    expect(m1?.usesLeft).toBe(2);

    // 狀態日誌記錄取消原因
    expect(extractStateTransitions(cancelRes.events)).toEqual([
      expect.objectContaining({
        from: 'Swap',
        to: 'Air',
        reason: 'swap_cancel_blocked',
      }),
    ]);

    // 驗證不計入 8F 間隔：緊接著下一幀（第 4 幀）立刻可按 SWAP_2 往 #2 安全點發動換位！
    const nextSwap = step(state, INPUT_BITS.SWAP_2, goldenConfig, { world }).state;
    expect(nextSwap.player.state).toBe('Swap');
    expect(nextSwap.player.swap.targetMarkerId).toBe(2);
  });
});

describe('傳送中受擊、Hazard 落點受傷延後硬直擊退與傳送中致命傷（GDD 第 2.2、10.4、10.5 節）', () => {
  it('第 1–2 幀受擊框位於原位（目標點攻擊打不中）；第 3–4 幀受擊框位於目標點（原位攻擊打不中）', () => {
    const { world, floorTopY, spawnX, spawnY } = createSwapTestRoom();
    const initial = createInitialSimState(goldenConfig, 1008, { x: spawnX, y: spawnY }, world);
    const targetFootX = pxToFixed(800);
    const targetTopX = targetFootX - pxToFixed(10);
    const targetTopY = floorTopY - goldenConfig.player.hitbox.height;
    let state = withMarkers(initial, [createMarkerPoint(1, targetFootX, floorTopY, 2, 1)]);

    const hitAtTargetF1 = createFakeHitAt(targetTopX, targetTopY, 1, 9001);
    const hitAtTargetF2 = createFakeHitAt(targetTopX, targetTopY, 1, 9002);
    const hitAtOriginF3 = createFakeHitAt(spawnX, spawnY, 1, 9003);
    const hitAtOriginF4 = createFakeHitAt(spawnX, spawnY, 1, 9004);

    // 第 1 幀：攻擊打在目標點 → 未命中（玩家受擊框在原位）
    state = step(state, INPUT_BITS.SWAP_1, goldenConfig, {
      world,
      damageSources: [hitAtTargetF1],
    }).state;
    expect(state.player.hp).toBe(5);
    expect(state.player.swap.pendingHit).toBe(false);

    // 第 2 幀：攻擊打在目標點 → 未命中
    state = step(state, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [hitAtTargetF2],
    }).state;
    expect(state.player.hp).toBe(5);
    expect(state.player.swap.pendingHit).toBe(false);

    // 第 3 幀：攻擊打在原位 → 未命中（玩家受擊框已移至目標點）
    state = step(state, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [hitAtOriginF3],
    }).state;
    expect(state.player.hp).toBe(5);
    expect(state.player.swap.pendingHit).toBe(false);

    // 第 4 幀：攻擊打在原位 → 未命中
    state = step(state, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [hitAtOriginF4],
    }).state;
    expect(state.player.hp).toBe(5);
    expect(state.player.swap.pendingHit).toBe(false);

    // 第 5 幀：毫髮無傷回到 Idle
    state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
    expect(state.player.state).toBe('Idle');
    expect(state.player.hp).toBe(5);
  });

  it('第 1 幀原位受擊：立即扣血但不中斷換位，跑完 4F 後於第 5 幀起套用硬直、擊退與 65F 無敵', () => {
    const { world, floorTopY, spawnX, spawnY } = createSwapTestRoom();
    const initial = createInitialSimState(goldenConfig, 1009, { x: spawnX, y: spawnY }, world);
    const targetFootX = pxToFixed(700);
    let state = withMarkers(initial, [createMarkerPoint(1, targetFootX, floorTopY, 2, 1)]);

    // 攻擊來源中心位於玩家原位右側（應向左擊退 -1）
    const originHit = createDamageSource(
      createAabb(spawnX, spawnY, pxToFixed(40), pxToFixed(40)),
      2,
      7001,
      spawnX + pxToFixed(30),
    );

    // 第 1 幀原位受擊：立即扣血 5 -> 3，但維持 Swap、無硬直、無 65F 無敵
    state = step(state, INPUT_BITS.SWAP_1, goldenConfig, {
      world,
      damageSources: [originHit],
    }).state;
    expect(state.player.state).toBe('Swap');
    expect(state.player.hp).toBe(3);
    expect(state.player.invulnFrames).toBe(0);
    expect(state.player.swap.pendingHit).toBe(true);
    expect(state.player.swap.pendingKnockbackDir).toBe(-1);
    expect(state.hitstopFrames).toBe(goldenConfig.feedback.hitstopHurtFrames);

    // 先跑完受擊頓幀（hitstopHurtFrames），期間傳送狀態與計時皆凍結
    for (let h = 0; h < goldenConfig.feedback.hitstopHurtFrames; h++) {
      state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
      expect(state.player.state).toBe('Swap');
      expect(state.player.invulnFrames).toBe(0);
    }

    // 第 2–4 幀照常完成換位，不中斷，仍無 65F 無敵
    for (let i = 0; i < 3; i++) {
      state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
      expect(state.player.state).toBe('Swap');
      expect(state.player.invulnFrames).toBe(0);
    }

    // 第 5 幀：套用延後硬直與擊退（向左），65F 無敵從第 5 幀起算（階段 6 後為 64）
    const r5 = step(state, INPUT_MASK_NONE, goldenConfig, { world });
    state = r5.state;
    expect(state.player.state).toBe('HurtStun');
    expect(state.player.stateFrame).toBe(1);
    expect(state.player.invulnFrames).toBe(goldenConfig.damage.hitInvulnFrames - 1);
    // 擊退初速 vx = -1536，同幀階段 4 經 1 幀 groundDecel(256) 衰減為 -1280；vy = -1024 + gravity(64) = -960
    expect(state.player.vx).toBe(
      -goldenConfig.damage.knockbackHorizontalSpeed + goldenConfig.player.move.groundDecel,
    );
    expect(state.player.vy).toBe(
      goldenConfig.damage.knockbackVerticalSpeed + goldenConfig.player.move.gravity,
    );
    expect(extractStateTransitions(r5.events)[0]).toMatchObject({
      from: 'Swap',
      to: 'HurtStun',
      reason: 'swap_pending_hurt',
    });

    // 驗證 20F 硬直精確期滿：已跑第 1 幀（stateFrame=1），再跑 19 幀仍為 HurtStun，再跑第 21 幀恢復操作
    for (let i = 0; i < 19; i++) {
      state = step(state, INPUT_BITS.RIGHT, goldenConfig, { world }).state;
      expect(state.player.state).toBe('HurtStun');
    }
    expect(state.player.stateFrame).toBe(20);
    expect(state.player.invulnFrames).toBe(45);

    state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
    expect(state.player.state).not.toBe('HurtStun');
    expect(state.player.invulnFrames).toBe(44);
  });

  it('注入 Hazard 落點：第 1–2 幀不受傷，第 3 幀移至目標點後立即受傷（不重複扣血）並延後至第 5 幀套用硬直與擊退', () => {
    const { world, floorTopY, spawnX, spawnY } = createSwapTestRoom();
    const initial = createInitialSimState(goldenConfig, 1010, { x: spawnX, y: spawnY }, world);

    const targetFootX = pxToFixed(750);
    const targetTopX = targetFootX - pxToFixed(10);
    const targetTopY = floorTopY - goldenConfig.player.hitbox.height;
    let state = withMarkers(initial, [createMarkerPoint(1, targetFootX, floorTopY, 2, 1)]);

    // 注入位於目標點的 Hazard 區（中心略偏左於落點，因此應向右擊退 +1）
    const hazardAtTarget = createHazardZone(
      'drop-spikes',
      createAabb(targetTopX - pxToFixed(10), targetTopY, pxToFixed(30), pxToFixed(40)),
      2,
    );

    // 第 1–2 幀（玩家受擊框在原位）：不受 Hazard 傷害
    state = step(state, INPUT_BITS.SWAP_1, goldenConfig, {
      world,
      hazardZones: [hazardAtTarget],
    }).state;
    expect(state.player.hp).toBe(5);
    expect(state.player.swap.pendingHit).toBe(false);

    state = step(state, INPUT_MASK_NONE, goldenConfig, {
      world,
      hazardZones: [hazardAtTarget],
    }).state;
    expect(state.player.hp).toBe(5);
    expect(state.player.swap.pendingHit).toBe(false);

    // 第 3 幀：移至目標點並與 Hazard 重疊 → 立即扣血 5 -> 3，維持 Swap，記錄待處理受擊與擊退方向 +1
    state = step(state, INPUT_MASK_NONE, goldenConfig, {
      world,
      hazardZones: [hazardAtTarget],
    }).state;
    expect(state.player.state).toBe('Swap');
    expect(state.player.x).toBe(targetTopX);
    expect(state.player.hp).toBe(3);
    expect(state.player.invulnFrames).toBe(0);
    expect(state.player.swap.hazardHitApplied).toBe(true);
    expect(state.player.swap.pendingHit).toBe(true);
    expect(state.player.swap.pendingKnockbackDir).toBe(1);
    expect(state.hitstopFrames).toBe(goldenConfig.feedback.hitstopHurtFrames);

    // 先跑完受擊頓幀（hitstopHurtFrames）
    for (let h = 0; h < goldenConfig.feedback.hitstopHurtFrames; h++) {
      state = step(state, INPUT_MASK_NONE, goldenConfig, {
        world,
        hazardZones: [hazardAtTarget],
      }).state;
      expect(state.player.state).toBe('Swap');
      expect(state.player.hp).toBe(3);
    }

    // 第 4 幀：仍停在目標點 Hazard 上，同場傳送不重複扣血
    state = step(state, INPUT_MASK_NONE, goldenConfig, {
      world,
      hazardZones: [hazardAtTarget],
    }).state;
    expect(state.player.state).toBe('Swap');
    expect(state.player.hp).toBe(3);
    expect(state.player.invulnFrames).toBe(0);

    // 第 5 幀：套用硬直、向右擊退與 65F 無敵
    const r5 = step(state, INPUT_MASK_NONE, goldenConfig, {
      world,
      hazardZones: [hazardAtTarget],
    });
    state = r5.state;
    expect(state.player.state).toBe('HurtStun');
    expect(state.player.hp).toBe(3);
    expect(state.player.invulnFrames).toBe(goldenConfig.damage.hitInvulnFrames - 1);
    expect(state.player.vx).toBeGreaterThan(0);
    expect(state.player.vy).toBeLessThan(0);
    expect(extractStateTransitions(r5.events)[0]).toMatchObject({
      from: 'Swap',
      to: 'HurtStun',
      reason: 'swap_pending_hurt',
    });
  });

  it('推擠後落點落在 Hazard 上仍照常完成換位，並依傳送中受擊規則於第 3 幀受傷、第 5 幀套用硬直', () => {
    // 目標點底部重疊 4px 實心塊（往 N 推 4px 脫離），上方推擠後位置有 Hazard
    const { world: baseWorld, floorTopY, spawnX, spawnY } = createSwapTestRoom();
    const targetFootX = pxToFixed(720);
    const targetTopX = targetFootX - pxToFixed(10);
    const targetTopY = floorTopY - goldenConfig.player.hitbox.height;
    const overlapBlock = createSolidRect(
      'bump',
      'wall',
      createAabb(targetTopX - pxToFixed(10), floorTopY - pxToFixed(4), pxToFixed(40), pxToFixed(4)),
    );
    const world = createWorld(baseWorld.bounds, [...baseWorld.solids, overlapBlock], []);
    const pushedY = targetTopY - pxToFixed(4);
    const hazardAbove = createHazardZone(
      'pushed-hazard',
      createAabb(targetTopX, pushedY, pxToFixed(20), pxToFixed(20)),
      1,
    );

    const initial = createInitialSimState(goldenConfig, 1011, { x: spawnX, y: spawnY }, world);
    let state = withMarkers(initial, [createMarkerPoint(1, targetFootX, floorTopY, 2, 1)]);

    state = step(state, INPUT_BITS.SWAP_1, goldenConfig, { world, hazardZones: [hazardAbove] }).state;
    state = step(state, INPUT_MASK_NONE, goldenConfig, { world, hazardZones: [hazardAbove] }).state;

    // 第 3 幀：推擠避開實心（往 N 推 4px），不避開 Hazard，因此落入 Hazard 並受傷
    state = step(state, INPUT_MASK_NONE, goldenConfig, { world, hazardZones: [hazardAbove] }).state;
    expect(state.player.state).toBe('Swap');
    expect(state.player.x).toBe(targetTopX);
    expect(state.player.y).toBe(pushedY);
    expect(state.player.hp).toBe(4);
    expect(state.player.swap.pendingHit).toBe(true);
    expect(state.hitstopFrames).toBe(goldenConfig.feedback.hitstopHurtFrames);

    // 先跑完受擊頓幀，接著第 4 幀仍在 Swap，第 5 幀進 HurtStun
    for (let h = 0; h < goldenConfig.feedback.hitstopHurtFrames; h++) {
      state = step(state, INPUT_MASK_NONE, goldenConfig, { world, hazardZones: [hazardAbove] }).state;
      expect(state.player.state).toBe('Swap');
    }
    state = step(state, INPUT_MASK_NONE, goldenConfig, { world, hazardZones: [hazardAbove] }).state;
    expect(state.player.state).toBe('Swap');
    state = step(state, INPUT_MASK_NONE, goldenConfig, { world, hazardZones: [hazardAbove] }).state;
    expect(state.player.state).toBe('HurtStun');
  });

  it('傳送中 HP 歸零（致命傷）：跑完 4F 傳送後於第 5 幀進入 Dead 並清除全部紀錄點', () => {
    const { world, floorTopY, spawnX, spawnY } = createSwapTestRoom();
    const initial = createInitialSimState(goldenConfig, 1012, { x: spawnX, y: spawnY }, world);
    const targetFootX = pxToFixed(700);
    const otherMarker = createMarkerPoint(2, pxToFixed(500), floorTopY, 2, 1, 2);
    const targetMarker = createMarkerPoint(1, targetFootX, floorTopY, 2, 5, 1);

    let state = withMarkers(
      {
        ...initial,
        player: {
          ...initial.player,
          hp: 2,
        },
      },
      [otherMarker, targetMarker],
    );

    const fatalOriginHit = createFakeHitAt(spawnX, spawnY, 2, 8001);

    // 第 1 幀原位吃致命傷（HP 2 -> 0）：不立刻進 Dead，仍跑完 4F，紀錄點尚未因死亡清空
    state = step(state, INPUT_BITS.SWAP_1, goldenConfig, {
      world,
      damageSources: [fatalOriginHit],
    }).state;
    expect(state.player.state).toBe('Swap');
    expect(state.player.hp).toBe(0);
    expect(state.player.swap.pendingHitFatal).toBe(true);
    expect(state.markers).toHaveLength(2);
    expect(state.hitstopFrames).toBe(goldenConfig.feedback.hitstopHurtFrames);

    // 先跑完受擊頓幀（hitstopHurtFrames），期間維持 Swap
    for (let h = 0; h < goldenConfig.feedback.hitstopHurtFrames; h++) {
      state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
      expect(state.player.state).toBe('Swap');
      expect(state.player.hp).toBe(0);
    }

    // 第 2–4 幀持續跑完傳送，仍為 Swap
    for (let i = 0; i < 3; i++) {
      state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
      expect(state.player.state).toBe('Swap');
      expect(state.player.hp).toBe(0);
    }

    // 第 5 幀：進入 Dead，並清除全部紀錄點與緩衝
    const r5 = step(state, INPUT_BITS.JUMP, goldenConfig, { world });
    state = r5.state;
    expect(state.player.state).toBe('Dead');
    expect(state.player.hp).toBe(0);
    expect(state.player.vx).toBe(0);
    expect(state.player.vy).toBe(0);
    expect(state.markers).toEqual([]);
    expect(state.inputBuffer.action).toBeNull();
    expect(extractStateTransitions(r5.events)[0]).toMatchObject({
      from: 'Swap',
      to: 'Dead',
      reason: 'swap_fatal_damage',
    });
  });

  it('既有獨立無敵幀（invulnFrames > 0）在傳送 4F 期間照常生效且獨立倒數', () => {
    const { world, floorTopY, spawnX, spawnY } = createSwapTestRoom();
    const initial = createInitialSimState(goldenConfig, 1013, { x: spawnX, y: spawnY }, world);
    const targetFootX = pxToFixed(700);
    let state = withMarkers(
      {
        ...initial,
        player: {
          ...initial.player,
          invulnFrames: 10,
        },
      },
      [createMarkerPoint(1, targetFootX, floorTopY, 2, 1)],
    );

    const originHit = createFakeHitAt(spawnX, spawnY, 2, 8101);
    state = step(state, INPUT_BITS.SWAP_1, goldenConfig, {
      world,
      damageSources: [originHit],
    }).state;
    expect(state.player.state).toBe('Swap');
    expect(state.player.hp).toBe(5);
    expect(state.player.swap.pendingHit).toBe(false);
    expect(state.player.invulnFrames).toBe(9);
  });
});

describe('渲染層唯讀換位視覺區分（src/render/scene.ts）', () => {
  it('第 1–2 幀原位樣式與第 3–4 幀目標點樣式明確區分，提供連線與幽靈框且絕不回寫狀態', () => {
    const { world, floorTopY, spawnX, spawnY } = createSwapTestRoom();
    const initial = createInitialSimState(goldenConfig, 1014, { x: spawnX, y: spawnY }, world);
    let state = withMarkers(initial, [createMarkerPoint(1, pxToFixed(700), floorTopY, 2, 1)]);

    // 非換位狀態回傳 null
    expect(buildSwapRenderDescriptor(state, world, 1200, 600)).toBeNull();

    // 第 1 幀（原位階段）
    state = step(state, INPUT_BITS.SWAP_1, goldenConfig, { world }).state;
    const frozenF1 = deepFreeze(structuredClone(state));
    const frozenWorld = deepFreeze(structuredClone(world));
    const hashF1Before = hashSimState(frozenF1);

    const styleF1 = resolvePlayerVisualStyle(frozenF1);
    expect(styleF1.fillStyle).toBe(SWAP_VISUAL_COLORS.originPhaseFill);
    expect(styleF1.strokeStyle).toBe(SWAP_VISUAL_COLORS.originPhaseOutline);

    const descF1 = buildSwapRenderDescriptor(frozenF1, frozenWorld, 1200, 600);
    expect(descF1).not.toBeNull();
    expect(descF1?.phase).toBe('origin');
    expect(descF1?.ghostRect).toEqual(descF1?.targetRect);

    // 驗證 drawSceneFrame 繪製連線與色塊且不修改深度凍結狀態
    const filledColors: string[] = [];
    let drewLine = false;
    const mockCtxState = {
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 0,
      font: '',
      textAlign: 'left',
      textBaseline: 'alphabetic',
      fillRect(): void {
        filledColors.push(mockCtxState.fillStyle);
      },
      strokeRect(): void {
        // 僅驗證可呼叫
      },
      fillText(): void {
        // 僅驗證可呼叫
      },
      beginPath(): void {
        // 僅驗證可呼叫
      },
      moveTo(): void {
        // 僅驗證可呼叫
      },
      lineTo(): void {
        drewLine = true;
      },
      stroke(): void {
        // 僅驗證可呼叫
      },
    };
    drawSceneFrame(
      mockCtxState as unknown as CanvasRenderingContext2D,
      frozenF1,
      frozenWorld,
      1200,
      600,
    );
    expect(drewLine).toBe(true);
    expect(filledColors).toContain(SWAP_VISUAL_COLORS.originPhaseFill);
    expect(filledColors).toContain(SWAP_VISUAL_COLORS.ghostFill);
    expect(hashSimState(frozenF1)).toBe(hashF1Before);

    // 第 3 幀（目標點階段）
    state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
    state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
    const styleF3 = resolvePlayerVisualStyle(state);
    expect(styleF3.fillStyle).toBe(SWAP_VISUAL_COLORS.targetPhaseFill);
    expect(styleF3.strokeStyle).toBe(SWAP_VISUAL_COLORS.targetPhaseOutline);

    const descF3 = buildSwapRenderDescriptor(state, world, 1200, 600);
    expect(descF3?.phase).toBe('target');
    expect(descF3?.ghostRect).toEqual(descF3?.originRect);
  });
});

describe('參數驅動與純函式確定性驗證', () => {
  it('修改 config.swap 參數（teleportFrames、intervalFrames、pushOutMaxDistance）即時生效，且深度凍結確定性重跑雜湊一致', () => {
    const customConfig = {
      ...structuredClone(goldenConfig),
      swap: {
        teleportFrames: 6,
        teleportHitboxSplitFrames: 3,
        intervalFrames: 10,
        pushOutMaxDistance: pxToFixed(4),
      },
    };

    const { world, floorTopY, spawnX, spawnY } = createSwapTestRoom();
    const base = withMarkers(
      createInitialSimState(customConfig, 2026, { x: spawnX, y: spawnY }, world),
      [createMarkerPoint(1, pxToFixed(700), floorTopY, 2, 1)],
    );

    const runSequence = () => {
      let s = deepFreeze(structuredClone(base));
      const hashes: string[] = [];
      const inputs = [
        INPUT_BITS.SWAP_1,
        INPUT_MASK_NONE,
        INPUT_MASK_NONE,
        INPUT_MASK_NONE,
        INPUT_MASK_NONE,
        INPUT_MASK_NONE,
        INPUT_MASK_NONE,
      ];
      for (let i = 0; i < inputs.length; i++) {
        const res = step(s, inputs[i], customConfig, { world });
        s = deepFreeze(res.state);
        hashes.push(hashSimState(s));
      }
      return { finalState: s, hashes };
    };

    const runA = runSequence();
    const runB = runSequence();
    expect(runA.hashes).toEqual(runB.hashes);

    // 確認 teleportFrames=6：第 1..6 幀仍在 Swap，第 7 幀退出回 Idle
    let probe = base;
    for (let f = 1; f <= 6; f++) {
      probe = step(probe, f === 1 ? INPUT_BITS.SWAP_1 : INPUT_MASK_NONE, customConfig, { world }).state;
      expect(probe.player.state).toBe('Swap');
      // splitFrames=3：第 1..3 幀在原位，第 4 幀才移到目標點
      expect(probe.player.swap.movedToTarget).toBe(f >= 4);
    }
    probe = step(probe, INPUT_MASK_NONE, customConfig, { world }).state;
    expect(probe.player.state).toBe('Idle');
    expect(probe.player.swap.intervalFrames).toBe(3); // 10 - 7 = 3

    // 確認 pushOutMaxDistance = 4px：5px 阻擋即失敗回傳 null
    const block5 = createSolidRect(
      'block-5',
      'wall',
      createAabb(0, pxToFixed(300) + goldenConfig.player.hitbox.height - pxToFixed(5), pxToFixed(1000), pxToFixed(40)),
    );
    expect(
      findSwapPushOutPosition(
        pxToFixed(400),
        pxToFixed(300),
        goldenConfig.player.hitbox.width,
        goldenConfig.player.hitbox.height,
        createWorld(world.bounds, [block5]),
        customConfig,
      ),
    ).toBeNull();
  });
});
