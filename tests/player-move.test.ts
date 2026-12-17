// tests/player-move.test.ts｜T-04 驗收：玩家基礎平台移動（左右加減速、重力、滿跳、可變跳躍截斷、跳躍緩衝、土狼時間、貼牆滑落與蹬牆跳、確定性重播）。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseTunablesJson, type TunablesConfig } from '../src/sim/config';
import { pxToFixed } from '../src/sim/fixed';
import { hashSimState } from '../src/sim/hash';
import { INPUT_BITS, INPUT_MASK_NONE, type InputMask } from '../src/sim/input';
import {
  extractStateTransitions,
  formatStateTransitionLines,
  type StateTransitionLogEntry,
} from '../src/sim/log';
import { isPlayerWallSliding } from '../src/sim/player';
import { createInitialSimState, type SimState } from '../src/sim/state';
import { step } from '../src/sim/step';
import {
  createAabb,
  createRoomBounds,
  createSolidRect,
  createWorld,
  type WorldData,
} from '../src/sim/world';

const root = fileURLToPath(new URL('..', import.meta.url));
const goldenRaw = readFileSync(resolve(root, 'tests/fixtures/golden-tunables.json'), 'utf8');
const goldenConfig = parseTunablesJson(goldenRaw);

/** 建立寬敞的測試用白盒場地（平地、左右牆壁與高架平台，天花板夠高不擋滿跳）。 */
function createTestWorld(): {
  world: WorldData;
  floorTopY: number;
  platformTopY: number;
  platformRightX: number;
  rightWallLeftX: number;
  leftWallRightX: number;
} {
  const bounds = createRoomBounds(0, 0, pxToFixed(1200), pxToFixed(600));
  const floorTopY = pxToFixed(550);
  const floor = createSolidRect(
    'floor',
    'floor',
    createAabb(0, floorTopY, pxToFixed(1200), pxToFixed(50)),
  );

  // 高架平台：x = [100, 300] px，頂面 y = 300 px（下方落差 250px 足夠測試土狼時間與下落）
  const platformTopY = pxToFixed(300);
  const platformRightX = pxToFixed(300);
  const platform = createSolidRect(
    'platform-mid',
    'platform',
    createAabb(pxToFixed(100), platformTopY, pxToFixed(200), pxToFixed(20)),
  );

  // 右側垂直牆面：x = [700, 740] px，y = [100, 550] px
  const rightWallLeftX = pxToFixed(700);
  const rightWall = createSolidRect(
    'wall-right',
    'wall',
    createAabb(rightWallLeftX, pxToFixed(100), pxToFixed(40), pxToFixed(450)),
  );

  // 左側垂直牆面：x = [40, 80] px，y = [100, 550] px
  const leftWallRightX = pxToFixed(80);
  const leftWall = createSolidRect(
    'wall-left',
    'wall',
    createAabb(pxToFixed(40), pxToFixed(100), pxToFixed(40), pxToFixed(450)),
  );

  const world = createWorld(bounds, [floor, platform, rightWall, leftWall]);
  return {
    world,
    floorTopY,
    platformTopY,
    platformRightX,
    rightWallLeftX,
    leftWallRightX,
  };
}

/** 連續推進指定幀數，並收集狀態與狀態轉換日誌。 */
function runFrames(
  initial: SimState,
  masks: readonly InputMask[],
  config: TunablesConfig,
  world: WorldData,
): {
  state: SimState;
  states: SimState[];
  hashes: string[];
  transitions: StateTransitionLogEntry[];
} {
  let current = initial;
  const states: SimState[] = [];
  const hashes: string[] = [];
  const transitions: StateTransitionLogEntry[] = [];

  for (let i = 0; i < masks.length; i++) {
    const res = step(current, masks[i], config, { world });
    current = res.state;
    states.push(current);
    hashes.push(hashSimState(current));
    const frameTransitions = extractStateTransitions(res.events);
    for (let j = 0; j < frameTransitions.length; j++) {
      transitions.push(frameTransitions[j]);
    }
  }

  return { state: current, states, hashes, transitions };
}

