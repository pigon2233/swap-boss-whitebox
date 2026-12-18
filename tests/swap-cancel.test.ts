// tests/swap-cancel.test.ts｜T-11 驗收測試：換位與其他狀態的取消、6F 緩衝、冷卻、無敵幀與速度衰減互動。
// 規格依據：GDD v0.9 第 2.1、2.2、2.3、10.3、10.4、10.5、10.6 節與 tasks.md T-11。

import { describe, expect, it } from 'vitest';
import type { TunablesConfig } from '../src/sim/config';
import { createDamageSource } from '../src/sim/damage';
import { pxToFixed } from '../src/sim/fixed';
import { hashSimState } from '../src/sim/hash';
import { createAttackTarget } from '../src/sim/hitbox';
import { INPUT_BITS, INPUT_MASK_NONE, type InputMask } from '../src/sim/input';
import { extractStateTransitions, formatStateTransitionLines } from '../src/sim/log';
import {
  createMarkerPoint,
  type MarkerPoint,
} from '../src/sim/marker';
import { createInitialSimState, type SimState } from '../src/sim/state';
import { step, type StepOptions } from '../src/sim/step';
import {
  createAabb,
  createHazardZone,
  createRoomBounds,
  createSolidRect,
  createWorld,
  type SolidRect,
  type WorldData,
} from '../src/sim/world';
import { loadFrozenGoldenConfig } from './fixtures/scripts/golden-scenarios';
import { createFakeHit, createFakeHitOnPlayer } from './helpers/fake-hit';

const { config: goldenConfig } = loadFrozenGoldenConfig();

/** 建立極寬且極高的測試房間（確保空中 96+ 幀超速滑行不會提前撞牆或落地）。 */
function createCancelTestRoom(extraSolids: readonly SolidRect[] = []): {
  readonly world: WorldData;
  readonly floorTopY: number;
  readonly spawnX: number;
  readonly spawnY: number;
} {
  const roomW = pxToFixed(6000);
  const roomH = pxToFixed(4000);
  const floorTopY = pxToFixed(3900);
  const bounds = createRoomBounds(0, 0, roomW, roomH);
  const floor = createSolidRect(
    'floor',
    'floor',
    createAabb(0, floorTopY, roomW, pxToFixed(100)),
  );
  const world = createWorld(bounds, [floor, ...extraSolids], []);
  const spawnX = pxToFixed(1000);
  const spawnY = floorTopY - goldenConfig.player.hitbox.height;
  return { world, floorTopY, spawnX, spawnY };
}

/** 輔助在 SimState 中直接注入紀錄點。 */
function withMarkers(state: SimState, markers: readonly MarkerPoint[]): SimState {
  let maxId = 0;
  for (let i = 0; i < markers.length; i++) {
    if (markers[i].id > maxId) {
      maxId = markers[i].id;
    }
  }
  return {
    ...state,
    markers,
    nextMarkerId: maxId + 1,
  };
}

/** 深度凍結工具（驗證純函式絕不修改輸入狀態）。 */
function deepFreeze<T>(obj: T): T {
  if (obj !== null && typeof obj === 'object') {
    Object.freeze(obj);
    const values = Object.values(obj as Record<string, unknown>);
    for (let i = 0; i < values.length; i++) {
      deepFreeze(values[i]);
    }
  }
  return obj;
}

/** 連續推進多個輸入幀並收集狀態與轉換日誌。 */
function runFrames(
  initial: SimState,
  masks: readonly InputMask[],
  config: TunablesConfig,
  options: StepOptions,
): {
  readonly state: SimState;
  readonly states: readonly SimState[];
  readonly transitionLines: readonly string[];
} {
  let current = initial;
  const states: SimState[] = [];
  const transitionLines: string[] = [];

  for (let i = 0; i < masks.length; i++) {
    const res = step(current, masks[i], config, options);
    current = res.state;
    states.push(current);
    const lines = formatStateTransitionLines(extractStateTransitions(res.events));
    for (let j = 0; j < lines.length; j++) {
      transitionLines.push(lines[j]);
    }
  }

  return { state: current, states, transitionLines };
}

describe('Idle / Run / Air 基礎狀態發動換位（GDD 第 2.1、2.2 節）', () => {
  it('Idle、Run 與 Air 皆可立即發動換位，4F 後保留速度與朝向並依落點轉入對應狀態', () => {
    const { world, floorTopY, spawnX, spawnY } = createCancelTestRoom();
    const groundMarker = createMarkerPoint(1, pxToFixed(2000), floorTopY, 2, 0);
    const airMarker = createMarkerPoint(2, pxToFixed(2200), pxToFixed(1000), 2, 0);

    // 1. Idle -> Swap -> Idle
    const idleState = withMarkers(
      createInitialSimState(goldenConfig, 1101, { x: spawnX, y: spawnY }, world),
      [groundMarker],
    );
    const idleRun = runFrames(
      idleState,
      [INPUT_BITS.SWAP, INPUT_MASK_NONE, INPUT_MASK_NONE, INPUT_MASK_NONE, INPUT_MASK_NONE],
      goldenConfig,
      { world },
    );
    expect(idleRun.states[0].player.state).toBe('Swap');
    expect(idleRun.states[4].player.state).toBe('Idle');
    expect(idleRun.transitionLines).toEqual([
      'F0 Idle -> Swap (swap)',
      'F4 Swap -> Idle (swap_end)',
    ]);

    // 2. Run（跑速 +1024）-> Swap -> Run（保留跑速）
    const runStart = withMarkers(
      {
        ...idleState,
        player: {
          ...idleState.player,
          state: 'Run',
          vx: goldenConfig.player.move.maxRunSpeed,
          facing: 1,
        },
      },
      [groundMarker],
    );
    const runSwap = runFrames(
      runStart,
      [INPUT_BITS.SWAP, INPUT_MASK_NONE, INPUT_MASK_NONE, INPUT_MASK_NONE, INPUT_MASK_NONE],
      goldenConfig,
      { world },
    );
    expect(runSwap.states[0].player.state).toBe('Swap');
    expect(runSwap.states[4].player.state).toBe('Run');
    expect(runSwap.states[4].player.vx).toBe(goldenConfig.player.move.maxRunSpeed);
    expect(runSwap.transitionLines).toEqual([
      'F0 Run -> Swap (swap)',
      'F4 Swap -> Run (swap_end)',
    ]);

    // 3. Air（帶水平與垂直速度）-> Swap -> Air（保留完整速度向量與朝向）
    const airStart = withMarkers(
      {
        ...idleState,
        player: {
          ...idleState.player,
          state: 'Air',
          y: pxToFixed(1200),
          vx: -768,
          vy: -1024,
          facing: -1,
          onGround: false,
        },
      },
      [airMarker],
    );
    const airSwap = runFrames(
      airStart,
      [INPUT_BITS.SWAP, INPUT_MASK_NONE, INPUT_MASK_NONE, INPUT_MASK_NONE, INPUT_MASK_NONE],
      goldenConfig,
      { world },
    );
    expect(airSwap.states[0].player.state).toBe('Swap');
    expect(airSwap.states[4].player.state).toBe('Air');
    expect(airSwap.states[4].player.vx).toBe(-768);
    expect(airSwap.states[4].player.vy).toBe(-1024);
    expect(airSwap.states[4].player.facing).toBe(-1);
    expect(airSwap.transitionLines).toEqual([
      'F0 Air -> Swap (swap)',
      'F4 Swap -> Air (swap_end)',
    ]);
  });
});

