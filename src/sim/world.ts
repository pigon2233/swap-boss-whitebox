// src/sim/world.ts｜白盒世界資料型別：AABB 實心地形、Hazard 區、房間邊界（座標單位皆為定點整數，y 軸向下為正）。

import type { TunablesConfig } from './config';
import { assertSafeInteger, divFloor } from './fixed';

/** 軸對齊包圍盒（AABB），所有欄位均為定點整數（1px = 256 單位）。 */
export interface Aabb {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** 實心地形種類。 */
export type SolidKind = 'floor' | 'platform' | 'wall' | 'boundary';

/** 實心地形矩形。 */
export interface SolidRect {
  readonly id: string;
  readonly kind: SolidKind;
  readonly box: Aabb;
}

/** Hazard 危險區（例如尖刺、深淵；白盒預設無 Hazard，由測試注入）。 */
export interface HazardZone {
  readonly id: string;
  readonly box: Aabb;
  readonly damage: number;
}

/** 房間邊界（有效活動範圍，定點整數）。 */
export interface RoomBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** 靜態世界資料。 */
export interface WorldData {
  readonly bounds: RoomBounds;
  readonly solids: readonly SolidRect[];
  readonly hazards: readonly HazardZone[];
}

/** 建立並驗證 AABB（寬高必須為正整數）。 */
export function createAabb(x: number, y: number, width: number, height: number): Aabb {
  const safeX = assertSafeInteger(x, 'aabb.x');
  const safeY = assertSafeInteger(y, 'aabb.y');
  const safeW = assertSafeInteger(width, 'aabb.width');
  const safeH = assertSafeInteger(height, 'aabb.height');
  if (safeW <= 0 || safeH <= 0) {
    throw new Error(`AABB 寬高必須為正整數，實際值：width=${safeW}, height=${safeH}`);
  }
  return { x: safeX, y: safeY, width: safeW, height: safeH };
}

/** 建立並驗證房間邊界。 */
export function createRoomBounds(
  x: number,
  y: number,
  width: number,
  height: number,
): RoomBounds {
  return createAabb(x, y, width, height);
}

/** 建立並驗證實心地形。 */
export function createSolidRect(id: string, kind: SolidKind, box: Aabb): SolidRect {
  return {
    id,
    kind,
    box: createAabb(box.x, box.y, box.width, box.height),
  };
}

/** 建立並驗證 Hazard 危險區。 */
export function createHazardZone(id: string, box: Aabb, damage: number): HazardZone {
  const safeDamage = assertSafeInteger(damage, 'hazard.damage');
  if (safeDamage < 0) {
    throw new Error(`Hazard 傷害不可為負數，實際值：${safeDamage}`);
  }
  return {
    id,
    box: createAabb(box.x, box.y, box.width, box.height),
    damage: safeDamage,
  };
}

/** 建立並驗證世界資料。 */
export function createWorld(
  bounds: RoomBounds,
  solids: readonly SolidRect[],
  hazards: readonly HazardZone[] = [],
): WorldData {
  const safeBounds = createRoomBounds(bounds.x, bounds.y, bounds.width, bounds.height);
  const safeSolids = solids.map((s) => createSolidRect(s.id, s.kind, s.box));
  const safeHazards = hazards.map((h) => createHazardZone(h.id, h.box, h.damage));
  return {
    bounds: safeBounds,
    solids: safeSolids,
    hazards: safeHazards,
  };
}

/** 取得 AABB 右邊界座標（x + width）。 */
export function aabbRight(box: Aabb): number {
  return assertSafeInteger(box.x + box.width, 'aabbRight');
}

/** 取得 AABB 下邊界座標（y + height）。 */
export function aabbBottom(box: Aabb): number {
  return assertSafeInteger(box.y + box.height, 'aabbBottom');
}

/** 取得 AABB 中心 x 座標（floor 整數除法）。 */
export function aabbCenterX(box: Aabb): number {
  return assertSafeInteger(box.x + divFloor(box.width, 2), 'aabbCenterX');
}

/** 取得 AABB 中心 y 座標（floor 整數除法）。 */
export function aabbCenterY(box: Aabb): number {
  return assertSafeInteger(box.y + divFloor(box.height, 2), 'aabbCenterY');
}

/** 由 config.room 建立白盒房間幾何（純函式；座標與尺寸皆為定點整數）。 */
export function createRoomFromConfig(config: TunablesConfig): WorldData {
  const room = config.room;
  const bounds = createRoomBounds(room.bounds.x, room.bounds.y, room.bounds.width, room.bounds.height);

  const solids: SolidRect[] = [
    createSolidRect('floor', 'floor', createAabb(room.floor.x, room.floor.y, room.floor.width, room.floor.height)),
  ];

  for (let i = 0; i < room.platforms.length; i++) {
    const platform = room.platforms[i];
    solids.push(
      createSolidRect(
        `platform-${i}`,
        'platform',
        createAabb(platform.x, platform.y, platform.width, platform.height),
      ),
    );
  }

  for (let i = 0; i < room.walls.length; i++) {
    const wall = room.walls[i];
    solids.push(
      createSolidRect(
        `wall-${i}`,
        'wall',
        createAabb(wall.x, wall.y, wall.width, wall.height),
      ),
    );
  }

  return createWorld(bounds, solids, []);
}