describe('玩家地面水平加減速與狀態轉換（GDD 第 10.1 節）', () => {
  it('地面從靜止按住右鍵精確 8 幀加速到最大跑速 1024，且狀態由 Idle 轉為 Run', () => {
    const { world, floorTopY } = createTestWorld();
    const spawnY = floorTopY - goldenConfig.player.hitbox.height;
    const initial = createInitialSimState(goldenConfig, 1, { x: pxToFixed(200), y: spawnY }, world);

    expect(initial.player.state).toBe('Idle');
    expect(initial.player.onGround).toBe(true);

    const run = runFrames(
      initial,
      Array<InputMask>(10).fill(INPUT_BITS.RIGHT),
      goldenConfig,
      world,
    );

    const vxList = run.states.map((s) => s.player.vx);
    expect(vxList).toEqual([128, 256, 384, 512, 640, 768, 896, 1024, 1024, 1024]);
    expect(run.states[7].player.vx).toBe(goldenConfig.player.move.maxRunSpeed);
    expect(run.states[0].player.state).toBe('Run');
    expect(run.states[0].player.facing).toBe(1);
    expect(run.transitions).toEqual([
      { frame: 0, from: 'Idle', to: 'Run', reason: 'move' },
    ]);
  });

  it('地面滿速放開方向鍵精確 4 幀停住，並由 Run 轉回 Idle；反向輸入先以減速度 4 幀停住再反向加速', () => {
    const { world, floorTopY } = createTestWorld();
    const spawnY = floorTopY - goldenConfig.player.hitbox.height;
    const initial = createInitialSimState(goldenConfig, 2, { x: pxToFixed(200), y: spawnY }, world);

    // 先 8 幀加速到滿速 1024
    const atFullSpeed = runFrames(
      initial,
      Array<InputMask>(8).fill(INPUT_BITS.RIGHT),
      goldenConfig,
      world,
    ).state;
    expect(atFullSpeed.player.vx).toBe(1024);

    // 放開方向鍵：應於 4 幀內減速為 768 -> 512 -> 256 -> 0
    const stopping = runFrames(
      atFullSpeed,
      Array<InputMask>(5).fill(INPUT_MASK_NONE),
      goldenConfig,
      world,
    );
    expect(stopping.states.map((s) => s.player.vx)).toEqual([768, 512, 256, 0, 0]);
    expect(stopping.states[2].player.state).toBe('Run');
    expect(stopping.states[3].player.state).toBe('Idle');
    expect(stopping.transitions).toEqual([
      { frame: atFullSpeed.frame + 3, from: 'Run', to: 'Idle', reason: 'stop' },
    ]);

    // 滿速向右時直接按左（反向輸入）：先以 groundDecel=256 減速 4 幀到 0，第 5 幀起以 groundAccel=128 向左加速
    const reversing = runFrames(
      atFullSpeed,
      Array<InputMask>(6).fill(INPUT_BITS.LEFT),
      goldenConfig,
      world,
    );
    expect(reversing.states.map((s) => s.player.vx)).toEqual([768, 512, 256, 0, -128, -256]);
    expect(reversing.states[0].player.facing).toBe(-1);
    expect(reversing.states[5].player.state).toBe('Run');
  });
});

