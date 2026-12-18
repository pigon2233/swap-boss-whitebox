// tests/render-scene.test.ts｜T-11C 驗收：1.75× 放大跟隨鏡頭與房間邊界夾限、深色調白盒網格背景（#161a24＋64px／256px 格線）、
// 高對比地形與頂部高光邊線、原創換位向視覺回饋（定向拉扯微震、換位空間折疊殘影／雙向光束／4F 收縮對焦框、三段平 A 漸進斬擊弧），
// 以及確定性渲染與絕不回寫 SimState／WorldData（不依賴真實 DOM）。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  computeClampedCameraViewport,
  getRoomBoundsWorldPx,
  projectAabbToScreenRect,
} from '../src/render/camera';
import {
  FEEDBACK_VISUAL_COLORS,
  KICK_AMPLITUDE_PX,
  SWAP_FOLD_DURATIONS,
} from '../src/render/feedback';
import {
  buildMarkerHudDescriptor,
  buildMarkerRenderDescriptors,
  buildTerrainRenderDescriptors,
  createSceneRenderer,
  DEFAULT_CAMERA_ZOOM_PERCENT,
  drawSceneFrame,
  HUD_LEGEND_TEXT,
  MARKER_SLOT_COLORS,
  SCENE_THEME_COLORS,
} from '../src/render/scene';
import { parseTunablesJson, type TunablesConfig } from '../src/sim/config';
import { pxToFixed } from '../src/sim/fixed';
import { hashSimState } from '../src/sim/hash';
import { INPUT_BITS, INPUT_MASK_NONE } from '../src/sim/input';
import { createMarkerPoint } from '../src/sim/marker';
import { createInitialSimState, type SimState } from '../src/sim/state';
import { step } from '../src/sim/step';
import { createRoomFromConfig, type WorldData } from '../src/sim/world';
import { createFakeHitOnPlayer } from './helpers/fake-hit';

const root = fileURLToPath(new URL('..', import.meta.url));

const CANVAS_WIDTH = 1200;
const CANVAS_HEIGHT = 600;
const TEST_SEED = 12345;

interface RectCall {
  readonly op: 'fillRect' | 'strokeRect';
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly fillStyle: string;
  readonly strokeStyle: string;
  readonly lineWidth: number;
}

interface LineCall {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly strokeStyle: string;
  readonly lineWidth: number;
}

interface ArcCall {
  readonly cx: number;
  readonly cy: number;
  readonly radius: number;
  readonly startAngle: number;
  readonly endAngle: number;
  readonly strokeStyle: string;
  readonly lineWidth: number;
}

interface TextCall {
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly fillStyle: string;
}

interface FakeCanvasBundle {
  readonly canvas: HTMLCanvasElement;
  readonly ctx: CanvasRenderingContext2D;
  readonly rectCalls: RectCall[];
  readonly lineCalls: LineCall[];
  readonly arcCalls: ArcCall[];
  readonly textCalls: TextCall[];
  clearCalls(): void;
}

/** 建立可記錄矩形、線段、弧線與文字呼叫的假 Canvas 與 2D 上下文（零 DOM 依賴）。 */
function createFakeCanvas(width = CANVAS_WIDTH, height = CANVAS_HEIGHT): FakeCanvasBundle {
  const rectCalls: RectCall[] = [];
  const lineCalls: LineCall[] = [];
  const arcCalls: ArcCall[] = [];
  const textCalls: TextCall[] = [];

  let pathSegments: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  let pendingArcs: Array<{
    cx: number;
    cy: number;
    radius: number;
    startAngle: number;
    endAngle: number;
  }> = [];
  let cursorX = 0;
  let cursorY = 0;

  const fakeCtx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: 'start',
    textBaseline: 'alphabetic',
    fillRect(x: number, y: number, w: number, h: number): void {
      rectCalls.push({
        op: 'fillRect',
        x,
        y,
        w,
        h,
        fillStyle: fakeCtx.fillStyle,
        strokeStyle: fakeCtx.strokeStyle,
        lineWidth: fakeCtx.lineWidth,
      });
    },
    strokeRect(x: number, y: number, w: number, h: number): void {
      rectCalls.push({
        op: 'strokeRect',
        x,
        y,
        w,
        h,
        fillStyle: fakeCtx.fillStyle,
        strokeStyle: fakeCtx.strokeStyle,
        lineWidth: fakeCtx.lineWidth,
      });
    },
    fillText(text: string, x: number, y: number): void {
      textCalls.push({ text, x, y, fillStyle: fakeCtx.fillStyle });
    },
    beginPath(): void {
      pathSegments = [];
      pendingArcs = [];
    },
    moveTo(x: number, y: number): void {
      cursorX = x;
      cursorY = y;
    },
    lineTo(x: number, y: number): void {
      pathSegments.push({ x1: cursorX, y1: cursorY, x2: x, y2: y });
      cursorX = x;
      cursorY = y;
    },
    arc(cx: number, cy: number, radius: number, startAngle: number, endAngle: number): void {
      pendingArcs.push({ cx, cy, radius, startAngle, endAngle });
    },
    stroke(): void {
      for (let i = 0; i < pathSegments.length; i++) {
        const seg = pathSegments[i];
        lineCalls.push({
          ...seg,
          strokeStyle: fakeCtx.strokeStyle,
          lineWidth: fakeCtx.lineWidth,
        });
      }
      for (let i = 0; i < pendingArcs.length; i++) {
        const arc = pendingArcs[i];
        arcCalls.push({
          ...arc,
          strokeStyle: fakeCtx.strokeStyle,
          lineWidth: fakeCtx.lineWidth,
        });
      }
    },
  };

  const fakeCanvas = {
    width,
    height,
    getContext(kind: string): CanvasRenderingContext2D | null {
      if (kind !== '2d') {
        return null;
      }
      return fakeCtx as unknown as CanvasRenderingContext2D;
    },
  } as unknown as HTMLCanvasElement;

  return {
    canvas: fakeCanvas,
    ctx: fakeCtx as unknown as CanvasRenderingContext2D,
    rectCalls,
    lineCalls,
    arcCalls,
    textCalls,
    clearCalls(): void {
      rectCalls.length = 0;
      lineCalls.length = 0;
      arcCalls.length = 0;
      textCalls.length = 0;
    },
  };
}

