// src/render/scene.ts｜渲染場景組裝：整合 1.75× 放大跟隨鏡頭、深色調白盒網格背景與高對比地形、
// 原創換位向視覺回饋（定向拉扯微震、換位空間折疊殘影／雙向光束／收縮對焦框、三段平 A 漸進斬擊弧），
// 以及無敵／一般衝刺區分、紀錄點剩餘次數顯示（GDD 第 2.2、3、6 #07、8、9.2 節）。
// 渲染層只讀取 SimState 與 WorldData，絕不回寫任何欄位，亦嚴禁使用 Math.random。

import defaultTunables from '../../config/tunables.json';
import type { TunablesConfig } from '../sim/config';
import { isIDashReady } from '../sim/dash';
import { divFloor, maxInt } from '../sim/fixed';
import type { MarkerSlot } from '../sim/marker';
import type { SimState } from '../sim/state';
import { selectSwapTargetMarkerBySlot } from '../sim/swap';
import type { WorldData } from '../sim/world';
import {
  computeClampedCameraViewport,
  computeImmediateCameraViewport,
  createFollowCameraState,
  fixedPointToScreen,
  getRoomBoundsWorldPx,
  projectAabbToScreenRect,
  updateFollowCamera,
  type CameraViewport,
  type ScreenRect,
} from './camera';
import { getCanvasContext } from './canvas';
import { createResetDetector } from './reset-detector';
import {
  computeCurrentKickOffset,
  createVisualFeedbackState,
  drawProgressiveMeleeSlashArc,
  drawSwapFocusFrame,
  drawSwapFoldPersistence,
  FEEDBACK_VISUAL_COLORS,
  updateVisualFeedback,
  type VisualFeedbackState,
} from './feedback';

/** 視口縮放百分比基準常數（100 = 全房間 1:1 fit）。 */
const VIEWPORT_PERCENT_BASE = 100;

/** 預設鏡頭縮放百分比（直接讀取 config/tunables.json 之 feedback.cameraZoomPercent，不寫死於程式中）。 */
export const DEFAULT_CAMERA_ZOOM_PERCENT: number = defaultTunables.feedback.cameraZoomPercent;

/** 世界座標背景格線間距（世界像素）：每 64px 細格線、每 256px 主參考線。 */
export const WORLD_GRID_SPACING_PX = {
  minor: 64,
  major: 256,
} as const;

/** 邊框與高光結構常數（像素整數）。 */
const OUTLINE_LINE_WIDTH = 2;
const GRID_MINOR_LINE_WIDTH = 1;
const GRID_MAJOR_LINE_WIDTH = 1.5;
const TOP_HIGHLIGHT_HEIGHT_PX = 3;
const READY_RING_OFFSET_PX = 3;

/** 紀錄點渲染尺寸與標註偏移（世界基準像素，隨鏡頭比例放大）。 */
const MARKER_BOX_WIDTH_PX = 16;
const MARKER_BOX_HEIGHT_PX = 24;
const MARKER_ANCHOR_SIZE_PX = 4;
const MARKER_LABEL_OFFSET_Y_PX = 4;
const MARKER_MIN_BOX_SIZE_PX = 4;
const MARKER_LABEL_FONT = 'bold 13px monospace';

/** T-11C 深色調白盒背景、格線與高對比地形色票。 */
export const SCENE_THEME_COLORS = {
  /** 深石板底色（T-11C 規格指定）。 */
  background: '#161a24',
  /** 每 64px 世界細格線。 */
  gridMinor: '#1f2636',
  /** 每 256px 較亮主參考線。 */
  gridMajor: '#2f3c56',
  /** 高對比地板填色、外框與頂部高光邊線。 */
  floorFill: '#2b3446',
  floorOutline: '#4b5b76',
  floorTopHighlight: '#93c5fd',
  /** 高對比平台填色、外框與頂部高光邊線。 */
  platformFill: '#334155',
  platformOutline: '#64748b',
  platformTopHighlight: '#67e8f9',
  /** 高對比左右牆填色與外框。 */
  wallFill: '#222a3a',
  wallOutline: '#475569',
} as const;

/** T-11F 固定雙槽位紀錄點高對比色票（#1 亮青、#2 亮紫羅蘭，避開 Boss 預兆紅／琥珀色）。 */
export const MARKER_SLOT_COLORS = {
  1: {
    fill: '#22d3ee',
    outline: '#67e8f9',
    anchorFill: '#ecfeff',
    labelColor: '#67e8f9',
  },
  2: {
    fill: '#c084fc',
    outline: '#e879f9',
    anchorFill: '#fae8ff',
    labelColor: '#e879f9',
  },
} as const;