describe('跳躍、重力、滿跳高度與可變跳躍截斷（GDD 第 10.1 節）', () => {
  it('按住跳躍鍵滿跳：初速 -2816、44 幀上升至精確最高點 63360 定點單位（247.5 px）並安全落回地面', () => {
    const { world, floorTopY } = createTestWorld();
    const spawnY = floorTopY - goldenConfig.player.hitbox.height;
    const initial = createInitialSimState(goldenConfig, 3, { x: pxToFixed(400), y: spawnY }, world);

    // 持續按住跳鍵 120 幀以完整觀察起跳、最高點、最大落速與著地
    const run = runFrames(
      initial,
      Array<InputMask>(120).fill(INPUT_BITS.JUMP),
      goldenConfig,
      world,
    );

    // 第 1 幀：精確套用跳躍初速 -2816，狀態由 Idle -> Air
    expect(run.states[0].player.vy).toBe(goldenConfig.player.move.jumpVelocity);
    expect(run.states[0].player.state).toBe('Air');
    expect(run.states[0].player.onGround).toBe(false);

    // 最高點為 y 最小值（y 軸向下為正）
    // 理論值：sum_{k=1..44} 64*k = 64 * 44 * 45 / 2 = 63360 定點單位（247.5 px）
    let minY = spawnY;
    let apexIndex = -1;
    for (let i = 0; i < run.states.length; i++) {
      if (run.states[i].player.y < minY) {
        minY = run.states[i].player.y;
        apexIndex = i;
      }
    }
    const peakHeightFixed = spawnY - minY;
    expect(peakHeightFixed).toBe(63360);
    expect(apexIndex).toBe(43); // 第 44 幀（0-indexed 43）vy = -64 到達最高點
    expect(run.states[44].player.vy).toBe(0);

    // 下落速度受 maxFallSpeed (2560) 上限夾制
    for (let i = 0; i < run.states.length; i++) {
      expect(run.states[i].player.vy).toBeLessThanOrEqual(goldenConfig.player.move.maxFallSpeed);
    }

    // 最後應已落回地面且狀態回到 Idle
    expect(run.state.player.onGround).toBe(true);
    expect(run.state.player.y).toBe(spawnY);
    expect(run.state.player.vy).toBe(0);
    expect(run.state.player.state).toBe('Idle');
  });

  it('高空自由落體必受最大落速 2560 夾制且不穿透地板', () => {
    const { world, floorTopY } = createTestWorld();
    const initial = createInitialSimState(
      goldenConfig,
      4,
      { x: pxToFixed(450), y: pxToFixed(20) },
      world,
    );
    expect(initial.player.state).toBe('Air');

    const run = runFrames(
      initial,
      Array<InputMask>(100).fill(INPUT_MASK_NONE),
      goldenConfig,
      world,
    );

    // 40 幀自由落體後達到 40 * 64 = 2560，後續保持 2560 直到著地
    expect(run.states[39].player.vy).toBe(2560);
    expect(run.states[40].player.vy).toBe(2560);
    expect(run.state.player.onGround).toBe(true);
    expect(run.state.player.y).toBe(floorTopY - goldenConfig.player.hitbox.height);
  });

  it('上升中放開跳鍵觸發可變跳躍截斷：vy 設為 -1024、高度顯著低於滿跳，且僅截斷一次', () => {
    const { world, floorTopY } = createTestWorld();
    const spawnY = floorTopY - goldenConfig.player.hitbox.height;
    const initial = createInitialSimState(goldenConfig, 5, { x: pxToFixed(400), y: spawnY }, world);

    // 第 0 幀按跳，第 1 幀即放開跳鍵
    const masks: InputMask[] = [INPUT_BITS.JUMP, ...Array<InputMask>(60).fill(INPUT_MASK_NONE)];
    const shortHop = runFrames(initial, masks, goldenConfig, world);

    // 第 0 幀起跳 vy = -2816；第 1 幀放開跳鍵立即截斷為 jumpCutVelocity (-1024)
    expect(shortHop.states[0].player.vy).toBe(-2816);
    expect(shortHop.states[0].player.jumpCutApplied).toBe(false);
    expect(shortHop.states[1].player.vy).toBe(goldenConfig.player.move.jumpCutVelocity);
    expect(shortHop.states[1].player.jumpCutApplied).toBe(true);

    // 截斷後最高點遠低於滿跳 63360
    let minY = spawnY;
    for (const s of shortHop.states) {
      if (s.player.y < minY) minY = s.player.y;
    }
    const shortHeight = spawnY - minY;
    // 第 0 幀 -2816 + 第 1..16 幀 (-1024..-64，和為 64*16*17/2 = 8704) = 11520 定點單位（45 px）
    expect(shortHeight).toBe(11520);
    expect(shortHeight).toBeLessThan(63360);

    // 驗證「只截斷一次」：假設某測試狀態 vy 已被截斷過一次（jumpCutApplied = true），再放開跳鍵不會再次截斷
    const alreadyCutState: SimState = {
      ...shortHop.states[1],
      prevInputMask: INPUT_BITS.JUMP,
      player: {
        ...shortHop.states[1].player,
        vy: -2000,
        jumpCutApplied: true,
      },
    };
    const afterSecondRelease = step(alreadyCutState, INPUT_MASK_NONE, goldenConfig, { world });
    // 不應再被截斷為 -1024，而是照常受重力 -2000 + 64 = -1936
    expect(afterSecondRelease.state.player.vy).toBe(-1936);
  });

  it('空中水平移動依 airAccel (64) 加速、無輸入依 airDecel (32) 減速', () => {
    const { world } = createTestWorld();
    const initial = createInitialSimState(
      goldenConfig,
      6,
      { x: pxToFixed(450), y: pxToFixed(50) },
      world,
    );

    const accelRun = runFrames(
      initial,
      Array<InputMask>(4).fill(INPUT_BITS.RIGHT),
      goldenConfig,
      world,
    );
    expect(accelRun.states.map((s) => s.player.vx)).toEqual([64, 128, 192, 256]);

    const decelRun = runFrames(
      accelRun.state,
      Array<InputMask>(4).fill(INPUT_MASK_NONE),
      goldenConfig,
      world,
    );
    expect(decelRun.states.map((s) => s.player.vx)).toEqual([224, 192, 160, 128]);
  });
});

