// src/render/scene.ts｜渲染場景組裝：整合 Canvas、WorldData 與 SimState 的完整繪製流程。
// 補齊 T-08／T-09／T-10 視覺顯示：平 A 作用中判定框、無敵衝刺與一般衝刺顏色區分、無敵衝刺就緒狀態顏色指示、
// 場上全部換位紀錄點位置與剩餘次數（usesLeft），以及 4F 換位第 1–2 幀原位／第 3–4 幀目標點與連線色塊提示
// （GDD 第 2.2、3、6 #07、8、9.2 節）。
// 渲染層只讀取狀態，絕不回寫任何欄位。

import { isIDashReady } from '../sim/dash';
import { divFloor, maxInt } from '../sim/fixed';
import type { SimState } from '../sim/state';
import type { Aabb, WorldData } from '../sim/world';
import {
  computeViewportScale,
  fixedToPx,
  getCanvasContext,
  WHITEBOX_COLORS,
} from './canvas';

/** 視口縮放百分比基準常數（與 canvas.ts 一致）。 */
const VIEWPORT_PERCENT_BASE = 100;

/** 邊框線寬結構常數（像素整數）。 */
const OUTLINE_LINE_WIDTH = 2;

/** 無敵衝刺就緒外框偏移量（像素整數）。 */
const READY_RING_OFFSET_PX = 2;

/** 紀錄點渲染尺寸與標註偏移（畫布空間結構常數，像素整數）。 */
const MARKER_BOX_WIDTH_PX = 16;
const MARKER_BOX_HEIGHT_PX = 24;
const MARKER_ANCHOR_SIZE_PX = 4;
const MARKER_LABEL_OFFSET_Y_PX = 4;
const MARKER_MIN_BOX_SIZE_PX = 4;
const MARKER_LABEL_FONT = 'bold 12px monospace';

/** T-09 紀錄點視覺色票（白盒純色塊＋文字標示，GDD 第 8 節）。 */
export const MARKER_VISUAL_COLORS = {
  /** 紀錄點主體色塊：亮紫色（與地形灰、玩家灰、衝刺青／橘、平 A 紅明確區分） */
  fill: '#ab47bc',
  /** 紀錄點外框色 */
  outline: '#4a148c',
  /** 紀錄點腳底精確錨點標記色 */
  anchorFill: '#4a148c',
  /** 紀錄點剩餘次數（usesLeft）文字色 */
  labelColor: '#4a148c',
} as const;

