// src/sim/marker.ts｜放置紀錄點與固定雙槽位紀錄點管理（#1/#2 固定槽位、FIFO 覆蓋沿用原槽位、每點 usesLeft = 2、冷卻 180F、Hazard 與空中禁止放點）。
// 規格依據：GDD v0.12 第 2.1、3、6 節漏洞 05、第 8、9.3、10.5、10.6 節。
// 全程純整數定點運算（1px = 256 單位），零浮點數，所有遊戲數值皆從 TunablesConfig 讀取。

import { aabbOverlaps } from './collision';
import type { TunablesConfig } from './config';
import { assertSafeInteger, divFloor } from './fixed';
import { transitionPlayerState, type SimEvent } from './log';
import type { PlayerState } from './state';
import { aabbBottom, aabbCenterX, type Aabb, type HazardZone } from './world';

/** 初始紀錄點唯一識別碼起始值（結構常數：正整數單調遞增）。 */
export const INITIAL_MARKER_ID = 1;

/** 紀錄點固定槽位編號（白盒初值 maxCount = 2，對應專屬按鍵 #1 與 #2）。 */
export type MarkerSlot = 1 | 2;

/** 預設紀錄點槽位（結構常數）。 */
export const DEFAULT_MARKER_SLOT: MarkerSlot = 1;

/** 場上單一換位紀錄點（純整數定點座標，位置對應玩家腳下底部中心點，綁定固定槽位不改號）。 */
export interface MarkerPoint {
  /** 單調遞增正整數唯一識別碼（同時反映放置先後順序）。 */
  readonly id: number;
  /** 固定槽位編號（#1 或 #2；另一點耗盡或遭清除時絕不重新編號）。 */
  readonly slot: MarkerSlot;
  /** 紀錄點水平座標（定點整數，1px = 256 單位，玩家腳下中心 x）。 */
  readonly x: number;
  /** 紀錄點垂直座標（定點整數，1px = 256 單位，玩家腳底 y）。 */
  readonly y: number;
  /** 剩餘可換位次數（初始為 config.marker.usesLeft，歸零由換位銷毀）。 */
  readonly usesLeft: number;
  /** 放置此紀錄點時的模擬幀號（非負整數）。 */
  readonly placedFrame: number;
}

/** 紀錄點放置座標（定點整數）。 */
export interface MarkerPosition {
  readonly x: number;
  readonly y: number;
}

/** 放置動作階段幀數（啟動／後搖／總計）。 */
export interface PlaceMarkerDurations {
  readonly startupFrames: number;
  readonly recoveryFrames: number;
  readonly totalFrames: number;
}

/** FIFO 新增紀錄點結果（純函式）。 */
export interface AddMarkerFifoResult {
  readonly markers: readonly MarkerPoint[];
  readonly removed: readonly MarkerPoint[];
}

/** 嘗試放置紀錄點成功時的回傳結果（純函式）。 */
export interface PlaceMarkerResult {
  readonly player: PlayerState;
  readonly markers: readonly MarkerPoint[];
  readonly nextMarkerId: number;
  readonly placedMarker: MarkerPoint;
  readonly removedMarkers: readonly MarkerPoint[];
  readonly event: SimEvent | null;
}

/** 驗證單一紀錄點所有欄位皆為合法安全整數且語意正確。 */
export function assertMarkerPoint(marker: MarkerPoint, label = 'marker'): MarkerPoint {
  const id = assertSafeInteger(marker.id, `${label}.id`);
  const slot = assertSafeInteger(marker.slot, `${label}.slot`);
  const x = assertSafeInteger(marker.x, `${label}.x`);
  const y = assertSafeInteger(marker.y, `${label}.y`);
  const usesLeft = assertSafeInteger(marker.usesLeft, `${label}.usesLeft`);
  const placedFrame = assertSafeInteger(marker.placedFrame, `${label}.placedFrame`);

  if (id <= 0) {
    throw new Error(`${label}.id 必須為正整數，實際值：${id}`);
  }
  if (slot <= 0) {
    throw new Error(`${label}.slot 必須為正整數槽位，實際值：${slot}`);
  }
  if (usesLeft <= 0) {
    throw new Error(`${label}.usesLeft 必須為正整數，實際值：${usesLeft}`);
  }
  if (placedFrame < 0) {
    throw new Error(`${label}.placedFrame 不可為負數，實際值：${placedFrame}`);
  }

  return {
    id,
    slot: slot as MarkerSlot,
    x,
    y,
    usesLeft,
    placedFrame,
  };
}

