// src/render/feedback.ts｜T-11C 原創換位向視覺回饋（純渲染層內部狀態，零 Math.random，絕不回寫 SimState）。
// 涵蓋三大回饋系統：
// 1. 定向拉扯微震（Directional Kick）：平 A 順揮刀推 3px、換位沿原位→目標點拉扯 4px、受擊沿擊退震 6px（確定性單次衰減回彈）。
// 2. 換位空間折疊視覺：8F 漸隱青色剝離殘影框、10F 漸隱雙向折疊光束（核心亮線＋雙向箭頭）、4F 傳送收縮對焦框（F1–2 原位／F3–4 目標鎖定）。
// 3. 三段平 A 漸進斬擊弧：第 1 段薄冷白、第 2 段厚亮青、第 3 段金色重斬寬弧＋微推光暈。

import type { ActiveMeleeDirection, AttackHitbox, MeleePhase } from '../sim/hitbox';
import type { Facing, PlayerStateKind, SimState } from '../sim/state';
import type { Aabb } from '../sim/world';
import {
  fixedPointToScreen,
  projectAabbToScreenRect,
  type CameraViewport,
  type ScreenRect,
} from './camera';

/** 定向拉扯微震振幅常數（畫布像素，確定性單次衰減回彈）。 */
export const KICK_AMPLITUDE_PX = {
  melee: 3,
  swap: 4,
  hurt: 6,
} as const;

/** 定向拉扯微震衰減持續幀數（60Hz 視覺幀）。 */
const KICK_DURATION_FRAMES = {
  melee: 6,
  swap: 8,
  hurt: 10,
} as const;

/** 換位空間折疊視覺持續幀數（60Hz 視覺幀）。 */
export const SWAP_FOLD_DURATIONS = {
  originAfterimageFrames: 8,
  foldBeamFrames: 10,
} as const;

/** 單次視覺補幀上限，避免異常跳幀一次清空所有回饋。 */
const MAX_FEEDBACK_STEP_FRAMES = 5;

/** 場上同時保留的空間折疊特效上限（對應雙點快速連續換位）。 */
const MAX_ACTIVE_FOLD_EFFECTS = 4;

/** 換位空間折疊與三段平 A 斬擊弧色票。 */
export const FEEDBACK_VISUAL_COLORS = {
  /** 8F 青色剝離殘影框 RGB（搭配動態 alpha 漸隱）。 */
  peelCyanRgb: '34, 211, 238',
  /** 10F 雙向折疊光束外層光暈 RGB。 */
  beamGlowRgb: '56, 189, 248',
  /** 10F 雙向折疊光束核心亮線 RGB。 */
  beamCoreRgb: '224, 242, 254',
  /** 雙向折疊光束：原位→目標點（玩家去向）箭頭 RGB。 */
  beamForwardArrowRgb: '34, 211, 238',
  /** 雙向折疊光束：目標點→原位（紀錄點回位）箭頭 RGB。 */
  beamReturnArrowRgb: '192, 132, 252',
  /** 4F 收縮對焦框：F1–2 原位受擊框高亮色。 */
  focusOriginStroke: '#f472b6',
  focusOriginAccent: '#fdf2f8',
  /** 4F 收縮對焦框：F3–4 目標點鎖定受擊框高亮色。 */
  focusTargetStroke: '#38bdf8',
  focusTargetAccent: '#fde047',
  /** 平 A 第 1 段：薄冷白斬擊弧。 */
  slashCombo1Outer: '#dbeafe',
  slashCombo1Core: '#ffffff',
  /** 平 A 第 2 段：厚亮青斬擊弧。 */
  slashCombo2Outer: '#22d3ee',
  slashCombo2Core: '#ecfeff',
  /** 平 A 第 3 段：金色重斬寬弧＋微推光暈。 */
  slashCombo3Aura: 'rgba(250, 204, 21, 0.32)',
  slashCombo3Outer: '#facc15',
  slashCombo3Core: '#fef9c3',
} as const;

/** 定向拉扯微震純視覺狀態（確定性單次衰減回彈，零隨機）。 */
export interface DirectionalKickState {
  dirX: number;
  dirY: number;
  amplitudePx: number;
  remainingFrames: number;
  totalFrames: number;
}

/** 原位 8F 漸隱青色剝離殘影框。 */
export interface SwapPeelAfterimage {
  /** 換位原位之定點世界碰撞盒（不可變快照）。 */
  readonly box: Aabb;
  remainingFrames: number;
  readonly totalFrames: number;
}