describe('平 A（MeleeAttack）與換位取消／6F 緩衝互動（GDD 第 2.1、2.2 節）', () => {
  it('平 A 起手前段與起手末幀按換位：期間不取消，且因 6F 緩衝過期於後搖第 1 幀不觸發', () => {
    const { world, floorTopY, spawnX, spawnY } = createCancelTestRoom();
    const base = withMarkers(
      createInitialSimState(goldenConfig, 1102, { x: spawnX, y: spawnY }, world),
      [createMarkerPoint(1, pxToFixed(1800), floorTopY, 2, 0)],
    );

    // startup=4 (幀 0..3), active=5 (幀 4..8), recovery=9 (幀 9..17)
    // 情境 A：起手前段（幀 1）按換位 → TTL 在幀 6 末歸零，幀 9 進後搖時不觸發
    const masksEarly = Array<InputMask>(19).fill(INPUT_MASK_NONE);
    masksEarly[0] = INPUT_BITS.ATTACK;
    masksEarly[1] = INPUT_BITS.SWAP;
    const runEarly = runFrames(base, masksEarly, goldenConfig, { world });

    expect(runEarly.states[1].player.state).toBe('MeleeAttack');
    expect(runEarly.states[1].player.melee.phase).toBe('startup');
    expect(runEarly.states[1].inputBuffer.action).toBe('swap');
    expect(runEarly.states[9].player.state).toBe('MeleeAttack');
    expect(runEarly.states[9].player.melee.phase).toBe('recovery');
    expect(runEarly.states[9].inputBuffer.action).toBeNull();
    expect(runEarly.states[18].player.state).toBe('Idle');

    // 情境 B：精確 6F 邊界：起手最後一幀（幀 3）按換位 → 有效幀為幀 3..8（共 6 幀），幀 8 末歸零，幀 9 不觸發！
    const masksBoundaryExpired = Array<InputMask>(12).fill(INPUT_MASK_NONE);
    masksBoundaryExpired[0] = INPUT_BITS.ATTACK;
    masksBoundaryExpired[3] = INPUT_BITS.SWAP;
    const runBoundaryExpired = runFrames(base, masksBoundaryExpired, goldenConfig, { world });

    expect(runBoundaryExpired.states[3].player.melee.phase).toBe('startup');
    expect(runBoundaryExpired.states[3].inputBuffer.action).toBe('swap');
    expect(runBoundaryExpired.states[8].player.melee.phase).toBe('active');
    expect(runBoundaryExpired.states[8].inputBuffer.action).toBeNull();
    expect(runBoundaryExpired.states[9].player.state).toBe('MeleeAttack');
    expect(runBoundaryExpired.states[9].player.melee.phase).toBe('recovery');
  });

  it('平 A 判定中（含最早邊界幀 4 與中後段幀 7）按換位：期間不取消且判定框照常命中，進入後搖第 1 幀自動發動換位並取消後搖', () => {
    const { world, floorTopY, spawnX, spawnY } = createCancelTestRoom();
    const base = withMarkers(
      createInitialSimState(goldenConfig, 1103, { x: spawnX, y: spawnY }, world),
      [createMarkerPoint(1, pxToFixed(1800), floorTopY, 2, 0)],
    );

    // 1. 判定中第 1 幀（幀 4，距後搖第 1 幀幀 9 恰好 5 幀，在 6F 緩衝有效邊界內）按換位
    const masksActiveFirst = Array<InputMask>(11).fill(INPUT_MASK_NONE);
    masksActiveFirst[0] = INPUT_BITS.ATTACK;
    masksActiveFirst[4] = INPUT_BITS.SWAP;
    const runFirst = runFrames(base, masksActiveFirst, goldenConfig, { world });

    for (let f = 4; f <= 8; f++) {
      expect(runFirst.states[f].player.state).toBe('MeleeAttack');
      expect(runFirst.states[f].player.melee.phase).toBe('active');
      expect(runFirst.states[f].player.activeHitboxes).toHaveLength(1);
    }
    // 幀 9（後搖第 1 幀）：自動消耗換位緩衝、取消後搖、清除 melee 狀態與判定框
    expect(runFirst.states[9].player.state).toBe('Swap');
    expect(runFirst.states[9].player.melee.phase).toBe('none');
    expect(runFirst.states[9].player.melee.comboStep).toBe(0);
    expect(runFirst.states[9].player.activeHitboxes).toEqual([]);
    expect(runFirst.states[9].inputBuffer.action).toBeNull();
    expect(runFirst.transitionLines).toEqual([
      'F0 Idle -> MeleeAttack (melee_attack)',
      'F9 MeleeAttack -> Swap (swap_cancel_melee)',
    ]);

    // 2. 判定中後段（幀 7）按換位，同時注入目標驗證判定中照常命中，幀 9 進入後搖第 1 幀自動取消進入 Swap
    const dummyTarget = createAttackTarget(
      77,
      createAabb(spawnX + goldenConfig.player.hitbox.width + pxToFixed(10), spawnY, pxToFixed(30), pxToFixed(40)),
    );
    let s = base;
    let hitCount = 0;
    for (let f = 0; f <= 9; f++) {
      const mask = f === 0 ? INPUT_BITS.ATTACK : f === 7 ? INPUT_BITS.SWAP : INPUT_MASK_NONE;
      const res = step(s, mask, goldenConfig, { world, attackTargets: [dummyTarget] });
      s = res.state;
      hitCount += res.attackHits.length;
      if (f >= 4 && f <= 8) {
        expect(s.player.state).toBe('MeleeAttack');
        expect(s.player.melee.phase).toBe('active');
      }
    }
    expect(hitCount).toBe(1);
    expect(s.player.state).toBe('Swap');
    expect(s.player.activeHitboxes).toEqual([]);
  });

  it('平 A 後搖中直接按換位立即取消進入 Swap（清除 melee、activeHitboxes 與預約連段）；若後搖前被打進 HurtStun 則依硬直緩衝規則處理', () => {
    const { world, floorTopY, spawnX, spawnY } = createCancelTestRoom();
    const base = withMarkers(
      createInitialSimState(goldenConfig, 1104, { x: spawnX, y: spawnY }, world),
      [createMarkerPoint(1, pxToFixed(1800), floorTopY, 2, 0)],
    );

    // 1. 後搖中（幀 10 先按平 A 預約第 2 段連段，幀 12 按換位）→ 立即取消並清除 comboQueued
    const masksRecoveryCancel = Array<InputMask>(18).fill(INPUT_MASK_NONE);
    masksRecoveryCancel[0] = INPUT_BITS.ATTACK;
    masksRecoveryCancel[10] = INPUT_BITS.ATTACK;
    masksRecoveryCancel[12] = INPUT_BITS.SWAP;
    const runCancel = runFrames(base, masksRecoveryCancel, goldenConfig, { world });

    expect(runCancel.states[10].player.melee.comboQueued).toBe(true);
    expect(runCancel.states[12].player.state).toBe('Swap');
    expect(runCancel.states[12].player.melee.phase).toBe('none');
    expect(runCancel.states[12].player.melee.comboQueued).toBe(false);
    expect(runCancel.states[12].player.activeHitboxes).toEqual([]);
    // 4F 後（幀 16）安全回到 Idle，不會接續第 2 段平 A
    expect(runCancel.states[16].player.state).toBe('Idle');
    expect(runCancel.transitionLines).toEqual([
      'F0 Idle -> MeleeAttack (melee_attack)',
      'F12 MeleeAttack -> Swap (swap_cancel_melee)',
      'F16 Swap -> Idle (swap_end)',
    ]);

    // 2. 平 A 判定中（幀 6）按換位進緩衝，同幀被打進 HurtStun → 不觸發換位，緩衝留在硬直中過期
    let s = base;
    for (let f = 0; f < 6; f++) {
      s = step(s, f === 0 ? INPUT_BITS.ATTACK : INPUT_MASK_NONE, goldenConfig, { world }).state;
    }
    const hitRes = step(s, INPUT_BITS.SWAP, goldenConfig, {
      world,
      damageSources: [
        createFakeHitOnPlayer(s.player, { damage: 1, attackInstanceId: 9101, side: 'right' }),
      ],
    });
    s = hitRes.state;
    expect(s.player.state).toBe('HurtStun');
    expect(s.player.melee.phase).toBe('none');
    expect(s.inputBuffer.action).toBe('swap'); // 寫入緩衝但在硬直中不可發動

    // 跑完 20F 硬直，原本在幀 6 按的 swap 早已在硬直早段過期，結束幀不發動換位
    for (let i = 0; i < goldenConfig.damage.hurtStunFrames; i++) {
      s = step(s, INPUT_MASK_NONE, goldenConfig, { world }).state;
      expect(s.player.state).toBe('HurtStun');
    }
    const afterStun = step(s, INPUT_MASK_NONE, goldenConfig, { world }).state;
    expect(afterStun.player.state).not.toBe('Swap');
    expect(afterStun.player.state).not.toBe('HurtStun');
  });
});