describe('土狼時間 6F 與跳躍緩衝 6F（GDD 第 10.6 節）', () => {
  /** 讓玩家從高架平台右側邊緣自然走出，停在「剛離地」那一幀結束的狀態。 */
  function walkOffPlatformEdge(): {
    world: WorldData;
    justLeftGround: SimState;
  } {
    const { world, platformTopY, platformRightX } = createTestWorld();
    const spawnY = platformTopY - goldenConfig.player.hitbox.height;
    // 站在平台最右緣內側 2px（x = platformRightX - 2px），向右加速即可迅速走離平台
    let state = createInitialSimState(
      goldenConfig,
      7,
      { x: platformRightX - pxToFixed(2), y: spawnY },
      world,
    );
    expect(state.player.onGround).toBe(true);

    for (let i = 0; i < 30; i++) {
      const res = step(state, INPUT_BITS.RIGHT, goldenConfig, { world });
      state = res.state;
      if (!state.player.onGround) {
        return { world, justLeftGround: state };
      }
    }
    throw new Error('玩家未能走離平台邊緣');
  }

  it('土狼時間第 6 幀可成功起跳，第 7 幀不可跳', () => {
    const { world, justLeftGround } = walkOffPlatformEdge();
    expect(justLeftGround.player.onGround).toBe(false);
    expect(justLeftGround.player.state).toBe('Air');
    expect(justLeftGround.player.coyoteFrames).toBe(goldenConfig.input.coyoteFrames);

    // 情境 A：離地後第 6 個空中幀（前 5 幀不按跳、第 6 幀按跳）→ 必須成功起跳
    const jumpOn6th = runFrames(
      justLeftGround,
      [
        INPUT_MASK_NONE,
        INPUT_MASK_NONE,
        INPUT_MASK_NONE,
        INPUT_MASK_NONE,
        INPUT_MASK_NONE,
        INPUT_BITS.JUMP,
      ],
      goldenConfig,
      world,
    );
    expect(jumpOn6th.states[5].player.vy).toBe(goldenConfig.player.move.jumpVelocity);
    expect(jumpOn6th.states[5].player.coyoteFrames).toBe(0);
    expect(jumpOn6th.transitions).toContainEqual({
      frame: justLeftGround.frame + 5,
      from: 'Air',
      to: 'Air',
      reason: 'coyote_jump',
    });

    // 情境 B：離地後第 7 個空中幀（前 6 幀不按跳、第 7 幀按跳）→ 土狼時間已過期，不可跳
    const jumpOn7th = runFrames(
      justLeftGround,
      [
        INPUT_MASK_NONE,
        INPUT_MASK_NONE,
        INPUT_MASK_NONE,
        INPUT_MASK_NONE,
        INPUT_MASK_NONE,
        INPUT_MASK_NONE,
        INPUT_BITS.JUMP,
      ],
      goldenConfig,
      world,
    );
    expect(jumpOn7th.states[5].player.coyoteFrames).toBe(0);
    expect(jumpOn7th.states[6].player.vy).toBeGreaterThan(0);
    expect(jumpOn7th.states[6].player.vy).not.toBe(goldenConfig.player.move.jumpVelocity);
  });

  it('主動起跳離地不會獲得土狼時間，空中再次按跳不可二段跳', () => {
    const { world, floorTopY } = createTestWorld();
    const spawnY = floorTopY - goldenConfig.player.hitbox.height;
    const initial = createInitialSimState(goldenConfig, 70, { x: pxToFixed(400), y: spawnY }, world);

    // 第 0 幀起跳、第 1 幀放開、第 2 幀空中再按跳
    const run = runFrames(
      initial,
      [INPUT_BITS.JUMP, INPUT_MASK_NONE, INPUT_BITS.JUMP],
      goldenConfig,
      world,
    );
    expect(run.states[0].player.coyoteFrames).toBe(0);
    expect(run.states[2].player.vy).not.toBe(goldenConfig.player.move.jumpVelocity);
  });

  it('跳躍緩衝 6F：著地前提前按下跳鍵，落地後於 6F 內自動消費起跳；超過 6F 則失效', () => {
    const { world, floorTopY } = createTestWorld();
    const groundY = floorTopY - goldenConfig.player.hitbox.height;

    // 建立「下落中且距地面 5 幀著地」的狀態（vy = 1024 固定下墜，重力會加速，實測計算著地所需幀數）
    // 令玩家位於地面上方，從靜止自由落體：
    // 幀 1: dy=64, 幀 2: dy=128, 幀 3: dy=192, 幀 4: dy=256, 幀 5: dy=320（累計 960）
    // 幀 6: dy=384（累計 1344）
    // 情境 A：距地 900 定點單位 → 第 5 幀著地，第 6 幀（緩衝第 6 幀，TTL=1）仍應成功起跳！
    const startWithinBuffer = createInitialSimState(
      goldenConfig,
      8,
      { x: pxToFixed(450), y: groundY - 900 },
      world,
    );
    const runWithin = runFrames(
      startWithinBuffer,
      [
        INPUT_BITS.JUMP, // 緩衝幀 1（空中，TTL 6 -> 5）
        INPUT_MASK_NONE, // 緩衝幀 2（空中，TTL 5 -> 4）
        INPUT_MASK_NONE, // 緩衝幀 3（空中，TTL 4 -> 3）
        INPUT_MASK_NONE, // 緩衝幀 4（空中，TTL 3 -> 2）
        INPUT_MASK_NONE, // 緩衝幀 5（階段 4 著地，TTL 2 -> 1）
        INPUT_MASK_NONE, // 緩衝幀 6（階段 3 消費跳躍緩衝起跳！）
      ],
      goldenConfig,
      world,
    );
    expect(runWithin.states[4].player.onGround).toBe(true);
    expect(runWithin.states[5].player.onGround).toBe(false);
    expect(runWithin.states[5].player.vy).toBe(goldenConfig.player.move.jumpVelocity);
    expect(runWithin.states[5].inputBuffer.action).toBeNull();

    // 情境 B：距地 1300 定點單位 → 第 6 幀才著地，幀末緩衝 TTL 1 -> 0 失效，第 7 幀不應起跳！
    const startExpiredBuffer = createInitialSimState(
      goldenConfig,
      9,
      { x: pxToFixed(450), y: groundY - 1300 },
      world,
    );
    const runExpired = runFrames(
      startExpiredBuffer,
      [
        INPUT_BITS.JUMP, // 緩衝幀 1
        INPUT_MASK_NONE, // 緩衝幀 2
        INPUT_MASK_NONE, // 緩衝幀 3
        INPUT_MASK_NONE, // 緩衝幀 4
        INPUT_MASK_NONE, // 緩衝幀 5（累計 960 < 1300，仍在空中）
        INPUT_MASK_NONE, // 緩衝幀 6（累計 1344 >= 1300，階段 4 著地，幀末緩衝失效）
        INPUT_MASK_NONE, // 緩衝幀 7（緩衝已空，維持地面 Idle）
      ],
      goldenConfig,
      world,
    );
    expect(runExpired.states[5].player.onGround).toBe(true);
    expect(runExpired.states[5].inputBuffer.action).toBeNull();
    expect(runExpired.states[6].player.onGround).toBe(true);
    expect(runExpired.states[6].player.vy).toBe(0);
  });
});