/** 原位 ↔ 目標點 10F 漸隱雙向折疊光束。 */
export interface SwapFoldBeam {
  /** 原位中心（定點整數）。 */
  readonly originX: number;
  readonly originY: number;
  /** 目標點中心（定點整數；第 3 幀推擠後更新為實際落點中心）。 */
  targetX: number;
  targetY: number;
  remainingFrames: number;
  readonly totalFrames: number;
}

/** 渲染器閉包內部保存的全部視覺回饋狀態（不屬於 SimState、絕不回寫模擬狀態）。 */
export interface VisualFeedbackState {
  initialized: boolean;
  lastFrame: number;
  lastPlayerState: PlayerStateKind;
  lastHp: number;
  lastTriggeredAttackId: number;
  lastMeleePhase: MeleePhase;
  lastSwapMovedToTarget: boolean;
  lastSwapOriginBox: Aabb | null;
  lastSwapTargetBox: Aabb | null;
  kick: DirectionalKickState;
  peelAfterimages: SwapPeelAfterimage[];
  foldBeams: SwapFoldBeam[];
}

/** 建立乾淨的視覺回饋狀態（存在渲染器閉包內部）。 */
export function createVisualFeedbackState(): VisualFeedbackState {
  return {
    initialized: false,
    lastFrame: -1,
    lastPlayerState: 'Idle',
    lastHp: 0,
    lastTriggeredAttackId: 0,
    lastMeleePhase: 'none',
    lastSwapMovedToTarget: false,
    lastSwapOriginBox: null,
    lastSwapTargetBox: null,
    kick: {
      dirX: 0,
      dirY: 0,
      amplitudePx: 0,
      remainingFrames: 0,
      totalFrames: 1,
    },
    peelAfterimages: [],
    foldBeams: [],
  };
}

/** 將二維向量正規化為單位向量（零向量時回退至 fallback）。 */
function normalizeDirection(
  dx: number,
  dy: number,
  fallbackX: number,
  fallbackY: number,
): { readonly x: number; readonly y: number } {
  const length = Math.hypot(dx, dy);
  if (length > 0) {
    return { x: dx / length, y: dy / length };
  }
  const fbLen = Math.hypot(fallbackX, fallbackY);
  if (fbLen > 0) {
    return { x: fallbackX / fbLen, y: fallbackY / fbLen };
  }
  return { x: 1, y: 0 };
}

/** 計算目前定向微震之有效振幅（單次二次方緩出回彈，無隨機震盪）。 */
export function computeCurrentKickOffset(kick: DirectionalKickState): {
  readonly x: number;
  readonly y: number;
  readonly magnitude: number;
} {
  if (kick.remainingFrames <= 0 || kick.totalFrames <= 0 || kick.amplitudePx <= 0) {
    return { x: 0, y: 0, magnitude: 0 };
  }
  const ratio = kick.remainingFrames / kick.totalFrames;
  // 單次確定性衰減曲線（t^2）：首幀達完整振幅，逐幀平滑回彈歸零
  const magnitude = kick.amplitudePx * ratio * ratio;
  return {
    x: kick.dirX * magnitude,
    y: kick.dirY * magnitude,
    magnitude,
  };
}

/** 觸發一次定向拉扯微震（僅當新振幅不小於當前剩餘振幅時覆寫，避免弱回饋蓋掉受擊重震）。 */
function triggerDirectionalKick(
  feedback: VisualFeedbackState,
  dirX: number,
  dirY: number,
  amplitudePx: number,
  durationFrames: number,
): void {
  const current = computeCurrentKickOffset(feedback.kick);
  if (amplitudePx < current.magnitude) {
    return;
  }
  const unit = normalizeDirection(dirX, dirY, 1, 0);
  feedback.kick.dirX = unit.x;
  feedback.kick.dirY = unit.y;
  feedback.kick.amplitudePx = amplitudePx;
  feedback.kick.remainingFrames = durationFrames;
  feedback.kick.totalFrames = durationFrames;
}

/** 依平 A 方向與玩家朝向求揮刀推力單位向量。 */
function getMeleeKickDirection(
  direction: ActiveMeleeDirection | 'none',
  facing: Facing,
): { readonly x: number; readonly y: number } {
  if (direction === 'up') {
    return { x: 0, y: -1 };
  }
  if (direction === 'down') {
    return { x: 0, y: 1 };
  }
  return { x: facing, y: 0 };
}

/** 取得 AABB 中心點（定點整數近似中心，供光束連線使用）。 */
function boxCenterFixed(box: Aabb): { readonly x: number; readonly y: number } {
  return {
    x: box.x + Math.floor(box.width / 2),
    y: box.y + Math.floor(box.height / 2),
  };
}

