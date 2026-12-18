// src/render/scene.ts｜渲染場景組裝：整合 1.75× 放大跟隨鏡頭、深色調白盒網格背景與高對比地形、
// 原創換位向視覺回饋（定向拉扯微震、換位空間折疊殘影／雙向光束／收縮對焦框、三段平 A 漸進斬擊弧），
// 以及無敵／一般衝刺區分、紀錄點剩餘次數顯示（GDD 第 2.2、3、6 #07、8、9.2 節）。
// 渲染層只讀取 SimState 與 WorldData，絕不回寫任何欄位，亦嚴禁使用 Math.random。

import defaultTunables from '../../config/tunables.json';
import {
  computeFloorSweepBox,
  computeLandingTrapBox,
  computeTripleDashBox,
  getBossBox,
  getBossFootCenter,
  type BossPhase,
} from '../sim/boss/boss';
import { getBossMoveSpec, type BossMoveId } from '../sim/boss/moves';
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

/** 預設設定檔唯讀參照（未傳入 config 時供渲染層讀取 Boss 幾何與預設鏡頭倍率）。 */
const DEFAULT_RENDER_CONFIG = defaultTunables as unknown as TunablesConfig;

/** T-12 木樁 Boss 本體、血條、預兆與判定框高對比白盒色票（避開紀錄點 #1 亮青與 #2 亮紫羅蘭）。 */
export const BOSS_VISUAL_COLORS = {
  /** 開戰待機本體色與外框。 */
  openingFill: '#64748b',
  openingOutline: '#cbd5e1',
  /** 前搖蓄力本體色與外框（高對比琥珀橘）。 */
  telegraphFill: '#d97706',
  telegraphOutline: '#fde68a',
  /** 判定中本體色與外框（高對比警示紅）。 */
  activeFill: '#b91c1c',
  activeOutline: '#fecaca',
  /** 連三段突進段間本體色與外框。 */
  segmentGapFill: '#c2410c',
  segmentGapOutline: '#fed7aa',
  /** 後搖／大招收招硬直本體色與外框（辨識輸出窗口）。 */
  recoveryFill: '#4338ca',
  recoveryOutline: '#c7d2fe',
  /** 已擊倒本體色與外框。 */
  deadFill: '#334155',
  deadOutline: '#64748b',
  /** Boss 朝向指示塊色。 */
  facingFill: '#0f172a',
  /** 前搖預兆警示填充與虛線邊框（琥珀／橘紅）。 */
  telegraphAreaFill: 'rgba(245, 158, 11, 0.20)',
  telegraphAreaStroke: '#fb923c',
  telegraphAccentStroke: '#fbbf24',
  /** 連三段突進前搖紅光閃爍疊色與方向箭頭色。 */
  dashFlashStroke: '#ef4444',
  dashFlashFill: 'rgba(239, 68, 68, 0.28)',
  dashArrowStroke: '#fb923c',
  /** 判定期間實心紅色判定框填充與亮紅外框。 */
  activeHitboxFill: 'rgba(239, 68, 68, 0.52)',
  activeHitboxStroke: '#ef4444',
  /** 落點陷阱十字準心色。 */
  trapCrosshairStroke: '#fde047',
  /** Boss 血條 HUD 色票。 */
  hudPanelFill: 'rgba(15, 23, 42, 0.86)',
  hudPanelBorder: '#475569',
  hpBarBg: '#1e293b',
  hpBarFill: '#ef4444',
  hpBarDeadFill: '#475569',
  hudTitleText: '#f8fafc',
  hudPhaseText: '#fbbf24',
  hudRecoveryText: '#a5b4fc',
  hudDeadText: '#94a3b8',
} as const;

/** 木樁 Boss 五招繁體中文標籤。 */
export const BOSS_MOVE_LABELS: Readonly<Record<BossMoveId, string>> = {
  floor_sweep: '全場地板掃擊',
  triple_dash: '連三段突進',
  marker_wipe_wave: '抹點震波',
  landing_trap: '落點陷阱',
  ultimate_recovery: '大招收招硬直',
};