/** 建立並驗證單一紀錄點物件（slot 預設為 #1 槽位）。 */
export function createMarkerPoint(
  id: number,
  x: number,
  y: number,
  usesLeft: number,
  placedFrame: number,
  slot: MarkerSlot = DEFAULT_MARKER_SLOT,
): MarkerPoint {
  return assertMarkerPoint({ id, slot, x, y, usesLeft, placedFrame }, 'marker');
}

/** 深度複製紀錄點清單（確保不可變性）。 */
export function cloneMarkers(markers: readonly MarkerPoint[]): MarkerPoint[] {
  const cloned: MarkerPoint[] = [];
  for (let i = 0; i < markers.length; i++) {
    const m = markers[i];
    cloned.push({
      id: m.id,
      slot: m.slot,
      x: m.x,
      y: m.y,
      usesLeft: m.usesLeft,
      placedFrame: m.placedFrame,
    });
  }
  return cloned;
}

/** 清除全部紀錄點（回傳全新空陣列）。 */
export function clearAllMarkers(): readonly MarkerPoint[] {
  return [];
}

/** 驗證並取得放置紀錄點階段幀數（全部由 config.marker 讀取）。 */
export function getPlaceMarkerDurations(config: TunablesConfig): PlaceMarkerDurations {
  const startupFrames = assertSafeInteger(
    config.marker.placeStartupFrames,
    'config.marker.placeStartupFrames',
  );
  const recoveryFrames = assertSafeInteger(
    config.marker.placeRecoveryFrames,
    'config.marker.placeRecoveryFrames',
  );
  if (startupFrames < 0 || recoveryFrames < 0) {
    throw new Error(
      `放置紀錄點幀數不可為負數：startup=${startupFrames}, recovery=${recoveryFrames}`,
    );
  }
  const totalFrames = assertSafeInteger(
    startupFrames + recoveryFrames,
    'config.marker.totalFrames',
  );
  return {
    startupFrames,
    recoveryFrames,
    totalFrames,
  };
}

/**
 * 計算玩家腳下放置紀錄點的定點整數座標（GDD 第 3、8 節）：
 * - x：玩家碰撞盒水平中心（floor 整數除法）
 * - y：玩家碰撞盒底部（腳底）
 */
export function getPlayerMarkerFootPosition(player: PlayerState): MarkerPosition {
  const playerBox: Aabb = {
    x: assertSafeInteger(player.x, 'player.x'),
    y: assertSafeInteger(player.y, 'player.y'),
    width: assertSafeInteger(player.width, 'player.width'),
    height: assertSafeInteger(player.height, 'player.height'),
  };
  return {
    x: aabbCenterX(playerBox),
    y: aabbBottom(playerBox),
  };
}

/** 檢查座標點是否位於指定 AABB 內（含邊界貼齊，用於腳底緊貼 Hazard 表面檢查）。 */
export function isPointInAabbInclusive(x: number, y: number, box: Aabb): boolean {
  const safeX = assertSafeInteger(x, 'point.x');
  const safeY = assertSafeInteger(y, 'point.y');
  const right = assertSafeInteger(box.x + box.width, 'box.right');
  const bottom = assertSafeInteger(box.y + box.height, 'box.bottom');
  return safeX >= box.x && safeX <= right && safeY >= box.y && safeY <= bottom;
}

/**
 * 檢查玩家目前位置是否位於任一 Hazard 危險區內而禁止放點（GDD 第 6 節漏洞 05）：
 * - 玩家碰撞盒與 Hazard 嚴格重疊，或玩家腳下放點座標落於 Hazard 區內（含表面邊界），皆禁止放點。
 */