/** 深度凍結工具：確保渲染層絕對不會修改任何 SimState／PlayerState／WorldData 欄位。 */
function deepFreeze<T>(obj: T): T {
  if (obj !== null && typeof obj === 'object') {
    Object.freeze(obj);
    for (const value of Object.values(obj as Record<string, unknown>)) {
      deepFreeze(value);
    }
  }
  return obj;
}

function loadConfig(): TunablesConfig {
  return parseTunablesJson(readFileSync(resolve(root, 'config/tunables.json'), 'utf8'));
}

function buildInitial(spawnXOverride?: number, spawnYOverride?: number): {
  config: TunablesConfig;
  world: WorldData;
  state: SimState;
} {
  const config = loadConfig();
  const world = createRoomFromConfig(config);
  const spawn = {
    x: spawnXOverride ?? config.room.floor.x + config.room.walls[0].width * 4,
    y: spawnYOverride ?? config.room.floor.y - config.player.hitbox.height,
  };
  const state = createInitialSimState(config, TEST_SEED, spawn, world);
  return { config, world, state };
}

describe('T-11C 1.75× 放大跟隨鏡頭與房間邊界嚴格夾限', () => {
  it('預設縮放讀取 config.feedback.cameraZoomPercent（175 = 1.75×），並嚴格夾限於 room.bounds 內', () => {
    const { config, world } = buildInitial();
    expect(DEFAULT_CAMERA_ZOOM_PERCENT).toBe(config.feedback.cameraZoomPercent);
    expect(config.feedback.cameraZoomPercent).toBe(175);

    const room = getRoomBoundsWorldPx(world);
    const probeCenters = [
      { x: 0, y: 0 },
      { x: 100, y: 530 },
      { x: room.width / 2, y: room.height / 2 },
      { x: room.width, y: 0 },
      { x: room.width, y: room.height },
      { x: -500, y: 2000 },
    ];

    for (const pt of probeCenters) {
      const vp = computeClampedCameraViewport(
        world,
        CANVAS_WIDTH,
        CANVAS_HEIGHT,
        pt.x,
        pt.y,
        config.feedback.cameraZoomPercent,
        -20,
        20,
      );
      expect(vp.zoomPercent).toBe(175);
      expect(vp.scaleX).toBeCloseTo(1.75, 6);
      expect(vp.scaleY).toBeCloseTo(1.75, 6);
      expect(vp.viewWidth).toBeLessThan(room.width);
      expect(vp.viewHeight).toBeLessThan(room.height);
      // 嚴格夾限於 room.bounds 內，絕不露出房外空白
      expect(vp.viewLeft).toBeGreaterThanOrEqual(room.left - 1e-6);
      expect(vp.viewTop).toBeGreaterThanOrEqual(room.top - 1e-6);
      expect(vp.viewLeft + vp.viewWidth).toBeLessThanOrEqual(room.right + 1e-6);
      expect(vp.viewTop + vp.viewHeight).toBeLessThanOrEqual(room.bottom + 1e-6);
    }
  });

  it('渲染器平滑跟隨玩家中心，且全程夾限於 room.bounds 內並不動模擬碰撞尺寸', () => {
    const { config, world, state: startState } = buildInitial(pxToFixed(500));
    const bundle = createFakeCanvas();
    const renderer = createSceneRenderer(bundle.canvas, CANVAS_WIDTH, CANVAS_HEIGHT, { config });
    const room = getRoomBoundsWorldPx(world);

    let state = startState;
    renderer.draw(deepFreeze(structuredClone(state)), deepFreeze(structuredClone(world)));
    const firstVp = renderer.getVisualSnapshot().viewport!;
    expect(firstVp.scaleX).toBeCloseTo(1.75, 6);
    expect(firstVp.centerX).toBeCloseTo(510, 1);

    // 連續向右奔跑 25 幀，鏡頭平滑跟隨向右推進（不瞬間歸零，也不超界）
    let prevCenterX = firstVp.centerX;
    for (let i = 0; i < 25; i++) {
      state = step(state, INPUT_BITS.RIGHT, config, { world }).state;
      renderer.draw(deepFreeze(structuredClone(state)), deepFreeze(structuredClone(world)));
      const vp = renderer.getVisualSnapshot().viewport!;
      expect(vp.centerX).toBeGreaterThanOrEqual(prevCenterX);
      expect(vp.viewLeft).toBeGreaterThanOrEqual(room.left - 1e-6);
      expect(vp.viewLeft + vp.viewWidth).toBeLessThanOrEqual(room.right + 1e-6);
      expect(vp.viewTop).toBeGreaterThanOrEqual(room.top - 1e-6);
      expect(vp.viewTop + vp.viewHeight).toBeLessThanOrEqual(room.bottom + 1e-6);
      prevCenterX = vp.centerX;
    }

    expect(prevCenterX).toBeGreaterThan(firstVp.centerX);
    // 模擬層玩家碰撞盒維持原始定點尺寸（20×40px）絕不改動
    expect(state.player.width).toBe(config.player.hitbox.width);
    expect(state.player.height).toBe(config.player.hitbox.height);
  });
});

