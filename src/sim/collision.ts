// src/sim/collision.ts｜自寫純整數 AABB 碰撞偵測與防穿透掃掠解析（GDD 第 9.2、9.3、10.5 節）。

import { assertSafeInteger } from './fixed';
import {
  aabbBottom,
  aabbRight,
  type Aabb,
  type HazardZone,
  type RoomBounds,
  type SolidRect,
  type WorldData,
} from './world';

/** 軸向接觸狀態（與實心地形或房間邊界貼齊）。 */
export interface SolidContacts {
  readonly onGround: boolean;
  readonly onCeiling: boolean;
  readonly onWallLeft: boolean;
  readonly onWallRight: boolean;
}

/** 單步移動碰撞解析結果。 */
export interface MoveCollisionResult extends SolidContacts {
  readonly x: number;
  readonly y: number;
  readonly hitLeft: boolean;
  readonly hitRight: boolean;
  readonly hitTop: boolean;
  readonly hitBottom: boolean;
}

/**
 * 檢查兩個 AABB 是否嚴格重疊（邊緣貼齊不算重疊）。
 */
export function aabbOverlaps(a: Aabb, b: Aabb): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

/**
 * 檢查 outer 是否完全包含 inner（允許邊緣貼齊）。
 */
export function aabbContains(outer: Aabb, inner: Aabb): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

/**
 * 檢查指定 AABB 是否與任一實心地形重疊，或超出房間邊界（若提供 bounds）。
 */
export function overlapsSolidOrOutOfBounds(
  box: Aabb,
  solids: readonly SolidRect[],
  bounds?: RoomBounds,
): boolean {
  if (bounds !== undefined && !aabbContains(bounds, box)) {
    return true;
  }
  for (let i = 0; i < solids.length; i++) {
    if (aabbOverlaps(box, solids[i].box)) {
      return true;
    }
  }
  return false;
}

/**
 * 查詢與指定 AABB 重疊的所有 Hazard 危險區（維持原陣列順序）。
 */
export function findOverlappingHazards(
  box: Aabb,
  hazards: readonly HazardZone[],
): readonly HazardZone[] {
  const hits: HazardZone[] = [];
  for (let i = 0; i < hazards.length; i++) {
    if (aabbOverlaps(box, hazards[i].box)) {
      hits.push(hazards[i]);
    }
  }
  return hits;
}

/**
 * 檢查目前 AABB 四個方向是否貼齊實心地形或房間邊界。
 */
export function getSolidContacts(box: Aabb, world: WorldData): SolidContacts {
  const right = aabbRight(box);
  const bottom = aabbBottom(box);
  const boundsRight = aabbRight(world.bounds);
  const boundsBottom = aabbBottom(world.bounds);

  let onGround = bottom === boundsBottom;
  let onCeiling = box.y === world.bounds.y;
  let onWallLeft = box.x === world.bounds.x;
  let onWallRight = right === boundsRight;

  for (let i = 0; i < world.solids.length; i++) {
    const s = world.solids[i].box;
    const sRight = s.x + s.width;
    const sBottom = s.y + s.height;

    const xOverlap = box.x < sRight && right > s.x;
    const yOverlap = box.y < sBottom && bottom > s.y;

    if (xOverlap && bottom === s.y) {
      onGround = true;
    }
    if (xOverlap && box.y === sBottom) {
      onCeiling = true;
    }
    if (yOverlap && box.x === sRight) {
      onWallLeft = true;
    }
    if (yOverlap && right === s.x) {
      onWallRight = true;
    }
  }

  return { onGround, onCeiling, onWallLeft, onWallRight };
}

/**
 * 軸分離掃掠 AABB 移動與碰撞解析（先 X 軸、後 Y 軸）。
 * - 採用整段掃掠區間比對，即使單幀位移大於薄牆厚度也不會穿透。
 * - 取所有阻擋面中最近者，結果與 solids 陣列順序無關。
 * - 全程純整數運算，不修改傳入物件。
 */