describe('受擊硬直（HurtStun）與換位緩衝互動（GDD 第 2.1、2.2、2.3、10.4 節）', () => {
  /** 輔助：於幀 0 製造一次非致命受擊，回傳剛進入 HurtStun（stateFrame=0）的狀態。 */
  function createHurtStunState(seed: number): {
    readonly state: SimState;
    readonly world: WorldData;
    readonly floorTopY: number;
  } {
    const { world, floorTopY, spawnX, spawnY } = createCancelTestRoom();
    const initial = withMarkers(
      createInitialSimState(goldenConfig, seed, { x: spawnX, y: spawnY }, world),
      [createMarkerPoint(1, pxToFixed(2000), floorTopY, 2, 0)],
    );
    const afterHit = step(initial, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [
        createFakeHitOnPlayer(initial.player, { damage: 1, attackInstanceId: 9201, side: 'right' }),
      ],
    }).state;
    expect(afterHit.player.state).toBe('HurtStun');
    expect(afterHit.player.stateFrame).toBe(0);
    return { state: afterHit, world, floorTopY };
  }

  it('HurtStun 早段與過期邊界（硬直第 15 幀）按換位：不取消且結束幀不觸發，改走一般結束流程', () => {
    const { state: stunned, world } = createHurtStunState(1105);

    // 硬直共 20F：索引 0..19（stateFrame 0..19），結束幀為索引 20（stateFrame=20）
    // 索引 14（硬直第 15 幀）按換位：有效幀為索引 14..19（共 6 幀），索引 19 末歸零，索引 20 過期不觸發
    const masks = Array<InputMask>(21).fill(INPUT_MASK_NONE);
    masks[14] = INPUT_BITS.SWAP;
    const run = runFrames(stunned, masks, goldenConfig, { world });

    for (let i = 0; i < 20; i++) {
      expect(run.states[i].player.state).toBe('HurtStun');
    }
    expect(run.states[14].inputBuffer.action).toBe('swap');
    expect(run.states[19].inputBuffer.action).toBeNull();
    // 索引 20（硬直結束幀）：緩衝已過期，轉入 Idle/Run/Air 而非 Swap
    expect(run.states[20].player.state).not.toBe('Swap');
    expect(run.states[20].player.state).not.toBe('HurtStun');
    expect(run.transitionLines[run.transitionLines.length - 1]).toContain('hurt_stun_end');
  });

  it('HurtStun 尾段（含最早邊界第 16 幀與第 19 幀）按換位：硬直期間不取消，結束幀立刻自動發動換位並保留剩餘無敵幀', () => {
    // 1. 最早有效邊界：索引 15（硬直第 16 幀，距結束幀索引 20 恰好 5 幀，TTL 到索引 20 時為 1）
    const { state: stunnedA, world: worldA } = createHurtStunState(1106);
    const masksBoundary = Array<InputMask>(21).fill(INPUT_MASK_NONE);
    masksBoundary[15] = INPUT_BITS.SWAP;
    const runBoundary = runFrames(stunnedA, masksBoundary, goldenConfig, { world: worldA });

    for (let i = 0; i < 20; i++) {
      expect(runBoundary.states[i].player.state).toBe('HurtStun');
    }
    expect(runBoundary.states[20].player.state).toBe('Swap');
    expect(runBoundary.states[20].inputBuffer.action).toBeNull();
    // 受擊 65F 無敵經過 20F 硬直剩 45F，進入 Swap 當幀末倒數為 44F
    expect(runBoundary.states[20].player.invulnFrames).toBe(
      goldenConfig.damage.hitInvulnFrames - goldenConfig.damage.hurtStunFrames - 1,
    );
    expect(runBoundary.transitionLines).toContain(
      `F${stunnedA.frame + 20} HurtStun -> Swap (swap_buffered_after_hurt_stun)`,
    );

    // 2. 硬直結束幀有 swap 緩衝但場上無紀錄點 → 不發動換位，改轉入基礎狀態
    const noMarkersStun: SimState = {
      ...stunnedA,
      markers: [],
    };
    const runNoMarker = runFrames(noMarkersStun, masksBoundary, goldenConfig, { world: worldA });
    expect(runNoMarker.states[20].player.state).not.toBe('Swap');
    expect(runNoMarker.states[20].player.state).not.toBe('HurtStun');
    expect(runNoMarker.transitionLines[runNoMarker.transitionLines.length - 1]).toContain(
      'hurt_stun_end',
    );

    // 3. 硬直結束幀有 swap 緩衝但尚在 8F 換位間隔內 → 不發動換位，改轉入基礎狀態（緩衝若還活著將於間隔歸零時再觸發）
    const onIntervalStun: SimState = {
      ...stunnedA,
      player: {
        ...stunnedA.player,
        swap: {
          ...stunnedA.player.swap,
          intervalFrames: 25, // 經過 20F 硬直後仍剩 5F 間隔
        },
      },
    };
    const masksLate = Array<InputMask>(21).fill(INPUT_MASK_NONE);
    masksLate[18] = INPUT_BITS.SWAP;
    const runIntervalBlocked = runFrames(onIntervalStun, masksLate, goldenConfig, {
      world: worldA,
    });
    expect(runIntervalBlocked.states[20].player.state).not.toBe('Swap');
    expect(runIntervalBlocked.states[20].player.state).not.toBe('HurtStun');
    expect(runIntervalBlocked.states[20].inputBuffer.action).toBe('swap');
  });
});