describe('T-11C 深色調白盒網格背景與高對比地形（1.75× 放大繪製）', () => {
  it('繪製深石板底色（#161a24）、64px 細格線／256px 主參考線、高對比地形＋頂部高光邊線，且玩家與地板像素對齊', () => {
    const { config, world, state } = buildInitial(pxToFixed(200));
    const bundle = createFakeCanvas();

    const viewport = drawSceneFrame(bundle.ctx, state, world, CANVAS_WIDTH, CANVAS_HEIGHT, {
      config,
    });

    // 1. 首筆背景清除為深石板色 #161a24
    expect(bundle.rectCalls[0]).toMatchObject({
      op: 'fillRect',
      x: 0,
      y: 0,
      w: CANVAS_WIDTH,
      h: CANVAS_HEIGHT,
      fillStyle: SCENE_THEME_COLORS.background,
    });
    expect(SCENE_THEME_COLORS.background).toBe('#161a24');

    // 2. 64px 細格線與 256px 主參考線皆有繪製，且含垂直與水平線段
    const minorLines = bundle.lineCalls.filter(
      (l) => l.strokeStyle === SCENE_THEME_COLORS.gridMinor,
    );
    const majorLines = bundle.lineCalls.filter(
      (l) => l.strokeStyle === SCENE_THEME_COLORS.gridMajor,
    );
    expect(minorLines.length).toBeGreaterThan(0);
    expect(majorLines.length).toBeGreaterThan(0);
    expect(minorLines.some((l) => l.x1 === l.x2)).toBe(true);
    expect(minorLines.some((l) => l.y1 === l.y2)).toBe(true);
    expect(majorLines.some((l) => l.x1 === l.x2)).toBe(true);
    expect(majorLines.some((l) => l.y1 === l.y2)).toBe(true);

    // 3. 地板、平台、左右牆皆以放大後正寬高繪製，且地板與平台具頂部高光邊線
    const terrain = buildTerrainRenderDescriptors(world, CANVAS_WIDTH, CANVAS_HEIGHT, viewport);
    expect(terrain.filter((t) => t.kind === 'floor')).toHaveLength(1);
    expect(terrain.filter((t) => t.kind === 'platform')).toHaveLength(2);
    expect(terrain.filter((t) => t.kind === 'wall')).toHaveLength(2);

    const floor = terrain.find((t) => t.kind === 'floor')!;
    const rawFloorHeightPx = config.room.floor.height / 256;
    expect(floor.width).toBeGreaterThan(config.room.floor.width / 256);
    expect(floor.height).toBeGreaterThan(rawFloorHeightPx);

    const floorHighlight = bundle.rectCalls.find(
      (c) =>
        c.op === 'fillRect' &&
        c.fillStyle === SCENE_THEME_COLORS.floorTopHighlight &&
        c.y === floor.y,
    );
    expect(floorHighlight).toBeDefined();

    const platformHighlights = bundle.rectCalls.filter(
      (c) => c.op === 'fillRect' && c.fillStyle === SCENE_THEME_COLORS.platformTopHighlight,
    );
    expect(platformHighlights).toHaveLength(2);

    // 4. 玩家以 1.75× 放大尺寸繪製（20×40px → 35×70px），且腳底精確貼合地板頂面
    const expectedPlayerRect = projectAabbToScreenRect(
      {
        x: state.player.x,
        y: state.player.y,
        width: state.player.width,
        height: state.player.height,
      },
      viewport,
    );
    expect(expectedPlayerRect.width).toBe(35);
    expect(expectedPlayerRect.height).toBe(70);
    expect(expectedPlayerRect.y + expectedPlayerRect.height).toBe(floor.y);

    const drawnPlayer = bundle.rectCalls.find(
      (c) =>
        c.op === 'fillRect' &&
        c.x === expectedPlayerRect.x &&
        c.y === expectedPlayerRect.y &&
        c.w === expectedPlayerRect.width &&
        c.h === expectedPlayerRect.height,
    );
    expect(drawnPlayer).toBeDefined();
  });
});