/** T-09 紀錄點視覺色票（保留匯出相容性；實繪依槽位讀取 MARKER_SLOT_COLORS）。 */
export const MARKER_VISUAL_COLORS = {
  /** 紀錄點預設主體色塊（#1 亮青）。 */
  fill: MARKER_SLOT_COLORS[1].fill,
  /** 紀錄點預設外框色。 */
  outline: MARKER_SLOT_COLORS[1].outline,
  /** 紀錄點腳底精確錨點標記色。 */
  anchorFill: MARKER_SLOT_COLORS[1].anchorFill,
  /** 紀錄點剩餘次數文字色。 */
  labelColor: '#f8fafc',
} as const;

/** T-11F 角落雙槽 HUD 視覺色票與操作圖例文字。 */
export const HUD_VISUAL_COLORS = {
  panelFill: 'rgba(15, 23, 42, 0.82)',
  panelBorder: '#334155',
  slotEmptyFill: 'rgba(30, 41, 59, 0.72)',
  slotEmptyBorder: '#475569',
  slotEmptyText: '#94a3b8',
  slot1ActiveFill: 'rgba(34, 211, 238, 0.16)',
  slot2ActiveFill: 'rgba(192, 132, 252, 0.16)',
  legendText: '#cbd5e1',
} as const;

/** T-11F 簡明操作圖例。 */
export const HUD_LEGEND_TEXT = 'U 放點｜I/1 傳#1｜O/2 傳#2';

/** HUD 面板幾何結構常數（畫布螢幕像素）。 */
const HUD_PANEL_X = 12;
const HUD_PANEL_Y = 12;
const HUD_PANEL_WIDTH = 284;
const HUD_PANEL_HEIGHT = 58;
const HUD_PADDING = 8;
const HUD_SLOT_GAP = 8;
const HUD_SLOT_WIDTH = 130;
const HUD_SLOT_HEIGHT = 24;
const HUD_SLOT_FONT = 'bold 13px monospace';
const HUD_LEGEND_FONT = '12px monospace';
const HUD_LEGEND_OFFSET_Y = 46;

/** 依紀錄點固定槽位取得對應高對比色票。 */
function getMarkerSlotColors(slot: MarkerSlot) {
  return slot === 1 ? MARKER_SLOT_COLORS[1] : MARKER_SLOT_COLORS[2];
}

/** T-10 4F 換位傳送視覺色票（明確區分第 1–2 幀原位與第 3–4 幀目標點，GDD 第 2.2、9.4 節）。 */
export const SWAP_VISUAL_COLORS = {
  /** 第 1–2 幀（受擊框位於原位）：洋紅紫主體色塊與亮粉外框。 */
  originPhaseFill: '#e040fb',
  originPhaseOutline: '#f8bbd0',
  /** 第 3–4 幀（受擊框位於目標點）：電光紫藍主體色塊與亮青外框。 */
  targetPhaseFill: '#7c4dff',
  targetPhaseOutline: '#80d8ff',
  /** 原位與目標點之間的換位連線色。 */
  linkStroke: '#c084fc',
  /** 另一端位置（第 1–2 幀的目標點預覽／第 3–4 幀的原位殘影）幽靈框。 */
  ghostFill: 'rgba(171, 71, 188, 0.28)',
  ghostOutline: '#ce93d8',
} as const;

