// src/render/canvas.ts｜渲染層：Canvas 2D 上下文建立、視口縮放與地形／玩家色塊繪製。
// 渲染層只讀取 SimState 與 WorldData，絕對不回寫模擬層（GDD 第 9.1、9.2 節）。
// 座標由定點整數換算為像素：使用整數除法（divFloor），不使用浮點數。

import { divFloor } from '../sim/fixed';
import type { SimState } from '../sim/state';
import type { Aabb, SolidRect, WorldData } from '../sim/world';

/** 白盒房間色塊（白底黑線地形、灰色玩家，GDD 第 7.1 節）。 */
export const WHITEBOX_COLORS = {
  background: '#ffffff',
  terrainFill: '#cccccc',
  terrainOutline: '#000000',
  playerFill: '#808080',
  playerOutline: '#404040',
} as const;

/** 預設畫布尺寸（像素整數；可於調用時以參數覆寫）。 */
export const DEFAULT_CANVAS_WIDTH = 1200;
export const DEFAULT_CANVAS_HEIGHT = 600;

/** 渲染所需的唯讀輸入：模擬狀態與世界幾何。 */
export interface RenderInput {
  readonly state: SimState;
  readonly world: WorldData;
}

/**
 * 取得 Canvas 2D 渲染上下文（僅於渲染層呼叫；模擬層嚴禁 DOM）。
 * 失敗時拋出明確錯誤，供入口端顯示錯誤訊息。
 */
export function getCanvasContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = canvas.getContext('2d');
  if (ctx === null) {
    throw new Error('無法取得 Canvas 2D 渲染上下文');
  }
  return ctx;
}

/**
 * 定點座標換算為像素座標（整數 floor 除法，1px = 256 單位）。
 * 渲染層唯一允許的座標轉換函式，確保不引入浮點誤差。
 */
export function fixedToPx(fixed: number): number {
  return divFloor(fixed, 256);
}

/**
 * 依房間邊界計算「內容縮放比例」（整數百分比 × 100）。
 * 內容固定為房間邊界尺寸，縮放後填滿畫布；以整數運算避免浮點。
 */
export function computeViewportScale(
  roomWidth: number,
  roomHeight: number,
  canvasWidth: number,
  canvasHeight: number,
): { scaleX: number; scaleY: number } {
  // scaleX = canvasWidth / roomWidth × 100（整數百分比，向負無限大取整）
  const scaleX = divFloor(divFloor(canvasWidth * 100, roomWidth), 1);
  const scaleY = divFloor(divFloor(canvasHeight * 100, roomHeight), 1);
  return { scaleX, scaleY };
}

/**
 * 繪製白盒房間：純色塊地形（地面、平台、牆）＋玩家方塊。
 * 只讀取 state 與 world，不回寫任何欄位。
 */
export function renderScene(
  ctx: CanvasRenderingContext2D,
  input: RenderInput,
  canvasWidth: number,
  canvasHeight: number,
): void {
  // 清除背景（白色）
  ctx.fillStyle = WHITEBOX_COLORS.background;
  ctx.fillRect(0, 0, canvasWidth, canvasHeight);

  // 計算房間內容縮放（整數百分比）
  const room = input.world.bounds;
  const { scaleX, scaleY } = computeViewportScale(
    room.width,
    room.height,
    canvasWidth,
    canvasHeight,
  );

  // 地形：實心矩形色塊（灰底黑框）
  ctx.fillStyle = WHITEBOX_COLORS.terrainFill;
  ctx.strokeStyle = WHITEBOX_COLORS.terrainOutline;
  ctx.lineWidth = 2;

  for (let i = 0; i < input.world.solids.length; i++) {
    const solid = input.world.solids[i];
    const px = fixedToPx(solid.box.x);
    const py = fixedToPx(solid.box.y);
    const pw = fixedToPx(solid.box.width);
    const ph = fixedToPx(solid.box.height);

    // 套用縮放（整數乘法後 floor 除法，不使用浮點）
    const sx = divFloor(px * scaleX, 100);
    const sy = divFloor(py * scaleY, 100);
    const sw = divFloor(pw * scaleX, 100);
    const sh = divFloor(ph * scaleY, 100);

    ctx.fillRect(sx, sy, sw, sh);
    ctx.strokeRect(sx, sy, sw, sh);
  }

  // 玩家：灰色方塊（只讀取 state.player，不回寫）
  const playerBox: Aabb = {
    x: input.state.player.x,
    y: input.state.player.y,
    width: input.state.player.width,
    height: input.state.player.height,
  };

  const px = fixedToPx(playerBox.x);
  const py = fixedToPx(playerBox.y);
  const pw = fixedToPx(playerBox.width);
  const ph = fixedToPx(playerBox.height);

  const sx = divFloor(px * scaleX, 100);
  const sy = divFloor(py * scaleY, 100);
  const sw = divFloor(pw * scaleX, 100);
  const sh = divFloor(ph * scaleY, 100);

  ctx.fillStyle = WHITEBOX_COLORS.playerFill;
  ctx.strokeStyle = WHITEBOX_COLORS.playerOutline;
  ctx.fillRect(sx, sy, sw, sh);
  ctx.strokeRect(sx, sy, sw, sh);
}

/**
 * 繪製單一實心地形（供測試或除錯使用；一般由 renderScene 呼叫）。
 */
export function renderSolid(ctx: CanvasRenderingContext2D, solid: SolidRect): void {
  ctx.fillStyle = WHITEBOX_COLORS.terrainFill;
  ctx.strokeStyle = WHITEBOX_COLORS.terrainOutline;
  const px = fixedToPx(solid.box.x);
  const py = fixedToPx(solid.box.y);
  const pw = fixedToPx(solid.box.width);
  const ph = fixedToPx(solid.box.height);
  ctx.fillRect(px, py, pw, ph);
  ctx.strokeRect(px, py, pw, ph);
}