describe('T-11C 原創換位向視覺回饋（定向拉扯微震、換位空間折疊、三段平 A 漸進斬擊弧）', () => {
  it('三段平 A 依段數繪製薄冷白／厚亮青／金色重斬寬弧與微推光暈，觸發 3px 順揮刀微震且絕不回寫狀態', () => {
    const { config, world, state: initial } = buildInitial(pxToFixed(500));
    const bundle = createFakeCanvas();
    const renderer = createSceneRenderer(bundle.canvas, CANVAS_WIDTH, CANVAS_HEIGHT, { config });

    let state = initial;
    renderer.draw(deepFreeze(structuredClone(state)), deepFreeze(structuredClone(world)));

    const seenArcStrokesByCombo = new Map<number, string[]>();
    const seenArcMaxLineWidthByCombo = new Map<number, number>();
    let sawMeleeKick = false;

    const totalMeleeFrames =
      config.melee.startupFrames + config.melee.activeFrames + config.melee.recoveryFrames;

    // 連打三段平 A（在後搖期間預約下一段）
    for (let f = 0; f < totalMeleeFrames * 3 + 4; f++) {
      const shouldAttack =
        f === 0 ||
        f === config.melee.startupFrames + config.melee.activeFrames + 1 ||
        f === totalMeleeFrames + config.melee.startupFrames + config.melee.activeFrames + 1;
      state = step(state, shouldAttack ? INPUT_BITS.ATTACK : INPUT_MASK_NONE, config, {
        world,
      }).state;

      const frozenState = deepFreeze(structuredClone(state));
      const frozenWorld = deepFreeze(structuredClone(world));
      const hashBefore = hashSimState(frozenState);

      bundle.clearCalls();
      renderer.draw(frozenState, frozenWorld);
      expect(hashSimState(frozenState)).toBe(hashBefore);

      if (state.player.activeHitboxes.length > 0) {
        const combo = state.player.activeHitboxes[0].comboStep;
        const strokes = seenArcStrokesByCombo.get(combo) ?? [];
        for (const arc of bundle.arcCalls) {
          strokes.push(arc.strokeStyle);
          const prevMax = seenArcMaxLineWidthByCombo.get(combo) ?? 0;
          if (arc.lineWidth > prevMax) {
            seenArcMaxLineWidthByCombo.set(combo, arc.lineWidth);
          }
        }
        seenArcStrokesByCombo.set(combo, strokes);

        const snap = renderer.getVisualSnapshot();
        if (snap.kickOffsetX > 0 && snap.kickOffsetX <= KICK_AMPLITUDE_PX.melee + 1e-6) {
          sawMeleeKick = true;
        }
      }
    }

    // 第 1 段薄冷白、第 2 段厚亮青、第 3 段金色重斬寬弧＋微推光暈
    expect(seenArcStrokesByCombo.get(1)).toContain(FEEDBACK_VISUAL_COLORS.slashCombo1Outer);
    expect(seenArcStrokesByCombo.get(2)).toContain(FEEDBACK_VISUAL_COLORS.slashCombo2Outer);
    expect(seenArcStrokesByCombo.get(3)).toContain(FEEDBACK_VISUAL_COLORS.slashCombo3Outer);
    expect(seenArcStrokesByCombo.get(3)).toContain(FEEDBACK_VISUAL_COLORS.slashCombo3Aura);

    // 三段斬擊弧寬度逐段遞增
    expect(seenArcMaxLineWidthByCombo.get(2)!).toBeGreaterThan(
      seenArcMaxLineWidthByCombo.get(1)!,
    );
    expect(seenArcMaxLineWidthByCombo.get(3)!).toBeGreaterThan(
      seenArcMaxLineWidthByCombo.get(2)!,
    );
    expect(sawMeleeKick).toBe(true);
  });

  it('換位繪製 F1–2 原位／F3–4 目標收縮對焦框、8F 青色剝離殘影與 10F 雙向折疊光束＋4px 方向拉扯，且絕不回寫狀態', () => {
    const { config, world, state: initial } = buildInitial(pxToFixed(420));
    const bundle = createFakeCanvas();
    const renderer = createSceneRenderer(bundle.canvas, CANVAS_WIDTH, CANVAS_HEIGHT, { config });

    let state = initial;
    renderer.draw(deepFreeze(structuredClone(state)), deepFreeze(structuredClone(world)));

    // 1. 放紀錄點（腳下 x=420）
    state = step(state, INPUT_BITS.PLACE_MARKER, config, { world }).state;
    renderer.draw(deepFreeze(structuredClone(state)), deepFreeze(structuredClone(world)));

    // 2. 等待放點後搖結束並向右拉開距離
    for (let i = 0; i < config.marker.placeRecoveryFrames + 20; i++) {
      state = step(state, INPUT_BITS.RIGHT, config, { world }).state;
      renderer.draw(deepFreeze(structuredClone(state)), deepFreeze(structuredClone(world)));
    }
    expect(state.markers).toHaveLength(1);

    // 3. 發動換位：F1（原位受擊框，收縮對焦框高亮原位、向左拉扯 4px）
    bundle.clearCalls();
    state = step(state, INPUT_BITS.SWAP_1, config, { world }).state;
    expect(state.player.state).toBe('Swap');
    expect(state.player.swap.movedToTarget).toBe(false);

    const frozenF1 = deepFreeze(structuredClone(state));
    const hashF1 = hashSimState(frozenF1);
    renderer.draw(frozenF1, deepFreeze(structuredClone(world)));
    expect(hashSimState(frozenF1)).toBe(hashF1);

    // F1 高亮原位收縮對焦框
    expect(
      bundle.rectCalls.some(
        (c) => c.op === 'strokeRect' && c.strokeStyle === FEEDBACK_VISUAL_COLORS.focusOriginStroke,
      ),
    ).toBe(true);
    // 沿原位(右側) → 目標點(左側) 方向拉扯 4px
    const snapF1 = renderer.getVisualSnapshot();
    expect(snapF1.kickOffsetX).toBeCloseTo(-KICK_AMPLITUDE_PX.swap, 5);
    expect(snapF1.activePeelAfterimages).toBe(1);
    expect(snapF1.activeFoldBeams).toBe(1);

    // 雙向折疊光束（核心亮線＋青／紫雙向箭頭）
    expect(
      bundle.lineCalls.some((l) => l.strokeStyle.includes(FEEDBACK_VISUAL_COLORS.beamCoreRgb)),
    ).toBe(true);
    expect(
      bundle.lineCalls.some((l) =>
        l.strokeStyle.includes(FEEDBACK_VISUAL_COLORS.beamForwardArrowRgb),
      ),
    ).toBe(true);
    expect(
      bundle.lineCalls.some((l) =>
        l.strokeStyle.includes(FEEDBACK_VISUAL_COLORS.beamReturnArrowRgb),
      ),
    ).toBe(true);

    // 4. F2 → F3（第 3 幀切換至目標點鎖定對焦框）
    state = step(state, INPUT_MASK_NONE, config, { world }).state;
    renderer.draw(deepFreeze(structuredClone(state)), deepFreeze(structuredClone(world)));

    bundle.clearCalls();
    state = step(state, INPUT_MASK_NONE, config, { world }).state;
    expect(state.player.state).toBe('Swap');
    expect(state.player.swap.movedToTarget).toBe(true);
    renderer.draw(deepFreeze(structuredClone(state)), deepFreeze(structuredClone(world)));

    expect(
      bundle.rectCalls.some(
        (c) => c.op === 'strokeRect' && c.strokeStyle === FEEDBACK_VISUAL_COLORS.focusTargetStroke,
      ),
    ).toBe(true);

    // 5. F4 → 第 5 幀換位完成：原位 8F 青色剝離殘影與 10F 光束持續漸隱並在 8F／10F 後消退
    state = step(state, INPUT_MASK_NONE, config, { world }).state;
    renderer.draw(deepFreeze(structuredClone(state)), deepFreeze(structuredClone(world)));

    // 換位完成幀（t = 0）
    bundle.clearCalls();
    state = step(state, INPUT_MASK_NONE, config, { world }).state;
    expect(state.player.state).not.toBe('Swap');
    renderer.draw(deepFreeze(structuredClone(state)), deepFreeze(structuredClone(world)));
    expect(renderer.getVisualSnapshot().activePeelAfterimages).toBe(1);
    expect(renderer.getVisualSnapshot().activeFoldBeams).toBe(1);
    expect(
      bundle.rectCalls.some((c) => c.fillStyle.includes(FEEDBACK_VISUAL_COLORS.peelCyanRgb)),
    ).toBe(true);

    // 推進 7 幀：8F 殘影仍在最後 1F，10F 光束仍在
    for (let i = 0; i < SWAP_FOLD_DURATIONS.originAfterimageFrames - 1; i++) {
      state = step(state, INPUT_MASK_NONE, config, { world }).state;
      renderer.draw(deepFreeze(structuredClone(state)), deepFreeze(structuredClone(world)));
    }
    expect(renderer.getVisualSnapshot().activePeelAfterimages).toBe(1);
    expect(renderer.getVisualSnapshot().activeFoldBeams).toBe(1);

    // 第 8 幀：青色剝離殘影消退歸 0，10F 光束仍在
    state = step(state, INPUT_MASK_NONE, config, { world }).state;
    renderer.draw(deepFreeze(structuredClone(state)), deepFreeze(structuredClone(world)));
    expect(renderer.getVisualSnapshot().activePeelAfterimages).toBe(0);
    expect(renderer.getVisualSnapshot().activeFoldBeams).toBe(1);

    // 再推 2 幀（共 10 幀）：雙向折疊光束消退歸 0
    for (let i = 0; i < SWAP_FOLD_DURATIONS.foldBeamFrames - SWAP_FOLD_DURATIONS.originAfterimageFrames; i++) {
      state = step(state, INPUT_MASK_NONE, config, { world }).state;
      renderer.draw(deepFreeze(structuredClone(state)), deepFreeze(structuredClone(world)));
    }
    expect(renderer.getVisualSnapshot().activeFoldBeams).toBe(0);
  });

  it('受擊沿擊退方向觸發 6px 確定性單次衰減微震，渲染不拋錯且絕不回寫 SimState', () => {
    const { config, world, state: initial } = buildInitial(pxToFixed(600));
    const bundle = createFakeCanvas();
    const renderer = createSceneRenderer(bundle.canvas, CANVAS_WIDTH, CANVAS_HEIGHT, { config });

    let state = initial;
    renderer.draw(deepFreeze(structuredClone(state)), deepFreeze(structuredClone(world)));

    // 攻擊來源位於玩家右側 → 玩家向左上方擊退
    const fakeHit = createFakeHitOnPlayer(state.player, {
      damage: 1,
      attackInstanceId: 9001,
      side: 'right',
      offsetPx: 40,
    });
    state = step(state, INPUT_MASK_NONE, config, { world, damageSources: [fakeHit] }).state;
    expect(state.player.state).toBe('HurtStun');
    expect(state.player.vx).toBeLessThan(0);

    const frozenHurt = deepFreeze(structuredClone(state));
    const hashBefore = hashSimState(frozenHurt);
    renderer.draw(frozenHurt, deepFreeze(structuredClone(world)));
    expect(hashSimState(frozenHurt)).toBe(hashBefore);

    const snap0 = renderer.getVisualSnapshot();
    const mag0 = Math.hypot(snap0.kickOffsetX, snap0.kickOffsetY);
    expect(mag0).toBeCloseTo(KICK_AMPLITUDE_PX.hurt, 5);
    expect(snap0.kickOffsetX).toBeLessThan(0);
    expect(snap0.kickOffsetY).toBeLessThan(0);

    // 後續幀振幅單調遞減（無隨機亂抖）並歸零
    let prevMag = mag0;
    for (let i = 0; i < 12; i++) {
      state = step(state, INPUT_MASK_NONE, config, { world }).state;
      renderer.draw(deepFreeze(structuredClone(state)), deepFreeze(structuredClone(world)));
      const snap = renderer.getVisualSnapshot();
      const mag = Math.hypot(snap.kickOffsetX, snap.kickOffsetY);
      expect(mag).toBeLessThanOrEqual(prevMag + 1e-6);
      prevMag = mag;
    }
    expect(prevMag).toBe(0);
  });

  it('相同模擬序列交給兩組獨立渲染器繪製結果 100% 一致（確定性、零 Math.random），且相容精簡 Mock Context', () => {
    const { config, world, state: initial } = buildInitial(pxToFixed(500));

    const runTrace = () => {
      const bundle = createFakeCanvas();
      const renderer = createSceneRenderer(bundle.canvas, CANVAS_WIDTH, CANVAS_HEIGHT, { config });
      let s = initial;
      const inputs = [
        INPUT_BITS.PLACE_MARKER,
        ...Array<number>(config.marker.placeRecoveryFrames + 4).fill(INPUT_BITS.RIGHT),
        INPUT_BITS.ATTACK,
        INPUT_MASK_NONE,
        INPUT_MASK_NONE,
        INPUT_BITS.SWAP_1,
        INPUT_MASK_NONE,
        INPUT_MASK_NONE,
        INPUT_MASK_NONE,
        INPUT_MASK_NONE,
      ];
      for (let i = 0; i < inputs.length; i++) {
        s = step(s, inputs[i], config, { world }).state;
        renderer.draw(s, world);
      }
      return {
        rects: bundle.rectCalls,
        lines: bundle.lineCalls,
        arcs: bundle.arcCalls,
      };
    };

    const runA = runTrace();
    const runB = runTrace();
    expect(runA).toEqual(runB);

    // 精簡 mock ctx（僅 fillRect／strokeRect／fillText）呼叫 drawSceneFrame 不拋錯
    const minimalCtx = {
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      font: '',
      textAlign: 'left',
      textBaseline: 'alphabetic',
      fillRect(): void {},
      strokeRect(): void {},
      fillText(): void {},
    } as unknown as CanvasRenderingContext2D;
    expect(() =>
      drawSceneFrame(minimalCtx, initial, world, CANVAS_WIDTH, CANVAS_HEIGHT, { config }),
    ).not.toThrow();
  });
});