export function moveAndCollideAabb(
  box: Aabb,
  dx: number,
  dy: number,
  world: WorldData,
): MoveCollisionResult {
  const safeDx = assertSafeInteger(dx, 'dx');
  const safeDy = assertSafeInteger(dy, 'dy');

  const startX = assertSafeInteger(box.x, 'box.x');
  const startY = assertSafeInteger(box.y, 'box.y');
  const width = assertSafeInteger(box.width, 'box.width');
  const height = assertSafeInteger(box.height, 'box.height');

  const boundsMinX = world.bounds.x;
  const boundsMaxX = world.bounds.x + world.bounds.width - width;
  const boundsMinY = world.bounds.y;
  const boundsMaxY = world.bounds.y + world.bounds.height - height;

  // 第一步：水平（X）軸掃掠解析
  let nextX = assertSafeInteger(startX + safeDx, 'nextX');
  let hitLeft = false;
  let hitRight = false;

  if (safeDx > 0) {
    let limitX = nextX;
    if (limitX > boundsMaxX) {
      limitX = boundsMaxX;
      hitRight = true;
    }
    const startRight = startX + width;
    for (let i = 0; i < world.solids.length; i++) {
      const s = world.solids[i].box;
      const yOverlap = startY < s.y + s.height && startY + height > s.y;
      if (!yOverlap) continue;
      // 只攔截位於移動前方（含貼齊）的實心左邊界，避免高速穿牆
      if (s.x >= startRight && limitX + width > s.x) {
        limitX = s.x - width;
        hitRight = true;
      }
    }
    nextX = limitX;
  } else if (safeDx < 0) {
    let limitX = nextX;
    if (limitX < boundsMinX) {
      limitX = boundsMinX;
      hitLeft = true;
    }
    for (let i = 0; i < world.solids.length; i++) {
      const s = world.solids[i].box;
      const yOverlap = startY < s.y + s.height && startY + height > s.y;
      if (!yOverlap) continue;
      const sRight = s.x + s.width;
      if (sRight <= startX && limitX < sRight) {
        limitX = sRight;
        hitLeft = true;
      }
    }
    nextX = limitX;
  }

  // 第二步：垂直（Y）軸掃掠解析（使用解析後的 nextX）
  let nextY = assertSafeInteger(startY + safeDy, 'nextY');
  let hitTop = false;
  let hitBottom = false;

  if (safeDy > 0) {
    let limitY = nextY;
    if (limitY > boundsMaxY) {
      limitY = boundsMaxY;
      hitBottom = true;
    }
    const startBottom = startY + height;
    for (let i = 0; i < world.solids.length; i++) {
      const s = world.solids[i].box;
      const xOverlap = nextX < s.x + s.width && nextX + width > s.x;
      if (!xOverlap) continue;
      if (s.y >= startBottom && limitY + height > s.y) {
        limitY = s.y - height;
        hitBottom = true;
      }
    }
    nextY = limitY;
  } else if (safeDy < 0) {
    let limitY = nextY;
    if (limitY < boundsMinY) {
      limitY = boundsMinY;
      hitTop = true;
    }
    for (let i = 0; i < world.solids.length; i++) {
      const s = world.solids[i].box;
      const xOverlap = nextX < s.x + s.width && nextX + width > s.x;
      if (!xOverlap) continue;
      const sBottom = s.y + s.height;
      if (sBottom <= startY && limitY < sBottom) {
        limitY = sBottom;
        hitTop = true;
      }
    }
    nextY = limitY;
  }

  const finalBox: Aabb = { x: nextX, y: nextY, width, height };
  const contacts = getSolidContacts(finalBox, world);

  return {
    x: nextX,
    y: nextY,
    hitLeft,
    hitRight,
    hitTop,
    hitBottom,
    onGround: contacts.onGround,
    onCeiling: contacts.onCeiling,
    onWallLeft: contacts.onWallLeft,
    onWallRight: contacts.onWallRight,
  };
}