export function isPlacementBlockedByHazards(
  player: PlayerState,
  hazards: readonly HazardZone[],
): boolean {
  if (hazards.length === 0) {
    return false;
  }
  const playerBox: Aabb = {
    x: player.x,
    y: player.y,
    width: player.width,
    height: player.height,
  };
  const foot = getPlayerMarkerFootPosition(player);

  for (let i = 0; i < hazards.length; i++) {
    const hazardBox = hazards[i].box;
    if (aabbOverlaps(playerBox, hazardBox) || isPointInAabbInclusive(foot.x, foot.y, hazardBox)) {
      return true;
    }
  }
  return false;
}

/**
 * 判斷放置紀錄點冷卻目前是否就緒（GDD 第 3、8 節）：
 * - 脫戰（inCombat === false）：立即就緒。
 * - 戰鬥中（inCombat === true）：placeMarkerCooldownFrames === 0 時就緒。
 */
export function isPlaceMarkerReady(player: PlayerState, inCombat: boolean): boolean {
  if (!inCombat) {
    return true;
  }
  return player.placeMarkerCooldownFrames === 0;
}

/**
 * 檢查玩家目前是否滿足放置紀錄點的全部前置條件（GDD 第 3、6 #05、8、10.6 節）：
 * 1. 必須在地面（白盒未解鎖能力 2，空中放點無效）；
 * 2. 冷卻就緒（戰鬥中為 0；脫戰立即就緒）；
 * 3. 不在 Hazard 危險區內。
 */
export function canPlaceMarker(
  player: PlayerState,
  inCombat: boolean,
  hazards: readonly HazardZone[],
): boolean {
  if (!player.onGround) {
    return false;
  }
  if (!isPlaceMarkerReady(player, inCombat)) {
    return false;
  }
  if (isPlacementBlockedByHazards(player, hazards)) {
    return false;
  }
  return true;
}

/** 比較兩紀錄點何者較早放置（依 placedFrame，同幀比 id，再比陣列索引）。 */
function isOlderMarker(
  candidate: MarkerPoint,
  candidateIndex: number,
  current: MarkerPoint,
  currentIndex: number,
): boolean {
  if (candidate.placedFrame !== current.placedFrame) {
    return candidate.placedFrame < current.placedFrame;
  }
  if (candidate.id !== current.id) {
    return candidate.id < current.id;
  }
  return candidateIndex < currentIndex;
}

/** 找出清單中最早放置的紀錄點索引（清單為空時回傳 -1）。 */
function findOldestMarkerIndex(markers: readonly MarkerPoint[]): number {
  if (markers.length === 0) {
    return -1;
  }
  let oldestIdx = 0;
  for (let i = 1; i < markers.length; i++) {
    if (isOlderMarker(markers[i], i, markers[oldestIdx], oldestIdx)) {
      oldestIdx = i;
    }
  }
  return oldestIdx;
}

/** 依序檢查 1..maxCount 找出第一個空槽位（全滿時回傳 null）。 */
export function findFirstEmptyMarkerSlot(
  markers: readonly MarkerPoint[],
  maxCount: number,
): MarkerSlot | null {
  const safeMaxCount = assertSafeInteger(maxCount, 'config.marker.maxCount');
  for (let slot = 1; slot <= safeMaxCount; slot++) {
    let occupied = false;
    for (let i = 0; i < markers.length; i++) {
      if (markers[i].slot === slot) {
        occupied = true;
        break;
      }
    }
    if (!occupied) {
      return slot as MarkerSlot;
    }
  }
  return null;
}

/** 固定槽位放點結果（純函式）。 */
export interface PlaceFixedSlotResult {
  readonly markers: readonly MarkerPoint[];
  readonly placedMarker: MarkerPoint;
  readonly removed: readonly MarkerPoint[];
}

