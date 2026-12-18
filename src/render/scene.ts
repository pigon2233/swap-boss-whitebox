// src/render/scene.ts｜渲染場景組裝：整合 Canvas、WorldData 與 SimState 的完整繪製流程。
// 補齊 T-08 視覺顯示：平 A 作用中判定框、無敵衝刺與一般衝刺顏色區分、無敵衝刺就緒狀態顏色指示（GDD 第 3、6 #07、9.2 節）。
// 渲染層只讀取狀態，絕不回寫任何欄位。

import { isIDashReady } from '../sim/dash';
import { divFloor } from '../sim/fixed';
import type { SimState } from '../sim/state';
import type { Aabb, WorldData } from '../sim/world';
import {
  computeViewportScale,
  fixedToPx,
  getCanvasContext,
  renderScene,
  WHITEBOX_COLORS,
  type RenderInput,
} from './canvas';

/** 視口縮放百分比基準常數（與 canvas.ts 一致）。 */
const VIEWPORT_PERCENT_BASE = 100;

/** 邊框線寬結構常數（像素整數）。 */
const OUTLINE_LINE_WIDTH = 2;

/** 無敵衝刺就緒外框偏移量（像素整數）。 */
const READY_RING_OFFSET_PX = 2;

/** T-08 視覺區分色票（白盒純色塊，GDD 第 3 節、brief.md 第 2 節）。 */
export const COMBAT_VISUAL_COLORS = {
  /** 無敵衝刺（IDash）期間：亮青色 */
  iDashFill: '#00bcd4',
  iDashOutline: '#006064',
  /** 一般衝刺（NormalDash）期間：橘黃色 */
  normalDashFill: '#ff9800',
  normalDashOutline: '#e65100',
  /** 無敵衝刺就緒指示（非衝刺中且 iDash 可用）：青藍就緒框與亮青灰底 */
  iDashReadyFill: '#80deea',
  iDashReadyOutline: '#00838f',
  iDashReadyRing: '#00acc1',
  /** 無敵衝刺冷卻中（戰鬥中下次為一般衝刺）：標準白盒灰色 */
  iDashCooldownFill: WHITEBOX_COLORS.playerFill,
  iDashCooldownOutline: WHITEBOX_COLORS.playerOutline,
  /** 平 A 判定框（active 階段）：半透明紅底＋深紅框 */
  meleeHitboxFill: 'rgba(229, 57, 53, 0.45)',
  meleeHitboxOutline: '#b71c1c',
} as const;

/** 依模擬狀態推導玩家本幀視覺樣式（純讀取，不回寫狀態）。 */
export interface PlayerVisualStyle {
  readonly fillStyle: string;
  readonly strokeStyle: string;
  readonly showIDashReadyRing: boolean;
}

/**
 * 依當前 SimState 決定玩家色塊顏色與無敵衝刺就緒指示（純函式，唯讀）：
 * - IDash（無敵衝刺）與 NormalDash（一般衝刺）明確使用不同顏色區分；
 * - 非衝刺且非 Dead 狀態下，依無敵衝刺是否就緒切換顏色與外框指示。
 */
export function resolvePlayerVisualStyle(state: SimState): PlayerVisualStyle {
  const playerState = state.player.state;

  if (playerState === 'IDash') {
    return {
      fillStyle: COMBAT_VISUAL_COLORS.iDashFill,
      strokeStyle: COMBAT_VISUAL_COLORS.iDashOutline,
      showIDashReadyRing: false,
    };
  }

  if (playerState === 'NormalDash') {
    return {
      fillStyle: COMBAT_VISUAL_COLORS.normalDashFill,
      strokeStyle: COMBAT_VISUAL_COLORS.normalDashOutline,
      showIDashReadyRing: false,
    };
  }

  if (playerState !== 'Dead' && isIDashReady(state.player, state.inCombat)) {
    return {
      fillStyle: COMBAT_VISUAL_COLORS.iDashReadyFill,
      strokeStyle: COMBAT_VISUAL_COLORS.iDashReadyOutline,
      showIDashReadyRing: true,
    };
  }

  return {
    fillStyle: COMBAT_VISUAL_COLORS.iDashCooldownFill,
    strokeStyle: COMBAT_VISUAL_COLORS.iDashCooldownOutline,
    showIDashReadyRing: false,
  };
}

