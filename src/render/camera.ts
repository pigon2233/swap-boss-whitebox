// src/render/camera.ts｜純渲染層跟隨鏡頭：依 config.feedback.cameraZoomPercent 放大視口、
// 平滑跟隨玩家中心、套用定向拉扯微震偏移，並嚴格夾限在 room.bounds 內（絕不露出房間外空白）。
// 本模組僅於渲染層使用，唯讀讀取 SimState 與 WorldData，絕不回寫任何模擬狀態，亦不使用 Math.random。

import type { SimState } from '../sim/state';
import type { Aabb, WorldData } from '../sim/world';

/** 定點轉像素常數（1px = 256 單位，與模擬層一致）。 */
const FIXED_SCALE = 256;

/** 縮放百分比基準常數（100 = 1.00× 全房間 fit）。 */
const ZOOM_PERCENT_BASE = 100;

/** 鏡頭平滑跟隨每 60Hz 模擬幀之確定性內插權重（純視覺參數，不含隨機）。 */
const CAMERA_FOLLOW_LERP_PER_FRAME = 0.22;

/** 單次視覺補幀上限（避免切分頁回來產生過大跳動）。 */
const MAX_CAMERA_STEP_FRAMES = 5;

/** 視口矩形與縮放參數（世界單位為像素 px，畫布單位為像素 px）。 */
export interface CameraViewport {
  /** 鏡頭套用的縮放百分比（例如 175 = 1.75×）。 */
  readonly zoomPercent: number;
  /** 世界像素換算至畫布像素的水平比例（baseFitScaleX × zoom）。 */
  readonly scaleX: number;
  /** 世界像素換算至畫布像素的垂直比例（baseFitScaleY × zoom）。 */
  readonly scaleY: number;
  /** 鏡頭視口左上角於世界像素座標系之 x（已嚴格夾限於 room.bounds 內）。 */
  readonly viewLeft: number;
  /** 鏡頭視口左上角於世界像素座標系之 y（已嚴格夾限於 room.bounds 內）。 */
  readonly viewTop: number;
  /** 鏡頭視口覆蓋的世界像素寬度。 */
  readonly viewWidth: number;
  /** 鏡頭視口覆蓋的世界像素高度。 */
  readonly viewHeight: number;
  /** 鏡頭中心於世界像素座標系之 x（含夾限後最終值）。 */
  readonly centerX: number;
  /** 鏡頭中心於世界像素座標系之 y（含夾限後最終值）。 */
  readonly centerY: number;
  /** 本幀定向拉扯微震套用前之偏移量（畫布像素，僅供檢視／測試）。 */
  readonly kickOffsetX: number;
  /** 本幀定向拉扯微震套用前之偏移量（畫布像素，僅供檢視／測試）。 */
  readonly kickOffsetY: number;
}

/** 投影至畫布像素空間的矩形。 */
export interface ScreenRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** 渲染器閉包內部保存的鏡頭平滑跟隨狀態（不污染模擬狀態）。 */
export interface FollowCameraState {
  initialized: boolean;
  centerX: number;
  centerY: number;
  lastFrame: number;
}

/** 建立乾淨的鏡頭跟隨內部狀態（僅供渲染器閉包持有）。 */
export function createFollowCameraState(): FollowCameraState {
  return {
    initialized: false,
    centerX: 0,
    centerY: 0,
    lastFrame: -1,
  };
}

/** 將數值夾限於 [min, max] 區間。 */
function clampNumber(value: number, min: number, max: number): number {
  if (min >= max) {
    return (min + max) / 2;
  }
  if (value < min) {
    return min;
  }
  if (value > max) {
    return max;
  }
  return value;
}

/** 計算玩家碰撞盒中心於世界像素座標系中的位置（唯讀讀取 SimState）。 */
export function getPlayerCenterWorldPx(state: SimState): { readonly x: number; readonly y: number } {
  return {
    x: (state.player.x + state.player.width / 2) / FIXED_SCALE,
    y: (state.player.y + state.player.height / 2) / FIXED_SCALE,
  };
}

/** 計算房間邊界於世界像素座標系中的範圍（唯讀讀取 WorldData）。 */
export function getRoomBoundsWorldPx(world: WorldData): {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly right: number;
  readonly bottom: number;
} {
  const left = world.bounds.x / FIXED_SCALE;
  const top = world.bounds.y / FIXED_SCALE;
  const width = Math.max(1, world.bounds.width / FIXED_SCALE);
  const height = Math.max(1, world.bounds.height / FIXED_SCALE);
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
  };
}