/**
 * 固定槽位放點與 FIFO 覆蓋（防肌肉記憶錯亂，GDD v0.12 第 10.5 節）：
 * - 若 #1 槽位空 → 放入 #1；
 * - 否則若 #2 槽位空 → 放入 #2（一般化至 1..maxCount 第一個空槽）；
 * - 否則（全部槽位皆滿）→ FIFO 覆蓋較早放置的那一顆（依 placedFrame，同幀比 id），
 *   並沿用被覆蓋那顆的 slot 編號，另一顆未動的點絕不重新編號！
 * 純函式，不修改傳入陣列。
 */
export function placeMarkerInFixedSlot(
  markers: readonly MarkerPoint[],
  id: number,
  x: number,
  y: number,
  usesLeft: number,
  placedFrame: number,
  maxCount: number,
): PlaceFixedSlotResult {
  const safeMaxCount = assertSafeInteger(maxCount, 'config.marker.maxCount');
  if (safeMaxCount < 0) {
    throw new Error(`config.marker.maxCount 不可為負數，實際值：${safeMaxCount}`);
  }

  if (safeMaxCount === 0) {
    const placedMarker = createMarkerPoint(id, x, y, usesLeft, placedFrame, DEFAULT_MARKER_SLOT);
    const removed = cloneMarkers(markers);
    removed.push(placedMarker);
    return {
      markers: [],
      placedMarker,
      removed,
    };
  }

  const working = cloneMarkers(markers);
  const removed: MarkerPoint[] = [];
  const emptySlot = findFirstEmptyMarkerSlot(working, safeMaxCount);

  if (emptySlot !== null && working.length < safeMaxCount) {
    const placedMarker = createMarkerPoint(id, x, y, usesLeft, placedFrame, emptySlot);
    working.push(placedMarker);
    return {
      markers: working,
      placedMarker,
      removed,
    };
  }

  // 所有槽位皆滿：FIFO 覆蓋最早放置的點並沿用其原槽位，其他點絕不改號
  const oldestIdx = findOldestMarkerIndex(working);
  let targetSlot: MarkerSlot = DEFAULT_MARKER_SLOT;
  if (oldestIdx >= 0) {
    const evicted = working.splice(oldestIdx, 1)[0];
    removed.push(evicted);
    targetSlot = evicted.slot;
  }

  // 防呆：若執行期調小 maxCount 導致仍達上限，持續依 FIFO 移除最早點
  while (working.length >= safeMaxCount) {
    const extraOldestIdx = findOldestMarkerIndex(working);
    if (extraOldestIdx < 0) {
      break;
    }
    const extraEvicted = working.splice(extraOldestIdx, 1)[0];
    removed.push(extraEvicted);
  }

  const placedMarker = createMarkerPoint(id, x, y, usesLeft, placedFrame, targetSlot);
  working.push(placedMarker);
  return {
    markers: working,
    placedMarker,
    removed,
  };
}

/**
 * 以嚴格 FIFO 規則加入新紀錄點並維持場上上限（GDD 第 3、8 節）：
 * - 超過 maxCount 時依 placedFrame（同幀比 id）移除最早放置的紀錄點，不論其 usesLeft 剩餘次數。
 * 純函式，不修改傳入陣列。
 */
export function addMarkerFifo(
  markers: readonly MarkerPoint[],
  newMarker: MarkerPoint,
  maxCount: number,
): AddMarkerFifoResult {
  const safeMaxCount = assertSafeInteger(maxCount, 'config.marker.maxCount');
  if (safeMaxCount < 0) {
    throw new Error(`config.marker.maxCount 不可為負數，實際值：${safeMaxCount}`);
  }
  const validatedNew = assertMarkerPoint(newMarker, 'newMarker');

  const combined = cloneMarkers(markers);
  combined.push(validatedNew);

  if (safeMaxCount === 0) {
    return {
      markers: [],
      removed: combined,
    };
  }

  const removed: MarkerPoint[] = [];
  while (combined.length > safeMaxCount) {
    const oldestIdx = findOldestMarkerIndex(combined);
    if (oldestIdx < 0) {
      break;
    }
    const oldest = combined.splice(oldestIdx, 1)[0];
    removed.push(oldest);
  }

  return {
    markers: combined,
    removed,
  };
}