describe('T-11D 白盒重置（R）與對焦框收縮回歸', () => {
  /** 放點 → 向右跑開 → 發動換位至第 3 幀，留下殘影、光束與微震。 */
  function buildMidSwapRenderer() {
    const { config, world, state: initial } = buildInitial(pxToFixed(420));
    const bundle = createFakeCanvas();
    const renderer = createSceneRenderer(bundle.canvas, CANVAS_WIDTH, CANVAS_HEIGHT, { config });
    let state = initial;
    const advance = (mask: number): void => {
      state = step(state, mask, config, { world }).state;
      renderer.draw(state, world);
    };
    renderer.draw(state, world);
    advance(INPUT_BITS.PLACE_MARKER);
    for (let i = 0; i < config.marker.placeRecoveryFrames + 60; i++) advance(INPUT_BITS.RIGHT);
    return { config, world, bundle, renderer, initial, advance, getState: () => state };
  }

  it('換位中與換位後任一幀按 R：殘影、光束、微震立即清空，鏡頭直接對齊出生點', () => {
    for (let swapFrames = 1; swapFrames <= 7; swapFrames++) {
      const t = buildMidSwapRenderer();
      t.advance(INPUT_BITS.SWAP_1);
      for (let i = 1; i < swapFrames; i++) t.advance(INPUT_MASK_NONE);
      expect(t.renderer.getVisualSnapshot().activeFoldBeams).toBe(1);

      t.advance(INPUT_BITS.RESET);
      const snap = t.renderer.getVisualSnapshot();
      expect(snap.activePeelAfterimages).toBe(0);
      expect(snap.activeFoldBeams).toBe(0);
      expect(Math.hypot(snap.kickOffsetX, snap.kickOffsetY)).toBe(0);

      const fresh = createSceneRenderer(
        createFakeCanvas().canvas,
        CANVAS_WIDTH,
        CANVAS_HEIGHT,
        { config: t.config },
      );
      fresh.draw(t.getState(), t.world);
      expect(snap.viewport).toEqual(fresh.getVisualSnapshot().viewport);
    }
  });

  it('同一畫面補跑多步、R 已放開時仍能辨識重置並清空換位殘留', () => {
    const t = buildMidSwapRenderer();
    t.advance(INPUT_BITS.SWAP_1);
    let s = step(t.getState(), INPUT_BITS.RESET, t.config, { world: t.world }).state;
    s = step(s, INPUT_MASK_NONE, t.config, { world: t.world }).state;
    t.renderer.draw(s, t.world);
    const snap = t.renderer.getVisualSnapshot();
    expect(snap.activePeelAfterimages).toBe(0);
    expect(snap.activeFoldBeams).toBe(0);
  });

  it('重置後 AttackInstanceID 回到 1，第一刀仍觸發揮刀微震；按住 R 不會反覆重置鏡頭', () => {
    const { config, world, state: initial } = buildInitial(pxToFixed(500));
    const renderer = createSceneRenderer(createFakeCanvas().canvas, CANVAS_WIDTH, CANVAS_HEIGHT, {
      config,
    });
    let state = initial;
    const advance = (mask: number): void => {
      state = step(state, mask, config, { world }).state;
      renderer.draw(state, world);
    };
    const swingAndGetKick = (held: number): number => {
      let peak = 0;
      for (let f = 0; f <= config.melee.startupFrames; f++) {
        advance(f === 0 ? held | INPUT_BITS.ATTACK : held);
        peak = Math.max(peak, renderer.getVisualSnapshot().kickOffsetX);
      }
      return peak;
    };
    renderer.draw(state, world);
    expect(swingAndGetKick(INPUT_MASK_NONE)).toBeCloseTo(KICK_AMPLITUDE_PX.melee, 5);
    for (let f = 0; f < 20; f++) advance(INPUT_MASK_NONE);

    advance(INPUT_BITS.RESET);
    expect(swingAndGetKick(INPUT_BITS.RESET)).toBeCloseTo(KICK_AMPLITUDE_PX.melee, 5);
  });

  it('死亡自動重置：鏡頭對齊出生點且受擊微震不殘留', () => {
    const { config, world, state: initial } = buildInitial(pxToFixed(420));
    const renderer = createSceneRenderer(createFakeCanvas().canvas, CANVAS_WIDTH, CANVAS_HEIGHT, {
      config,
    });
    let state = initial;
    for (let f = 0; f < 60; f++) {
      state = step(state, INPUT_BITS.RIGHT, config, { world }).state;
      renderer.draw(state, world);
    }
    const centerBefore = renderer.getVisualSnapshot().viewport!.centerX;
    const lethal = createFakeHitOnPlayer(state.player, {
      damage: config.player.hp,
      attackInstanceId: 77,
    });
    state = step(state, INPUT_MASK_NONE, config, { world, damageSources: [lethal] }).state;
    renderer.draw(state, world);
    expect(state.player.state).toBe('Dead');
    while (state.player.state === 'Dead') {
      state = step(state, INPUT_MASK_NONE, config, { world }).state;
      renderer.draw(state, world);
    }
    const snap = renderer.getVisualSnapshot();
    expect(snap.viewport!.centerX).toBeLessThan(centerBefore);
    expect(snap.viewport!.centerX).toBeCloseTo(
      (initial.player.x + initial.player.width / 2) / 256,
      5,
    );
    expect(snap.kickOffsetX).toBe(0);
  });

  it('4F 對焦框確實逐幀收縮：F1 > F2（原位）、F3 > F4（目標點）', () => {
    const t = buildMidSwapRenderer();
    const widths: number[] = [];
    for (let f = 1; f <= t.config.swap.teleportFrames; f++) {
      t.bundle.clearCalls();
      t.advance(f === 1 ? INPUT_BITS.SWAP_1 : INPUT_MASK_NONE);
      const stroke = t.getState().player.swap.movedToTarget
        ? FEEDBACK_VISUAL_COLORS.focusTargetStroke
        : FEEDBACK_VISUAL_COLORS.focusOriginStroke;
      const frames = t.bundle.rectCalls.filter(
        (c) => c.op === 'strokeRect' && c.strokeStyle === stroke,
      );
      expect(frames).toHaveLength(1);
      widths.push(frames[0].w);
    }
    expect(widths[0]).toBeGreaterThan(widths[1]);
    expect(widths[2]).toBeGreaterThan(widths[3]);
  });
});

