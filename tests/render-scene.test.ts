// tests/render-scene.test.ts｜修正驗收：白盒地形（地板、2 座平台、左右牆）以正確像素基準繪製，且與玩家對齊。
// 使用假 CanvasRenderingContext2D 記錄 fillRect／strokeRect 呼叫與當下 fillStyle／strokeStyle；不依賴 DOM。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { WHITEBOX_COLORS } from '../src/render/canvas';
import { buildTerrainRenderDescriptors, drawSceneFrame } from '../src/render/scene';
import { parseTunablesJson, type TunablesConfig } from '../src/sim/config';
import { createInitialSimState, type SimState } from '../src/sim/state';
import { createRoomFromConfig, type WorldData } from '../src/sim/world';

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
}

/** 建立只記錄矩形呼叫的假 2D 上下文。 */
function createFakeContext(): { ctx: CanvasRenderingContext2D; calls: RectCall[] } {
  const calls: RectCall[] = [];
  const fake = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: 'start',
    textBaseline: 'alphabetic',
    fillRect(x: number, y: number, w: number, h: number) {
      calls.push({ op: 'fillRect', x, y, w, h, fillStyle: fake.fillStyle, strokeStyle: fake.strokeStyle });
    },
    strokeRect(x: number, y: number, w: number, h: number) {
      calls.push({ op: 'strokeRect', x, y, w, h, fillStyle: fake.fillStyle, strokeStyle: fake.strokeStyle });
    },
    fillText() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
  };
  return { ctx: fake as unknown as CanvasRenderingContext2D, calls };
}

function loadConfig(): TunablesConfig {
  return parseTunablesJson(readFileSync(resolve(root, 'config/tunables.json'), 'utf8'));
}

/** 以既有工廠建立世界與初始狀態；出生點設在地板頂面（腳底貼地）。 */
function buildInitial(): { config: TunablesConfig; world: WorldData; state: SimState } {
  const config = loadConfig();
  const world = createRoomFromConfig(config);
  const spawn = {
    x: config.room.floor.x + config.room.walls[0].width * 4,
    y: config.room.floor.y - config.player.hitbox.height,
  };
  const state = createInitialSimState(config, TEST_SEED, spawn, world);
  return { config, world, state };
}

function inCanvas(x: number, y: number, w: number, h: number): boolean {
  return x >= 0 && y >= 0 && x + w <= CANVAS_WIDTH && y + h <= CANVAS_HEIGHT;
}

describe('白盒場景渲染：地形以像素基準繪製', () => {
  it('地板、2 座平台、左右牆皆以正寬高繪製於畫布範圍內（灰底黑框）', () => {
    const { world, state } = buildInitial();
    const { ctx, calls } = createFakeContext();

    drawSceneFrame(ctx, state, world, CANVAS_WIDTH, CANVAS_HEIGHT);

    // 第一筆為白色背景清除
    expect(calls[0]).toMatchObject({
      op: 'fillRect',
      x: 0,
      y: 0,
      w: CANVAS_WIDTH,
      h: CANVAS_HEIGHT,
      fillStyle: WHITEBOX_COLORS.background,
    });

    const terrain = buildTerrainRenderDescriptors(world, CANVAS_WIDTH, CANVAS_HEIGHT);
    expect(terrain.filter((t) => t.kind === 'floor')).toHaveLength(1);
    expect(terrain.filter((t) => t.kind === 'platform')).toHaveLength(2);
    expect(terrain.filter((t) => t.kind === 'wall')).toHaveLength(2);

    const terrainFills = calls.filter(
      (c) => c.op === 'fillRect' && c.fillStyle === WHITEBOX_COLORS.terrainFill,
    );
    const terrainStrokes = calls.filter(
      (c) => c.op === 'strokeRect' && c.strokeStyle === WHITEBOX_COLORS.terrainOutline,
    );
    expect(terrainFills).toHaveLength(world.solids.length);
    expect(terrainStrokes).toHaveLength(world.solids.length);

    for (const t of terrain) {
      expect(t.width).toBeGreaterThan(0);
      expect(t.height).toBeGreaterThan(0);
      expect(inCanvas(t.x, t.y, t.width, t.height)).toBe(true);
      // 實際有以相同矩形 fillRect 灰色地形
      expect(terrainFills).toContainEqual(
        expect.objectContaining({ x: t.x, y: t.y, w: t.width, h: t.height }),
      );
    }

    for (const c of terrainFills) {
      expect(c.w).toBeGreaterThan(0);
      expect(c.h).toBeGreaterThan(0);
      expect(inCanvas(c.x, c.y, c.w, c.h)).toBe(true);
    }
  });

  it('地形像素座標對應 config.room（1200×600 畫布 1:1）', () => {
    const { config, world } = buildInitial();
    const terrain = buildTerrainRenderDescriptors(world, CANVAS_WIDTH, CANVAS_HEIGHT);
    const floor = terrain.find((t) => t.kind === 'floor');
    expect(floor).toEqual(
      expect.objectContaining({
        x: config.room.floor.x / 256,
        y: config.room.floor.y / 256,
        width: config.room.floor.width / 256,
        height: config.room.floor.height / 256,
      }),
    );
    const platforms = terrain.filter((t) => t.kind === 'platform');
    expect(platforms[0].y).not.toBe(platforms[1].y);
    const walls = terrain.filter((t) => t.kind === 'wall');
    expect(walls[0].x).toBe(0);
    expect(walls[1].x + walls[1].width).toBe(CANVAS_WIDTH);
  });

  it('地板頂邊與玩家腳底對齊（不歸零）', () => {
    const { world, state } = buildInitial();
    const { ctx, calls } = createFakeContext();

    drawSceneFrame(ctx, state, world, CANVAS_WIDTH, CANVAS_HEIGHT);

    const floor = buildTerrainRenderDescriptors(world, CANVAS_WIDTH, CANVAS_HEIGHT).find(
      (t) => t.kind === 'floor',
    );
    expect(floor).toBeDefined();
    expect(floor!.y).toBeGreaterThan(0);

    // 玩家矩形：非背景、非地形色的 fillRect 中，尺寸等於玩家像素尺寸者
    const playerW = state.player.width / 256;
    const playerH = state.player.height / 256;
    const playerFill = calls.find(
      (c) =>
        c.op === 'fillRect' &&
        c.fillStyle !== WHITEBOX_COLORS.background &&
        c.fillStyle !== WHITEBOX_COLORS.terrainFill &&
        c.w === playerW &&
        c.h === playerH,
    );
    expect(playerFill).toBeDefined();
    expect(playerFill!.w).toBeGreaterThan(0);
    expect(playerFill!.h).toBeGreaterThan(0);
    expect(playerFill!.y + playerFill!.h).toBe(floor!.y);
  });

  it('渲染不回寫模擬狀態與世界幾何', () => {
    const { world, state } = buildInitial();
    const stateSnapshot = JSON.stringify(state);
    const worldSnapshot = JSON.stringify(world);
    const { ctx } = createFakeContext();

    drawSceneFrame(ctx, state, world, CANVAS_WIDTH, CANVAS_HEIGHT);

    expect(JSON.stringify(state)).toBe(stateSnapshot);
    expect(JSON.stringify(world)).toBe(worldSnapshot);
  });
});