describe('Dead 與 Swap 狀態中不可發動換位（GDD 第 2.1、2.2 節）', () => {
  it('Dead 狀態鎖定全部輸入，按換位不進緩衝也不會發動換位', () => {
    const { world, floorTopY, spawnX, spawnY } = createCancelTestRoom();
    const initial = createInitialSimState(goldenConfig, 1107, { x: spawnX, y: spawnY }, world);
    const deadWithMarker = withMarkers(
      {
        ...initial,
        player: {
          ...initial.player,
          state: 'Dead',
          hp: 0,
        },
      },
      [createMarkerPoint(1, pxToFixed(1800), floorTopY, 2, 0)],
    );

    const res = step(deadWithMarker, INPUT_BITS.SWAP, goldenConfig, { world });
    expect(res.state.player.state).toBe('Dead');
    expect(res.state.inputBuffer.action).toBeNull();
    expect(res.state.player.x).toBe(spawnX);
  });

  it('Swap 傳送 4F 期間按換位：不可取消自己，輸入照常進 6F 緩衝並遵守 8F 換位間隔', () => {
    const { world, floorTopY, spawnX, spawnY } = createCancelTestRoom();
    const initial = withMarkers(
      createInitialSimState(goldenConfig, 1108, { x: spawnX, y: spawnY }, world),
      [
        createMarkerPoint(1, pxToFixed(1600), floorTopY, 2, 0),
        createMarkerPoint(2, pxToFixed(2200), floorTopY, 2, 1),
      ],
    );

    // 幀 0 發動第 1 次換位；幀 2（傳送第 3 幀）無按下，幀 3（傳送第 4 幀）再次按下換位
    // 幀 3 按下的 swap 寫入緩衝 TTL = 6（有效幀：幀 3, 4, 5, 6, 7, 8）
    // 第 1 次換位的 8F 間隔從幀 0 起算：幀 0..7 阻擋，幀 8 恰好歸零！
    const masks: InputMask[] = [
      INPUT_BITS.SWAP, // 幀 0：Swap 第 1 幀（interval 8 -> 7）
      INPUT_MASK_NONE, // 幀 1：Swap 第 2 幀
      INPUT_MASK_NONE, // 幀 2：Swap 第 3 幀
      INPUT_BITS.SWAP, // 幀 3：Swap 第 4 幀，按下換位 → 不得取消自己，只進 6F 緩衝
      INPUT_MASK_NONE, // 幀 4：第 5 幀結束 Swap -> Idle（interval 剩 4 -> 3，仍受 8F 阻擋）
      INPUT_MASK_NONE, // 幀 5：Idle（interval 3 -> 2）
      INPUT_MASK_NONE, // 幀 6：Idle（interval 2 -> 1）
      INPUT_MASK_NONE, // 幀 7：Idle（interval 1 -> 0，緩衝 TTL 剩 2 -> 1）
      INPUT_MASK_NONE, // 幀 8：距離幀 0 恰好 8F 且緩衝 TTL=1 仍有效 → 自動發動第 2 次換位！
    ];
    const run = runFrames(initial, masks, goldenConfig, { world });

    // 幀 3 不可取消自己，stateFrame 照常來到 4，緩衝記錄 swap
    expect(run.states[3].player.state).toBe('Swap');
    expect(run.states[3].player.stateFrame).toBe(4);
    expect(run.states[3].inputBuffer.action).toBe('swap');
    // 幀 4 結束第 1 次傳送回到 Idle，仍受 8F 間隔阻擋
    expect(run.states[4].player.state).toBe('Idle');
    expect(run.states[4].inputBuffer.action).toBe('swap');
    // 幀 8（恰好滿 8F）由緩衝自動觸發第 2 次換位
    expect(run.states[8].player.state).toBe('Swap');
    expect(run.states[8].player.stateFrame).toBe(1);
    expect(run.states[8].inputBuffer.action).toBeNull();
  });
});