/** 木樁 Boss 各階段繁體中文標籤。 */
export const BOSS_PHASE_LABELS: Readonly<Record<BossPhase, string>> = {
  opening: '開戰待機',
  telegraph: '前搖',
  active: '判定',
  segment_gap: '段間',
  recovery: '後搖',
  dead: '已擊倒',
};

/** Boss 頂部血條 HUD 幾何結構常數（畫布螢幕像素，置中於上方不遮擋左上角雙槽 HUD）。 */
const BOSS_HUD_WIDTH = 360;
const BOSS_HUD_HEIGHT = 54;
const BOSS_HUD_TOP_Y = 12;
const BOSS_HUD_PADDING = 10;
const BOSS_HUD_BAR_HEIGHT = 12;
const BOSS_HUD_TITLE_FONT = 'bold 13px monospace';
const BOSS_HUD_STATUS_FONT = 'bold 12px monospace';
const BOSS_OVERHEAD_BAR_HEIGHT = 6;
const BOSS_OVERHEAD_BAR_OFFSET_Y = 10;
const BOSS_OVERHEAD_FONT = 'bold 11px monospace';
const BOSS_TELEGRAPH_DASH_PATTERN = [8, 6];
const BOSS_DASH_FLASH_BLINKS = 3;
const FULL_CIRCLE_RAD = Math.PI * 2;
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

/** Boss 頂部血條與狀態 HUD 唯讀描述（純讀取 state.boss，絕不回寫）。 */
export interface BossHudDescriptor {
  readonly hp: number;
  readonly maxHp: number;
  readonly hpRatio: number;
  readonly phase: BossPhase;
  readonly currentMove: BossMoveId | null;
  readonly hpText: string;
  readonly statusText: string;
}

/** 依當前 SimState 推導 Boss 血條與招式／階段標籤描述（純函式，唯讀不回寫）。 */
export function buildBossHudDescriptor(state: SimState): BossHudDescriptor {
  const b = state.boss;
  const hpRatio = b.maxHp > 0 ? Math.max(0, Math.min(1, b.hp / b.maxHp)) : 0;
  const phaseLabel = BOSS_PHASE_LABELS[b.phase];

  let statusText: string = phaseLabel;
  if (b.phase === 'dead') {
    statusText = BOSS_PHASE_LABELS.dead;
  } else if (b.phase === 'opening' || b.currentMove === null) {
    statusText = BOSS_PHASE_LABELS.opening;
  } else {
    const moveLabel = BOSS_MOVE_LABELS[b.currentMove];
    const segSuffix =
      b.currentMove === 'triple_dash' && b.segmentIndex > 0 ? ` #${b.segmentIndex}` : '';
    statusText = `${moveLabel}${segSuffix} · ${phaseLabel}`;
  }

  return {
    hp: b.hp,
    maxHp: b.maxHp,
    hpRatio,
    phase: b.phase,
    currentMove: b.currentMove,
    hpText: `BOSS ${b.hp}/${b.maxHp}`,
    statusText,
  };
}

/** 依 Boss 當前階段推導本體色塊填色與外框色。 */
function resolveBossBodyColors(phase: BossPhase): {
  readonly fillStyle: string;
  readonly strokeStyle: string;
} {
  if (phase === 'telegraph') {
    return {
      fillStyle: BOSS_VISUAL_COLORS.telegraphFill,
      strokeStyle: BOSS_VISUAL_COLORS.telegraphOutline,
    };
  }
  if (phase === 'active') {
    return {
      fillStyle: BOSS_VISUAL_COLORS.activeFill,
      strokeStyle: BOSS_VISUAL_COLORS.activeOutline,
    };
  }
  if (phase === 'segment_gap') {
    return {
      fillStyle: BOSS_VISUAL_COLORS.segmentGapFill,
      strokeStyle: BOSS_VISUAL_COLORS.segmentGapOutline,
    };
  }
  if (phase === 'recovery') {
    return {
      fillStyle: BOSS_VISUAL_COLORS.recoveryFill,
      strokeStyle: BOSS_VISUAL_COLORS.recoveryOutline,
    };
  }
  if (phase === 'dead') {
    return {
      fillStyle: BOSS_VISUAL_COLORS.deadFill,
      strokeStyle: BOSS_VISUAL_COLORS.deadOutline,
    };
  }
  return {
    fillStyle: BOSS_VISUAL_COLORS.openingFill,
    strokeStyle: BOSS_VISUAL_COLORS.openingOutline,
  };
}