describe('貼牆滑落與蹬牆跳（GDD 第 10.1 節，白盒 M1 必做）', () => {
  it('空中貼牆且朝牆方向按住時，落速夾制在 wallSlideMaxFallSpeed (512)；放開朝牆方向後恢復正常重力', () => {
    const { world, rightWallLeftX } = createTestWorld();
    const playerWidth = goldenConfig.player.hitbox.width;
    // 玩家緊貼右側牆壁左側（x = rightWallLeftX - playerWidth），位於空中 y = 150px
    const againstRightWall = createInitialSimState(
      goldenConfig,
      10,
      { x: rightWallLeftX - playerWidth, y: pxToFixed(150) },
      world,
    );
    expect(againstRightWall.player.onGround).toBe(false);
    expect(againstRightWall.player.onWallRight).toBe(true);
    expect(isPlayerWallSliding(againstRightWall.player, 1)).toBe(true);
    expect(isPlayerWallSliding(againstRightWall.player, 0)).toBe(false);

    // 持續按住右鍵（朝牆）下落 20 幀：落速從 64 遞增到 512 後恆定在 512
    const slideRun = runFrames(
      againstRightWall,
      Array<InputMask>(20).fill(INPUT_BITS.RIGHT),
      goldenConfig,
      world,
    );
    expect(slideRun.states[7].player.vy).toBe(512);
    for (let i = 7; i < slideRun.states.length; i++) {
      expect(slideRun.states[i].player.vy).toBe(goldenConfig.player.move.wallSlideMaxFallSpeed);
      expect(slideRun.states[i].player.onWallRight).toBe(true);
    }

    // 放開右鍵（不按方向）：貼牆滑落解除，重力恢復加速超過 512
    const freeFall = runFrames(
      slideRun.state,
      Array<InputMask>(5).fill(INPUT_MASK_NONE),
      goldenConfig,
      world,
    );
    expect(freeFall.states.map((s) => s.player.vy)).toEqual([576, 640, 704, 768, 832]);
  });

  it('貼左牆與右牆蹬牆跳：賦予精確離牆水平初速 (±1280) 與垂直初速 (-2560)，並更新朝向', () => {
    const { world, rightWallLeftX, leftWallRightX } = createTestWorld();
    const playerWidth = goldenConfig.player.hitbox.width;

    // 右牆蹬牆跳 → 向左彈離（vx = -1280, vy = -2560, facing = -1）
    const onRightWall = createInitialSimState(
      goldenConfig,
      11,
      { x: rightWallLeftX - playerWidth, y: pxToFixed(300) },
      world,
    );
    const rightWallJump = step(onRightWall, INPUT_BITS.RIGHT | INPUT_BITS.JUMP, goldenConfig, {
      world,
    });
    expect(rightWallJump.state.player.vx).toBe(-goldenConfig.player.move.wallJumpHorizontalVelocity);
    expect(rightWallJump.state.player.vy).toBe(goldenConfig.player.move.wallJumpVerticalVelocity);
    expect(rightWallJump.state.player.facing).toBe(-1);
    expect(rightWallJump.state.player.wallJumpLockFrames).toBe(
      goldenConfig.player.move.wallJumpInputLockFrames - 1,
    );
    expect(rightWallJump.state.player.wallJumpLockDir).toBe(1);

    // 左牆蹬牆跳 → 向右彈離（vx = +1280, vy = -2560, facing = +1；y=200px 避開 y=300px 平台側面）
    const onLeftWall = createInitialSimState(
      goldenConfig,
      12,
      { x: leftWallRightX, y: pxToFixed(200) },
      world,
    );
    expect(onLeftWall.player.onWallLeft).toBe(true);
    expect(onLeftWall.player.onWallRight).toBe(false);
    const leftWallJump = step(onLeftWall, INPUT_BITS.LEFT | INPUT_BITS.JUMP, goldenConfig, {
      world,
    });
    expect(leftWallJump.state.player.vx).toBe(goldenConfig.player.move.wallJumpHorizontalVelocity);
    expect(leftWallJump.state.player.vy).toBe(goldenConfig.player.move.wallJumpVerticalVelocity);
    expect(leftWallJump.state.player.facing).toBe(1);
    expect(leftWallJump.state.player.wallJumpLockDir).toBe(-1);
  });

  it('蹬牆跳 8F 輸入鎖定期間忽略朝牆水平輸入，第 9 幀解鎖後朝牆輸入立即生效', () => {
    const { world, rightWallLeftX } = createTestWorld();
    const playerWidth = goldenConfig.player.hitbox.width;
    const onRightWall = createInitialSimState(
      goldenConfig,
      13,
      { x: rightWallLeftX - playerWidth, y: pxToFixed(320) },
      world,
    );

    // 序列 A：第 1 幀按右＋跳蹬牆跳，接著全程持續按住右（朝牆方向）共 10 幀
    const holdTowardWallMasks: InputMask[] = [
      INPUT_BITS.RIGHT | INPUT_BITS.JUMP,
      ...Array<InputMask>(9).fill(INPUT_BITS.RIGHT),
    ];
    // 序列 B：第 1 幀按跳蹬牆跳，接著全程不按方向（無水平輸入）共 10 幀
    const neutralMasks: InputMask[] = [
      INPUT_BITS.JUMP,
      ...Array<InputMask>(9).fill(INPUT_MASK_NONE),
    ];

    const runToward = runFrames(onRightWall, holdTowardWallMasks, goldenConfig, world);
    const runNeutral = runFrames(onRightWall, neutralMasks, goldenConfig, world);

    // 第 1..8 幀（索引 0..7）：鎖定期間忽略朝牆輸入，兩者 vx、x、facing 必須完全相同！
    for (let i = 0; i < goldenConfig.player.move.wallJumpInputLockFrames; i++) {
      expect(runToward.states[i].player.vx).toBe(runNeutral.states[i].player.vx);
      expect(runToward.states[i].player.x).toBe(runNeutral.states[i].player.x);
      expect(runToward.states[i].player.facing).toBe(-1);
    }

    // 第 8 幀末鎖定歸零
    expect(runToward.states[7].player.wallJumpLockFrames).toBe(0);
    expect(runToward.states[7].player.wallJumpLockDir).toBe(0);

    // 第 9 幀（索引 8）：鎖定已解除，按住右（朝牆）立刻以 airAccel (64) 加速向右，而無輸入僅以 airDecel (32) 衰減
    expect(runToward.states[8].player.vx).toBe(runToward.states[7].player.vx + 64);
    expect(runNeutral.states[8].player.vx).toBe(runNeutral.states[7].player.vx + 32);
    expect(runToward.states[8].player.vx).toBeGreaterThan(runNeutral.states[8].player.vx);
    expect(runToward.states[8].player.facing).toBe(1);
  });
});

