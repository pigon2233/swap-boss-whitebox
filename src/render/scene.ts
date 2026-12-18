// src/render/scene.ts｜渲染場景組裝：整合 Canvas、WorldData 與 SimState 的完整繪製流程。
// 渲染層只讀取狀態，不回寫；場景組裝不修改模擬狀態。

import type { SimState } from '../sim/state';
import type { WorldData } from '../sim/world';
import { getCanvasContext, renderScene, type RenderInput } from './canvas';

/** 場景渲染器封裝 Canvas 上下文與最近一次渲染輸入（供除錯與測試使用）。 */
export interface SceneRenderer {
  readonly canvas: HTMLCanvasElement;
  readonly ctx: CanvasRenderingContext2D;
  readonly width: number;
  readonly height: number;

  /**
   * 以当前模擬狀態與世界幾何繪製一幀（純讀取，不回寫）。
   */
  draw(state: SimState, world: WorldData): void;
}

/**
 * 建立場景渲染器（僅於渲染層呼叫）。
 * canvas 必須已掛載至 DOM 且具有非零尺寸。
 */
export function createSceneRenderer(
  canvas: HTMLCanvasElement,
  width?: number,
  height?: number,
): SceneRenderer {
  const ctx = getCanvasContext(canvas);
  const canvasWidth = width ?? canvas.width;
  const canvasHeight = height ?? canvas.height;

  // 設定畫布尺寸（像素整數）
  canvas.width = canvasWidth;
  canvas.height = canvasHeight;

  return {
    canvas,
    ctx,
    width: canvasWidth,
    height: canvasHeight,

    draw(state: SimState, world: WorldData): void {
      const input: RenderInput = { state, world };
      renderScene(ctx, input, canvasWidth, canvasHeight);
    },
  };
}

/**
 * 捷徑：直接以 Canvas 上下文繪製一幀（不維護渲染器狀態）。
 */
export function drawSceneFrame(
  ctx: CanvasRenderingContext2D,
  state: SimState,
  world: WorldData,
  width: number,
  height: number,
): void {
  renderScene(ctx, { state, world }, width, height);
}