// tests/collision.test.ts｜T-02 驗收：世界資料型別與自寫純整數 AABB 碰撞不穿透。

import { describe, expect, it } from 'vitest';
import {
  aabbContains,
  aabbOverlaps,
  findOverlappingHazards,
  getSolidContacts,
  moveAndCollideAabb,
  overlapsSolidOrOutOfBounds,
} from '../src/sim/collision';
import { assertAllIntegers, pxToFixed } from '../src/sim/fixed';
import {
  aabbBottom,
  aabbCenterX,
  aabbCenterY,
  aabbRight,
  createAabb,
  createHazardZone,
  createRoomBounds,
  createSolidRect,
  createWorld,
} from '../src/sim/world';

describe('世界資料與 AABB 基礎運算', () => {
  it('建立 AABB、房間邊界與計算中心／邊界皆為整數', () => {
    const box = createAabb(pxToFixed(10), pxToFixed(20), pxToFixed(20), pxToFixed(40));
    expect(aabbRight(box)).toBe(pxToFixed(30));
    expect(aabbBottom(box)).toBe(pxToFixed(60));
    expect(aabbCenterX(box)).toBe(pxToFixed(20));
    expect(aabbCenterY(box)).toBe(pxToFixed(40));
    expect(() => createAabb(0, 0, 0, 256)).toThrow();
    expect(() => createAabb(0, 0, 256, -1)).toThrow();
    expect(() => createAabb(0.5, 0, 256, 256)).toThrow();
  });

  it('aabbOverlaps 區分嚴格重疊與邊緣貼齊', () => {
    const a = createAabb(0, 0, pxToFixed(20), pxToFixed(40));
    const touchingRight = createAabb(pxToFixed(20), 0, pxToFixed(20), pxToFixed(40));
    const touchingBottom = createAabb(0, pxToFixed(40), pxToFixed(20), pxToFixed(40));
    const overlapping = createAabb(pxToFixed(19), pxToFixed(39), pxToFixed(20), pxToFixed(40));

    expect(aabbOverlaps(a, touchingRight)).toBe(false);
    expect(aabbOverlaps(a, touchingBottom)).toBe(false);
    expect(aabbOverlaps(a, overlapping)).toBe(true);
    expect(aabbContains(createAabb(0, 0, pxToFixed(100), pxToFixed(100)), a)).toBe(true);
  });

  it('Hazard 區域可獨立注入並精確回報重疊清單', () => {
    const bounds = createRoomBounds(0, 0, pxToFixed(800), pxToFixed(450));
    const h1 = createHazardZone('spike-1', createAabb(pxToFixed(100), pxToFixed(380), pxToFixed(40), pxToFixed(20)), 2);
    const h2 = createHazardZone('spike-2', createAabb(pxToFixed(300), pxToFixed(380), pxToFixed(40), pxToFixed(20)), 1);
    const world = createWorld(bounds, [], [h1, h2]);

    const safeBox = createAabb(pxToFixed(10), pxToFixed(360), pxToFixed(20), pxToFixed(40));
    expect(findOverlappingHazards(safeBox, world.hazards)).toHaveLength(0);

    const hitBox = createAabb(pxToFixed(110), pxToFixed(360), pxToFixed(20), pxToFixed(40));
    const hits = findOverlappingHazards(hitBox, world.hazards);
    expect(hits).toHaveLength(1);
    expect(hits[0].id).toBe('spike-1');
  });
});