/** 生成或刷新原位 8F 青色剝離殘影框。 */
function spawnOrRefreshPeelAfterimage(feedback: VisualFeedbackState, originBox: Aabb): void {
  const existing = feedback.peelAfterimages.find(
    (item) => item.box.x === originBox.x && item.box.y === originBox.y,
  );
  if (existing !== undefined) {
    existing.remainingFrames = SWAP_FOLD_DURATIONS.originAfterimageFrames;
    return;
  }
  feedback.peelAfterimages.push({
    box: {
      x: originBox.x,
      y: originBox.y,
      width: originBox.width,
      height: originBox.height,
    },
    remainingFrames: SWAP_FOLD_DURATIONS.originAfterimageFrames,
    totalFrames: SWAP_FOLD_DURATIONS.originAfterimageFrames,
  });
  if (feedback.peelAfterimages.length > MAX_ACTIVE_FOLD_EFFECTS) {
    feedback.peelAfterimages.shift();
  }
}

/** 生成或刷新原位 ↔ 目標點 10F 雙向折疊光束。 */
function spawnOrRefreshFoldBeam(
  feedback: VisualFeedbackState,
  originBox: Aabb,
  targetBox: Aabb,
): void {
  const originCenter = boxCenterFixed(originBox);
  const targetCenter = boxCenterFixed(targetBox);
  const existing = feedback.foldBeams.find(
    (item) => item.originX === originCenter.x && item.originY === originCenter.y,
  );
  if (existing !== undefined) {
    existing.targetX = targetCenter.x;
    existing.targetY = targetCenter.y;
    existing.remainingFrames = SWAP_FOLD_DURATIONS.foldBeamFrames;
    return;
  }
  feedback.foldBeams.push({
    originX: originCenter.x,
    originY: originCenter.y,
    targetX: targetCenter.x,
    targetY: targetCenter.y,
    remainingFrames: SWAP_FOLD_DURATIONS.foldBeamFrames,
    totalFrames: SWAP_FOLD_DURATIONS.foldBeamFrames,
  });
  if (feedback.foldBeams.length > MAX_ACTIVE_FOLD_EFFECTS) {
    feedback.foldBeams.shift();
  }
}

/** 推進既有視覺計時器（僅依模擬幀差推進，確保高更新率螢幕與暫停狀態不加速倒數）。 */
function tickFeedbackTimers(feedback: VisualFeedbackState, deltaFrames: number): void {
  if (deltaFrames <= 0) {
    return;
  }

  if (feedback.kick.remainingFrames > 0) {
    feedback.kick.remainingFrames = Math.max(0, feedback.kick.remainingFrames - deltaFrames);
  }

  for (let i = feedback.peelAfterimages.length - 1; i >= 0; i--) {
    const item = feedback.peelAfterimages[i];
    item.remainingFrames -= deltaFrames;
    if (item.remainingFrames <= 0) {
      feedback.peelAfterimages.splice(i, 1);
    }
  }

  for (let i = feedback.foldBeams.length - 1; i >= 0; i--) {
    const beam = feedback.foldBeams[i];
    beam.remainingFrames -= deltaFrames;
    if (beam.remainingFrames <= 0) {
      feedback.foldBeams.splice(i, 1);
    }
  }
}

/**
 * 唯讀觀測本幀 SimState，更新渲染器內部視覺回饋狀態（定向微震、換位空間折疊殘影／光束）。
 * 嚴格保證：完全不修改 state 或其任何子物件，不使用 Math.random。
 */