/** 安全設定虛線樣式（相容未實作 setLineDash 之精簡測試 mock）。 */
function trySetLineDash(ctx: CanvasRenderingContext2D, segments: number[]): void {
  if (typeof ctx.setLineDash === 'function') {
    ctx.setLineDash(segments);
  }
}

/** 檢查 Canvas 上下文是否具備圓弧繪製能力（相容精簡測試 mock）。 */
function hasArcApi(ctx: CanvasRenderingContext2D): boolean {
  return (
    typeof ctx.beginPath === 'function' &&
    typeof ctx.arc === 'function' &&
    typeof ctx.stroke === 'function'
  );
}

/** 繪製 Boss 場地範圍預兆與判定框底層（地板掃擊帶、抹點震波警戒圈、落點陷阱框與準心）。 */
function drawBossGroundTelegraphAndHitbox(
  ctx: CanvasRenderingContext2D,
  state: SimState,
  world: WorldData,
  viewport: CameraViewport,
  config: TunablesConfig,
): void {
  const b = state.boss;
  if (b.phase === 'dead' || b.phase === 'opening' || b.currentMove === null) {
    return;
  }

  const spec = getBossMoveSpec(b.currentMove, config);

  // 1. 全場地板掃擊（floor_sweep）
  if (b.currentMove === 'floor_sweep' && (b.phase === 'telegraph' || b.phase === 'active')) {
    const sweepRect = projectAabbToScreenRect(computeFloorSweepBox(world, config), viewport);
    if (b.phase === 'telegraph') {
      ctx.fillStyle = BOSS_VISUAL_COLORS.telegraphAreaFill;
      ctx.fillRect(sweepRect.x, sweepRect.y, sweepRect.width, sweepRect.height);

      trySetLineDash(ctx, BOSS_TELEGRAPH_DASH_PATTERN);
      ctx.lineWidth = OUTLINE_LINE_WIDTH;
      ctx.strokeStyle = BOSS_VISUAL_COLORS.telegraphAreaStroke;
      ctx.strokeRect(sweepRect.x, sweepRect.y, sweepRect.width, sweepRect.height);
      trySetLineDash(ctx, []);

      // 前搖充能進度底線（確定性比例，零隨機）
      const progress =
        spec.telegraphFrames > 0 ? Math.min(1, b.phaseFrame / spec.telegraphFrames) : 1;
      const chargeWidth = Math.max(2, Math.round(sweepRect.width * progress));
      ctx.fillStyle = BOSS_VISUAL_COLORS.telegraphAccentStroke;
      ctx.fillRect(sweepRect.x, sweepRect.y + sweepRect.height - 4, chargeWidth, 4);
    } else {
      ctx.fillStyle = BOSS_VISUAL_COLORS.activeHitboxFill;
      ctx.strokeStyle = BOSS_VISUAL_COLORS.activeHitboxStroke;
      ctx.lineWidth = OUTLINE_LINE_WIDTH;
      ctx.fillRect(sweepRect.x, sweepRect.y, sweepRect.width, sweepRect.height);
      ctx.strokeRect(sweepRect.x, sweepRect.y, sweepRect.width, sweepRect.height);
    }
    return;
  }

  // 2. 抹點震波（marker_wipe_wave）：以 Boss 底部中心為圓心之警戒圈與衝擊波
  if (b.currentMove === 'marker_wipe_wave' && (b.phase === 'telegraph' || b.phase === 'active')) {
    const foot = getBossFootCenter(b);
    const center = fixedPointToScreen(foot.x, foot.y, viewport);
    const radiusPx = Math.max(4, Math.round((spec.radius / config.meta.fixedPointScale) * viewport.scaleX));

    if (hasArcApi(ctx)) {
      if (b.phase === 'telegraph') {
        const progress =
          spec.telegraphFrames > 0 ? Math.min(1, b.phaseFrame / spec.telegraphFrames) : 1;
        const innerRadius = Math.max(2, Math.round(radiusPx * progress));

        // 外圍半徑虛線警戒圈（精確顯示抹點與傷害邊界）
        trySetLineDash(ctx, BOSS_TELEGRAPH_DASH_PATTERN);
        ctx.lineWidth = OUTLINE_LINE_WIDTH;
        ctx.strokeStyle = BOSS_VISUAL_COLORS.telegraphAreaStroke;
        ctx.beginPath();
        ctx.arc(center.x, center.y, radiusPx, 0, FULL_CIRCLE_RAD);
        ctx.stroke();
        trySetLineDash(ctx, []);

        // 內圈擴散波紋
        ctx.lineWidth = OUTLINE_LINE_WIDTH;
        ctx.strokeStyle = BOSS_VISUAL_COLORS.telegraphAccentStroke;
        ctx.beginPath();
        ctx.arc(center.x, center.y, innerRadius, 0, FULL_CIRCLE_RAD);
        ctx.stroke();
      } else {
        // 判定中實心紅色震波圓
        ctx.beginPath();
        ctx.arc(center.x, center.y, radiusPx, 0, FULL_CIRCLE_RAD);
        if (typeof ctx.fill === 'function') {
          ctx.fillStyle = BOSS_VISUAL_COLORS.activeHitboxFill;
          ctx.fill();
        }
        ctx.lineWidth = OUTLINE_LINE_WIDTH + 1;
        ctx.strokeStyle = BOSS_VISUAL_COLORS.activeHitboxStroke;
        ctx.stroke();
      }
    } else {
      // 精簡 mock ctx 安全降級：以圓外切方框標示
      const size = radiusPx * 2;
      ctx.fillStyle =
        b.phase === 'active'
          ? BOSS_VISUAL_COLORS.activeHitboxFill
          : BOSS_VISUAL_COLORS.telegraphAreaFill;
      ctx.strokeStyle =
        b.phase === 'active'
          ? BOSS_VISUAL_COLORS.activeHitboxStroke
          : BOSS_VISUAL_COLORS.telegraphAreaStroke;
      ctx.fillRect(center.x - radiusPx, center.y - radiusPx, size, size);
      ctx.strokeRect(center.x - radiusPx, center.y - radiusPx, size, size);
    }
    return;
  }

  // 3. 落點陷阱（landing_trap）：鎖定點 80×80px 虛線方框＋十字準心 / 實心紅判定框
  if (b.currentMove === 'landing_trap' && (b.phase === 'telegraph' || b.phase === 'active')) {
    const trapRect = projectAabbToScreenRect(computeLandingTrapBox(b, config), viewport);
    const center = fixedPointToScreen(b.targetX, b.targetY, viewport);

    if (b.phase === 'telegraph') {
      ctx.fillStyle = BOSS_VISUAL_COLORS.telegraphAreaFill;
      ctx.fillRect(trapRect.x, trapRect.y, trapRect.width, trapRect.height);

      trySetLineDash(ctx, BOSS_TELEGRAPH_DASH_PATTERN);
      ctx.lineWidth = OUTLINE_LINE_WIDTH;
      ctx.strokeStyle = BOSS_VISUAL_COLORS.telegraphAreaStroke;
      ctx.strokeRect(trapRect.x, trapRect.y, trapRect.width, trapRect.height);
      trySetLineDash(ctx, []);

      // 目標點十字準心（對應 GDD 第 5 節「在紀錄點上方標記十字」）
      if (hasLinePathApi(ctx)) {
        const crossArm = Math.max(8, Math.round(Math.min(trapRect.width, trapRect.height) * 0.35));
        ctx.lineWidth = OUTLINE_LINE_WIDTH;
        ctx.strokeStyle = BOSS_VISUAL_COLORS.trapCrosshairStroke;
        ctx.beginPath();
        ctx.moveTo(center.x - crossArm, center.y);
        ctx.lineTo(center.x + crossArm, center.y);
        ctx.moveTo(center.x, center.y - crossArm);
        ctx.lineTo(center.x, center.y + crossArm);
        ctx.stroke();
      }
    } else {
      ctx.fillStyle = BOSS_VISUAL_COLORS.activeHitboxFill;
      ctx.strokeStyle = BOSS_VISUAL_COLORS.activeHitboxStroke;
      ctx.lineWidth = OUTLINE_LINE_WIDTH;
      ctx.fillRect(trapRect.x, trapRect.y, trapRect.width, trapRect.height);
      ctx.strokeRect(trapRect.x, trapRect.y, trapRect.width, trapRect.height);
    }
  }
}