/**
 * 依 ID 移除單一紀錄點（例如遭 Boss 抹點清除），只移除該點，其餘點的固定槽位絕不改號。
 * 純函式，不修改傳入陣列。
 */
export function removeMarkerById(
  markers: readonly MarkerPoint[],
  markerId: number,
): readonly MarkerPoint[] {
  const safeId = assertSafeInteger(markerId, 'markerId');
  const next: MarkerPoint[] = [];
  for (let i = 0; i < markers.length; i++) {
    const m = markers[i];
    if (m.id !== safeId) {
      next.push({
        id: m.id,
        slot: m.slot,
        x: m.x,
        y: m.y,
        usesLeft: m.usesLeft,
        placedFrame: m.placedFrame,
      });
    }
  }
  return next;
}

/** 圓形半徑抹點清除結果（純函式）。 */
export interface WipeMarkersInRadiusResult {
  /** 倖存紀錄點清單（嚴格維持原有順序與固定 slot 編號，絕不改號）。 */
  readonly markers: readonly MarkerPoint[];
  /** 被抹點震波清除的紀錄點清單。 */
  readonly removed: readonly MarkerPoint[];
}

/**
 * 抹點震波半徑清除（純整數 BigInt 平方距離比較，零浮點數與 Math.sqrt，對應 GDD v0.12 第 10.5、10.7 節）：
 * - 凡滿足 (marker.x - centerX)^2 + (marker.y - centerY)^2 <= radius^2 的紀錄點一律移除；
 * - 倖存點嚴格維持原本的 slot（#1 或 #2）、id、usesLeft 與 placedFrame，絕不重新編號！
 * 純函式，不修改傳入陣列。
 */
export function removeMarkersInRadius(
  markers: readonly MarkerPoint[],
  centerX: number,
  centerY: number,
  radius: number,
): WipeMarkersInRadiusResult {
  const safeCx = assertSafeInteger(centerX, 'wipe.centerX');
  const safeCy = assertSafeInteger(centerY, 'wipe.centerY');
  const safeR = assertSafeInteger(radius, 'wipe.radius');
  if (safeR < 0) {
    throw new Error(`抹點半徑不可為負數，實際值：${safeR}`);
  }
  const rSq = BigInt(safeR) * BigInt(safeR);

  const survived: MarkerPoint[] = [];
  const removed: MarkerPoint[] = [];
  for (let i = 0; i < markers.length; i++) {
    const m = markers[i];
    const dx = BigInt(assertSafeInteger(m.x, `markers[${i}].x`)) - BigInt(safeCx);
    const dy = BigInt(assertSafeInteger(m.y, `markers[${i}].y`)) - BigInt(safeCy);
    const distSq = dx * dx + dy * dy;
    const copy: MarkerPoint = {
      id: m.id,
      slot: m.slot,
      x: m.x,
      y: m.y,
      usesLeft: m.usesLeft,
      placedFrame: m.placedFrame,
    };
    if (distSq <= rSq) {
      removed.push(copy);
    } else {
      survived.push(copy);
    }
  }

  return {
    markers: survived,
    removed,
  };
}

/**
 * 嘗試在玩家腳下放置紀錄點（純函式，對應 GDD 第 2.1、3、6 #05、8、10.6 節）：
 * - 不滿足地面／冷卻／Hazard 條件時回傳 null，不改狀態、不進冷卻。
 * - 滿足條件時：
 *   1. 按下當幀立即於玩家腳下生成紀錄點（初始 usesLeft 讀 config.marker.usesLeft）；
 *   2. 依 FIFO 上限（config.marker.maxCount）移除最舊點（不論剩餘次數）；
 *   3. 戰鬥中進入放置冷卻（config.marker.cooldownFrames）；脫戰不進冷卻（0）；
 *   4. 若總放置幀數（startup + recovery）> 0，轉入 PlaceMarker 狀態（stateFrame = 0）進入後搖。
 */