export function updateVisualFeedback(
  feedback: VisualFeedbackState,
  state: SimState,
): { readonly kickX: number; readonly kickY: number } {
  const p = state.player;
  const isReset = !feedback.initialized || state.frame < feedback.lastFrame;

  if (isReset) {
    feedback.initialized = true;
    feedback.lastFrame = state.frame;
    feedback.lastPlayerState = p.state;
    feedback.lastHp = p.hp;
    feedback.lastTriggeredAttackId = 0;
    feedback.lastMeleePhase = p.melee.phase;
    feedback.lastSwapMovedToTarget = p.swap.movedToTarget;
    feedback.lastSwapOriginBox = null;
    feedback.lastSwapTargetBox = null;
    feedback.kick.remainingFrames = 0;
    feedback.peelAfterimages.length = 0;
    feedback.foldBeams.length = 0;

    // 若初始化當幀已處於 Swap／MeleeAttack／HurtStun，補捉初始視覺回饋
    if (p.state === 'Swap') {
      const originBox: Aabb = {
        x: p.swap.originX,
        y: p.swap.originY,
        width: p.width,
        height: p.height,
      };
      const targetBox: Aabb = p.swap.movedToTarget
        ? { x: p.x, y: p.y, width: p.width, height: p.height }
        : { x: p.swap.targetX, y: p.swap.targetY, width: p.width, height: p.height };
      feedback.lastSwapOriginBox = originBox;
      feedback.lastSwapTargetBox = targetBox;
      spawnOrRefreshPeelAfterimage(feedback, originBox);
      spawnOrRefreshFoldBeam(feedback, originBox, targetBox);
      const originCenter = boxCenterFixed(originBox);
      const targetCenter = boxCenterFixed(targetBox);
      triggerDirectionalKick(
        feedback,
        targetCenter.x - originCenter.x,
        targetCenter.y - originCenter.y,
        KICK_AMPLITUDE_PX.swap,
        KICK_DURATION_FRAMES.swap,
      );
    } else if (p.state === 'MeleeAttack' && p.melee.phase === 'active' && p.melee.attackInstanceId > 0) {
      feedback.lastTriggeredAttackId = p.melee.attackInstanceId;
      const dir = getMeleeKickDirection(p.melee.direction, p.facing);
      triggerDirectionalKick(
        feedback,
        dir.x,
        dir.y,
        KICK_AMPLITUDE_PX.melee,
        KICK_DURATION_FRAMES.melee,
      );
    } else if (p.state === 'HurtStun') {
      const dir = normalizeDirection(p.vx, p.vy, -p.facing, 0);
      triggerDirectionalKick(
        feedback,
        dir.x,
        dir.y,
        KICK_AMPLITUDE_PX.hurt,
        KICK_DURATION_FRAMES.hurt,
      );
    }

    const offset = computeCurrentKickOffset(feedback.kick);
    return { kickX: offset.x, kickY: offset.y };
  }

  // 1. 推進既有特效與微震倒數
  const rawDelta = state.frame - feedback.lastFrame;
  const deltaFrames = rawDelta > 0 ? Math.min(rawDelta, MAX_FEEDBACK_STEP_FRAMES) : 0;
  tickFeedbackTimers(feedback, deltaFrames);

  // 2. 偵測受擊（扣血或進入 HurtStun）：沿擊退方向震 6px 回彈
  const tookDamage = p.hp < feedback.lastHp;
  const enteredHurt = p.state === 'HurtStun' && feedback.lastPlayerState !== 'HurtStun';
  if (tookDamage || enteredHurt) {
    let kbX = p.vx;
    let kbY = p.vy;
    if (kbX === 0 && kbY === 0) {
      if (p.swap.pendingKnockbackDir !== 0) {
        kbX = p.swap.pendingKnockbackDir;
        kbY = -0.5;
      } else {
        kbX = -p.facing;
        kbY = 0;
      }
    }
    triggerDirectionalKick(
      feedback,
      kbX,
      kbY,
      KICK_AMPLITUDE_PX.hurt,
      KICK_DURATION_FRAMES.hurt,
    );
  }

  // 3. 偵測換位（進入 Swap、第 3 幀移至目標點、換位完成）：空間折疊視覺＋4px 拉扯微震
  const enteredSwap = p.state === 'Swap' && feedback.lastPlayerState !== 'Swap';
  const swapLandedOnTarget =
    p.state === 'Swap' && p.swap.movedToTarget && !feedback.lastSwapMovedToTarget;
  const completedSwap =
    p.state !== 'Swap' &&
    feedback.lastPlayerState === 'Swap' &&
    feedback.lastSwapMovedToTarget &&
    feedback.lastSwapOriginBox !== null &&
    feedback.lastSwapTargetBox !== null;

  if (enteredSwap) {
    const originBox: Aabb = {
      x: p.swap.originX,
      y: p.swap.originY,
      width: p.width,
      height: p.height,
    };
    const targetBox: Aabb = p.swap.movedToTarget
      ? { x: p.x, y: p.y, width: p.width, height: p.height }
      : { x: p.swap.targetX, y: p.swap.targetY, width: p.width, height: p.height };
    feedback.lastSwapOriginBox = originBox;
    feedback.lastSwapTargetBox = targetBox;
    spawnOrRefreshPeelAfterimage(feedback, originBox);
    spawnOrRefreshFoldBeam(feedback, originBox, targetBox);
    const originCenter = boxCenterFixed(originBox);
    const targetCenter = boxCenterFixed(targetBox);
    triggerDirectionalKick(
      feedback,
      targetCenter.x - originCenter.x,
      targetCenter.y - originCenter.y,
      KICK_AMPLITUDE_PX.swap,
      KICK_DURATION_FRAMES.swap,
    );
  } else if (swapLandedOnTarget) {
    const originBox: Aabb = {
      x: p.swap.originX,
      y: p.swap.originY,
      width: p.width,
      height: p.height,
    };
    const targetBox: Aabb = { x: p.x, y: p.y, width: p.width, height: p.height };
    feedback.lastSwapOriginBox = originBox;
    feedback.lastSwapTargetBox = targetBox;
    spawnOrRefreshPeelAfterimage(feedback, originBox);
    spawnOrRefreshFoldBeam(feedback, originBox, targetBox);
    const originCenter = boxCenterFixed(originBox);
    const targetCenter = boxCenterFixed(targetBox);
    triggerDirectionalKick(
      feedback,
      targetCenter.x - originCenter.x,
      targetCenter.y - originCenter.y,
      KICK_AMPLITUDE_PX.swap,
      KICK_DURATION_FRAMES.swap,
    );
  } else if (completedSwap) {
    const originBox = feedback.lastSwapOriginBox!;
    const targetBox = feedback.lastSwapTargetBox!;
    spawnOrRefreshPeelAfterimage(feedback, originBox);
    spawnOrRefreshFoldBeam(feedback, originBox, targetBox);
  }

  if (p.state === 'Swap' && p.swap.movedToTarget) {
    feedback.lastSwapTargetBox = { x: p.x, y: p.y, width: p.width, height: p.height };
  }

  // 4. 偵測平 A 揮刀判定啟動：順揮刀方向推 3px 回彈
  if (
    p.state === 'MeleeAttack' &&
    p.melee.phase === 'active' &&
    p.melee.attackInstanceId > 0 &&
    p.melee.attackInstanceId !== feedback.lastTriggeredAttackId
  ) {
    feedback.lastTriggeredAttackId = p.melee.attackInstanceId;
    const dir = getMeleeKickDirection(p.melee.direction, p.facing);
    triggerDirectionalKick(
      feedback,
      dir.x,
      dir.y,
      KICK_AMPLITUDE_PX.melee,
      KICK_DURATION_FRAMES.melee,
    );
  }

  // 更新上一幀觀測快照
  feedback.lastFrame = state.frame;
  feedback.lastPlayerState = p.state;
  feedback.lastHp = p.hp;
  feedback.lastMeleePhase = p.melee.phase;
  feedback.lastSwapMovedToTarget = p.swap.movedToTarget;
  if (p.state !== 'Swap') {
    feedback.lastSwapOriginBox = null;
    feedback.lastSwapTargetBox = null;
  }

  const offset = computeCurrentKickOffset(feedback.kick);
  return { kickX: offset.x, kickY: offset.y };
}