/** 繪製木樁 Boss 本體、朝向指示、頭頂血條標籤與連三段突進預兆／判定框（唯讀讀取 state.boss）。 */
function drawBossEntityAndDashOverlay(
  ctx: CanvasRenderingContext2D,
  state: SimState,
  viewport: CameraViewport,
  config: TunablesConfig,
): void {
  const b = state.boss;
  const bossRect = projectAabbToScreenRect(getBossBox(b), viewport);
  const bodyColors = resolveBossBodyColors(b.phase);

  // 1. Boss 本體碰撞盒色塊
  ctx.lineWidth = OUTLINE_LINE_WIDTH;
  ctx.fillStyle = bodyColors.fillStyle;
  ctx.strokeStyle = bodyColors.strokeStyle;
  ctx.fillRect(bossRect.x, bossRect.y, bossRect.width, bossRect.height);
  ctx.strokeRect(bossRect.x, bossRect.y, bossRect.width, bossRect.height);

  // 2. Boss 朝向指示塊
  const visorW = Math.max(5, Math.round(bossRect.width * 0.24));
  const visorH = Math.max(6, Math.round(bossRect.height * 0.12));
  const visorX = b.facing === 1 ? bossRect.x + bossRect.width - visorW - 4 : bossRect.x + 4;
  const visorY = bossRect.y + Math.round(bossRect.height * 0.16);
  ctx.fillStyle = BOSS_VISUAL_COLORS.facingFill;
  ctx.fillRect(visorX, visorY, visorW, visorH);

  // 3. 連三段突進（triple_dash）前搖紅光閃 3 下＋方向箭頭 / 判定中前方實心紅框
  if (b.currentMove === 'triple_dash' && b.phase !== 'dead') {
    const spec = getBossMoveSpec('triple_dash', config);
    const dashBoxRect = projectAabbToScreenRect(computeTripleDashBox(b, config), viewport);

    if (b.phase === 'telegraph' || b.phase === 'segment_gap') {
      // 前搖期間紅光規律閃爍 3 下（確定性相位，零 Math.random；phaseFrame 幀末遞增為 1..telegraphFrames，減 1 對齊 0 起算避免末幀多閃 1F）
      const blinkPeriod = Math.max(
        2,
        divFloor(Math.max(BOSS_DASH_FLASH_BLINKS * 2, spec.telegraphFrames), BOSS_DASH_FLASH_BLINKS),
      );
      const blinkTick = b.phaseFrame > 0 ? b.phaseFrame - 1 : 0;
      const isFlashOn =
        b.phase === 'telegraph' && blinkTick % blinkPeriod < divFloor(blinkPeriod, 2);

      if (isFlashOn) {
        ctx.fillStyle = BOSS_VISUAL_COLORS.dashFlashFill;
        ctx.strokeStyle = BOSS_VISUAL_COLORS.dashFlashStroke;
        ctx.lineWidth = OUTLINE_LINE_WIDTH + 1;
        ctx.fillRect(bossRect.x - 3, bossRect.y - 3, bossRect.width + 6, bossRect.height + 6);
        ctx.strokeRect(bossRect.x - 3, bossRect.y - 3, bossRect.width + 6, bossRect.height + 6);
      }

      // 前方突進警示虛線框
      trySetLineDash(ctx, BOSS_TELEGRAPH_DASH_PATTERN);
      ctx.lineWidth = OUTLINE_LINE_WIDTH;
      ctx.strokeStyle = BOSS_VISUAL_COLORS.telegraphAreaStroke;
      ctx.strokeRect(dashBoxRect.x, dashBoxRect.y, dashBoxRect.width, dashBoxRect.height);
      trySetLineDash(ctx, []);

      // 前進方向箭頭
      if (hasLinePathApi(ctx)) {
        const midY = bossRect.y + divFloor(bossRect.height, 2);
        const startX = b.facing === 1 ? bossRect.x + bossRect.width + 4 : bossRect.x - 4;
        const arrowLen = Math.max(24, Math.round(36 * viewport.scaleX));
        const endX = startX + b.facing * arrowLen;
        const headLen = Math.max(8, Math.round(10 * viewport.scaleX));

        ctx.lineWidth = OUTLINE_LINE_WIDTH + 1;
        ctx.strokeStyle = BOSS_VISUAL_COLORS.dashArrowStroke;
        ctx.beginPath();
        ctx.moveTo(startX, midY);
        ctx.lineTo(endX, midY);
        ctx.moveTo(endX, midY);
        ctx.lineTo(endX - b.facing * headLen, midY - headLen);
        ctx.moveTo(endX, midY);
        ctx.lineTo(endX - b.facing * headLen, midY + headLen);
        ctx.stroke();
      }
    } else if (b.phase === 'active') {
      ctx.fillStyle = BOSS_VISUAL_COLORS.activeHitboxFill;
      ctx.strokeStyle = BOSS_VISUAL_COLORS.activeHitboxStroke;
      ctx.lineWidth = OUTLINE_LINE_WIDTH;
      ctx.fillRect(dashBoxRect.x, dashBoxRect.y, dashBoxRect.width, dashBoxRect.height);
      ctx.strokeRect(dashBoxRect.x, dashBoxRect.y, dashBoxRect.width, dashBoxRect.height);
    }
  }

  // 4. Boss 頭頂精簡血條與階段文字（世界空間跟隨 Boss）
  const barY = bossRect.y - BOSS_OVERHEAD_BAR_OFFSET_Y;
  const hpRatio = b.maxHp > 0 ? Math.max(0, Math.min(1, b.hp / b.maxHp)) : 0;
  ctx.fillStyle = BOSS_VISUAL_COLORS.hpBarBg;
  ctx.fillRect(bossRect.x, barY, bossRect.width, BOSS_OVERHEAD_BAR_HEIGHT);
  ctx.fillStyle =
    b.phase === 'dead' ? BOSS_VISUAL_COLORS.hpBarDeadFill : BOSS_VISUAL_COLORS.hpBarFill;
  ctx.fillRect(
    bossRect.x,
    barY,
    Math.round(bossRect.width * hpRatio),
    BOSS_OVERHEAD_BAR_HEIGHT,
  );

  const hud = buildBossHudDescriptor(state);
  ctx.font = BOSS_OVERHEAD_FONT;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  ctx.fillStyle =
    b.phase === 'dead'
      ? BOSS_VISUAL_COLORS.hudDeadText
      : b.phase === 'recovery'
        ? BOSS_VISUAL_COLORS.hudRecoveryText
        : BOSS_VISUAL_COLORS.hudPhaseText;
  ctx.fillText(hud.statusText, bossRect.x + divFloor(bossRect.width, 2), barY - 3);
}