describe('放置紀錄點（PlaceMarker）後搖與換位取消（GDD 第 2.1、2.2、10.6 節）', () => {
  it('PlaceMarker 後搖中按換位立即取消進入 Swap，剛放下的點保留且可作為唯一／最新點正確選取，放置冷卻照常倒數', () => {
    const { world, floorTopY, spawnX, spawnY } = createCancelTestRoom();
    const initial = createInitialSimState(goldenConfig, 1109, { x: spawnX, y: spawnY }, world);

    // 1. 場上原無點：幀 0 放點（進 PlaceMarker 15F 後搖），幀 2 按換位取消後搖
    const runSingle = runFrames(
      initial,
      [INPUT_BITS.PLACE_MARKER, INPUT_MASK_NONE, INPUT_BITS.SWAP],
      goldenConfig,
      { world },
    );
    expect(runSingle.states[0].player.state).toBe('PlaceMarker');
    expect(runSingle.states[0].markers).toHaveLength(1);
    expect(runSingle.states[2].player.state).toBe('Swap');
    expect(runSingle.states[2].player.swap.targetMarkerId).toBe(1);
    expect(runSingle.states[2].markers).toHaveLength(1);
    expect(runSingle.states[2].player.placeMarkerCooldownFrames).toBe(
      goldenConfig.marker.cooldownFrames - 3,
    );
    expect(runSingle.transitionLines).toEqual([
      'F0 Idle -> PlaceMarker (place_marker)',
      'F2 PlaceMarker -> Swap (swap_cancel_place_marker)',
    ]);

    // 2. 場上已有舊點在右側：幀 0 放第 2 個點進 PlaceMarker，幀 1 按 RIGHT | SWAP 選右側舊點取消後搖
    const oldRightMarker = createMarkerPoint(1, pxToFixed(1800), floorTopY, 2, 0);
    const withOld = withMarkers(initial, [oldRightMarker]);
    const runDirCancel = runFrames(
      withOld,
      [INPUT_BITS.PLACE_MARKER, INPUT_BITS.RIGHT | INPUT_BITS.SWAP],
      goldenConfig,
      { world },
    );
    expect(runDirCancel.states[0].markers).toHaveLength(2);
    expect(runDirCancel.states[1].player.state).toBe('Swap');
    expect(runDirCancel.states[1].player.swap.targetMarkerId).toBe(1); // 方向指向右側舊點

    // 3. 若無方向輸入則選剛放下的最新點（id = 2）
    const runNewestCancel = runFrames(
      withOld,
      [INPUT_BITS.PLACE_MARKER, INPUT_BITS.SWAP],
      goldenConfig,
      { world },
    );
    expect(runNewestCancel.states[1].player.state).toBe('Swap');
    expect(runNewestCancel.states[1].player.swap.targetMarkerId).toBe(2);
  });
});

