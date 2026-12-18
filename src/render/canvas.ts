// src/render/canvas.ts｜渲染層：Canvas 2D 上下文建立、定點換算像素與白盒共用常數。
// 渲染層只讀取 SimState 與 WorldData，絕對不回寫模擬層（GDD 第 9.1、9.2 節）。
// 座標由定點整數換算為像素：使用整數除法（divFloor），不使用浮點數。

import { divFloor } from '../sim/fixed';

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