describe('確定性重播、純函式不變性與參數驅動驗證', () => {
  it('同一段含跑、跳、截斷、貼牆滑落與蹬牆跳的輸入序列跑兩次，逐幀雜湊與狀態日誌完全一致', () => {
    const { world, floorTopY } = createTestWorld();
    const spawnY = floorTopY - goldenConfig.player.hitbox.height;

    const script: InputMask[] = [
      ...Array<InputMask>(12).fill(INPUT_BITS.RIGHT),
      INPUT_BITS.RIGHT | INPUT_BITS.JUMP,
      ...Array<InputMask>(5).fill(INPUT_BITS.RIGHT | INPUT_BITS.JUMP),
      ...Array<InputMask>(10).fill(INPUT_BITS.RIGHT),
      ...Array<InputMask>(15).fill(INPUT_BITS.LEFT),
      INPUT_BITS.LEFT | INPUT_BITS.JUMP,
      ...Array<InputMask>(15).fill(INPUT_BITS.LEFT),
      ...Array<InputMask>(20).fill(INPUT_MASK_NONE),
    ];

    const startA = createInitialSimState(goldenConfig, 2026, { x: pxToFixed(620), y: spawnY }, world);
    const startB = createInitialSimState(goldenConfig, 2026, { x: pxToFixed(620), y: spawnY }, world);

    const runA = runFrames(startA, script, goldenConfig, world);
    const runB = runFrames(startB, script, goldenConfig, world);

    expect(runA.hashes).toEqual(runB.hashes);
    expect(formatStateTransitionLines(runA.transitions)).toEqual(
      formatStateTransitionLines(runB.transitions),
    );
    expect(runA.state).toEqual(runB.state);
  });

  it('所有移動數值完全由 TunablesConfig 驅動，調整設定值立即生效且不依賴寫死常數', () => {
    const { world, floorTopY } = createTestWorld();
    const spawnY = floorTopY - goldenConfig.player.hitbox.height;
    const customConfig: TunablesConfig = {
      ...goldenConfig,
      player: {
        ...goldenConfig.player,
        move: {
          ...goldenConfig.player.move,
          maxRunSpeed: 512,
          groundAccel: 256,
          jumpVelocity: -1536,
        },
      },
      input: {
        ...goldenConfig.input,
        coyoteFrames: 2,
      },
    };

    const initial = createInitialSimState(customConfig, 99, { x: pxToFixed(300), y: spawnY }, world);
    const accel = runFrames(
      initial,
      Array<InputMask>(3).fill(INPUT_BITS.RIGHT),
      customConfig,
      world,
    );
    expect(accel.states.map((s) => s.player.vx)).toEqual([256, 512, 512]);

    const jumpRes = step(initial, INPUT_BITS.JUMP, customConfig, { world });
    expect(jumpRes.state.player.vy).toBe(-1536);
  });

  it('帶入 world 執行 step 時，傳入的 state、config 與 world（深度凍結）皆絕不被修改', () => {
    const deepFreeze = <T>(obj: T): T => {
      if (obj !== null && typeof obj === 'object') {
        Object.freeze(obj);
        for (const value of Object.values(obj as Record<string, unknown>)) {
          deepFreeze(value);
        }
      }
      return obj;
    };

    const { world, floorTopY } = createTestWorld();
    const spawnY = floorTopY - goldenConfig.player.hitbox.height;
    const initial = createInitialSimState(goldenConfig, 77, { x: pxToFixed(300), y: spawnY }, world);

    const frozenState = deepFreeze(structuredClone(initial));
    const frozenConfig = deepFreeze(structuredClone(goldenConfig));
    const frozenWorld = deepFreeze(structuredClone(world));

    const res = step(frozenState, INPUT_BITS.RIGHT | INPUT_BITS.JUMP, frozenConfig, {
      world: frozenWorld,
    });
    expect(frozenState).toEqual(initial);
    expect(res.state.player.state).toBe('Air');
    expect(res.state.player.vy).toBe(goldenConfig.player.move.jumpVelocity);
  });
});