describe('一般衝刺（NormalDash）被換位取消：冷卻起算、保留衝刺速度與地面截斷／空中衰減（GDD 第 2.1、2.2、10.3 節）', () => {
  /** 建立處於戰鬥中且 IDash 冷卻中的初始狀態（確保按衝刺鍵發動 NormalDash）。 */
  function createNormalDashReadyState(
    seed: number,
    world: WorldData,
    x: number,
    y: number,
    markers: readonly MarkerPoint[],
  ): SimState {
    const base = createInitialSimState(goldenConfig, seed, { x, y }, world);
    return withMarkers(
      {
        ...base,
        inCombat: true,
        player: {
          ...base.player,
          dash: {
            ...base.player.dash,
            iDashCooldownFrames: 140,
          },
        },
      },
      markers,
    );
  }

  it('NormalDash active 階段被換位取消至地面點：立即結束衝刺、冷卻 21F 從取消當幀起算、第 5 幀地面截斷為 ±maxRunSpeed', () => {
    const { world, floorTopY, spawnX, spawnY } = createCancelTestRoom();
    const groundMarker = createMarkerPoint(1, pxToFixed(2500), floorTopY, 2, 0);
    const initial = createNormalDashReadyState(1110, world, spawnX, spawnY, [groundMarker]);

    // 幀 0 按 LEFT | DASH 發動向左 NormalDash（startup 1F），幀 1..3 active（vx = -4096），幀 3 按 SWAP 取消
    const masks = Array<InputMask>(25).fill(INPUT_MASK_NONE);
    masks[0] = INPUT_BITS.LEFT | INPUT_BITS.DASH;
    masks[3] = INPUT_BITS.SWAP;
    const run = runFrames(initial, masks, goldenConfig, { world });

    // 幀 2 仍在 NormalDash active（-4096），冷卻尚未起算
    expect(run.states[2].player.state).toBe('NormalDash');
    expect(run.states[2].player.vx).toBe(-goldenConfig.dash.normalDash.speed);
    expect(run.states[2].player.dash.normalDashCooldownFrames).toBe(0);

    // 幀 3（取消當幀）：立即進入 Swap，冷卻從本幀起算（21 -> 幀末 20），保留衝刺水平速度 -4096
    expect(run.states[3].player.state).toBe('Swap');
    expect(run.states[3].player.dash.phase).toBe('none');
    expect(run.states[3].player.swap.savedVx).toBe(-goldenConfig.dash.normalDash.speed);
    expect(run.states[3].player.swap.savedVy).toBe(0);
    expect(run.states[3].player.dash.normalDashCooldownFrames).toBe(
      goldenConfig.dash.normalDash.cooldownFrames - 1,
    );
    expect(run.transitionLines.slice(0, 2)).toEqual([
      'F0 Idle -> NormalDash (dash)',
      'F3 NormalDash -> Swap (swap_cancel_dash)',
    ]);

    // 幀 7（傳送第 5 幀）：落於地面 → 水平速度截斷為 -maxRunSpeed (-1024) 並維持同向、進入 Run
    expect(run.states[7].player.state).toBe('Run');
    expect(run.states[7].player.onGround).toBe(true);
    expect(run.states[7].player.vx).toBe(-goldenConfig.player.move.maxRunSpeed);
    expect(run.states[7].player.vy).toBe(0);
    expect(run.states[7].player.facing).toBe(-1);

    // 幀 8（次幀無輸入）：交回一般地面控制，以 groundDecel(256) 減速為 -768
    expect(run.states[8].player.vx).toBe(
      -goldenConfig.player.move.maxRunSpeed + goldenConfig.player.move.groundDecel,
    );

    // 精確驗證 21F 冷卻邊界：取消幀為幀 3 → 幀 23（第 21 個冷卻幀）前 cd=1 仍阻擋，幀 24（3 + 21）精確就緒！
    const beforeFrame23 = run.states[22]; // frame = 23
    expect(beforeFrame23.frame).toBe(23);
    expect(beforeFrame23.player.dash.normalDashCooldownFrames).toBe(1);
    const blockedAt23 = step(beforeFrame23, INPUT_BITS.DASH, goldenConfig, { world }).state;
    expect(blockedAt23.player.state).not.toBe('NormalDash');

    const beforeFrame24 = run.states[23]; // frame = 24
    expect(beforeFrame24.frame).toBe(24);
    expect(beforeFrame24.player.dash.normalDashCooldownFrames).toBe(0);
    const readyAt24 = step(beforeFrame24, INPUT_BITS.DASH, goldenConfig, { world }).state;
    expect(readyAt24.player.state).toBe('NormalDash');
  });

  it('NormalDash active 階段被換位取消至空中點：第 5 幀保留 4096，次幀起以 airDecel(32) 逐幀向 0 衰減 96 幀至 1024 後交回一般空中控制', () => {
    const { world, spawnX } = createCancelTestRoom();
    const airStartY = pxToFixed(400);
    const airMarker = createMarkerPoint(1, pxToFixed(2000), pxToFixed(300), 2, 0);
    const initial = createNormalDashReadyState(1111, world, spawnX, airStartY, [airMarker]);

    // 幀 0 按 RIGHT | DASH，幀 1（active 第 1 幀）立即按 SWAP 取消（同時驗證 active 第 1 幀即正確捕捉衝刺速度 4096）
    // 幀 1..4 Swap，幀 5 還原 4096，幀 6..101 共 96 幀衰減（4096 -> 1024）
    const totalDecelFrames =
      (goldenConfig.dash.normalDash.speed - goldenConfig.player.move.maxRunSpeed) /
      goldenConfig.player.move.airDecel;
    expect(totalDecelFrames).toBe(96);

    // 情境 A：空中衰減期間持續按住同向（RIGHT）→ 不截斷也不覆寫，逐幀以 airDecel(32) 衰減到 1024，之後維持 1024 不超速
    const masksHoldRight: InputMask[] = [
      INPUT_BITS.RIGHT | INPUT_BITS.DASH, // 幀 0
      INPUT_BITS.SWAP, // 幀 1：取消 NormalDash active 第 1 幀
      INPUT_MASK_NONE, // 幀 2
      INPUT_MASK_NONE, // 幀 3
      INPUT_MASK_NONE, // 幀 4
      ...Array<InputMask>(totalDecelFrames + 3).fill(INPUT_BITS.RIGHT), // 幀 5..103
    ];
    const runRight = runFrames(initial, masksHoldRight, goldenConfig, { world });

    expect(runRight.states[1].player.state).toBe('Swap');
    expect(runRight.states[1].player.swap.savedVx).toBe(goldenConfig.dash.normalDash.speed);

    // 幀 5（第 5 幀傳送結束）：進入 Air，保留完整衝刺水平速度 4096
    expect(runRight.states[5].player.state).toBe('Air');
    expect(runRight.states[5].player.onGround).toBe(false);
    expect(runRight.states[5].player.vx).toBe(goldenConfig.dash.normalDash.speed);
    expect(runRight.states[5].player.vy).toBe(0);

    // 幀 6..101：每幀精確減少 airDecel (32)
    for (let k = 1; k <= totalDecelFrames; k++) {
      expect(runRight.states[5 + k].player.onGround).toBe(false);
      expect(runRight.states[5 + k].player.vx).toBe(
        goldenConfig.dash.normalDash.speed - k * goldenConfig.player.move.airDecel,
      );
    }
    // 幀 101 精確到達 maxRunSpeed (1024)
    expect(runRight.states[5 + totalDecelFrames].player.vx).toBe(
      goldenConfig.player.move.maxRunSpeed,
    );
    // 幀 102、103（交回一般空中控制，持續按住 RIGHT）：維持 1024，不得超過 maxRunSpeed
    expect(runRight.states[5 + totalDecelFrames + 1].player.vx).toBe(
      goldenConfig.player.move.maxRunSpeed,
    );
    expect(runRight.states[5 + totalDecelFrames + 2].player.vx).toBe(
      goldenConfig.player.move.maxRunSpeed,
    );

    // 情境 B：到達 1024 後放開按鍵與按反向鍵 → 交回一般空中控制（放開減 airDecel=32 -> 992；按左減 airAccel=64 -> 960）
    const atMaxRunState = runRight.states[5 + totalDecelFrames];
    const releaseNext = step(atMaxRunState, INPUT_MASK_NONE, goldenConfig, { world }).state;
    expect(releaseNext.player.vx).toBe(
      goldenConfig.player.move.maxRunSpeed - goldenConfig.player.move.airDecel,
    );
    const reverseNext = step(atMaxRunState, INPUT_BITS.LEFT, goldenConfig, { world }).state;
    expect(reverseNext.player.vx).toBe(
      goldenConfig.player.move.maxRunSpeed - goldenConfig.player.move.airAccel,
    );

    // 情境 C：衰減期間完全無方向輸入 → 同樣每幀以 airDecel(32) 衰減（4096 -> 4064 -> 4032 ...）
    const masksNeutral: InputMask[] = [
      INPUT_BITS.RIGHT | INPUT_BITS.DASH,
      INPUT_BITS.SWAP,
      ...Array<InputMask>(10).fill(INPUT_MASK_NONE),
    ];
    const runNeutral = runFrames(initial, masksNeutral, goldenConfig, { world });
    expect(runNeutral.states[5].player.vx).toBe(4096);
    expect(runNeutral.states[6].player.vx).toBe(4064);
    expect(runNeutral.states[7].player.vx).toBe(4032);
  });

  it('NormalDash 後搖階段也可被換位取消，冷卻從取消當幀起算且 savedVx 為 0', () => {
    const { world, floorTopY, spawnX, spawnY } = createCancelTestRoom();
    const groundMarker = createMarkerPoint(1, pxToFixed(2500), floorTopY, 2, 0);
    const initial = createNormalDashReadyState(1112, world, spawnX, spawnY, [groundMarker]);

    // NormalDash: startup=1 (幀 0), active=10 (幀 1..10), recovery=2 (幀 11..12)
    // 幀 11（後搖第 1 幀）按換位取消
    const masks = Array<InputMask>(17).fill(INPUT_MASK_NONE);
    masks[0] = INPUT_BITS.RIGHT | INPUT_BITS.DASH;
    masks[11] = INPUT_BITS.SWAP;
    const run = runFrames(initial, masks, goldenConfig, { world });

    expect(run.states[10].player.state).toBe('NormalDash');
    expect(run.states[10].player.dash.phase).toBe('active');
    expect(run.states[11].player.state).toBe('Swap');
    expect(run.states[11].player.swap.savedVx).toBe(0);
    expect(run.states[11].player.dash.normalDashCooldownFrames).toBe(
      goldenConfig.dash.normalDash.cooldownFrames - 1,
    );
    expect(run.states[15].player.state).toBe('Idle');
    expect(run.states[15].player.vx).toBe(0);
  });
});