/** T-10 4F 換位傳送視覺色票（明確區分第 1–2 幀原位與第 3–4 幀目標點，GDD 第 2.2、9.4 節）。 */
export const SWAP_VISUAL_COLORS = {
  /** 第 1–2 幀（受擊框位於原位）：洋紅紫主體色塊與深紫外框 */
  originPhaseFill: '#e040fb',
  originPhaseOutline: '#6a1b9a',
  /** 第 3–4 幀（受擊框位於目標點）：電光紫藍主體色塊與深藍紫外框 */
  targetPhaseFill: '#7c4dff',
  targetPhaseOutline: '#311b92',
  /** 原位與目標點之間的換位連線色 */
  linkStroke: '#8e24aa',
  /** 另一端位置（第 1–2 幀的目標點預覽／第 3–4 幀的原位殘影）幽靈框 */
  ghostFill: 'rgba(171, 71, 188, 0.25)',
  ghostOutline: '#8e24aa',
} as const;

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

  if (playerState === 'Swap') {
    if (state.player.swap.movedToTarget) {
      return {
        fillStyle: SWAP_VISUAL_COLORS.targetPhaseFill,
        strokeStyle: SWAP_VISUAL_COLORS.targetPhaseOutline,
        showIDashReadyRing: false,
      };
    }
    return {
      fillStyle: SWAP_VISUAL_COLORS.originPhaseFill,
      strokeStyle: SWAP_VISUAL_COLORS.originPhaseOutline,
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

/** 單一紀錄點於畫布上的唯讀渲染描述（由 SimState.markers 純函式推導）。 */
export interface MarkerRenderDescriptor {
  readonly id: number;
  readonly usesLeft: number;
  readonly label: string;
  readonly anchorX: number;
  readonly anchorY: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly labelX: number;
  readonly labelY: number;
}

/**
 * 計算房間（定點座標）對應至畫布（像素）的整數百分比縮放比例。
 * 先將 room.width／room.height 以 fixedToPx 換算為像素，再呼叫 computeViewportScale，
 * 確保與畫布像素尺寸使用一致單位。
 */
function computeRoomPixelScale(
  roomWidthFixed: number,
  roomHeightFixed: number,
  canvasWidth: number,
  canvasHeight: number,
): { readonly scaleX: number; readonly scaleY: number } {
  const roomWidthPx = maxInt(1, fixedToPx(roomWidthFixed));
  const roomHeightPx = maxInt(1, fixedToPx(roomHeightFixed));
  return computeViewportScale(roomWidthPx, roomHeightPx, canvasWidth, canvasHeight);
}

/** 單一地形實心矩形於畫布上的唯讀渲染描述。 */
export interface TerrainRenderDescriptor {
  readonly id: string;
  readonly kind: WorldData['solids'][number]['kind'];
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * 依 WorldData 推導全部地形（地板、平台、牆）的畫布像素矩形（純函式，唯讀不回寫）。
 * 與玩家、紀錄點、判定框使用相同的 computeRoomPixelScale ＋ scaleAabbToCanvasRect 基準，確保完全對齊。
 */
export function buildTerrainRenderDescriptors(
  world: WorldData,
  canvasWidth: number,
  canvasHeight: number,
): readonly TerrainRenderDescriptor[] {
  const room = world.bounds;
  const { scaleX, scaleY } = computeRoomPixelScale(
    room.width,
    room.height,
    canvasWidth,
    canvasHeight,
  );

  const descriptors: TerrainRenderDescriptor[] = [];
  for (let i = 0; i < world.solids.length; i++) {
    const solid = world.solids[i];
    const rect = scaleAabbToCanvasRect(solid.box, scaleX, scaleY);
    descriptors.push({ id: solid.id, kind: solid.kind, ...rect });
  }
  return descriptors;
}

/**
 * 清除背景並繪製全部白盒地形（白底、灰色地形色塊＋黑框；唯讀讀取 world，絕不回寫）。
 * 取代 canvas.ts 的 renderScene：後者以定點房間尺寸計算縮放導致比例歸零（地形寬高變 0）。
 */
function drawBackgroundAndTerrain(
  ctx: CanvasRenderingContext2D,
  world: WorldData,
  canvasWidth: number,
  canvasHeight: number,
): void {
  ctx.fillStyle = WHITEBOX_COLORS.background;
  ctx.fillRect(0, 0, canvasWidth, canvasHeight);

  const terrain = buildTerrainRenderDescriptors(world, canvasWidth, canvasHeight);
  ctx.lineWidth = OUTLINE_LINE_WIDTH;
  for (let i = 0; i < terrain.length; i++) {
    const t = terrain[i];
    ctx.fillStyle = WHITEBOX_COLORS.terrainFill;
    ctx.strokeStyle = WHITEBOX_COLORS.terrainOutline;
    ctx.fillRect(t.x, t.y, t.width, t.height);
    ctx.strokeRect(t.x, t.y, t.width, t.height);
  }
}

/**
 * 依當前 SimState 與 WorldData 推導全部場上紀錄點的畫布渲染座標與剩餘次數文字（純函式，唯讀不回寫）。
 */
export function buildMarkerRenderDescriptors(
  state: SimState,
  world: WorldData,
  canvasWidth: number,
  canvasHeight: number,
): readonly MarkerRenderDescriptor[] {
  if (state.markers.length === 0) {
    return [];
  }

  const room = world.bounds;
  const { scaleX, scaleY } = computeRoomPixelScale(
    room.width,
    room.height,
    canvasWidth,
    canvasHeight,
  );

  const boxWidth = maxInt(
    MARKER_MIN_BOX_SIZE_PX,
    divFloor(MARKER_BOX_WIDTH_PX * scaleX, VIEWPORT_PERCENT_BASE),
  );
  const boxHeight = maxInt(
    MARKER_MIN_BOX_SIZE_PX,
    divFloor(MARKER_BOX_HEIGHT_PX * scaleY, VIEWPORT_PERCENT_BASE),
  );
  const halfWidth = divFloor(boxWidth, 2);

  const descriptors: MarkerRenderDescriptor[] = [];
  for (let i = 0; i < state.markers.length; i++) {
    const marker = state.markers[i];
    const anchorX = divFloor(fixedToPx(marker.x) * scaleX, VIEWPORT_PERCENT_BASE);
    const anchorY = divFloor(fixedToPx(marker.y) * scaleY, VIEWPORT_PERCENT_BASE);
    const x = anchorX - halfWidth;
    const y = anchorY - boxHeight;

    descriptors.push({
      id: marker.id,
      usesLeft: marker.usesLeft,
      label: String(marker.usesLeft),
      anchorX,
      anchorY,
      x,
      y,
      width: boxWidth,
      height: boxHeight,
      labelX: anchorX,
      labelY: y - MARKER_LABEL_OFFSET_Y_PX,
    });
  }

  return descriptors;
}

/**
 * 繪製場上全部紀錄點與各自的剩餘次數（唯讀讀取 state.markers，絕不回寫）。
 */
function drawMarkers(
  ctx: CanvasRenderingContext2D,
  state: SimState,
  world: WorldData,
  canvasWidth: number,
  canvasHeight: number,
): void {
  const descriptors = buildMarkerRenderDescriptors(state, world, canvasWidth, canvasHeight);
  if (descriptors.length === 0) {
    return;
  }

  const anchorHalf = divFloor(MARKER_ANCHOR_SIZE_PX, 2);
  ctx.lineWidth = OUTLINE_LINE_WIDTH;
  ctx.font = MARKER_LABEL_FONT;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';

  for (let i = 0; i < descriptors.length; i++) {
    const d = descriptors[i];

    // 紀錄點主體色塊
    ctx.fillStyle = MARKER_VISUAL_COLORS.fill;
    ctx.strokeStyle = MARKER_VISUAL_COLORS.outline;
    ctx.fillRect(d.x, d.y, d.width, d.height);
    ctx.strokeRect(d.x, d.y, d.width, d.height);

    // 腳下精確錨點小方塊
    ctx.fillStyle = MARKER_VISUAL_COLORS.anchorFill;
    ctx.fillRect(
      d.anchorX - anchorHalf,
      d.anchorY - anchorHalf,
      MARKER_ANCHOR_SIZE_PX,
      MARKER_ANCHOR_SIZE_PX,
    );

    // 顯示該紀錄點剩餘次數（usesLeft）
    ctx.fillStyle = MARKER_VISUAL_COLORS.labelColor;
    ctx.fillText(d.label, d.labelX, d.labelY);
  }
}

/** 4F 換位傳送於畫布上的唯讀渲染描述（區分第 1–2 幀原位與第 3–4 幀目標點，並提供連線與幽靈框）。 */
export interface SwapRenderDescriptor {
  /** 'origin' 代表第 1–2 幀（受擊框在原位）；'target' 代表第 3–4 幀（受擊框在目標點）。 */
  readonly phase: 'origin' | 'target';
  readonly originRect: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly targetRect: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  /** 當前未載有本體的另一端幽靈框（第 1–2 幀為目標點預覽；第 3–4 幀為原位殘影）。 */
  readonly ghostRect: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly lineStartX: number;
  readonly lineStartY: number;
  readonly lineEndX: number;
  readonly lineEndY: number;
}

/**
 * 依當前 SimState 與 WorldData 推導 4F 換位傳送視覺描述（純函式，唯讀不回寫；非 Swap 狀態回傳 null）。
 */
export function buildSwapRenderDescriptor(
  state: SimState,
  world: WorldData,
  canvasWidth: number,
  canvasHeight: number,
): SwapRenderDescriptor | null {
  if (state.player.state !== 'Swap') {
    return null;
  }

  const room = world.bounds;
  const { scaleX, scaleY } = computeRoomPixelScale(
    room.width,
    room.height,
    canvasWidth,
    canvasHeight,
  );

  const originRect = scaleAabbToCanvasRect(
    {
      x: state.player.swap.originX,
      y: state.player.swap.originY,
      width: state.player.width,
      height: state.player.height,
    },
    scaleX,
    scaleY,
  );

  // 第 3–4 幀使用推擠後實際落點座標（player.x, player.y），第 1–2 幀使用預定目標點座標
  const targetBox: Aabb = state.player.swap.movedToTarget
    ? {
        x: state.player.x,
        y: state.player.y,
        width: state.player.width,
        height: state.player.height,
      }
    : {
        x: state.player.swap.targetX,
        y: state.player.swap.targetY,
        width: state.player.width,
        height: state.player.height,
      };
  const targetRect = scaleAabbToCanvasRect(targetBox, scaleX, scaleY);

  const phase: 'origin' | 'target' = state.player.swap.movedToTarget ? 'target' : 'origin';
  const ghostRect = phase === 'origin' ? targetRect : originRect;

  return {
    phase,
    originRect,
    targetRect,
    ghostRect,
    lineStartX: originRect.x + divFloor(originRect.width, 2),
    lineStartY: originRect.y + divFloor(originRect.height, 2),
    lineEndX: targetRect.x + divFloor(targetRect.width, 2),
    lineEndY: targetRect.y + divFloor(targetRect.height, 2),
  };
}

/** 繪製 4F 換位連線與另一端幽靈位置提示（純讀取 state.player.swap，絕不回寫）。 */
function drawSwapOverlay(
  ctx: CanvasRenderingContext2D,
  state: SimState,
  world: WorldData,
  canvasWidth: number,
  canvasHeight: number,
): void {
  const desc = buildSwapRenderDescriptor(state, world, canvasWidth, canvasHeight);
  if (desc === null) {
    return;
  }

  // 繪製原位 ↔ 目標點連線
  if (
    typeof ctx.beginPath === 'function' &&
    typeof ctx.moveTo === 'function' &&
    typeof ctx.lineTo === 'function' &&
    typeof ctx.stroke === 'function'
  ) {
    ctx.lineWidth = OUTLINE_LINE_WIDTH;
    ctx.strokeStyle = SWAP_VISUAL_COLORS.linkStroke;
    ctx.beginPath();
    ctx.moveTo(desc.lineStartX, desc.lineStartY);
    ctx.lineTo(desc.lineEndX, desc.lineEndY);
    ctx.stroke();
  }

  // 繪製另一端幽靈色塊提示（第 1–2 幀預覽目標點；第 3–4 幀殘留原位框）
  ctx.lineWidth = OUTLINE_LINE_WIDTH;
  ctx.fillStyle = SWAP_VISUAL_COLORS.ghostFill;
  ctx.strokeStyle = SWAP_VISUAL_COLORS.ghostOutline;
  ctx.fillRect(desc.ghostRect.x, desc.ghostRect.y, desc.ghostRect.width, desc.ghostRect.height);
  ctx.strokeRect(
    desc.ghostRect.x,
    desc.ghostRect.y,
    desc.ghostRect.width,
    desc.ghostRect.height,
  );
}

/**
 * 繪製 T-08／T-09／T-10 戰鬥、紀錄點與換位視覺疊層（純讀取 state 與 world，絕不回寫）：
 * 1. 繪製場上所有紀錄點位置與各自的剩餘次數（state.markers）；
 * 2. 若為 4F 換位狀態，繪製原位 ↔ 目標點連線與另一端幽靈提示框；
 * 3. 依無敵衝刺／一般衝刺／換位階段／就緒狀態重繪玩家色塊與就緒外框；
 * 4. 繪製全部作用中的平 A 判定框（state.player.activeHitboxes）。
 */
function drawCombatVisuals(
  ctx: CanvasRenderingContext2D,
  state: SimState,
  world: WorldData,
  canvasWidth: number,
  canvasHeight: number,
): void {
  // 1. 場上紀錄點與剩餘次數顯示
  drawMarkers(ctx, state, world, canvasWidth, canvasHeight);

  // 2. 4F 換位傳送連線與另一端幽靈位置提示（唯讀讀取 state.player.swap）
  drawSwapOverlay(ctx, state, world, canvasWidth, canvasHeight);

  const room = world.bounds;
  const { scaleX, scaleY } = computeRoomPixelScale(
    room.width,
    room.height,
    canvasWidth,
    canvasHeight,
  );

  // 2. 玩家狀態與衝刺／就緒顏色區分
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
      drawBackgroundAndTerrain(ctx, world, canvasWidth, canvasHeight);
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
  drawBackgroundAndTerrain(ctx, world, width, height);
  drawCombatVisuals(ctx, state, world, width, height);
}