/**
 * 依據世界邊界、畫布尺寸、目標中心點與縮放百分比，計算嚴格夾限於 room.bounds 內的鏡頭視口。
 * - 當 zoomPercent >= 100（例如 175 = 1.75×）：
 *   視口寬高縮小為 roomSize / zoom，鏡頭中心夾限於 [roomLeft + viewW/2, roomRight - viewW/2]，
 *   數學上保證 viewLeft >= roomLeft 且 viewLeft + viewWidth <= roomRight（絕不露出房間外空白）。
 * - 當 zoomPercent === 100：完整顯示整個房間（1:1 全房間 fit），與既有描述函式完全一致。
 */
export function computeClampedCameraViewport(
  world: WorldData,
  canvasWidth: number,
  canvasHeight: number,
  desiredCenterX: number,
  desiredCenterY: number,
  zoomPercent: number,
  kickOffsetX = 0,
  kickOffsetY = 0,
): CameraViewport {
  const safeZoomPercent = zoomPercent > 0 ? zoomPercent : ZOOM_PERCENT_BASE;
  const effectiveZoom = Math.max(1, safeZoomPercent / ZOOM_PERCENT_BASE);
  const room = getRoomBoundsWorldPx(world);

  const baseFitScaleX = canvasWidth / room.width;
  const baseFitScaleY = canvasHeight / room.height;
  const scaleX = baseFitScaleX * effectiveZoom;
  const scaleY = baseFitScaleY * effectiveZoom;

  const viewWidth = canvasWidth / scaleX;
  const viewHeight = canvasHeight / scaleY;
  const halfViewW = viewWidth / 2;
  const halfViewH = viewHeight / 2;

  // 將畫布空間定向微震換算為世界空間偏移，再進行嚴格邊界夾限，確保震動時同樣不露出房外空白
  const kickWorldX = scaleX > 0 ? kickOffsetX / scaleX : 0;
  const kickWorldY = scaleY > 0 ? kickOffsetY / scaleY : 0;

  const minCenterX = room.left + halfViewW;
  const maxCenterX = room.right - halfViewW;
  const minCenterY = room.top + halfViewH;
  const maxCenterY = room.bottom - halfViewH;

  const centerX = clampNumber(desiredCenterX + kickWorldX, minCenterX, maxCenterX);
  const centerY = clampNumber(desiredCenterY + kickWorldY, minCenterY, maxCenterY);

  // 二次夾限左上角以消除浮點邊界尾差
  const maxViewLeft = Math.max(room.left, room.right - viewWidth);
  const maxViewTop = Math.max(room.top, room.bottom - viewHeight);
  const viewLeft = clampNumber(centerX - halfViewW, room.left, maxViewLeft);
  const viewTop = clampNumber(centerY - halfViewH, room.top, maxViewTop);

  return {
    zoomPercent: safeZoomPercent,
    scaleX,
    scaleY,
    viewLeft,
    viewTop,
    viewWidth,
    viewHeight,
    centerX: viewLeft + halfViewW,
    centerY: viewTop + halfViewH,
    kickOffsetX,
    kickOffsetY,
  };
}

/**
 * 以玩家當下中心直接建立無延遲鏡頭視口（供無狀態 drawSceneFrame 或測試使用）。
 */
export function computeImmediateCameraViewport(
  state: SimState,
  world: WorldData,
  canvasWidth: number,
  canvasHeight: number,
  zoomPercent: number,
  kickOffsetX = 0,
  kickOffsetY = 0,
): CameraViewport {
  const target = getPlayerCenterWorldPx(state);
  return computeClampedCameraViewport(
    world,
    canvasWidth,
    canvasHeight,
    target.x,
    target.y,
    zoomPercent,
    kickOffsetX,
    kickOffsetY,
  );
}

/**
 * 推進渲染器閉包內的跟隨鏡頭狀態並回傳本幀視口（純視覺狀態，絕不回寫 SimState）。
 * - 首幀或白盒重置（state.frame < lastFrame 或 state.frame === 0 且未同幀）直接對齊玩家中心；
 * - 後續幀以確定性指數平滑內插追隨玩家中心，並嚴格夾限於 room.bounds 內。
 */