describe('無敵衝刺（IDash）被換位取消：冷卻起算、剩餘無敵幀保留保護與速度規則（GDD 第 2.1、2.2、10.3 節）', () => {
  it('IDash active 階段被換位取消：冷卻 150F 從取消當幀起算、剩餘無敵幀保留繼續倒數並於 4F 傳送中免疫傷害與 Hazard', () => {
    const { world, floorTopY, spawnX, spawnY } = createCancelTestRoom();
    const targetFootX = pxToFixed(2400);
    const targetTopX = targetFootX - pxToFixed(10);
    const targetTopY = floorTopY - goldenConfig.player.hitbox.height;
    const groundMarker = createMarkerPoint(1, targetFootX, floorTopY, 2, 0);
    let state = withMarkers(
      createInitialSimState(goldenConfig, 1113, { x: spawnX, y: spawnY }, world),
      [groundMarker],
    );

    // 幀 0 發動向右 IDash（startup 1F）
    state = step(state, INPUT_BITS.RIGHT | INPUT_BITS.DASH, goldenConfig, { world }).state;
    // 幀 1、幀 2 為 IDash active 第 1、2 幀（invuln: 12->11, 11->10）
    state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
    state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
    expect(state.player.state).toBe('IDash');
    expect(state.player.invulnFrames).toBe(10);
    expect(state.player.dash.iDashCooldownFrames).toBe(0);

    // 在落點注入 Hazard 區與傷害來源，在原位亦注入傷害來源
    const hazardAtTarget = createHazardZone(
      'target-spikes',
      createAabb(targetTopX, targetTopY, goldenConfig.player.hitbox.width, goldenConfig.player.hitbox.height),
      2,
    );

    // 幀 3（IDash active 第 3 幀，剩 10F 無敵）按 SWAP 取消，同幀原位注入傷害 → 必須由剩餘無敵免疫！
    const cancelOriginX = state.player.x;
    const cancelRes = step(state, INPUT_BITS.SWAP, goldenConfig, {
      world,
      hazardZones: [hazardAtTarget],
      damageSources: [
        createFakeHit({
          box: createAabb(
            cancelOriginX,
            spawnY,
            goldenConfig.player.hitbox.width,
            goldenConfig.player.hitbox.height,
          ),
          damage: 2,
          attackInstanceId: 9301,
        }),
      ],
    });
    state = cancelRes.state;
    expect(state.player.state).toBe('Swap');
    expect(state.player.hp).toBe(goldenConfig.player.hp);
    expect(state.player.swap.pendingHit).toBe(false);
    expect(state.player.invulnFrames).toBe(9); // 10 -> 9，保留繼續倒數
    expect(state.player.swap.savedVx).toBe(goldenConfig.dash.iDash.speed);
    expect(state.player.dash.iDashCooldownFrames).toBe(
      goldenConfig.dash.iDash.cooldownFrames - 1,
    );
    expect(extractStateTransitions(cancelRes.events)).toEqual([
      expect.objectContaining({
        frame: 3,
        from: 'IDash',
        to: 'Swap',
        reason: 'swap_cancel_dash',
      }),
    ]);

    // 幀 4（Swap 第 2 幀，原位）、幀 5（Swap 第 3 幀，目標點＋Hazard）、幀 6（Swap 第 4 幀，目標點＋傷害來源）
    // 整個 4F 傳送期間剩餘無敵幀皆 > 0，全程免疫不扣血！
    for (let f = 4; f <= 6; f++) {
      const hitX = f === 4 ? cancelOriginX : targetTopX;
      state = step(state, INPUT_MASK_NONE, goldenConfig, {
        world,
        hazardZones: [hazardAtTarget],
        damageSources: [
          createFakeHit({
            box: createAabb(
              hitX,
              spawnY,
              goldenConfig.player.hitbox.width,
              goldenConfig.player.hitbox.height,
            ),
            damage: 2,
            attackInstanceId: 9300 + f,
          }),
        ],
      }).state;
      expect(state.player.state).toBe('Swap');
      expect(state.player.hp).toBe(goldenConfig.player.hp);
      expect(state.player.swap.pendingHit).toBe(false);
      expect(state.player.invulnFrames).toBe(12 - f);
    }

    // 幀 7（第 5 幀傳送結束）：安全落於地面，速度截斷為 +maxRunSpeed (1024)，且仍保有剩餘 5F 無敵（6 -> 5）
    state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
    expect(state.player.state).toBe('Run');
    expect(state.player.vx).toBe(goldenConfig.player.move.maxRunSpeed);
    expect(state.player.invulnFrames).toBe(5);

    // 精確驗證 150F 冷卻起算自取消當幀（幀 3）：
    // 推到幀 152（第 150 個冷卻幀）開始前：cd = 1 → 按衝刺發動 NormalDash；
    // 推到幀 153（3 + 150）開始前：cd = 0 → 按衝刺發動 IDash！
    let probe = state;
    while (probe.frame < 152) {
      probe = step(probe, INPUT_MASK_NONE, goldenConfig, { world }).state;
    }
    expect(probe.frame).toBe(152);
    expect(probe.player.dash.iDashCooldownFrames).toBe(1);
    const at152 = step(probe, INPUT_BITS.DASH, goldenConfig, { world }).state;
    expect(at152.player.state).toBe('NormalDash');

    const before153 = step(probe, INPUT_MASK_NONE, goldenConfig, { world }).state;
    expect(before153.frame).toBe(153);
    expect(before153.player.dash.iDashCooldownFrames).toBe(0);
    const at153 = step(before153, INPUT_BITS.DASH, goldenConfig, { world }).state;
    expect(at153.player.state).toBe('IDash');
  });

  it('IDash 尾段剩餘無敵不足 4F 時換位：前幾幀免疫，無敵歸零後的傳送幀正常受擊並於第 5 幀硬直', () => {
    const { world, floorTopY, spawnX, spawnY } = createCancelTestRoom();
    const targetFootX = pxToFixed(2200);
    const targetTopX = targetFootX - pxToFixed(10);
    let state = withMarkers(
      createInitialSimState(goldenConfig, 1114, { x: spawnX, y: spawnY }, world),
      [createMarkerPoint(1, targetFootX, floorTopY, 2, 0)],
    );

    // 幀 0 啟動，幀 1..10 跑 10 個 active 幀 → 剩餘 invulnFrames = 2
    state = step(state, INPUT_BITS.RIGHT | INPUT_BITS.DASH, goldenConfig, { world }).state;
    for (let i = 0; i < 10; i++) {
      state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
    }
    expect(state.player.state).toBe('IDash');
    expect(state.player.invulnFrames).toBe(2);

    // Swap 第 1 幀（invuln 2->1）：原位攻擊免疫
    const originX = state.player.x;
    state = step(state, INPUT_BITS.SWAP, goldenConfig, {
      world,
      damageSources: [
        createFakeHit({
          box: createAabb(originX, spawnY, pxToFixed(20), pxToFixed(40)),
          damage: 2,
          attackInstanceId: 9401,
        }),
      ],
    }).state;
    expect(state.player.hp).toBe(5);
    expect(state.player.invulnFrames).toBe(1);

    // Swap 第 2 幀（invuln 1->0）：原位攻擊仍免疫
    state = step(state, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [
        createFakeHit({
          box: createAabb(originX, spawnY, pxToFixed(20), pxToFixed(40)),
          damage: 2,
          attackInstanceId: 9402,
        }),
      ],
    }).state;
    expect(state.player.hp).toBe(5);
    expect(state.player.invulnFrames).toBe(0);

    // Swap 第 3 幀（invuln === 0，受擊框移至目標點）：目標點攻擊命中扣血並記錄 pendingHit
    state = step(state, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [
        createDamageSource(
          createAabb(targetTopX, spawnY, pxToFixed(20), pxToFixed(40)),
          2,
          9403,
          targetTopX + pxToFixed(30),
        ),
      ],
    }).state;
    expect(state.player.state).toBe('Swap');
    expect(state.player.hp).toBe(3);
    expect(state.player.swap.pendingHit).toBe(true);

    // Swap 第 4 幀照常跑完，第 5 幀進入 HurtStun
    state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
    expect(state.player.state).toBe('Swap');
    state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
    expect(state.player.state).toBe('HurtStun');
    expect(state.player.hp).toBe(3);
  });

  it('IDash active 被換位取消至空中點：保留 -3840 並以 airDecel(32) 逐幀衰減 88 幀至 -1024；脫戰取消不進冷卻', () => {
    const { world, spawnX } = createCancelTestRoom();
    const airStartY = pxToFixed(400);
    const airMarker = createMarkerPoint(1, pxToFixed(2800), pxToFixed(300), 2, 0);
    const base = createInitialSimState(goldenConfig, 1115, { x: spawnX, y: airStartY }, world);
    const outOfCombat = withMarkers(
      {
        ...base,
        inCombat: false,
      },
      [airMarker],
    );

    const totalDecelFrames =
      (goldenConfig.dash.iDash.speed - goldenConfig.player.move.maxRunSpeed) /
      goldenConfig.player.move.airDecel;
    expect(totalDecelFrames).toBe(88);

    // 幀 0 向左 IDash，幀 1（active 第 1 幀）立即換位取消，之後空中持續按住 LEFT 觀察衰減
    const masks: InputMask[] = [
      INPUT_BITS.LEFT | INPUT_BITS.DASH, // 幀 0
      INPUT_BITS.SWAP, // 幀 1
      INPUT_MASK_NONE, // 幀 2
      INPUT_MASK_NONE, // 幀 3
      INPUT_MASK_NONE, // 幀 4
      ...Array<InputMask>(totalDecelFrames + 2).fill(INPUT_BITS.LEFT),
    ];
    const run = runFrames(outOfCombat, masks, goldenConfig, { world });

    // 脫戰 IDash 被換位取消：不進冷卻，但仍保留完整 12F 無敵（幀 1 末 11）與速度 -3840
    expect(run.states[1].player.state).toBe('Swap');
    expect(run.states[1].player.dash.iDashCooldownFrames).toBe(0);
    expect(run.states[1].player.invulnFrames).toBe(goldenConfig.dash.iDash.invulnFrames - 1);
    expect(run.states[1].player.swap.savedVx).toBe(-goldenConfig.dash.iDash.speed);

    // 幀 5（第 5 幀）：進入 Air，保留 -3840
    expect(run.states[5].player.state).toBe('Air');
    expect(run.states[5].player.vx).toBe(-goldenConfig.dash.iDash.speed);

    // 幀 6..93（共 88 幀）：逐幀 +32 向 0 衰減至 -1024
    for (let k = 1; k <= totalDecelFrames; k++) {
      expect(run.states[5 + k].player.vx).toBe(
        -goldenConfig.dash.iDash.speed + k * goldenConfig.player.move.airDecel,
      );
    }
    expect(run.states[5 + totalDecelFrames].player.vx).toBe(-goldenConfig.player.move.maxRunSpeed);
    // 到達 -1024 後繼續按左維持 -1024（不超速）
    expect(run.states[5 + totalDecelFrames + 1].player.vx).toBe(
      -goldenConfig.player.move.maxRunSpeed,
    );
  });
});