/** 檢查 Canvas 上下文是否具備路徑線段 API（相容精簡測試 mock）。 */
function hasPathApi(ctx: CanvasRenderingContext2D): boolean {
  return (
    typeof ctx.beginPath === 'function' &&
    typeof ctx.moveTo === 'function' &&
    typeof ctx.lineTo === 'function' &&
    typeof ctx.stroke === 'function'
  );
}

/** 檢查 Canvas 上下文是否具備弧線 API（相容精簡測試 mock）。 */
function hasArcApi(ctx: CanvasRenderingContext2D): boolean {
  return (
    typeof ctx.beginPath === 'function' &&
    typeof ctx.arc === 'function' &&
    typeof ctx.stroke === 'function'
  );
}

/** 繪製小箭頭標記（V 字箭頭，用於雙向折疊光束方向指示）。 */
function drawArrowChevron(
  ctx: CanvasRenderingContext2D,
  tipX: number,
  tipY: number,
  dirX: number,
  dirY: number,
  size: number,
  strokeStyle: string,
  lineWidth: number,
): void {
  if (!hasPathApi(ctx)) {
    return;
  }
  const perpX = -dirY;
  const perpY = dirX;
  const backX = tipX - dirX * size;
  const backY = tipY - dirY * size;
  const wing = size * 0.65;

  ctx.lineWidth = lineWidth;
  ctx.strokeStyle = strokeStyle;
  ctx.beginPath();
  ctx.moveTo(backX + perpX * wing, backY + perpY * wing);
  ctx.lineTo(tipX, tipY);
  ctx.lineTo(backX - perpX * wing, backY - perpY * wing);
  ctx.stroke();
}