export function updateFollowCamera(
  cameraState: FollowCameraState,
  state: SimState,
  world: WorldData,
  canvasWidth: number,
  canvasHeight: number,
  zoomPercent: number,
  kickOffsetX = 0,
  kickOffsetY = 0,
): CameraViewport {
  const target = getPlayerCenterWorldPx(state);
  const room = getRoomBoundsWorldPx(world);
  const safeZoomPercent = zoomPercent > 0 ? zoomPercent : ZOOM_PERCENT_BASE;
  const effectiveZoom = Math.max(1, safeZoomPercent / ZOOM_PERCENT_BASE);
  const viewWidth = room.width / effectiveZoom;
  const viewHeight = room.height / effectiveZoom;
  const halfViewW = viewWidth / 2;
  const halfViewH = viewHeight / 2;

  const clampedTargetX = clampNumber(target.x, room.left + halfViewW, room.right - halfViewW);
  const clampedTargetY = clampNumber(target.y, room.top + halfViewH, room.bottom - halfViewH);

  const isReset = !cameraState.initialized || state.frame < cameraState.lastFrame;
  if (isReset) {
    cameraState.initialized = true;
    cameraState.centerX = clampedTargetX;
    cameraState.centerY = clampedTargetY;
    cameraState.lastFrame = state.frame;
  } else {
    const rawDelta = state.frame - cameraState.lastFrame;
    const steps = rawDelta > 0 ? Math.min(rawDelta, MAX_CAMERA_STEP_FRAMES) : 0;
    for (let i = 0; i < steps; i++) {
      cameraState.centerX += (clampedTargetX - cameraState.centerX) * CAMERA_FOLLOW_LERP_PER_FRAME;
      cameraState.centerY += (clampedTargetY - cameraState.centerY) * CAMERA_FOLLOW_LERP_PER_FRAME;
    }
    cameraState.centerX = clampNumber(
      cameraState.centerX,
      room.left + halfViewW,
      room.right - halfViewW,
    );
    cameraState.centerY = clampNumber(
      cameraState.centerY,
      room.top + halfViewH,
      room.bottom - halfViewH,
    );
    cameraState.lastFrame = state.frame;
  }

  return computeClampedCameraViewport(
    world,
    canvasWidth,
    canvasHeight,
    cameraState.centerX,
    cameraState.centerY,
    safeZoomPercent,
    kickOffsetX,
    kickOffsetY,
  );
}

/** 將世界像素點投影至畫布像素座標（回傳整數像素以維持銳利線條）。 */
export function worldPxToScreenPoint(
  worldX: number,
  worldY: number,
  viewport: CameraViewport,
): { readonly x: number; readonly y: number } {
  return {
    x: Math.round((worldX - viewport.viewLeft) * viewport.scaleX),
    y: Math.round((worldY - viewport.viewTop) * viewport.scaleY),
  };
}

/** 將定點整數座標點投影至畫布像素座標。 */
export function fixedPointToScreen(
  fixedX: number,
  fixedY: number,
  viewport: CameraViewport,
): { readonly x: number; readonly y: number } {
  return worldPxToScreenPoint(fixedX / FIXED_SCALE, fixedY / FIXED_SCALE, viewport);
}

/**
 * 將定點整數 AABB 投影至畫布像素矩形。
 * 採左右與上下邊界各自投影再相減，確保玩家腳底與地板頂面於任意縮放倍率下皆精確像素對齊。
 */
export function projectAabbToScreenRect(box: Aabb, viewport: CameraViewport): ScreenRect {
  const leftPx = box.x / FIXED_SCALE;
  const topPx = box.y / FIXED_SCALE;
  const rightPx = (box.x + box.width) / FIXED_SCALE;
  const bottomPx = (box.y + box.height) / FIXED_SCALE;

  const sx1 = Math.round((leftPx - viewport.viewLeft) * viewport.scaleX);
  const sy1 = Math.round((topPx - viewport.viewTop) * viewport.scaleY);
  const sx2 = Math.round((rightPx - viewport.viewLeft) * viewport.scaleX);
  const sy2 = Math.round((bottomPx - viewport.viewTop) * viewport.scaleY);

  return {
    x: sx1,
    y: sy1,
    width: Math.max(1, sx2 - sx1),
    height: Math.max(1, sy2 - sy1),
  };
}