/** 繪製螢幕空間頂部 Boss 血條與當前招式／階段 HUD（嚴格唯讀不回寫狀態）。 */
function drawBossHud(
  ctx: CanvasRenderingContext2D,
  state: SimState,
  canvasWidth: number,
): void {
  const hud = buildBossHudDescriptor(state);
  const panelWidth = Math.min(BOSS_HUD_WIDTH, Math.max(200, canvasWidth - 24));
  const panelX = Math.max(
    HUD_PANEL_X + HUD_PANEL_WIDTH + 12,
    divFloor(canvasWidth - panelWidth, 2),
  );
  const panelY = BOSS_HUD_TOP_Y;

  // 底板
  ctx.lineWidth = 1;
  ctx.fillStyle = BOSS_VISUAL_COLORS.hudPanelFill;
  ctx.strokeStyle = BOSS_VISUAL_COLORS.hudPanelBorder;
  ctx.fillRect(panelX, panelY, panelWidth, BOSS_HUD_HEIGHT);
  ctx.strokeRect(panelX, panelY, panelWidth, BOSS_HUD_HEIGHT);

  // 左側標題（BOSS HP/40）與右側招式／階段標籤
  ctx.font = BOSS_HUD_TITLE_FONT;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillStyle = BOSS_VISUAL_COLORS.hudTitleText;
  ctx.fillText(hud.hpText, panelX + BOSS_HUD_PADDING, panelY + 8);

  ctx.font = BOSS_HUD_STATUS_FONT;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'top';
  ctx.fillStyle =
    hud.phase === 'dead'
      ? BOSS_VISUAL_COLORS.hudDeadText
      : hud.phase === 'recovery'
        ? BOSS_VISUAL_COLORS.hudRecoveryText
        : BOSS_VISUAL_COLORS.hudPhaseText;
  ctx.fillText(hud.statusText, panelX + panelWidth - BOSS_HUD_PADDING, panelY + 9);

  // 血條槽與當前血量填充
  const barX = panelX + BOSS_HUD_PADDING;
  const barY = panelY + BOSS_HUD_HEIGHT - BOSS_HUD_BAR_HEIGHT - 10;
  const barWidth = panelWidth - BOSS_HUD_PADDING * 2;
  ctx.fillStyle = BOSS_VISUAL_COLORS.hpBarBg;
  ctx.fillRect(barX, barY, barWidth, BOSS_HUD_BAR_HEIGHT);
  ctx.fillStyle =
    hud.phase === 'dead' ? BOSS_VISUAL_COLORS.hpBarDeadFill : BOSS_VISUAL_COLORS.hpBarFill;
  ctx.fillRect(barX, barY, Math.round(barWidth * hud.hpRatio), BOSS_HUD_BAR_HEIGHT);
  ctx.strokeStyle = BOSS_VISUAL_COLORS.hudPanelBorder;
  ctx.strokeRect(barX, barY, barWidth, BOSS_HUD_BAR_HEIGHT);
}