/** T-08／T-11C 戰鬥狀態色票（深色背景高對比，保留匯出相容性）。 */
export const COMBAT_VISUAL_COLORS = {
  /** 無敵衝刺（IDash）期間：亮青色。 */
  iDashFill: '#00bcd4',
  iDashOutline: '#e0f7fa',
  /** 一般衝刺（NormalDash）期間：橘黃色。 */
  normalDashFill: '#ff9800',
  normalDashOutline: '#fff3e0',
  /** 無敵衝刺就緒指示（非衝刺中且 iDash 可用）：亮青藍底與青光就緒框。 */
  iDashReadyFill: '#80deea',
  iDashReadyOutline: '#e0f7fa',
  iDashReadyRing: '#22d3ee',
  /** 無敵衝刺冷卻中（戰鬥中下次為一般衝刺）：高對比淺銀灰。 */
  iDashCooldownFill: '#cbd5e1',
  iDashCooldownOutline: '#64748b',
  /** 受擊硬直（HurtStun）：高對比警示紅。 */
  hurtFill: '#ef4444',
  hurtOutline: '#fee2e2',
  /** 死亡（Dead）：暗紅警示色。 */
  deadFill: '#451a1a',
  deadOutline: '#ef4444',
  /** 朝向指示條色。 */
  facingIndicatorFill: '#0f172a',
  /** 平 A 判定框（active 階段）白盒輔助輪廓。 */
  meleeHitboxFill: 'rgba(248, 113, 113, 0.16)',
  meleeHitboxOutline: 'rgba(248, 113, 113, 0.55)',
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
 * - Swap 依第 1–2 幀原位／第 3–4 幀目標點區分；
 * - 非衝刺且非 Dead／HurtStun 狀態下，依無敵衝刺是否就緒切換顏色與外框指示。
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

  if (playerState === 'HurtStun') {
    return {
      fillStyle: COMBAT_VISUAL_COLORS.hurtFill,
      strokeStyle: COMBAT_VISUAL_COLORS.hurtOutline,
      showIDashReadyRing: false,
    };
  }

  if (playerState === 'Dead') {
    return {
      fillStyle: COMBAT_VISUAL_COLORS.deadFill,
      strokeStyle: COMBAT_VISUAL_COLORS.deadOutline,
      showIDashReadyRing: false,
    };
  }

  if (isIDashReady(state.player, state.inCombat)) {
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

/** 建立全房間 1:1 預設視口（供未傳入鏡頭視口的既有描述函式與無狀態呼叫維持向後相容）。 */
function createOverviewViewport(
  world: WorldData,
  canvasWidth: number,
  canvasHeight: number,
): CameraViewport {
  const room = getRoomBoundsWorldPx(world);
  return computeClampedCameraViewport(
    world,
    canvasWidth,
    canvasHeight,
    room.left + room.width / 2,
    room.top + room.height / 2,
    VIEWPORT_PERCENT_BASE,
  );
}

/** 單一紀錄點於畫布上的唯讀渲染描述（由 SimState.markers 純函式推導，含固定槽位與色票）。 */
export interface MarkerRenderDescriptor {
  readonly id: number;
  readonly slot: MarkerSlot;
  readonly usesLeft: number;
  readonly label: string;
  readonly fillStyle: string;
  readonly strokeStyle: string;
  readonly anchorFill: string;
  readonly labelColor: string;
  readonly anchorX: number;
  readonly anchorY: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly labelX: number;
  readonly labelY: number;
}

/** 角落雙槽 HUD 單一槽位唯讀描述。 */
export interface MarkerSlotHudEntry {
  readonly slot: MarkerSlot;
  readonly keyHint: string;
  readonly active: boolean;
  readonly usesLeft: number;
  readonly text: string;
  readonly fillStyle: string;
  readonly borderStyle: string;
  readonly textColor: string;
}

/** 角落雙槽 HUD 完整唯讀描述（純讀取 SimState.markers）。 */
export interface MarkerHudDescriptor {
  readonly slots: readonly [MarkerSlotHudEntry, MarkerSlotHudEntry];
  readonly legendText: string;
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
 * 若提供 viewport，則依放大跟隨鏡頭投影；未提供時退回全房間 1:1 基準。
 */
export function buildTerrainRenderDescriptors(
  world: WorldData,
  canvasWidth: number,
  canvasHeight: number,
  viewport?: CameraViewport,
): readonly TerrainRenderDescriptor[] {
  const activeViewport = viewport ?? createOverviewViewport(world, canvasWidth, canvasHeight);
  const descriptors: TerrainRenderDescriptor[] = [];
  for (let i = 0; i < world.solids.length; i++) {
    const solid = world.solids[i];
    const rect = projectAabbToScreenRect(solid.box, activeViewport);
    descriptors.push({ id: solid.id, kind: solid.kind, ...rect });
  }
  return descriptors;
}

/** 檢查 Canvas 上下文是否具備路徑線段繪製能力（相容精簡測試 mock）。 */
function hasLinePathApi(ctx: CanvasRenderingContext2D): boolean {
  return (
    typeof ctx.beginPath === 'function' &&
    typeof ctx.moveTo === 'function' &&
    typeof ctx.lineTo === 'function' &&
    typeof ctx.stroke === 'function'
  );
}

/**
 * 繪製深色調白盒背景（#161a24）與世界座標網格線（每 64px 細格線、每 256px 較亮主參考線）。
 */
function drawDarkBackgroundAndGrid(
  ctx: CanvasRenderingContext2D,
  world: WorldData,
  canvasWidth: number,
  canvasHeight: number,
  viewport: CameraViewport,
): void {
  // 1. 深石板底色（#161a24）
  ctx.fillStyle = SCENE_THEME_COLORS.background;
  ctx.fillRect(0, 0, canvasWidth, canvasHeight);

  if (!hasLinePathApi(ctx)) {
    return;
  }

  const room = getRoomBoundsWorldPx(world);
  const minorStep = WORLD_GRID_SPACING_PX.minor;
  const majorStep = WORLD_GRID_SPACING_PX.major;

  const minWorldX = Math.max(room.left, viewport.viewLeft);
  const maxWorldX = Math.min(room.right, viewport.viewLeft + viewport.viewWidth);
  const minWorldY = Math.max(room.top, viewport.viewTop);
  const maxWorldY = Math.min(room.bottom, viewport.viewTop + viewport.viewHeight);

  const firstGridX = Math.ceil(minWorldX / minorStep) * minorStep;
  const firstGridY = Math.ceil(minWorldY / minorStep) * minorStep;

  // 2. 每 64px 細格線（排除主參考線位置）
  ctx.lineWidth = GRID_MINOR_LINE_WIDTH;
  ctx.strokeStyle = SCENE_THEME_COLORS.gridMinor;
  for (let wx = firstGridX; wx <= maxWorldX; wx += minorStep) {
    if (wx % majorStep === 0) {
      continue;
    }
    const sx = Math.round((wx - viewport.viewLeft) * viewport.scaleX);
    ctx.beginPath();
    ctx.moveTo(sx, 0);
    ctx.lineTo(sx, canvasHeight);
    ctx.stroke();
  }
  for (let wy = firstGridY; wy <= maxWorldY; wy += minorStep) {
    if (wy % majorStep === 0) {
      continue;
    }
    const sy = Math.round((wy - viewport.viewTop) * viewport.scaleY);
    ctx.beginPath();
    ctx.moveTo(0, sy);
    ctx.lineTo(canvasWidth, sy);
    ctx.stroke();
  }

  // 3. 每 256px 較亮主參考線
  ctx.lineWidth = GRID_MAJOR_LINE_WIDTH;
  ctx.strokeStyle = SCENE_THEME_COLORS.gridMajor;
  const firstMajorX = Math.ceil(minWorldX / majorStep) * majorStep;
  const firstMajorY = Math.ceil(minWorldY / majorStep) * majorStep;
  for (let wx = firstMajorX; wx <= maxWorldX; wx += majorStep) {
    const sx = Math.round((wx - viewport.viewLeft) * viewport.scaleX);
    ctx.beginPath();
    ctx.moveTo(sx, 0);
    ctx.lineTo(sx, canvasHeight);
    ctx.stroke();
  }
  for (let wy = firstMajorY; wy <= maxWorldY; wy += majorStep) {
    const sy = Math.round((wy - viewport.viewTop) * viewport.scaleY);
    ctx.beginPath();
    ctx.moveTo(0, sy);
    ctx.lineTo(canvasWidth, sy);
    ctx.stroke();
  }
}

/**
 * 繪製高對比地板、平台與左右牆色塊，並於地板與平台頂面繪製高光邊線（唯讀讀取 world）。
 */
function drawHighContrastTerrain(
  ctx: CanvasRenderingContext2D,
  world: WorldData,
  canvasWidth: number,
  canvasHeight: number,
  viewport: CameraViewport,
): void {
  const terrain = buildTerrainRenderDescriptors(world, canvasWidth, canvasHeight, viewport);
  ctx.lineWidth = OUTLINE_LINE_WIDTH;

  for (let i = 0; i < terrain.length; i++) {
    const t = terrain[i];
    if (t.kind === 'floor') {
      ctx.fillStyle = SCENE_THEME_COLORS.floorFill;
      ctx.strokeStyle = SCENE_THEME_COLORS.floorOutline;
    } else if (t.kind === 'platform') {
      ctx.fillStyle = SCENE_THEME_COLORS.platformFill;
      ctx.strokeStyle = SCENE_THEME_COLORS.platformOutline;
    } else {
      ctx.fillStyle = SCENE_THEME_COLORS.wallFill;
      ctx.strokeStyle = SCENE_THEME_COLORS.wallOutline;
    }

    ctx.fillRect(t.x, t.y, t.width, t.height);
    ctx.strokeRect(t.x, t.y, t.width, t.height);

    // 地板與平台加上頂部高光邊線，強化放大後的著地邊界與空間層次
    if (t.kind === 'floor' || t.kind === 'platform') {
      const highlightHeight = Math.min(TOP_HIGHLIGHT_HEIGHT_PX, t.height);
      ctx.fillStyle =
        t.kind === 'floor'
          ? SCENE_THEME_COLORS.floorTopHighlight
          : SCENE_THEME_COLORS.platformTopHighlight;
      ctx.fillRect(t.x, t.y, t.width, highlightHeight);
    }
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
  viewport?: CameraViewport,
): readonly MarkerRenderDescriptor[] {
  if (state.markers.length === 0) {
    return [];
  }

  const activeViewport = viewport ?? createOverviewViewport(world, canvasWidth, canvasHeight);
  const boxWidth = maxInt(MARKER_MIN_BOX_SIZE_PX, Math.round(MARKER_BOX_WIDTH_PX * activeViewport.scaleX));
  const boxHeight = maxInt(
    MARKER_MIN_BOX_SIZE_PX,
    Math.round(MARKER_BOX_HEIGHT_PX * activeViewport.scaleY),
  );
  const halfWidth = divFloor(boxWidth, 2);

  const descriptors: MarkerRenderDescriptor[] = [];
  for (let i = 0; i < state.markers.length; i++) {
    const marker = state.markers[i];
    const palette = getMarkerSlotColors(marker.slot);
    const anchor = fixedPointToScreen(marker.x, marker.y, activeViewport);
    const x = anchor.x - halfWidth;
    const y = anchor.y - boxHeight;

    descriptors.push({
      id: marker.id,
      slot: marker.slot,
      usesLeft: marker.usesLeft,
      label: `#${marker.slot} ×${marker.usesLeft}`,
      fillStyle: palette.fill,
      strokeStyle: palette.outline,
      anchorFill: palette.anchorFill,
      labelColor: palette.labelColor,
      anchorX: anchor.x,
      anchorY: anchor.y,
      x,
      y,
      width: boxWidth,
      height: boxHeight,
      labelX: anchor.x,
      labelY: y - MARKER_LABEL_OFFSET_Y_PX,
    });
  }

  return descriptors;
}

/** 繪製場上全部紀錄點與各自的固定槽位標註／剩餘次數（唯讀讀取 state.markers，絕不回寫）。 */
function drawMarkers(
  ctx: CanvasRenderingContext2D,
  state: SimState,
  world: WorldData,
  canvasWidth: number,
  canvasHeight: number,
  viewport: CameraViewport,
): void {
  const descriptors = buildMarkerRenderDescriptors(
    state,
    world,
    canvasWidth,
    canvasHeight,
    viewport,
  );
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

    // 紀錄點主體色塊（#1 亮青、#2 亮紫羅蘭）
    ctx.fillStyle = d.fillStyle;
    ctx.strokeStyle = d.strokeStyle;
    ctx.fillRect(d.x, d.y, d.width, d.height);
    ctx.strokeRect(d.x, d.y, d.width, d.height);

    // 腳下精確錨點小方塊
    ctx.fillStyle = d.anchorFill;
    ctx.fillRect(
      d.anchorX - anchorHalf,
      d.anchorY - anchorHalf,
      MARKER_ANCHOR_SIZE_PX,
      MARKER_ANCHOR_SIZE_PX,
    );

    // 顯示該紀錄點槽位編號與剩餘次數（例如 #1 ×2、#2 ×1）
    ctx.fillStyle = d.labelColor;
    ctx.fillText(d.label, d.labelX, d.labelY);
  }
}

/**
 * 依當前 SimState 推導左上角雙槽 HUD 與操作圖例描述（純函式，唯讀不回寫）。
 */
export function buildMarkerHudDescriptor(state: SimState): MarkerHudDescriptor {
  const slot1Marker = selectSwapTargetMarkerBySlot(state.markers, 1);
  const slot2Marker = selectSwapTargetMarkerBySlot(state.markers, 2);

  const slot1Entry: MarkerSlotHudEntry =
    slot1Marker !== null
      ? {
          slot: 1,
          keyHint: 'I',
          active: true,
          usesLeft: slot1Marker.usesLeft,
          text: `#1 [I] ×${slot1Marker.usesLeft}`,
          fillStyle: HUD_VISUAL_COLORS.slot1ActiveFill,
          borderStyle: MARKER_SLOT_COLORS[1].fill,
          textColor: MARKER_SLOT_COLORS[1].outline,
        }
      : {
          slot: 1,
          keyHint: 'I',
          active: false,
          usesLeft: 0,
          text: '#1 [I] 空',
          fillStyle: HUD_VISUAL_COLORS.slotEmptyFill,
          borderStyle: HUD_VISUAL_COLORS.slotEmptyBorder,
          textColor: HUD_VISUAL_COLORS.slotEmptyText,
        };

  const slot2Entry: MarkerSlotHudEntry =
    slot2Marker !== null
      ? {
          slot: 2,
          keyHint: 'O',
          active: true,
          usesLeft: slot2Marker.usesLeft,
          text: `#2 [O] ×${slot2Marker.usesLeft}`,
          fillStyle: HUD_VISUAL_COLORS.slot2ActiveFill,
          borderStyle: MARKER_SLOT_COLORS[2].fill,
          textColor: MARKER_SLOT_COLORS[2].outline,
        }
      : {
          slot: 2,
          keyHint: 'O',
          active: false,
          usesLeft: 0,
          text: '#2 [O] 空',
          fillStyle: HUD_VISUAL_COLORS.slotEmptyFill,
          borderStyle: HUD_VISUAL_COLORS.slotEmptyBorder,
          textColor: HUD_VISUAL_COLORS.slotEmptyText,
        };

  return {
    slots: [slot1Entry, slot2Entry],
    legendText: HUD_LEGEND_TEXT,
  };
}

/** 繪製左上角固定雙槽即時狀態 HUD 與操作圖例（螢幕空間，嚴格唯讀不回寫狀態）。 */
function drawMarkerHud(ctx: CanvasRenderingContext2D, state: SimState): void {
  const hud = buildMarkerHudDescriptor(state);

  // 背景底板
  ctx.lineWidth = 1;
  ctx.fillStyle = HUD_VISUAL_COLORS.panelFill;
  ctx.strokeStyle = HUD_VISUAL_COLORS.panelBorder;
  ctx.fillRect(HUD_PANEL_X, HUD_PANEL_Y, HUD_PANEL_WIDTH, HUD_PANEL_HEIGHT);
  ctx.strokeRect(HUD_PANEL_X, HUD_PANEL_Y, HUD_PANEL_WIDTH, HUD_PANEL_HEIGHT);

  // 兩顆固定槽位狀態卡（#1 [I]、#2 [O]）
  ctx.font = HUD_SLOT_FONT;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (let i = 0; i < hud.slots.length; i++) {
    const entry = hud.slots[i];
    const slotX = HUD_PANEL_X + HUD_PADDING + i * (HUD_SLOT_WIDTH + HUD_SLOT_GAP);
    const slotY = HUD_PANEL_Y + HUD_PADDING;

    ctx.lineWidth = entry.active ? OUTLINE_LINE_WIDTH : 1;
    ctx.fillStyle = entry.fillStyle;
    ctx.strokeStyle = entry.borderStyle;
    ctx.fillRect(slotX, slotY, HUD_SLOT_WIDTH, HUD_SLOT_HEIGHT);
    ctx.strokeRect(slotX, slotY, HUD_SLOT_WIDTH, HUD_SLOT_HEIGHT);

    ctx.fillStyle = entry.textColor;
    ctx.fillText(entry.text, slotX + divFloor(HUD_SLOT_WIDTH, 2), slotY + divFloor(HUD_SLOT_HEIGHT, 2));
  }

  // 簡明操作圖例
  ctx.font = HUD_LEGEND_FONT;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = HUD_VISUAL_COLORS.legendText;
  ctx.fillText(hud.legendText, HUD_PANEL_X + HUD_PADDING, HUD_PANEL_Y + HUD_LEGEND_OFFSET_Y);
}

/** 4F 換位傳送於畫布上的唯讀渲染描述（區分第 1–2 幀原位與第 3–4 幀目標點，並提供連線與幽靈框）。 */
export interface SwapRenderDescriptor {
  /** 'origin' 代表第 1–2 幀（受擊框在原位）；'target' 代表第 3–4 幀（受擊框在目標點）。 */
  readonly phase: 'origin' | 'target';
  readonly originRect: ScreenRect;
  readonly targetRect: ScreenRect;
  /** 當前未載有本體的另一端幽靈框（第 1–2 幀為目標點預覽；第 3–4 幀為原位殘影）。 */
  readonly ghostRect: ScreenRect;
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
  viewport?: CameraViewport,
): SwapRenderDescriptor | null {
  if (state.player.state !== 'Swap') {
    return null;
  }

  const activeViewport = viewport ?? createOverviewViewport(world, canvasWidth, canvasHeight);
  const originRect = projectAabbToScreenRect(
    {
      x: state.player.swap.originX,
      y: state.player.swap.originY,
      width: state.player.width,
      height: state.player.height,
    },
    activeViewport,
  );

  // 第 3–4 幀使用推擠後實際落點座標（player.x, player.y），第 1–2 幀使用預定目標點座標
  const targetBox = state.player.swap.movedToTarget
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
  const targetRect = projectAabbToScreenRect(targetBox, activeViewport);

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

/** 繪製 4F 換位連線、另一端幽靈框與收縮對焦框（純讀取 state.player.swap，絕不回寫）。 */
function drawSwapOverlay(
  ctx: CanvasRenderingContext2D,
  state: SimState,
  world: WorldData,
  canvasWidth: number,
  canvasHeight: number,
  viewport: CameraViewport,
): void {
  const desc = buildSwapRenderDescriptor(state, world, canvasWidth, canvasHeight, viewport);
  if (desc === null) {
    return;
  }

  // 繪製原位 ↔ 目標點連線
  if (hasLinePathApi(ctx)) {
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

  // 4F 傳送收縮對焦框：F1–2 高亮原位框、F3–4 切換高亮目標點鎖定框
  drawSwapFocusFrame(ctx, state, desc.originRect, desc.targetRect);
}

/**
 * 繪製戰鬥、紀錄點、換位空間折疊與三段平 A 漸進斬擊弧（純讀取 state 與 world，絕不回寫）。
 */
function drawCombatVisuals(
  ctx: CanvasRenderingContext2D,
  state: SimState,
  world: WorldData,
  canvasWidth: number,
  canvasHeight: number,
  viewport: CameraViewport,
  feedback: VisualFeedbackState | null,
): void {
  // 1. 換位空間折疊殘留視覺（8F 青色剝離殘影框 ＋ 10F 雙向折疊光束）
  if (feedback !== null) {
    drawSwapFoldPersistence(ctx, feedback, viewport);
  }

  // 2. 場上紀錄點與剩餘次數顯示
  drawMarkers(ctx, state, world, canvasWidth, canvasHeight, viewport);

  // 3. 4F 換位連線、幽靈提示與收縮對焦框（F1–2 原位／F3–4 目標鎖定）
  drawSwapOverlay(ctx, state, world, canvasWidth, canvasHeight, viewport);

  // 4. 玩家本體色塊、朝向指示條與無敵衝刺就緒外框
  const style = resolvePlayerVisualStyle(state);
  const playerRect = projectAabbToScreenRect(
    {
      x: state.player.x,
      y: state.player.y,
      width: state.player.width,
      height: state.player.height,
    },
    viewport,
  );

  ctx.lineWidth = OUTLINE_LINE_WIDTH;
  ctx.fillStyle = style.fillStyle;
  ctx.strokeStyle = style.strokeStyle;
  ctx.fillRect(playerRect.x, playerRect.y, playerRect.width, playerRect.height);
  ctx.strokeRect(playerRect.x, playerRect.y, playerRect.width, playerRect.height);

  // 玩家朝向小指示塊（放大後一眼辨識面朝方向與鎖朝向狀態）
  const visorW = Math.max(3, Math.round(playerRect.width * 0.28));
  const visorH = Math.max(4, Math.round(playerRect.height * 0.14));
  const visorX =
    state.player.facing === 1 ? playerRect.x + playerRect.width - visorW - 2 : playerRect.x + 2;
  const visorY = playerRect.y + Math.round(playerRect.height * 0.18);
  ctx.fillStyle = COMBAT_VISUAL_COLORS.facingIndicatorFill;
  ctx.fillRect(visorX, visorY, visorW, visorH);

  if (style.showIDashReadyRing) {
    ctx.strokeStyle = COMBAT_VISUAL_COLORS.iDashReadyRing;
    ctx.strokeRect(
      playerRect.x - READY_RING_OFFSET_PX,
      playerRect.y - READY_RING_OFFSET_PX,
      playerRect.width + READY_RING_OFFSET_PX * 2,
      playerRect.height + READY_RING_OFFSET_PX * 2,
    );
  }

  // 5. 平 A 作用中判定框輔助輪廓 ＋ 三段漸進斬擊弧（1 段薄冷白、2 段厚亮青、3 段金色重斬寬弧＋微推光暈）
  const hitboxes = state.player.activeHitboxes;
  if (hitboxes.length > 0) {
    for (let i = 0; i < hitboxes.length; i++) {
      const hitbox = hitboxes[i];
      const rect = projectAabbToScreenRect(hitbox.box, viewport);

      // 白盒判定框淡色輔助外框
      ctx.lineWidth = 1;
      ctx.fillStyle = COMBAT_VISUAL_COLORS.meleeHitboxFill;
      ctx.strokeStyle = COMBAT_VISUAL_COLORS.meleeHitboxOutline;
      ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
      ctx.strokeRect(rect.x, rect.y, rect.width, rect.height);

      // 三段漸進斬擊弧
      drawProgressiveMeleeSlashArc(ctx, hitbox, playerRect, rect, state.player.facing);
    }
  }
}

/** 建立場景渲染器時的選用設定（未傳入時預設讀取 config/tunables.json 之 cameraZoomPercent）。 */
export interface SceneRendererOptions {
  readonly config?: TunablesConfig;
  readonly cameraZoomPercent?: number;
}

/** 渲染器內部視覺狀態唯讀快照（僅供除錯與單元測試檢視，絕不暴露內部可變引用）。 */
export interface RendererVisualSnapshot {
  readonly viewport: CameraViewport | null;
  readonly kickOffsetX: number;
  readonly kickOffsetY: number;
  readonly activePeelAfterimages: number;
  readonly activeFoldBeams: number;
}

/** 場景渲染器封裝 Canvas 上下文與純視覺閉包狀態（跟隨鏡頭與原創換位向回饋）。 */
export interface SceneRenderer {
  readonly canvas: HTMLCanvasElement;
  readonly ctx: CanvasRenderingContext2D;
  readonly width: number;
  readonly height: number;

  /** 以目前模擬狀態與世界幾何繪製一幀（純讀取，絕不回寫 SimState／WorldData）。 */
  draw(state: SimState, world: WorldData): void;

  /** 取得最近一次繪製使用之鏡頭視口與視覺回饋唯讀快照（供測試與除錯）。 */
  getVisualSnapshot(): RendererVisualSnapshot;
}

/**
 * 建立場景渲染器（僅於渲染層呼叫）。
 * 內部閉包維護 1.75× 跟隨鏡頭與原創換位向視覺回饋狀態，完全不污染模擬層。
 */
export function createSceneRenderer(
  canvas: HTMLCanvasElement,
  width?: number,
  height?: number,
  options?: SceneRendererOptions,
): SceneRenderer {
  const ctx = getCanvasContext(canvas);
  const canvasWidth = width ?? canvas.width;
  const canvasHeight = height ?? canvas.height;
  const zoomPercent =
    options?.cameraZoomPercent ??
    options?.config?.feedback.cameraZoomPercent ??
    DEFAULT_CAMERA_ZOOM_PERCENT;

  // 設定畫布尺寸（像素整數）
  canvas.width = canvasWidth;
  canvas.height = canvasHeight;

  // 純視覺閉包狀態（絕不寫入 SimState／PlayerState／WorldData）
  const cameraState = createFollowCameraState();
  const feedbackState = createVisualFeedbackState();
  const resetDetector = createResetDetector();
  let lastViewport: CameraViewport | null = null;

  return {
    canvas,
    ctx,
    width: canvasWidth,
    height: canvasHeight,

    draw(state: SimState, world: WorldData): void {
      // 白盒重置後幀號仍遞增，須另行辨識；重新初始化鏡頭與回饋以免殘留舊位置的視覺
      if (resetDetector.observe(state)) {
        cameraState.initialized = false;
        feedbackState.initialized = false;
      }
      const kick = updateVisualFeedback(feedbackState, state);
      const viewport = updateFollowCamera(
        cameraState,
        state,
        world,
        canvasWidth,
        canvasHeight,
        zoomPercent,
        kick.kickX,
        kick.kickY,
      );
      lastViewport = viewport;

      drawDarkBackgroundAndGrid(ctx, world, canvasWidth, canvasHeight, viewport);
      drawHighContrastTerrain(ctx, world, canvasWidth, canvasHeight, viewport);
      drawCombatVisuals(ctx, state, world, canvasWidth, canvasHeight, viewport, feedbackState);
      drawMarkerHud(ctx, state);
    },

    getVisualSnapshot(): RendererVisualSnapshot {
      const kick = computeCurrentKickOffset(feedbackState.kick);
      return {
        viewport: lastViewport,
        kickOffsetX: kick.x,
        kickOffsetY: kick.y,
        activePeelAfterimages: feedbackState.peelAfterimages.length,
        activeFoldBeams: feedbackState.foldBeams.length,
      };
    },
  };
}

/** 無狀態單幀繪製選項（未傳入選項時維持 100% 全房間檢視以相容既有單元測試）。 */
export interface DrawSceneFrameOptions {
  readonly config?: TunablesConfig;
  readonly cameraZoomPercent?: number;
  readonly viewport?: CameraViewport;
}

/**
 * 捷徑：直接以 Canvas 上下文繪製一幀（無跨幀閉包狀態，純讀取不回寫）。
 * - 未傳入 options 時以 100% 全房間視口繪製（與 T-09／T-10 測試相容）；
 * - 傳入 `{ config }`、`{ cameraZoomPercent }` 或 `{ viewport }` 時套用對應縮放與夾限鏡頭。
 */
export function drawSceneFrame(
  ctx: CanvasRenderingContext2D,
  state: SimState,
  world: WorldData,
  width: number,
  height: number,
  options?: DrawSceneFrameOptions,
): CameraViewport {
  let viewport: CameraViewport;
  if (options?.viewport !== undefined) {
    viewport = options.viewport;
  } else if (options !== undefined) {
    const zoomPercent =
      options.cameraZoomPercent ??
      options.config?.feedback.cameraZoomPercent ??
      DEFAULT_CAMERA_ZOOM_PERCENT;
    viewport = computeImmediateCameraViewport(state, world, width, height, zoomPercent);
  } else {
    viewport = createOverviewViewport(world, width, height);
  }

  drawDarkBackgroundAndGrid(ctx, world, width, height, viewport);
  drawHighContrastTerrain(ctx, world, width, height, viewport);
  drawCombatVisuals(ctx, state, world, width, height, viewport, null);
  drawMarkerHud(ctx, state);
  return viewport;
}

export { FEEDBACK_VISUAL_COLORS };
