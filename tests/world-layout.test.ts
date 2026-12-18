// tests/world-layout.test.ts｜T-07 驗收：白盒房間幾何（地面＋2 座不同高度平台＋左右牆）與 config.room 一致性。
// 全部以純整數定點數驗證（1px = 256 單位）；不使用浮點數。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseTunablesJson, type TunablesConfig } from '../src/sim/config';
import { divFloor, pxToFixed } from '../src/sim/fixed';
import { createRoomFromConfig, type SolidKind, type WorldData } from '../src/sim/world';

const root = fileURLToPath(new URL('..', import.meta.url));

function loadConfig(): TunablesConfig {
  return parseTunablesJson(readFileSync(resolve(root, 'config/tunables.json'), 'utf8'));
}

/** 由 config.room 建立世界幾何（與 src/main.ts 相同的組裝路徑）。 */
function buildWorld(): { world: WorldData; config: TunablesConfig } {
  const config = loadConfig();
  return { world: createRoomFromConfig(config), config };
}

/** 依 SolidKind 篩選實心矩形。 */
function solidsOfKind(world: WorldData, kind: SolidKind) {
  return world.solids.filter((solid) => solid.kind === kind);
}

describe('白盒房間：config/tunables.json room 欄位', () => {
  it('room 欄位存在且為整數定點座標', () => {
    const config = loadConfig();
    const room = config.room;

    expect(room).toBeDefined();
    for (const rect of [room.bounds, room.floor, ...room.platforms, ...room.walls]) {
      expect(Number.isInteger(rect.x)).toBe(true);
      expect(Number.isInteger(rect.y)).toBe(true);
      expect(Number.isInteger(rect.width)).toBe(true);
      expect(Number.isInteger(rect.height)).toBe(true);
      expect(rect.width).toBeGreaterThan(0);
      expect(rect.height).toBeGreaterThan(0);
    }
  });

  it('平台數量恰為 2 座，且高度不同', () => {
    const { config } = buildWorld();
    expect(config.room.platforms).toHaveLength(2);
    expect(config.room.platforms[0].y).not.toBe(config.room.platforms[1].y);
  });

  it('牆面數量恰為 2 面（左右各一）', () => {
    const { config } = buildWorld();
    expect(config.room.walls).toHaveLength(2);
    expect(config.room.walls[0].x).toBeLessThan(config.room.walls[1].x);
  });
});

describe('白盒房間：createRoomFromConfig 幾何', () => {
  it('地面頂面高於房間底邊，且地面為唯一 floor', () => {
    const { world, config } = buildWorld();
    const floors = solidsOfKind(world, 'floor');

    expect(floors).toHaveLength(1);
    expect(floors[0].id).toBe('floor');
    // 地面頂面 y 座標應等於 config.room.floor.y（定點整數）
    expect(floors[0].box.y).toBe(config.room.floor.y);
    // 地面頂面必須高於房間底邊（y 軸向下為正）
    expect(floors[0].box.y).toBeLessThan(config.room.bounds.y + config.room.bounds.height);
  });

  it('2 座平台頂面皆高於地面頂面至少 48px（48 × 256 = 12288 定點單位）', () => {
    const { world, config } = buildWorld();
    const platforms = solidsOfKind(world, 'platform');
    const floorTopY = config.room.floor.y;
    const minGap = pxToFixed(48); // 12288 定點單位

    expect(platforms).toHaveLength(2);
    for (const platform of platforms) {
      // 平台頂面 y 座標 + 平台高度 ≤ 地面頂面 - 48px（y 軸向下為正）
      const platformBottomY = platform.box.y + platform.box.height;
      expect(platformBottomY).toBeLessThanOrEqual(floorTopY - minGap);
    }
  });

  it('2 座平台高度不同（不同高度平台）', () => {
    const { world } = buildWorld();
    const platforms = solidsOfKind(world, 'platform');
    const tops = platforms.map((p) => p.box.y).sort((a, b) => a - b);
    expect(tops[0]).not.toBe(tops[1]);
  });

  it('左右牆面為實心 wall，且完全覆蓋房間高度', () => {
    const { world, config } = buildWorld();
    const walls = solidsOfKind(world, 'wall');

    expect(walls).toHaveLength(2);
    for (const wall of walls) {
      // 牆面高度應等於房間高度（完全覆蓋）
      expect(wall.box.height).toBe(config.room.bounds.height);
      // 牆面頂面應等於房間頂面
      expect(wall.box.y).toBe(config.room.bounds.y);
    }
  });

  it('世界 solid 總數 = 1 地面 + 2 平台 + 2 牆 = 5', () => {
    const { world } = buildWorld();
    expect(world.solids).toHaveLength(5);
    expect(world.hazards).toHaveLength(0);
  });

  it('世界邊界等於 config.room.bounds', () => {
    const { world, config } = buildWorld();
    expect(world.bounds.width).toBe(config.room.bounds.width);
    expect(world.bounds.height).toBe(config.room.bounds.height);
    expect(world.bounds.x).toBe(config.room.bounds.x);
    expect(world.bounds.y).toBe(config.room.bounds.y);
  });

  it('所有 solid 座標皆為整數定點數（無浮點）', () => {
    const { world } = buildWorld();
    for (const solid of world.solids) {
      expect(Number.isInteger(solid.box.x)).toBe(true);
      expect(Number.isInteger(solid.box.y)).toBe(true);
      expect(Number.isInteger(solid.box.width)).toBe(true);
      expect(Number.isInteger(solid.box.height)).toBe(true);
    }
  });

  it('平台頂面換算為像素後與 config 像素值一致（整數除法驗證）', () => {
    const { config } = buildWorld();
    const floorTopPx = divFloor(config.room.floor.y, 256);
    expect(floorTopPx).toBe(550); // 140800 / 256 = 550

    const platform0TopPx = divFloor(config.room.platforms[0].y, 256);
    expect(platform0TopPx).toBe(450); // 115200 / 256 = 450

    const platform1TopPx = divFloor(config.room.platforms[1].y, 256);
    expect(platform1TopPx).toBe(340); // 87040 / 256 = 340
  });
});