describe('T-11F 固定雙槽位高對比視覺與角落 HUD（src/render/scene.ts）', () => {
  it('紀錄點依 #1（亮青）與 #2（亮紫羅蘭）高對比著色並標註 #1 ×N／#2 ×N，HUD 顯示雙槽狀態與操作圖例且絕不回寫狀態', () => {
    const { config, world, state: initial } = buildInitial(pxToFixed(320));
    const floorTopY = config.room.floor.y;
    const bundle = createFakeCanvas();

    // 1. 空場狀態：HUD 顯示兩個空槽與操作圖例
    const emptyHud = buildMarkerHudDescriptor(initial);
    expect(emptyHud.slots[0].text).toBe('#1 [I] 空');
    expect(emptyHud.slots[0].active).toBe(false);
    expect(emptyHud.slots[1].text).toBe('#2 [O] 空');
    expect(emptyHud.slots[1].active).toBe(false);
    expect(emptyHud.legendText).toBe('U 放點｜I/1 傳#1｜O/2 傳#2');
    expect(HUD_LEGEND_TEXT).toBe('U 放點｜I/1 傳#1｜O/2 傳#2');

    // 2. 雙槽皆放點（#1 ×2、#2 ×1）：驗證高對比槽位色票、#1/#2 標記、HUD 即時狀態與唯讀不回寫
    const bothState: SimState = {
      ...initial,
      nextMarkerId: 3,
      markers: [
        createMarkerPoint(1, pxToFixed(360), floorTopY, 2, 10, 1),
        createMarkerPoint(2, pxToFixed(580), floorTopY, 1, 20, 2),
      ],
    };
    const frozenState = deepFreeze(structuredClone(bothState));
    const frozenWorld = deepFreeze(structuredClone(world));
    const hashBefore = hashSimState(frozenState);

    const descriptors = buildMarkerRenderDescriptors(
      frozenState,
      frozenWorld,
      CANVAS_WIDTH,
      CANVAS_HEIGHT,
    );
    expect(descriptors).toHaveLength(2);
    expect(descriptors[0]).toMatchObject({
      slot: 1,
      label: '#1 ×2',
      fillStyle: '#22d3ee',
      strokeStyle: '#67e8f9',
    });
    expect(descriptors[1]).toMatchObject({
      slot: 2,
      label: '#2 ×1',
      fillStyle: '#c084fc',
      strokeStyle: '#e879f9',
    });

    bundle.clearCalls();
    drawSceneFrame(bundle.ctx, frozenState, frozenWorld, CANVAS_WIDTH, CANVAS_HEIGHT, { config });

    // 場上 #1 與 #2 色塊皆以對應槽位高對比色繪製
    expect(
      bundle.rectCalls.some((c) => c.op === 'fillRect' && c.fillStyle === MARKER_SLOT_COLORS[1].fill),
    ).toBe(true);
    expect(
      bundle.rectCalls.some((c) => c.op === 'fillRect' && c.fillStyle === MARKER_SLOT_COLORS[2].fill),
    ).toBe(true);

    // 場上標註與角落 HUD 文字皆完整繪製
    const texts = bundle.textCalls.map((t) => t.text);
    expect(texts).toContain('#1 ×2');
    expect(texts).toContain('#2 ×1');
    expect(texts).toContain('#1 [I] ×2');
    expect(texts).toContain('#2 [O] ×1');
    expect(texts).toContain('U 放點｜I/1 傳#1｜O/2 傳#2');

    // 嚴格唯讀不回寫
    expect(hashSimState(frozenState)).toBe(hashBefore);

    // 3. 僅剩 #2（#1 耗盡後不改號）：HUD 顯示 #1 [I] 空、#2 [O] ×1，場上標記仍為 #2 ×1
    const onlySlot2State: SimState = {
      ...initial,
      nextMarkerId: 3,
      markers: [createMarkerPoint(2, pxToFixed(580), floorTopY, 1, 20, 2)],
    };
    const hudOnly2 = buildMarkerHudDescriptor(onlySlot2State);
    expect(hudOnly2.slots[0].text).toBe('#1 [I] 空');
    expect(hudOnly2.slots[1].text).toBe('#2 [O] ×1');
    bundle.clearCalls();
    drawSceneFrame(bundle.ctx, onlySlot2State, world, CANVAS_WIDTH, CANVAS_HEIGHT, { config });
    const textsOnly2 = bundle.textCalls.map((t) => t.text);
    expect(textsOnly2).toContain('#2 ×1');
    expect(textsOnly2).toContain('#1 [I] 空');
    expect(textsOnly2).toContain('#2 [O] ×1');
    expect(textsOnly2).not.toContain('#1 ×1');
  });
});