export function tryPlaceMarker(
  player: PlayerState,
  markers: readonly MarkerPoint[],
  nextMarkerId: number,
  inCombat: boolean,
  hazards: readonly HazardZone[],
  frame: number,
  config: TunablesConfig,
): PlaceMarkerResult | null {
  const safeNextId = assertSafeInteger(nextMarkerId, 'nextMarkerId');
  const safeFrame = assertSafeInteger(frame, 'frame');
  if (safeNextId <= 0) {
    throw new Error(`nextMarkerId 必須為正整數，實際值：${safeNextId}`);
  }

  if (!canPlaceMarker(player, inCombat, hazards)) {
    return null;
  }

  const initialUsesLeft = assertSafeInteger(
    config.marker.usesLeft,
    'config.marker.usesLeft',
  );
  if (initialUsesLeft <= 0) {
    throw new Error(`config.marker.usesLeft 必須為正整數，實際值：${initialUsesLeft}`);
  }
  const maxCount = assertSafeInteger(config.marker.maxCount, 'config.marker.maxCount');
  const cooldownFrames = assertSafeInteger(
    config.marker.cooldownFrames,
    'config.marker.cooldownFrames',
  );
  if (cooldownFrames < 0) {
    throw new Error(`config.marker.cooldownFrames 不可為負數，實際值：${cooldownFrames}`);
  }
  const { totalFrames } = getPlaceMarkerDurations(config);

  const foot = getPlayerMarkerFootPosition(player);
  const placedResult = placeMarkerInFixedSlot(
    markers,
    safeNextId,
    foot.x,
    foot.y,
    initialUsesLeft,
    safeFrame,
    maxCount,
  );
  const placedMarker = placedResult.placedMarker;

  // 放置冷卻只在戰鬥中計算；脫戰不進冷卻且立即歸零（GDD 第 3、8 節）
  const nextCooldown = inCombat ? cooldownFrames : 0;

  const updatedBase: PlayerState = {
    ...player,
    hitAttackInstanceIds: [...player.hitAttackInstanceIds],
    melee: {
      ...player.melee,
      hitTargetIds: [...player.melee.hitTargetIds],
    },
    dash: {
      ...player.dash,
    },
    activeHitboxes: [],
    placeMarkerCooldownFrames: nextCooldown,
    swap: {
      ...player.swap,
    },
  };

  let nextPlayer = updatedBase;
  let event: SimEvent | null = null;

  if (totalFrames > 0) {
    const transition = transitionPlayerState(
      updatedBase,
      'PlaceMarker',
      safeFrame,
      'place_marker',
      { allowSameState: true },
    );
    nextPlayer = transition.player;
    event = transition.event;
  }

  return {
    player: nextPlayer,
    markers: placedResult.markers,
    nextMarkerId: assertSafeInteger(safeNextId + 1, 'nextMarkerId'),
    placedMarker,
    removedMarkers: placedResult.removed,
    event,
  };
}

/**
 * 判斷目前是否處於放置後搖可取消區間（GDD 第 2.1、2.2、10.6 節）：
 * - 僅於 PlaceMarker 狀態且已過啟動幀（stateFrame >= placeStartupFrames）時可被換位或衝刺取消。
 */
export function canCancelPlaceMarkerRecovery(
  player: PlayerState,
  config: TunablesConfig,
): boolean {
  if (player.state !== 'PlaceMarker') {
    return false;
  }
  const { startupFrames, totalFrames } = getPlaceMarkerDurations(config);
  return player.stateFrame >= startupFrames && player.stateFrame < totalFrames;
}

/**
 * 階段 6「計時器」幀末更新放置紀錄點冷卻（GDD 第 3、8 節）：
 * - 戰鬥中（inCombat === true）：冷卻大於 0 時每幀減 1。
 * - 脫戰（inCombat === false）：立即重置為 0（立即就緒且不保留殘留冷卻）。
 * 純函式，不修改傳入物件。
 */