describe('純函式不可變性與確定性重播驗證（T-11 綜合互動腳本）', () => {
  it('涵蓋放點取消、平 A 後搖緩衝取消、衝刺取消與硬直結束緩衝換位的完整序列重跑兩次，逐幀雜湊與日誌完全一致', () => {
    const { world, spawnX, spawnY } = createCancelTestRoom();
    const initial = createInitialSimState(goldenConfig, 1116, { x: spawnX, y: spawnY }, world);

    const script: InputMask[] = [
      INPUT_BITS.PLACE_MARKER, // 幀 0：放點進 PlaceMarker
      INPUT_MASK_NONE, // 幀 1
      INPUT_BITS.SWAP, // 幀 2：取消 PlaceMarker 後搖進入 Swap
      INPUT_MASK_NONE,
      INPUT_MASK_NONE,
      INPUT_MASK_NONE,
      INPUT_MASK_NONE, // 幀 6：結束換位回 Idle
      INPUT_MASK_NONE,
      INPUT_MASK_NONE,
      INPUT_MASK_NONE,
      INPUT_BITS.ATTACK, // 幀 10：平 A 起手
      INPUT_MASK_NONE,
      INPUT_MASK_NONE,
      INPUT_MASK_NONE,
      INPUT_MASK_NONE,
      INPUT_MASK_NONE,
      INPUT_MASK_NONE,
      INPUT_BITS.SWAP, // 幀 17：判定中按換位 → 進緩衝
      INPUT_MASK_NONE,
      INPUT_MASK_NONE, // 幀 19：後搖第 1 幀自動換位取消
      INPUT_MASK_NONE,
      INPUT_MASK_NONE,
      INPUT_MASK_NONE,
      INPUT_MASK_NONE, // 幀 23：換位結束
      INPUT_MASK_NONE,
      INPUT_MASK_NONE,
      INPUT_MASK_NONE,
      INPUT_BITS.RIGHT | INPUT_BITS.DASH, // 幀 27：發動 IDash
      INPUT_MASK_NONE, // 幀 28：IDash active
      INPUT_BITS.SWAP, // 幀 29：取消 IDash（注意第 1 個點已用 2 次消失，此幀無點不會誤取消；接著補點測試）
      INPUT_MASK_NONE,
    ];

    const runOnce = () => {
      let s = deepFreeze(structuredClone(initial));
      const frozenWorld = deepFreeze(structuredClone(world));
      const frozenConfig = deepFreeze(structuredClone(goldenConfig));
      const hashes: string[] = [];
      const lines: string[] = [];
      for (let i = 0; i < script.length; i++) {
        const res = step(s, script[i], frozenConfig, { world: frozenWorld });
        s = deepFreeze(res.state);
        hashes.push(hashSimState(s));
        const frameLines = formatStateTransitionLines(extractStateTransitions(res.events));
        for (let j = 0; j < frameLines.length; j++) {
          lines.push(frameLines[j]);
        }
      }
      return { hashes, lines };
    };

    const a = runOnce();
    const b = runOnce();
    expect(a.hashes).toEqual(b.hashes);
    expect(a.lines).toEqual(b.lines);
    expect(a.lines).toContain('F2 PlaceMarker -> Swap (swap_cancel_place_marker)');
    expect(a.lines).toContain('F19 MeleeAttack -> Swap (swap_cancel_melee)');
  });
});