/**
 * 繪製換位空間折疊殘留視覺：
 * 1. 原位 8F 漸隱青色剝離殘影框（含剝離外擴框線）；
 * 2. 原位 ↔ 目標點 10F 漸隱雙向折疊光束（外層光暈＋核心亮線＋雙向箭頭標記）。
 */
export function drawSwapFoldPersistence(
  ctx: CanvasRenderingContext2D,
  feedback: VisualFeedbackState,
  viewport: CameraViewport,
): void {
  // 1. 8F 漸隱青色剝離殘影框
  for (let i = 0; i < feedback.peelAfterimages.length; i++) {
    const ghost = feedback.peelAfterimages[i];
    if (ghost.remainingFrames <= 0) {
      continue;
    }
    const alpha = Math.max(0, Math.min(1, ghost.remainingFrames / ghost.totalFrames));
    const rect = projectAabbToScreenRect(ghost.box, viewport);
    const peelExpand = Math.round((1 - alpha) * 6);

    // 內層漸隱青色主體
    ctx.fillStyle = `rgba(${FEEDBACK_VISUAL_COLORS.peelCyanRgb}, ${(0.28 * alpha).toFixed(3)})`;
    ctx.fillRect(rect.x, rect.y, rect.width, rect.height);

    // 實線主外框
    ctx.lineWidth = 2;
    ctx.strokeStyle = `rgba(${FEEDBACK_VISUAL_COLORS.peelCyanRgb}, ${(0.95 * alpha).toFixed(3)})`;
    ctx.strokeRect(rect.x, rect.y, rect.width, rect.height);

    // 外擴剝離輪廓框（呈現空間剝離感）
    ctx.lineWidth = 1;
    ctx.strokeStyle = `rgba(${FEEDBACK_VISUAL_COLORS.peelCyanRgb}, ${(0.55 * alpha).toFixed(3)})`;
    ctx.strokeRect(
      rect.x - peelExpand,
      rect.y - peelExpand,
      rect.width + peelExpand * 2,
      rect.height + peelExpand * 2,
    );
  }

  // 2. 10F 漸隱雙向折疊光束（核心亮線＋方向標記／雙向箭頭）
  if (!hasPathApi(ctx)) {
    return;
  }

  for (let i = 0; i < feedback.foldBeams.length; i++) {
    const beam = feedback.foldBeams[i];
    if (beam.remainingFrames <= 0) {
      continue;
    }
    const alpha = Math.max(0, Math.min(1, beam.remainingFrames / beam.totalFrames));
    const start = fixedPointToScreen(beam.originX, beam.originY, viewport);
    const end = fixedPointToScreen(beam.targetX, beam.targetY, viewport);

    // 外層柔光束
    ctx.lineWidth = 2 + 5 * alpha;
    ctx.strokeStyle = `rgba(${FEEDBACK_VISUAL_COLORS.beamGlowRgb}, ${(0.34 * alpha).toFixed(3)})`;
    ctx.beginPath();
    ctx.moveTo(start.x, start.y);
    ctx.lineTo(end.x, end.y);
    ctx.stroke();

    // 核心亮線
    ctx.lineWidth = 1 + 2 * alpha;
    ctx.strokeStyle = `rgba(${FEEDBACK_VISUAL_COLORS.beamCoreRgb}, ${(0.95 * alpha).toFixed(3)})`;
    ctx.beginPath();
    ctx.moveTo(start.x, start.y);
    ctx.lineTo(end.x, end.y);
    ctx.stroke();

    // 雙向箭頭標記（原位→目標點青色前進箭頭 ＋ 目標點→原位紫色換回箭頭）
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const dist = Math.hypot(dx, dy);
    if (dist >= 16) {
      const ux = dx / dist;
      const uy = dy / dist;
      const arrowSize = Math.max(6, Math.min(12, Math.round(dist * 0.08)));

      // 前進箭頭（於 65% 處指向目標點）
      const fwdX = start.x + dx * 0.65;
      const fwdY = start.y + dy * 0.65;
      drawArrowChevron(
        ctx,
        fwdX,
        fwdY,
        ux,
        uy,
        arrowSize,
        `rgba(${FEEDBACK_VISUAL_COLORS.beamForwardArrowRgb}, ${(0.95 * alpha).toFixed(3)})`,
        2,
      );

      // 換回箭頭（於 35% 處指向原位，視覺化雙向空間互換）
      const retX = start.x + dx * 0.35;
      const retY = start.y + dy * 0.35;
      drawArrowChevron(
        ctx,
        retX,
        retY,
        -ux,
        -uy,
        arrowSize,
        `rgba(${FEEDBACK_VISUAL_COLORS.beamReturnArrowRgb}, ${(0.9 * alpha).toFixed(3)})`,
        2,
      );
    }
  }
}