/** 將定點整數 AABB 依視口整數百分比換算為畫布像素矩形（純整數運算）。 */
function scaleAabbToCanvasRect(
  box: Aabb,
  scaleX: number,
  scaleY: number,
): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } {
  const px = fixedToPx(box.x);
  const py = fixedToPx(box.y);
  const pw = fixedToPx(box.width);
  const ph = fixedToPx(box.height);

  return {
    x: divFloor(px * scaleX, VIEWPORT_PERCENT_BASE),
    y: divFloor(py * scaleY, VIEWPORT_PERCENT_BASE),
    width: divFloor(pw * scaleX, VIEWPORT_PERCENT_BASE),
    height: divFloor(ph * scaleY, VIEWPORT_PERCENT_BASE),
  };
}

/**
 * 繪製 T-08 戰鬥視覺疊層（純讀取 state 與 world，絕不回寫）：
 * 1. 依無敵衝刺／一般衝刺／就緒狀態重繪玩家色塊與就緒外框；
 * 2. 繪製全部作用中的平 A 判定框（state.player.activeHitboxes）。
 */
function drawCombatVisuals(
  ctx: CanvasRenderingContext2D,
  state: SimState,
  world: WorldData,
  canvasWidth: number,
  canvasHeight: number,
): void {
  const room = world.bounds;
  const { scaleX, scaleY } = computeViewportScale(
    room.width,
    room.height,
    canvasWidth,
    canvasHeight,
  );

  // 1. 玩家狀態與衝刺／就緒顏色區分
  const style = resolvePlayerVisualStyle(state);
  const playerRect = scaleAabbToCanvasRect(
    {
      x: state.player.x,
      y: state.player.y,
      width: state.player.width,
      height: state.player.height,
    },
    scaleX,
    scaleY,
  );

  ctx.lineWidth = OUTLINE_LINE_WIDTH;
  ctx.fillStyle = style.fillStyle;
  ctx.strokeStyle = style.strokeStyle;
  ctx.fillRect(playerRect.x, playerRect.y, playerRect.width, playerRect.height);
  ctx.strokeRect(playerRect.x, playerRect.y, playerRect.width, playerRect.height);

  if (style.showIDashReadyRing) {
    ctx.strokeStyle = COMBAT_VISUAL_COLORS.iDashReadyRing;
    ctx.strokeRect(
      playerRect.x - READY_RING_OFFSET_PX,
      playerRect.y - READY_RING_OFFSET_PX,
      playerRect.width + READY_RING_OFFSET_PX * 2,
      playerRect.height + READY_RING_OFFSET_PX * 2,
    );
  }

  // 2. 平 A 作用中判定框視覺顯示（唯讀讀取 state.player.activeHitboxes）
  const hitboxes = state.player.activeHitboxes;
  if (hitboxes.length > 0) {
    ctx.lineWidth = OUTLINE_LINE_WIDTH;
    ctx.fillStyle = COMBAT_VISUAL_COLORS.meleeHitboxFill;
    ctx.strokeStyle = COMBAT_VISUAL_COLORS.meleeHitboxOutline;

    for (let i = 0; i < hitboxes.length; i++) {
      const rect = scaleAabbToCanvasRect(hitboxes[i].box, scaleX, scaleY);
      ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
      ctx.strokeRect(rect.x, rect.y, rect.width, rect.height);
    }
  }
}

/** 場景渲染器封裝 Canvas 上下文與最近一次渲染輸入（供除錯與測試使用）。 */
export interface SceneRenderer {
  readonly canvas: HTMLCanvasElement;
  readonly ctx: CanvasRenderingContext2D;
  readonly width: number;
  readonly height: number;

  /**
   * 以目前模擬狀態與世界幾何繪製一幀（純讀取，不回寫）。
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
      drawCombatVisuals(ctx, state, world, canvasWidth, canvasHeight);
    },
  };
}

/**
 * 捷徑：直接以 Canvas 上下文繪製一幀（不維護渲染器狀態，純讀取不回寫）。
 */
export function drawSceneFrame(
  ctx: CanvasRenderingContext2D,
  state: SimState,
  world: WorldData,
  width: number,
  height: number,
): void {
  renderScene(ctx, { state, world }, width, height);
  drawCombatVisuals(ctx, state, world, width, height);
}