export function tickPlaceMarkerCooldown(
  player: PlayerState,
  inCombat: boolean,
): PlayerState {
  const nextCooldown = !inCombat
    ? 0
    : player.placeMarkerCooldownFrames > 0
      ? player.placeMarkerCooldownFrames - 1
      : 0;

  return {
    ...player,
    hitAttackInstanceIds: [...player.hitAttackInstanceIds],
    melee: {
      ...player.melee,
      hitTargetIds: [...player.melee.hitTargetIds],
    },
    dash: {
      ...player.dash,
    },
    activeHitboxes: [...player.activeHitboxes],
    placeMarkerCooldownFrames: nextCooldown,
    swap: {
      ...player.swap,
    },
  };
}

/** 換位第 3 幀紀錄點移動與次數消耗結果（純函式）。 */
export interface MarkerSwapExchangeResult {
  readonly markers: readonly MarkerPoint[];
  /** 是否在場上找到對應 ID 並完成交換更新。 */
  readonly exchanged: boolean;
  /** 交換後是否因 usesLeft 歸零而銷毀該紀錄點。 */
  readonly destroyed: boolean;
  /** 交換後保留於新位置的紀錄點（已銷毀或未找到時為 null）。 */
  readonly updatedMarker: MarkerPoint | null;
}

/**
 * 換位第 3 幀成功交換時更新目標紀錄點（純函式，對應 GDD 第 8、10.5 節）：
 * - 將目標紀錄點移至玩家原位（originFootX, originFootY），且 usesLeft -= 1；
 * - 若 usesLeft 歸零則立即銷毀（從清單中移除）；
 * - 若仍 > 0 則保留原 id、placedFrame 與 FIFO 順序。
 * - Hazard 僅禁止「放置」紀錄點，換位把紀錄點移至 Hazard 上為允許行為。
 */
export function applyMarkerSwapExchange(
  markers: readonly MarkerPoint[],
  targetMarkerId: number,
  originFootX: number,
  originFootY: number,
): MarkerSwapExchangeResult {
  const safeId = assertSafeInteger(targetMarkerId, 'targetMarkerId');
  const safeX = assertSafeInteger(originFootX, 'originFootX');
  const safeY = assertSafeInteger(originFootY, 'originFootY');

  const nextMarkers: MarkerPoint[] = [];
  let exchanged = false;
  let destroyed = false;
  let updatedMarker: MarkerPoint | null = null;

  for (let i = 0; i < markers.length; i++) {
    const m = markers[i];
    if (m.id !== safeId) {
      nextMarkers.push({
        id: m.id,
        slot: m.slot,
        x: m.x,
        y: m.y,
        usesLeft: m.usesLeft,
        placedFrame: m.placedFrame,
      });
      continue;
    }

    exchanged = true;
    const nextUsesLeft = assertSafeInteger(m.usesLeft - 1, 'marker.usesLeft');
    if (nextUsesLeft <= 0) {
      destroyed = true;
    } else {
      updatedMarker = createMarkerPoint(
        m.id,
        safeX,
        safeY,
        nextUsesLeft,
        m.placedFrame,
        m.slot,
      );
      nextMarkers.push(updatedMarker);
    }
  }

  return {
    markers: nextMarkers,
    exchanged,
    destroyed,
    updatedMarker,
  };
}

/** 依 ID 查詢紀錄點（找不到時回傳 null，純讀取不修改陣列）。 */
export function findMarkerById(
  markers: readonly MarkerPoint[],
  markerId: number,
): MarkerPoint | null {
  const safeId = assertSafeInteger(markerId, 'markerId');
  for (let i = 0; i < markers.length; i++) {
    if (markers[i].id === safeId) {
      return markers[i];
    }
  }
  return null;
}

/** 輔助計算：由紀錄點腳下中心位置推回玩家碰撞盒左上角座標（供換位與渲染對齊）。 */
export function getPlayerTopLeftFromMarker(
  marker: MarkerPoint,
  playerWidth: number,
  playerHeight: number,
): MarkerPosition {
  const safeW = assertSafeInteger(playerWidth, 'player.width');
  const safeH = assertSafeInteger(playerHeight, 'player.height');
  return {
    x: assertSafeInteger(marker.x - divFloor(safeW, 2), 'markerTopLeft.x'),
    y: assertSafeInteger(marker.y - safeH, 'markerTopLeft.y'),
  };
}