/** 繪製四角收縮對焦角標（清楚標示目前生效受擊框）。 */
function drawCornerBrackets(
  ctx: CanvasRenderingContext2D,
  rect: ScreenRect,
  pad: number,
  armLength: number,
  strokeStyle: string,
  lineWidth: number,
): void {
  const left = rect.x - pad;
  const top = rect.y - pad;
  const right = rect.x + rect.width + pad;
  const bottom = rect.y + rect.height + pad;

  if (!hasPathApi(ctx)) {
    ctx.lineWidth = lineWidth;
    ctx.strokeStyle = strokeStyle;
    ctx.strokeRect(left, top, right - left, bottom - top);
    return;
  }

  ctx.lineWidth = lineWidth;
  ctx.strokeStyle = strokeStyle;
  ctx.beginPath();
  // 左上角
  ctx.moveTo(left, top + armLength);
  ctx.lineTo(left, top);
  ctx.lineTo(left + armLength, top);
  // 右上角
  ctx.moveTo(right - armLength, top);
  ctx.lineTo(right, top);
  ctx.lineTo(right, top + armLength);
  // 右下角
  ctx.moveTo(right, bottom - armLength);
  ctx.lineTo(right, bottom);
  ctx.lineTo(right - armLength, bottom);
  // 左下角
  ctx.moveTo(left + armLength, bottom);
  ctx.lineTo(left, bottom);
  ctx.lineTo(left, bottom - armLength);
  ctx.stroke();
}

/**
 * 繪製 4F 換位傳送期間之「收縮對焦框」：
 * - F1–2（!swap.movedToTarget）：高亮原位框並逐幀向內收縮（受擊框仍在原位）。
 * - F3–4（swap.movedToTarget）：切換高亮目標點鎖定框並緊密鎖定（受擊框已切換至目標點）。
 */
export function drawSwapFocusFrame(
  ctx: CanvasRenderingContext2D,
  state: SimState,
  originRect: ScreenRect,
  targetRect: ScreenRect,
): void {
  if (state.player.state !== 'Swap') {
    return;
  }

  const isTargetPhase = state.player.swap.movedToTarget;
  const activeRect = isTargetPhase ? targetRect : originRect;
  const stateFrame = state.player.stateFrame;

  // step 於幀末已遞增 stateFrame，故渲染看到的值即為傳送第幾幀（F1 = 1 … F4 = 4）：
  // F1 -> pad 14, F2 -> pad 6；F3 -> pad 12, F4 -> pad 4
  const pad = isTargetPhase ? (stateFrame <= 3 ? 12 : 4) : stateFrame <= 1 ? 14 : 6;
  const armLength = Math.max(6, Math.round(Math.min(activeRect.width, activeRect.height) * 0.35));

  const primaryStroke = isTargetPhase
    ? FEEDBACK_VISUAL_COLORS.focusTargetStroke
    : FEEDBACK_VISUAL_COLORS.focusOriginStroke;
  const accentStroke = isTargetPhase
    ? FEEDBACK_VISUAL_COLORS.focusTargetAccent
    : FEEDBACK_VISUAL_COLORS.focusOriginAccent;

  // 外層收縮對焦框
  ctx.lineWidth = 2;
  ctx.strokeStyle = primaryStroke;
  ctx.strokeRect(
    activeRect.x - pad,
    activeRect.y - pad,
    activeRect.width + pad * 2,
    activeRect.height + pad * 2,
  );

  // 高亮四角對焦角標，直接視覺化受擊框所在位置
  drawCornerBrackets(ctx, activeRect, Math.max(2, pad - 2), armLength, accentStroke, 2);
}