describe('自寫 AABB 掃掠碰撞解析（不穿透）', () => {
  const bounds = createRoomBounds(0, 0, pxToFixed(800), pxToFixed(450));
  const floor = createSolidRect('floor', 'floor', createAabb(0, pxToFixed(400), pxToFixed(800), pxToFixed(50)));
  const thinWall = createSolidRect('wall', 'wall', createAabb(pxToFixed(200), pxToFixed(200), pxToFixed(4), pxToFixed(200)));
  const thinPlatform = createSolidRect('plat', 'platform', createAabb(pxToFixed(300), pxToFixed(300), pxToFixed(120), pxToFixed(4)));
  const world = createWorld(bounds, [floor, thinWall, thinPlatform]);

  it('高速水平移動面對薄牆絕不穿透（向右與向左）', () => {
    // 玩家寬 20px、高 40px，位於薄牆（x=200, 寬 4px）左側，單幀位移 +500px 遠大於牆厚
    const playerLeft = createAabb(pxToFixed(100), pxToFixed(360), pxToFixed(20), pxToFixed(40));
    const resRight = moveAndCollideAabb(playerLeft, pxToFixed(500), 0, world);

    expect(resRight.x).toBe(pxToFixed(180)); // 緊貼牆左側（200 - 20 = 180）
    expect(resRight.hitRight).toBe(true);
    expect(resRight.onWallRight).toBe(true);
    expect(
      overlapsSolidOrOutOfBounds(
        createAabb(resRight.x, resRight.y, playerLeft.width, playerLeft.height),
        world.solids,
        world.bounds,
      ),
    ).toBe(false);

    // 從右側高速向左衝回薄牆（單幀位移 -500px）
    const playerRight = createAabb(pxToFixed(300), pxToFixed(360), pxToFixed(20), pxToFixed(40));
    const resLeft = moveAndCollideAabb(playerRight, pxToFixed(-500), 0, world);

    expect(resLeft.x).toBe(pxToFixed(204)); // 緊貼牆右側（200 + 4 = 204）
    expect(resLeft.hitLeft).toBe(true);
    expect(resLeft.onWallLeft).toBe(true);
    assertAllIntegers(resRight, 'resRight');
    assertAllIntegers(resLeft, 'resLeft');
  });

  it('高速垂直下落與上跳面對薄平台絕不穿透', () => {
    // 玩家在薄平台（y=300, 厚 4px）上方高速下落 +300px
    const abovePlat = createAabb(pxToFixed(320), pxToFixed(200), pxToFixed(20), pxToFixed(40));
    const fallRes = moveAndCollideAabb(abovePlat, 0, pxToFixed(300), world);

    expect(fallRes.y).toBe(pxToFixed(260)); // 300 - 40 = 260
    expect(fallRes.hitBottom).toBe(true);
    expect(fallRes.onGround).toBe(true);

    // 玩家在薄平台下方高速上跳 -300px
    const belowPlat = createAabb(pxToFixed(320), pxToFixed(350), pxToFixed(20), pxToFixed(40));
    const jumpRes = moveAndCollideAabb(belowPlat, 0, pxToFixed(-300), world);

    expect(jumpRes.y).toBe(pxToFixed(304)); // 300 + 4 = 304
    expect(jumpRes.hitTop).toBe(true);
    expect(jumpRes.onCeiling).toBe(true);
  });

  it('站在地板上水平行走不誤觸地板碰撞，且貼牆滑落可順牆下滑', () => {
    // 剛好站在地板 y=400 上（y = 360, height = 40）
    const onFloor = createAabb(pxToFixed(50), pxToFixed(360), pxToFixed(20), pxToFixed(40));
    const walkRes = moveAndCollideAabb(onFloor, pxToFixed(10), 0, world);

    expect(walkRes.x).toBe(pxToFixed(60));
    expect(walkRes.y).toBe(pxToFixed(360));
    expect(walkRes.hitRight).toBe(false);
    expect(walkRes.onGround).toBe(true);

    // 貼著薄牆左側（x=180）下滑
    const againstWall = createAabb(pxToFixed(180), pxToFixed(220), pxToFixed(20), pxToFixed(40));
    const slideRes = moveAndCollideAabb(againstWall, 0, pxToFixed(5), world);

    expect(slideRes.x).toBe(pxToFixed(180));
    expect(slideRes.y).toBe(pxToFixed(225));
    expect(slideRes.hitBottom).toBe(false);
    expect(slideRes.onWallRight).toBe(true);
    expect(getSolidContacts(createAabb(slideRes.x, slideRes.y, againstWall.width, againstWall.height), world).onWallRight).toBe(true);
  });

  it('房間邊界阻擋不穿透，且結果不受 solids 陣列順序影響', () => {
    const wallA = createSolidRect('w1', 'wall', createAabb(pxToFixed(150), pxToFixed(100), pxToFixed(10), pxToFixed(100)));
    const wallB = createSolidRect('w2', 'wall', createAabb(pxToFixed(250), pxToFixed(100), pxToFixed(10), pxToFixed(100)));
    const worldAB = createWorld(bounds, [wallA, wallB]);
    const worldBA = createWorld(bounds, [wallB, wallA]);

    const box = createAabb(pxToFixed(50), pxToFixed(120), pxToFixed(20), pxToFixed(40));
    const rAB = moveAndCollideAabb(box, pxToFixed(400), 0, worldAB);
    const rBA = moveAndCollideAabb(box, pxToFixed(400), 0, worldBA);

    expect(rAB).toEqual(rBA);
    expect(rAB.x).toBe(pxToFixed(130)); // 被較近的 wallA 擋住

    // 向左衝出房間邊界 x=0
    const leftBound = moveAndCollideAabb(box, pxToFixed(-500), 0, worldAB);
    expect(leftBound.x).toBe(0);
    expect(leftBound.hitLeft).toBe(true);
    expect(leftBound.onWallLeft).toBe(true);

    // 向上衝出房間頂邊界 y=0
    const topBound = moveAndCollideAabb(box, 0, pxToFixed(-500), worldAB);
    expect(topBound.y).toBe(0);
    expect(topBound.hitTop).toBe(true);
    expect(topBound.onCeiling).toBe(true);
  });
});