/**
 * 繪製戰鬥、紀錄點、木樁 Boss、預兆與判定框、換位空間折疊與三段平 A 漸進斬擊弧（純讀取 state 與 world，絕不回寫）。
 */
function drawCombatVisuals(
  ctx: CanvasRenderingContext2D,
  state: SimState,
  world: WorldData,
  canvasWidth: number,
  canvasHeight: number,
  viewport: CameraViewport,
  feedback: VisualFeedbackState | null,
  config: TunablesConfig,
): void {
  // 0. Boss 場地範圍預兆／判定底層（地板掃擊帶、抹點震波警戒圈、落點陷阱）
  drawBossGroundTelegraphAndHitbox(ctx, state, world, viewport, config);

  // 1. 換位空間折疊殘留視覺（8F 青色剝離殘影框 ＋ 10F 雙向折疊光束）
  if (feedback !== null) {
    drawSwapFoldPersistence(ctx, feedback, viewport);
  }

  // 2. 場上紀錄點與剩餘次數顯示
  drawMarkers(ctx, state, world, canvasWidth, canvasHeight, viewport);

  // 2b. 木樁 Boss 本體、朝向、頭頂血條與連三段突進預兆／判定框
  drawBossEntityAndDashOverlay(ctx, state, viewport, config);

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
  const renderConfig = options?.config ?? DEFAULT_RENDER_CONFIG;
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
      drawCombatVisuals(
        ctx,
        state,
        world,
        canvasWidth,
        canvasHeight,
        viewport,
        feedbackState,
        renderConfig,
      );
      drawMarkerHud(ctx, state);
      drawBossHud(ctx, state, canvasWidth);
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

  const renderConfig = options?.config ?? DEFAULT_RENDER_CONFIG;
  drawDarkBackgroundAndGrid(ctx, world, width, height, viewport);
  drawHighContrastTerrain(ctx, world, width, height, viewport);
  drawCombatVisuals(ctx, state, world, width, height, viewport, null, renderConfig);
  drawMarkerHud(ctx, state);
  drawBossHud(ctx, state, width);
  return viewport;
}

export { FEEDBACK_VISUAL_COLORS };