/** 依平 A 方向與玩家朝向計算斬擊弧幾何（圓心、半徑、起訖角與微推偏移）。 */
function computeSlashArcGeometry(
  playerRect: ScreenRect,
  hitboxRect: ScreenRect,
  direction: ActiveMeleeDirection,
  facing: Facing,
): {
  readonly cx: number;
  readonly cy: number;
  readonly radius: number;
  readonly startAngle: number;
  readonly endAngle: number;
  readonly pushX: number;
  readonly pushY: number;
} {
  const playerCenterX = playerRect.x + playerRect.width / 2;
  const playerCenterY = playerRect.y + playerRect.height / 2;

  if (direction === 'up') {
    const radius = Math.max(12, Math.round(hitboxRect.height * 0.72));
    return {
      cx: playerCenterX,
      cy: playerRect.y + Math.round(playerRect.height * 0.25),
      radius,
      startAngle: -Math.PI * 0.88,
      endAngle: -Math.PI * 0.12,
      pushX: 0,
      pushY: -4,
    };
  }

  if (direction === 'down') {
    const radius = Math.max(12, Math.round(hitboxRect.height * 0.72));
    return {
      cx: playerCenterX,
      cy: playerRect.y + Math.round(playerRect.height * 0.75),
      radius,
      startAngle: Math.PI * 0.12,
      endAngle: Math.PI * 0.88,
      pushX: 0,
      pushY: 4,
    };
  }

  // 橫劈（左／右）
  const radius = Math.max(14, Math.round(hitboxRect.width * 0.78));
  if (facing === 1) {
    return {
      cx: playerRect.x + Math.round(playerRect.width * 0.6),
      cy: playerCenterY,
      radius,
      startAngle: -Math.PI * 0.36,
      endAngle: Math.PI * 0.36,
      pushX: 5,
      pushY: 0,
    };
  }

  return {
    cx: playerRect.x + Math.round(playerRect.width * 0.4),
    cy: playerCenterY,
    radius,
    startAngle: Math.PI * 0.64,
    endAngle: Math.PI * 1.36,
    pushX: -5,
    pushY: 0,
  };
}

/**
 * 繪製三段平 A 漸進斬擊弧（純讀取 hitbox 與 playerRect，不修改狀態）：
 * - 第 1 段：薄冷白斬擊弧
 * - 第 2 段：厚亮青斬擊弧
 * - 第 3 段：金色重斬寬弧＋微推光暈
 */
export function drawProgressiveMeleeSlashArc(
  ctx: CanvasRenderingContext2D,
  hitbox: AttackHitbox,
  playerRect: ScreenRect,
  hitboxRect: ScreenRect,
  facing: Facing,
): void {
  if (!hasArcApi(ctx)) {
    return;
  }

  const geom = computeSlashArcGeometry(playerRect, hitboxRect, hitbox.direction, facing);
  const comboStep = hitbox.comboStep;

  if (comboStep >= 3) {
    // 第 3 段：金色重斬寬弧＋微推光暈
    ctx.lineWidth = 16;
    ctx.strokeStyle = FEEDBACK_VISUAL_COLORS.slashCombo3Aura;
    ctx.beginPath();
    ctx.arc(
      geom.cx + geom.pushX,
      geom.cy + geom.pushY,
      geom.radius + 3,
      geom.startAngle,
      geom.endAngle,
    );
    ctx.stroke();

    ctx.lineWidth = 9;
    ctx.strokeStyle = FEEDBACK_VISUAL_COLORS.slashCombo3Outer;
    ctx.beginPath();
    ctx.arc(geom.cx, geom.cy, geom.radius, geom.startAngle, geom.endAngle);
    ctx.stroke();

    ctx.lineWidth = 3.5;
    ctx.strokeStyle = FEEDBACK_VISUAL_COLORS.slashCombo3Core;
    ctx.beginPath();
    ctx.arc(geom.cx, geom.cy, geom.radius, geom.startAngle, geom.endAngle);
    ctx.stroke();
    return;
  }

  if (comboStep === 2) {
    // 第 2 段：厚亮青斬擊弧
    ctx.lineWidth = 6.5;
    ctx.strokeStyle = FEEDBACK_VISUAL_COLORS.slashCombo2Outer;
    ctx.beginPath();
    ctx.arc(geom.cx, geom.cy, geom.radius, geom.startAngle, geom.endAngle);
    ctx.stroke();

    ctx.lineWidth = 2.5;
    ctx.strokeStyle = FEEDBACK_VISUAL_COLORS.slashCombo2Core;
    ctx.beginPath();
    ctx.arc(geom.cx, geom.cy, geom.radius, geom.startAngle, geom.endAngle);
    ctx.stroke();
    return;
  }

  // 第 1 段：薄冷白斬擊弧
  ctx.lineWidth = 3.5;
  ctx.strokeStyle = FEEDBACK_VISUAL_COLORS.slashCombo1Outer;
  ctx.beginPath();
  ctx.arc(geom.cx, geom.cy, geom.radius, geom.startAngle, geom.endAngle);
  ctx.stroke();

  ctx.lineWidth = 1.5;
  ctx.strokeStyle = FEEDBACK_VISUAL_COLORS.slashCombo1Core;
  ctx.beginPath();
  ctx.arc(geom.cx, geom.cy, geom.radius, geom.startAngle, geom.endAngle);
  ctx.stroke();
}
