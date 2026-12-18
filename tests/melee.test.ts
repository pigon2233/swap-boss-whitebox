// tests/melee.test.ts｜T-08 驗收：三段平 A（起手／判定中／後搖、橫劈／上劈／下劈、空中平 A、連段窗口與傷害 1/1/2、AttackInstanceID 去重、下劈回彈與重置空中一般衝刺）。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseTunablesJson, type TunablesConfig } from '../src/sim/config';
import { divFloor, pxToFixed } from '../src/sim/fixed';
import { hashSimState } from '../src/sim/hash';
import type { AttackHitResult, MeleePhase } from '../src/sim/hitbox';
import { INPUT_BITS, INPUT_MASK_NONE, type InputMask } from '../src/sim/input';
import { extractStateTransitions, formatStateTransitionLines, type SimEvent } from '../src/sim/log';
import { createMarkerPoint } from '../src/sim/marker';
import { createInitialSimState, type SimState } from '../src/sim/state';
import { step } from '../src/sim/step';
import {
  createAabb,
  createRoomBounds,
  createSolidRect,
  createWorld,
  type WorldData,
} from '../src/sim/world';
import {
  applyAttackHitsToTargets,
  createFakeTarget,
  createFakeTargetAbove,
  createFakeTargetBelow,
  createFakeTargetInFrontOf,
  toAttackTargets,
  type FakeTarget,
} from './helpers/fake-target';

const root = fileURLToPath(new URL('..', import.meta.url));
const goldenRaw = readFileSync(resolve(root, 'tests/fixtures/golden-tunables.json'), 'utf8');
const goldenConfig = parseTunablesJson(goldenRaw);

/** 建立寬敞的測試用白盒平地房間。 */
function createMeleeTestWorld(): {
  world: WorldData;
  floorTopY: number;
  spawnX: number;
  spawnY: number;
} {
  const bounds = createRoomBounds(0, 0, pxToFixed(1200), pxToFixed(600));
  const floorTopY = pxToFixed(550);
  const floor = createSolidRect(
    'floor',
    'floor',
    createAabb(0, floorTopY, pxToFixed(1200), pxToFixed(50)),
  );
  const world = createWorld(bounds, [floor]);
  const spawnX = pxToFixed(400);
  const spawnY = floorTopY - goldenConfig.player.hitbox.height;
  return { world, floorTopY, spawnX, spawnY };
}

/** 深度凍結工具，驗證模擬層純函式不修改傳入參數。 */
function deepFreeze<T>(obj: T): T {
  if (obj !== null && typeof obj === 'object') {
    Object.freeze(obj);
    for (const value of Object.values(obj as Record<string, unknown>)) {
      deepFreeze(value);
    }
  }
  return obj;
}

/** 連續執行輸入序列並同步追蹤假目標受擊狀態。 */
function runMeleeSequence(
  initial: SimState,
  masks: readonly InputMask[],
  config: TunablesConfig,
  world: WorldData,
  initialTargets: readonly FakeTarget[] = [],
): {
  state: SimState;
  states: SimState[];
  targets: readonly FakeTarget[];
  allHits: AttackHitResult[];
} {
  let state = initial;
  let targets = initialTargets;
  const states: SimState[] = [];
  const allHits: AttackHitResult[] = [];

  for (let i = 0; i < masks.length; i++) {
    const res = step(state, masks[i], config, {
      world,
      attackTargets: targets.length > 0 ? toAttackTargets(targets) : undefined,
    });
    state = res.state;
    states.push(state);
    if (res.attackHits.length > 0) {
      allHits.push(...res.attackHits);
      targets = applyAttackHitsToTargets(targets, res.attackHits);
    }
  }

  return { state, states, targets, allHits };
}

describe('三段平 A 階段幀數（依設定檔 startup／active／recovery，GDD 第 2.1、3、10.2 節）', () => {
  it('單段平 A 精確分開記錄起手、判定中、後搖，只在判定中產生作用中 Hitbox，結束當幀退回 Idle', () => {
    const { world, spawnX, spawnY } = createMeleeTestWorld();
    const initial = createInitialSimState(goldenConfig, 101, { x: spawnX, y: spawnY }, world);
    const startup = goldenConfig.melee.startupFrames;
    const active = goldenConfig.melee.activeFrames;
    const recovery = goldenConfig.melee.recoveryFrames;
    const total = startup + active + recovery;

    // 第 0 幀按平 A，之後連續 total 幀無輸入（共 total + 1 幀）
    const masks: InputMask[] = [INPUT_BITS.ATTACK, ...Array<InputMask>(total).fill(INPUT_MASK_NONE)];
    const run = runMeleeSequence(initial, masks, goldenConfig, world);

    const phases: MeleePhase[] = run.states.map((s) => s.player.melee.phase);
    const hitboxCounts = run.states.map((s) => s.player.activeHitboxes.length);

    // 起手階段：無判定框
    expect(phases.slice(0, startup)).toEqual(Array<MeleePhase>(startup).fill('startup'));
    expect(hitboxCounts.slice(0, startup)).toEqual(Array<number>(startup).fill(0));

    // 判定中階段：有 1 個作用中判定框
    expect(phases.slice(startup, startup + active)).toEqual(Array<MeleePhase>(active).fill('active'));
    expect(hitboxCounts.slice(startup, startup + active)).toEqual(Array<number>(active).fill(1));

    // 後搖階段：無判定框
    expect(phases.slice(startup + active, total)).toEqual(Array<MeleePhase>(recovery).fill('recovery'));
    expect(hitboxCounts.slice(startup + active, total)).toEqual(Array<number>(recovery).fill(0));

    // 前 total 幀皆維持 MeleeAttack、連段第 1 段、同一 AttackInstanceID
    for (let i = 0; i < total; i++) {
      expect(run.states[i].player.state).toBe('MeleeAttack');
      expect(run.states[i].player.melee.comboStep).toBe(1);
      expect(run.states[i].player.melee.attackInstanceId).toBe(1);
    }

    // 第 total + 1 幀（索引 total）：後搖結束退出 MeleeAttack 回 Idle，清空平 A 子狀態
    expect(run.states[total].player.state).toBe('Idle');
    expect(run.states[total].player.melee.phase).toBe('none');
    expect(run.states[total].player.melee.direction).toBe('none');
    expect(run.states[total].player.melee.comboStep).toBe(0);
    expect(run.states[total].player.melee.attackInstanceId).toBe(0);
    expect(run.states[total].player.activeHitboxes).toEqual([]);
  });
});

describe('橫劈、上劈、下劈輸入方式與精確判定框（GDD 第 10.2 節）', () => {
  it('地面平 A ＝ 橫劈（68×32px 前方垂直置中）；地面按住下＋平 A 仍視為橫劈；向左面向時判定框在左側', () => {
    const { world, spawnX, spawnY } = createMeleeTestWorld();
    const initial = createInitialSimState(goldenConfig, 102, { x: spawnX, y: spawnY }, world);
    const activeIdx = goldenConfig.melee.startupFrames;

    // 1. 面向右橫劈
    const rightRun = runMeleeSequence(
      initial,
      [INPUT_BITS.ATTACK, ...Array<InputMask>(activeIdx).fill(INPUT_MASK_NONE)],
      goldenConfig,
      world,
    );
    const rightActive = rightRun.states[activeIdx].player;
    expect(rightActive.melee.direction).toBe('horizontal');
    expect(rightActive.activeHitboxes).toHaveLength(1);
    const rightBox = rightActive.activeHitboxes[0].box;
    expect(rightBox).toEqual({
      x: rightActive.x + rightActive.width,
      y: rightActive.y + divFloor(rightActive.height - goldenConfig.melee.hitboxHorizontal.height, 2),
      width: goldenConfig.melee.hitboxHorizontal.width, // 68px = 17408
      height: goldenConfig.melee.hitboxHorizontal.height, // 32px = 8192
    });

    // 2. 地面按住下＋平 A → 必須視為橫劈（非下劈）
    const groundDownRun = runMeleeSequence(
      initial,
      [INPUT_BITS.DOWN | INPUT_BITS.ATTACK, ...Array<InputMask>(activeIdx).fill(INPUT_MASK_NONE)],
      goldenConfig,
      world,
    );
    expect(groundDownRun.states[activeIdx].player.melee.direction).toBe('horizontal');

    // 3. 面向左橫劈（按住左＋平 A）
    const leftRun = runMeleeSequence(
      initial,
      [INPUT_BITS.LEFT | INPUT_BITS.ATTACK, ...Array<InputMask>(activeIdx).fill(INPUT_MASK_NONE)],
      goldenConfig,
      world,
    );
    const leftActive = leftRun.states[activeIdx].player;
    expect(leftActive.facing).toBe(-1);
    expect(leftActive.melee.direction).toBe('horizontal');
    expect(leftActive.activeHitboxes[0].box).toEqual({
      x: leftActive.x - goldenConfig.melee.hitboxHorizontal.width,
      y: leftActive.y + divFloor(leftActive.height - goldenConfig.melee.hitboxHorizontal.height, 2),
      width: goldenConfig.melee.hitboxHorizontal.width,
      height: goldenConfig.melee.hitboxHorizontal.height,
    });
  });

  it('按住上＋平 A ＝ 上劈（40×68px 身體上方水平置中），命中上方假目標且不命中前方目標', () => {
    const { world, spawnX, spawnY } = createMeleeTestWorld();
    const initial = createInitialSimState(goldenConfig, 103, { x: spawnX, y: spawnY }, world);
    const targetAbove = createFakeTargetAbove(initial.player, { id: 1, hp: 10 });
    const targetFront = createFakeTargetInFrontOf(initial.player, {
      id: 2,
      hp: 10,
      distancePx: 30,
    });
    const activeIdx = goldenConfig.melee.startupFrames;

    const run = runMeleeSequence(
      initial,
      [INPUT_BITS.UP | INPUT_BITS.ATTACK, ...Array<InputMask>(10).fill(INPUT_MASK_NONE)],
      goldenConfig,
      world,
      [targetAbove, targetFront],
    );

    const activePlayer = run.states[activeIdx].player;
    expect(activePlayer.melee.direction).toBe('up');
    expect(activePlayer.activeHitboxes[0].box).toEqual({
      x: activePlayer.x + divFloor(activePlayer.width - goldenConfig.melee.hitboxUp.width, 2),
      y: activePlayer.y - goldenConfig.melee.hitboxUp.height,
      width: goldenConfig.melee.hitboxUp.width, // 40px = 10240
      height: goldenConfig.melee.hitboxUp.height, // 68px = 17408
    });

    expect(run.targets[0].hitCount).toBe(1);
    expect(run.targets[0].totalDamageTaken).toBe(1);
    expect(run.targets[1].hitCount).toBe(0);
  });

  it('空中按住下＋平 A ＝ 下劈（40×68px 腳下水平置中），且空中平 A 的水平加減速與重力和一般空中移動完全相同（v0.10）', () => {
    const { world } = createMeleeTestWorld();
    // 讓玩家從空中帶有固定水平速度 vx = 512 開始
    const airBase = createInitialSimState(
      goldenConfig,
      104,
      { x: pxToFixed(400), y: pxToFixed(200) },
      world,
    );
    const airMoving: SimState = {
      ...airBase,
      player: {
        ...airBase.player,
        vx: 512,
        vy: 0,
      },
    };
    expect(airMoving.player.onGround).toBe(false);
    const activeIdx = goldenConfig.melee.startupFrames;

    // 空中按下＋平 A，之後按住左鍵：v0.10 起空中平 A 照常套用空中加減速
    const masks: InputMask[] = [
      INPUT_BITS.DOWN | INPUT_BITS.ATTACK,
      ...Array<InputMask>(8).fill(INPUT_BITS.LEFT),
    ];
    const run = runMeleeSequence(airMoving, masks, goldenConfig, world);
    // 對照組：相同方向輸入但不按平 A 的一般空中移動
    const baseline = runMeleeSequence(
      airMoving,
      masks.map((m) => m & ~INPUT_BITS.ATTACK),
      goldenConfig,
      world,
    );

    for (let i = 0; i < 9; i++) {
      expect(run.states[i].player.state).toBe('MeleeAttack');
      expect(baseline.states[i].player.state).toBe('Air');
      expect(run.states[i].player.x).toBe(baseline.states[i].player.x);
      expect(run.states[i].player.y).toBe(baseline.states[i].player.y);
      expect(run.states[i].player.vx).toBe(baseline.states[i].player.vx);
      expect(run.states[i].player.vy).toBe(baseline.states[i].player.vy);
    }
    // 按住左鍵後水平速度確實改變（不再被鎖定為初速）
    expect(run.states[8].player.vx).toBeLessThan(512);

    const activePlayer = run.states[activeIdx].player;
    expect(activePlayer.melee.direction).toBe('down');
    expect(activePlayer.activeHitboxes[0].box).toEqual({
      x: activePlayer.x + divFloor(activePlayer.width - goldenConfig.melee.hitboxDown.width, 2),
      y: activePlayer.y + activePlayer.height,
      width: goldenConfig.melee.hitboxDown.width, // 40px = 10240
      height: goldenConfig.melee.hitboxDown.height, // 68px = 17408
    });
  });
});

describe('三段連段接續窗口、傷害 1/1/2 與連段重置（GDD 第 10.2 節）', () => {
  it('第 1、2 段後搖期間按下平 A 順利接續至第 2、3 段，傷害依序為 1 / 1 / 2（總傷害 4），第 3 段後搖結束重置回第 1 段', () => {
    const { world, spawnX, spawnY } = createMeleeTestWorld();
    const initial = createInitialSimState(goldenConfig, 201, { x: spawnX, y: spawnY }, world);
    const target = createFakeTargetInFrontOf(initial.player, { id: 10, hp: 20 });

    const hitstop12 = goldenConfig.feedback.hitstopMeleeFrames;
    const hitstop3 = goldenConfig.feedback.hitstopFinisherFrames;
    const seg1Len = MELEE_TOTAL + hitstop12;
    const seg2Start = seg1Len;
    const seg2Len = MELEE_TOTAL + hitstop12;
    const seg3Start = seg2Start + seg2Len;
    const seg3Len = MELEE_TOTAL + hitstop3;
    const idleFrame = seg3Start + seg3Len;
    const reAttackFrame = idleFrame + 1;

    const masks = Array<InputMask>(reAttackFrame + MELEE_TOTAL + hitstop12 + 2).fill(INPUT_MASK_NONE);
    masks[0] = INPUT_BITS.ATTACK;
    masks[MELEE_RECOVERY_START + hitstop12 + 1] = INPUT_BITS.ATTACK; // 第 1 段後搖預約第 2 段
    masks[seg2Start + MELEE_RECOVERY_START + hitstop12 + 1] = INPUT_BITS.ATTACK; // 第 2 段後搖預約第 3 段
    masks[reAttackFrame] = INPUT_BITS.ATTACK; // 第 3 段結束回 Idle 後再按平 A → 回到第 1 段

    const run = runMeleeSequence(initial, masks, goldenConfig, world, [target]);

    // 驗證每段連段編號與攻擊實例 ID
    expect(run.states[MELEE_STARTUP].player.melee.comboStep).toBe(1);
    expect(run.states[seg2Start].player.melee.comboStep).toBe(2);
    expect(run.states[seg2Start].player.melee.phase).toBe('startup');
    expect(run.states[seg3Start].player.melee.comboStep).toBe(3);
    expect(run.states[seg3Start].player.melee.phase).toBe('startup');
    expect(run.states[idleFrame].player.state).toBe('Idle');
    expect(run.states[idleFrame].player.melee.comboStep).toBe(0);
    // 第 3 段後搖結束後再按平 A → 回到第 1 段
    expect(run.states[reAttackFrame].player.state).toBe('MeleeAttack');
    expect(run.states[reAttackFrame].player.melee.comboStep).toBe(1);

    // 4 次出手應命中目標 4 次，傷害依序為 [1, 1, 2, 1]，且 4 次 AttackInstanceID 皆不同
    expect(run.allHits.map((h) => h.damage)).toEqual([1, 1, 2, 1]);
    expect(run.allHits.map((h) => h.comboStep)).toEqual([1, 2, 3, 1]);
    expect(run.allHits.map((h) => h.attackInstanceId)).toEqual([1, 2, 3, 4]);
    expect(run.targets[0].hitCount).toBe(4);
    expect(run.targets[0].totalDamageTaken).toBe(5);
    expect(run.targets[0].hp).toBe(15);
  });

  it('判定中末段按下平 A 經 6F 緩衝於後搖第 1 幀自動預約接續；起手早段按下因緩衝過期不接續；後搖結束未按則重置回第 1 段', () => {
    const { world, spawnX, spawnY } = createMeleeTestWorld();
    const initial = createInitialSimState(goldenConfig, 202, { x: spawnX, y: spawnY }, world);

    // 情境 A：第 1 段 active 末段按下平 A → 進入後搖即預約第 2 段
    const masksBuffered = Array<InputMask>(MELEE_TOTAL + 5).fill(INPUT_MASK_NONE);
    masksBuffered[0] = INPUT_BITS.ATTACK;
    masksBuffered[MELEE_RECOVERY_START - 2] = INPUT_BITS.ATTACK;
    const runBuffered = runMeleeSequence(initial, masksBuffered, goldenConfig, world);
    expect(runBuffered.states[MELEE_RECOVERY_START].player.melee.phase).toBe('recovery');
    expect(runBuffered.states[MELEE_RECOVERY_START].player.melee.comboQueued).toBe(true);
    expect(runBuffered.states[MELEE_TOTAL].player.melee.comboStep).toBe(2);

    // 情境 B：起手早段按下平 A 且距後搖超過緩衝上限 → 緩衝已過期，不應接續第 2 段
    const shortBufferConfig: TunablesConfig = {
      ...goldenConfig,
      input: {
        ...goldenConfig.input,
        bufferFrames: Math.max(1, MELEE_RECOVERY_START - 2),
      },
    };
    const masksExpired = Array<InputMask>(MELEE_TOTAL + 5).fill(INPUT_MASK_NONE);
    masksExpired[0] = INPUT_BITS.ATTACK;
    masksExpired[1] = INPUT_BITS.ATTACK;
    const runExpired = runMeleeSequence(initial, masksExpired, shortBufferConfig, world);
    expect(runExpired.states[MELEE_RECOVERY_START].player.melee.phase).toBe('recovery');
    expect(runExpired.states[MELEE_RECOVERY_START].player.melee.comboQueued).toBe(false);
    expect(runExpired.states[MELEE_TOTAL].player.state).toBe('Idle');

    // 情境 C：後搖結束未接續，次幀再按平 A → 連段已重置回第 1 段
    const masksReset = Array<InputMask>(MELEE_TOTAL + 5).fill(INPUT_MASK_NONE);
    masksReset[0] = INPUT_BITS.ATTACK;
    masksReset[MELEE_TOTAL + 1] = INPUT_BITS.ATTACK;
    const runReset = runMeleeSequence(initial, masksReset, goldenConfig, world);
    expect(runReset.states[MELEE_TOTAL].player.state).toBe('Idle');
    expect(runReset.states[MELEE_TOTAL + 1].player.state).toBe('MeleeAttack');
    expect(runReset.states[MELEE_TOTAL + 1].player.melee.comboStep).toBe(1);
  });
});

describe('AttackInstanceID 去重與多目標命中（GDD 第 9.3 節）', () => {
  it('同一 AttackInstanceID 在整個判定中對同一目標只結算 1 次傷害，但可同時命中不同目標', () => {
    const { world, spawnX, spawnY } = createMeleeTestWorld();
    const initial = createInitialSimState(goldenConfig, 301, { x: spawnX, y: spawnY }, world);

    // 兩個重疊於橫劈判定框內的不同目標
    const targetA = createFakeTargetInFrontOf(initial.player, { id: 101, hp: 10, distancePx: 5 });
    const targetB = createFakeTargetInFrontOf(initial.player, { id: 102, hp: 10, distancePx: 25 });
    // 遠處目標（不會被命中）
    const targetFar = createFakeTargetInFrontOf(initial.player, { id: 103, hp: 10, distancePx: 120 });

    const masks: InputMask[] = [
      INPUT_BITS.ATTACK,
      ...Array<InputMask>(MELEE_TOTAL + goldenConfig.feedback.hitstopMeleeFrames + 2).fill(INPUT_MASK_NONE),
    ];

    // 刻意不更新傳入的 attackTargets（仍傳原始未改動目標），驗證模擬層本身也完成 AttackInstanceID 去重
    let state = initial;
    const rawTargets = toAttackTargets([targetA, targetB, targetFar]);
    const hits: AttackHitResult[] = [];
    for (let i = 0; i < masks.length; i++) {
      const res = step(state, masks[i], goldenConfig, {
        world,
        attackTargets: rawTargets,
      });
      state = res.state;
      hits.push(...res.attackHits);
    }

    // 整個判定中，目標 101 與 102 各自只被命中剛好 1 次，遠處 103 為 0 次
    expect(hits).toHaveLength(2);
    expect(hits.map((h) => h.targetId)).toEqual([101, 102]);
    expect(hits[0].attackInstanceId).toBe(hits[1].attackInstanceId);
    expect(hits[0].damage).toBe(1);
    expect(hits[1].damage).toBe(1);
  });
});

describe('下劈命中回彈與重置空中一般衝刺次數（GDD 第 8、10.2 節）', () => {
  it('空中用完一般衝刺後下劈命中目標：立即回彈 vy = -1792 並重置空中一般衝刺次數為 1，且可再次於空中發動一般衝刺', () => {
    const { world } = createMeleeTestWorld();
    // 玩家在空中，戰鬥中且無敵衝刺冷卻中（強制走一般衝刺），空中一般衝刺次數已用完（0）
    const base = createInitialSimState(
      goldenConfig,
      401,
      { x: pxToFixed(400), y: pxToFixed(200) },
      world,
    );
    const airNoDash: SimState = {
      ...base,
      inCombat: true,
      player: {
        ...base.player,
        dash: {
          ...base.player.dash,
          iDashCooldownFrames: 120,
          normalDashCooldownFrames: 0,
          airNormalDashUsesLeft: 0,
        },
      },
    };

    // 在腳下放置兩個假目標（驗證回彈與次數重置，且同一次下劈只回彈一次）
    const belowTarget1 = createFakeTargetBelow(airNoDash.player, {
      id: 201,
      hp: 10,
      distancePx: 12,
    });
    const belowTarget2 = createFakeTarget({
      id: 202,
      box: createAabb(
        belowTarget1.box.x + pxToFixed(4),
        belowTarget1.box.y + pxToFixed(4),
        belowTarget1.box.width,
        belowTarget1.box.height,
      ),
      hp: 10,
    });

    // 驗證下劈前空中按衝刺無法發動（airNormalDashUsesLeft === 0）
    const cannotDash = step(airNoDash, INPUT_BITS.DASH, goldenConfig, { world });
    expect(cannotDash.state.player.state).toBe('Air');

    // 執行下劈：命中在 MELEE_STARTUP 觸發 hitstopMeleeFrames，之後在後搖第 1 幀取消發動空中一般衝刺
    const hitFrame = MELEE_STARTUP;
    const hitstop = goldenConfig.feedback.hitstopMeleeFrames;
    const recoveryFrame = MELEE_RECOVERY_START + hitstop;
    const masks = Array<InputMask>(recoveryFrame + 3).fill(INPUT_MASK_NONE);
    masks[0] = INPUT_BITS.DOWN | INPUT_BITS.ATTACK;
    masks[recoveryFrame] = INPUT_BITS.DASH;

    const run = runMeleeSequence(
      airNoDash,
      masks,
      goldenConfig,
      world,
      [belowTarget1, belowTarget2],
    );

    // 命中當幀（active 第 1 幀）：命中兩個目標，但僅觸發一次下劈回彈
    const hitFrameResults = run.allHits.filter((h) => h.frame === hitFrame);
    expect(hitFrameResults).toHaveLength(2);
    expect(hitFrameResults.filter((h) => h.triggeredDownBounce)).toHaveLength(1);

    // 命中當幀結束：vy 精確等於 downHitBounceVelocity (-1792)，空中一般衝刺次數重置為 1，觸發頓幀
    expect(run.states[hitFrame].player.vy).toBe(goldenConfig.melee.downHitBounceVelocity);
    expect(run.states[hitFrame].player.dash.airNormalDashUsesLeft).toBe(
      goldenConfig.dash.normalDash.airUses,
    );
    expect(run.states[hitFrame].player.melee.downBounceApplied).toBe(true);
    expect(run.states[hitFrame].hitstopFrames).toBe(hitstop);

    // 頓幀結束後第一個活動幀（hitFrame + hitstop + 1）玩家向上彈起（y 減小）
    expect(run.states[hitFrame + hitstop + 1].player.y).toBeLessThan(run.states[hitFrame].player.y);

    // 後搖第 1 幀：因下劈重置了空中一般衝刺次數，此刻按衝刺成功取消後搖並發動空中 NormalDash！
    expect(run.states[recoveryFrame].player.state).toBe('NormalDash');
    expect(run.states[recoveryFrame].player.dash.airNormalDashUsesLeft).toBe(0);
  });
});

describe('平 A 參數驅動、純函式不可變性與確定性驗證', () => {
  it('所有平 A 幀數、傷害、回彈速度與判定框尺寸完全由 TunablesConfig 驅動，且深度凍結輸入不被修改', () => {
    const { world, spawnX, spawnY } = createMeleeTestWorld();
    const customConfig: TunablesConfig = deepFreeze({
      ...structuredClone(goldenConfig),
      melee: {
        ...structuredClone(goldenConfig.melee),
        startupFrames: 2,
        activeFrames: 3,
        recoveryFrames: 4,
        damagePerCombo: [3, 5, 8],
        hitboxHorizontal: { width: pxToFixed(80), height: pxToFixed(40) },
      },
    });
    const frozenWorld = deepFreeze(structuredClone(world));

    const initial = createInitialSimState(customConfig, 501, { x: spawnX, y: spawnY }, frozenWorld);
    const target = createFakeTargetInFrontOf(initial.player, { id: 301, hp: 50 });

    // 自訂單段共 2 + 3 + 4 = 9F；計入命中頓幀（1/2 段 +3F、3 段 +5F）
    const customTotal = 2 + 3 + 4;
    const customRecStart = 2 + 3;
    const h12 = customConfig.feedback.hitstopMeleeFrames;
    const h3 = customConfig.feedback.hitstopFinisherFrames;
    const seg2Start = customTotal + h12;
    const seg3Start = seg2Start + customTotal + h12;
    const totalLen = seg3Start + customTotal + h3 + 2;

    const masks = Array<InputMask>(totalLen).fill(INPUT_MASK_NONE);
    masks[0] = INPUT_BITS.ATTACK;
    masks[customRecStart + h12 + 1] = INPUT_BITS.ATTACK;
    masks[seg2Start + customRecStart + h12 + 1] = INPUT_BITS.ATTACK;

    const runOnce = () => {
      let state = initial;
      let targets: readonly FakeTarget[] = [target];
      const hashes: string[] = [];
      const hits: AttackHitResult[] = [];
      const transitions = [];

      for (let i = 0; i < masks.length; i++) {
        const frozenState = deepFreeze(structuredClone(state));
        const frozenTargets = deepFreeze(toAttackTargets(targets));
        const res = step(frozenState, masks[i], customConfig, {
          world: frozenWorld,
          attackTargets: frozenTargets,
        });
        state = res.state;
        hashes.push(hashSimState(state));
        hits.push(...res.attackHits);
        transitions.push(...extractStateTransitions(res.events));
        targets = applyAttackHitsToTargets(targets, res.attackHits);
      }

      return { state, hashes, hits, transitions, targets };
    };

    const runA = runOnce();
    const runB = runOnce();

    expect(runA.hits.map((h) => h.damage)).toEqual([3, 5, 8]);
    expect(runA.targets[0].totalDamageTaken).toBe(16);
    expect(runA.hashes).toEqual(runB.hashes);
    expect(formatStateTransitionLines(runA.transitions)).toEqual(
      formatStateTransitionLines(runB.transitions),
    );
  });
});

// ---------------------------------------------------------------------------
// GDD v0.10（2026-12-18 關卡 C 試玩回饋）：平 A 全速邊走邊跳、起手與判定中鎖朝向、
// 後搖與下一段連擊可轉向、起手／判定中仍不可換位取消。
// 所有幀數與速度一律從載入的設定推導，避免數值調整後測試失效。
// ---------------------------------------------------------------------------

const MELEE_STARTUP = goldenConfig.melee.startupFrames;
const MELEE_ACTIVE = goldenConfig.melee.activeFrames;
const MELEE_TOTAL =
  goldenConfig.melee.startupFrames +
  goldenConfig.melee.activeFrames +
  goldenConfig.melee.recoveryFrames;
/** 後搖第 1 幀的索引（第 1 段由幀 0 起手時）。 */
const MELEE_RECOVERY_START = MELEE_STARTUP + MELEE_ACTIVE;

/** 移除遮罩中的平 A 位元，建立「同樣移動輸入但不出手」的對照組。 */
function withoutAttack(masks: readonly InputMask[]): InputMask[] {
  return masks.map((m) => m & ~INPUT_BITS.ATTACK);
}

/** 斷言兩組逐幀狀態的位置與速度完全相同（整數定點數精確比對）。 */
function expectSameKinematics(
  a: readonly SimState[],
  b: readonly SimState[],
  from: number,
  to: number,
): void {
  for (let i = from; i < to; i++) {
    expect({ i, x: a[i].player.x, y: a[i].player.y, vx: a[i].player.vx, vy: a[i].player.vy }).toEqual({
      i,
      x: b[i].player.x,
      y: b[i].player.y,
      vx: b[i].player.vx,
      vy: b[i].player.vy,
    });
  }
}

describe('v0.10 平 A 期間全速移動與跳躍（GDD 第 2.1、10.2 節）', () => {
  it('a) 地面平 A 期間按住左／右可照常加速到最大跑速，位置與速度和不出手時逐幀完全相同', () => {
    const { world, spawnX, spawnY } = createMeleeTestWorld();
    const initial = createInitialSimState(goldenConfig, 601, { x: spawnX, y: spawnY }, world);

    for (const dir of [INPUT_BITS.RIGHT, INPUT_BITS.LEFT]) {
      const masks: InputMask[] = [dir | INPUT_BITS.ATTACK, ...Array<InputMask>(MELEE_TOTAL).fill(dir)];
      const run = runMeleeSequence(initial, masks, goldenConfig, world);
      const baseline = runMeleeSequence(initial, withoutAttack(masks), goldenConfig, world);

      for (let i = 0; i < MELEE_TOTAL; i++) {
        expect(run.states[i].player.state).toBe('MeleeAttack');
      }
      expectSameKinematics(run.states, baseline.states, 0, masks.length);

      const sign = dir === INPUT_BITS.RIGHT ? 1 : -1;
      // 起手第 1 幀就開始移動，不被鎖在原地
      expect(Math.sign(run.states[0].player.x - initial.player.x)).toBe(sign);
      // 平 A 結束前已達最大跑速（若設定的加速幀數大於單段總幀數，至少速度持續朝輸入方向增加）
      const accelFrames = Math.ceil(
        goldenConfig.player.move.maxRunSpeed / goldenConfig.player.move.groundAccel,
      );
      if (accelFrames <= MELEE_TOTAL) {
        expect(run.states[MELEE_TOTAL - 1].player.vx).toBe(sign * goldenConfig.player.move.maxRunSpeed);
      } else {
        expect(Math.abs(run.states[MELEE_TOTAL - 1].player.vx)).toBeGreaterThan(
          Math.abs(run.states[0].player.vx),
        );
      }
      // 平 A 自然結束後依速度轉回 Run
      expect(run.states[MELEE_TOTAL].player.state).toBe('Run');
    }
  });

  it('a) 全速奔跑中出手不會停步：整段平 A 維持最大跑速', () => {
    const { world, spawnX, spawnY } = createMeleeTestWorld();
    const base = createInitialSimState(goldenConfig, 602, { x: spawnX, y: spawnY }, world);
    const running: SimState = {
      ...base,
      prevInputMask: INPUT_BITS.RIGHT,
      player: { ...base.player, state: 'Run', vx: goldenConfig.player.move.maxRunSpeed },
    };
    const masks: InputMask[] = [
      INPUT_BITS.RIGHT | INPUT_BITS.ATTACK,
      ...Array<InputMask>(MELEE_TOTAL - 1).fill(INPUT_BITS.RIGHT),
    ];
    const run = runMeleeSequence(running, masks, goldenConfig, world);
    for (let i = 0; i < MELEE_TOTAL; i++) {
      expect(run.states[i].player.state).toBe('MeleeAttack');
      expect(run.states[i].player.vx).toBe(goldenConfig.player.move.maxRunSpeed);
    }
  });

  it('b) 平 A 起手中起跳與放開跳鍵截斷：軌跡和不出手時完全相同，且主狀態維持 MeleeAttack 直到該段自然結束才轉 Air', () => {
    const { world, spawnX, spawnY } = createMeleeTestWorld();
    const initial = createInitialSimState(goldenConfig, 603, { x: spawnX, y: spawnY }, world);
    const move = goldenConfig.player.move;

    // 幀 0 出手、幀 1 起跳並按住、幀 3 放開跳鍵（上升中觸發可變跳高截斷）
    const jumpFrame = 1;
    const releaseFrame = 3;
    const masks = Array<InputMask>(MELEE_TOTAL + 1).fill(INPUT_MASK_NONE);
    masks[0] = INPUT_BITS.ATTACK;
    for (let i = jumpFrame; i < releaseFrame; i++) {
      masks[i] = INPUT_BITS.JUMP;
    }
    const run = runMeleeSequence(initial, masks, goldenConfig, world);
    const baseline = runMeleeSequence(initial, withoutAttack(masks), goldenConfig, world);

    expectSameKinematics(run.states, baseline.states, 0, masks.length);
    // 起跳當幀 vy 為跳躍初速，放開跳鍵當幀截斷為 jumpCutVelocity
    expect(run.states[jumpFrame].player.vy).toBe(move.jumpVelocity);
    expect(run.states[jumpFrame].player.onGround).toBe(false);
    if (move.jumpVelocity + (releaseFrame - jumpFrame) * move.gravity < move.jumpCutVelocity) {
      expect(run.states[releaseFrame].player.vy).toBe(move.jumpCutVelocity);
      expect(run.states[releaseFrame].player.jumpCutApplied).toBe(true);
    }

    // 主狀態：整段維持 MeleeAttack，不被移動邏輯覆寫為 Air
    for (let i = 0; i < MELEE_TOTAL; i++) {
      expect(run.states[i].player.state).toBe('MeleeAttack');
      expect(run.states[i].player.melee.comboStep).toBe(1);
    }
    // 判定中照常生成判定框
    expect(run.states[MELEE_STARTUP].player.activeHitboxes).toHaveLength(1);
    // 自然結束當幀依著地與否轉為 Air 或 Idle／Run（結束前是否已落地由設定決定）
    const ended = run.states[MELEE_TOTAL].player;
    expect(ended.state).toBe(ended.onGround ? (ended.vx !== 0 ? 'Run' : 'Idle') : 'Air');
    // 轉換日誌只記錄出手與自然結束，起跳不另產生轉換
    const lines = formatStateTransitionLines(
      extractStateTransitions(
        (() => {
          let s = initial;
          const ev: SimEvent[] = [];
          for (let i = 0; i < masks.length; i++) {
            const r = step(s, masks[i], goldenConfig, { world });
            s = r.state;
            ev.push(...r.events);
          }
          return ev;
        })(),
      ),
    );
    expect(lines[0]).toBe('F0 Idle -> MeleeAttack (melee_attack)');
    expect(lines[1]).toMatch(new RegExp(`^F${MELEE_TOTAL} MeleeAttack -> (Air|Idle|Run) \\(melee_end\\)$`));
    expect(lines).toHaveLength(2);
  });

  it('b) 平 A 中走下平台邊緣後，於土狼時間內仍可起跳，軌跡與不出手時相同且主狀態維持 MeleeAttack', () => {
    const bounds = createRoomBounds(0, 0, pxToFixed(1200), pxToFixed(600));
    const ledgeTopY = pxToFixed(300);
    const ledgeRightX = pxToFixed(400);
    const ledge = createSolidRect(
      'ledge',
      'platform',
      createAabb(0, ledgeTopY, ledgeRightX, pxToFixed(20)),
    );
    const floor = createSolidRect(
      'floor',
      'floor',
      createAabb(0, pxToFixed(550), pxToFixed(1200), pxToFixed(50)),
    );
    const world = createWorld(bounds, [ledge, floor]);
    // 玩家左緣距平台右緣 2px，按住右鍵數幀即走下平台
    const initial = createInitialSimState(
      goldenConfig,
      604,
      { x: ledgeRightX - pxToFixed(2), y: ledgeTopY - goldenConfig.player.hitbox.height },
      world,
    );
    expect(initial.player.onGround).toBe(true);

    // 先以對照組找出離地幀，於離地後第 2 幀按跳（在土狼時間內）
    const probe = runMeleeSequence(
      initial,
      Array<InputMask>(MELEE_TOTAL).fill(INPUT_BITS.RIGHT),
      goldenConfig,
      world,
    );
    const leaveIdx = probe.states.findIndex((s) => !s.player.onGround);
    expect(leaveIdx).toBeGreaterThanOrEqual(0);
    const jumpIdx = leaveIdx + 1;
    expect(jumpIdx - leaveIdx).toBeLessThan(goldenConfig.input.coyoteFrames);
    expect(jumpIdx).toBeLessThan(MELEE_TOTAL);

    const masks = Array<InputMask>(MELEE_TOTAL).fill(INPUT_BITS.RIGHT);
    masks[0] = INPUT_BITS.RIGHT | INPUT_BITS.ATTACK;
    masks[jumpIdx] = INPUT_BITS.RIGHT | INPUT_BITS.JUMP;
    const run = runMeleeSequence(initial, masks, goldenConfig, world);
    const baseline = runMeleeSequence(initial, withoutAttack(masks), goldenConfig, world);

    expect(run.states[leaveIdx].player.onGround).toBe(false);
    expect(run.states[leaveIdx].player.coyoteFrames).toBeGreaterThan(0);
    expect(run.states[jumpIdx].player.vy).toBe(goldenConfig.player.move.jumpVelocity);
    expectSameKinematics(run.states, baseline.states, 0, masks.length);
    for (let i = 0; i < MELEE_TOTAL; i++) {
      expect(run.states[i].player.state).toBe('MeleeAttack');
    }
  });
});

describe('v0.10 平 A 朝向鎖定與解鎖（GDD 第 10.2 節）', () => {
  it('c) 起手與判定中按反方向後退：facing 維持揮刀方向、判定框不反轉且跟著玩家位置移動；d) 進入後搖第 1 幀依輸入轉向', () => {
    const { world, spawnX, spawnY } = createMeleeTestWorld();
    const initial = createInitialSimState(goldenConfig, 605, { x: spawnX, y: spawnY }, world);
    expect(initial.player.facing).toBe(1);

    // 幀 0 面向右出手，之後一路按住左鍵後退
    const masks: InputMask[] = [
      INPUT_BITS.ATTACK,
      ...Array<InputMask>(MELEE_TOTAL).fill(INPUT_BITS.LEFT),
    ];
    const run = runMeleeSequence(initial, masks, goldenConfig, world);

    for (let i = 0; i < MELEE_RECOVERY_START; i++) {
      expect(run.states[i].player.facing).toBe(1);
    }
    // 確實在後退（向左移動）
    expect(run.states[MELEE_RECOVERY_START - 1].player.x).toBeLessThan(initial.player.x);
    expect(run.states[MELEE_RECOVERY_START - 1].player.vx).toBeLessThan(0);

    // 判定中每幀判定框都在右側（面向方向），且隨玩家位置左移
    const boxXs: number[] = [];
    for (let i = MELEE_STARTUP; i < MELEE_RECOVERY_START; i++) {
      const p = run.states[i].player;
      expect(p.activeHitboxes).toHaveLength(1);
      expect(p.activeHitboxes[0].box.x).toBe(p.x + p.width);
      boxXs.push(p.activeHitboxes[0].box.x);
    }
    if (boxXs.length >= 2) {
      expect(boxXs[boxXs.length - 1]).toBeLessThan(boxXs[0]);
    }

    // 後搖第 1 幀起依水平輸入轉向
    expect(run.states[MELEE_RECOVERY_START].player.melee.phase).toBe('recovery');
    expect(run.states[MELEE_RECOVERY_START].player.facing).toBe(-1);
    expect(run.states[MELEE_RECOVERY_START].player.state).toBe('MeleeAttack');
  });

  it('d) 接下一段連擊當幀依水平輸入轉向，之後該段起手與判定中再次鎖定朝向', () => {
    const { world, spawnX, spawnY } = createMeleeTestWorld();
    const initial = createInitialSimState(goldenConfig, 606, { x: spawnX, y: spawnY }, world);

    const chainFrame = MELEE_TOTAL; // 第 2 段起手幀
    const masks = Array<InputMask>(MELEE_TOTAL * 2 + 1).fill(INPUT_MASK_NONE);
    masks[0] = INPUT_BITS.ATTACK;
    masks[MELEE_RECOVERY_START + 1] = INPUT_BITS.ATTACK; // 後搖中預約第 2 段
    masks[chainFrame] = INPUT_BITS.LEFT; // 接段當幀按左 → 第 2 段面向左
    for (let i = chainFrame + 1; i < chainFrame + MELEE_RECOVERY_START; i++) {
      masks[i] = INPUT_BITS.RIGHT; // 第 2 段起手／判定中按右 → 朝向應維持鎖定為左
    }
    masks[chainFrame + MELEE_RECOVERY_START] = INPUT_BITS.RIGHT; // 第 2 段後搖第 1 幀 → 轉右

    const run = runMeleeSequence(initial, masks, goldenConfig, world);

    // 第 1 段後搖未按方向，朝向維持右
    expect(run.states[MELEE_RECOVERY_START].player.facing).toBe(1);
    expect(run.states[chainFrame - 1].player.melee.comboQueued).toBe(true);

    // 接段當幀：第 2 段起手，朝向依輸入轉為左
    expect(run.states[chainFrame].player.melee.comboStep).toBe(2);
    expect(run.states[chainFrame].player.melee.phase).toBe('startup');
    expect(run.states[chainFrame].player.facing).toBe(-1);

    // 第 2 段起手／判定中按右：朝向鎖定為左，判定框在左側
    for (let i = chainFrame; i < chainFrame + MELEE_RECOVERY_START; i++) {
      expect(run.states[i].player.facing).toBe(-1);
    }
    const active2 = run.states[chainFrame + MELEE_STARTUP].player;
    expect(active2.activeHitboxes[0].box.x).toBe(
      active2.x - goldenConfig.melee.hitboxHorizontal.width,
    );

    // 第 2 段後搖第 1 幀：依輸入轉回右
    expect(run.states[chainFrame + MELEE_RECOVERY_START].player.melee.phase).toBe('recovery');
    expect(run.states[chainFrame + MELEE_RECOVERY_START].player.facing).toBe(1);
  });

  it('起手中蹬牆跳：水平速度照常推離牆面、主狀態維持 MeleeAttack，facing 等到後搖才解鎖', () => {
    const bounds = createRoomBounds(0, 0, pxToFixed(1200), pxToFixed(600));
    const wallX = pxToFixed(600);
    const wall = createSolidRect('wall', 'wall', createAabb(wallX, 0, pxToFixed(40), pxToFixed(550)));
    const floor = createSolidRect(
      'floor',
      'floor',
      createAabb(0, pxToFixed(550), pxToFixed(1200), pxToFixed(50)),
    );
    const world = createWorld(bounds, [wall, floor]);
    const move = goldenConfig.player.move;

    // 空中貼著右側牆面，先推進 1 幀讓碰撞旗標更新為貼右牆
    const airBase = createInitialSimState(
      goldenConfig,
      607,
      { x: wallX - goldenConfig.player.hitbox.width, y: pxToFixed(200) },
      world,
    );
    const touched = step(airBase, INPUT_BITS.RIGHT, goldenConfig, { world }).state;
    expect(touched.player.onGround).toBe(false);
    expect(touched.player.onWallRight).toBe(true);
    expect(touched.player.facing).toBe(1);

    const wallJumpFrame = 1;
    const masks = Array<InputMask>(MELEE_TOTAL).fill(INPUT_MASK_NONE);
    masks[0] = INPUT_BITS.RIGHT | INPUT_BITS.ATTACK;
    masks[wallJumpFrame] = INPUT_BITS.RIGHT | INPUT_BITS.JUMP;
    const run = runMeleeSequence(touched, masks, goldenConfig, world);

    const jumped = run.states[wallJumpFrame].player;
    expect(jumped.state).toBe('MeleeAttack');
    expect(jumped.melee.phase).toBe('startup');
    expect(jumped.vx).toBe(-move.wallJumpHorizontalVelocity);
    expect(jumped.vy).toBe(move.wallJumpVerticalVelocity);
    expect(jumped.wallJumpLockFrames).toBeGreaterThan(0);
    expect(jumped.x).toBeLessThan(touched.player.x);

    // 起手／判定中朝向維持鎖定（面向牆），判定框不亂甩
    for (let i = 0; i < MELEE_RECOVERY_START; i++) {
      expect(run.states[i].player.state).toBe('MeleeAttack');
      expect(run.states[i].player.facing).toBe(1);
    }
  });
});

describe('v0.10 平 A 邊走邊打時的換位取消限制不變（GDD 第 2.1、2.2 節）', () => {
  it('e) 起手／判定中邊走邊按換位：期間不觸發只進 6F 緩衝，於後搖第 1 幀觸發換位', () => {
    const { world, floorTopY, spawnX, spawnY } = createMeleeTestWorld();
    const base = createInitialSimState(goldenConfig, 608, { x: spawnX, y: spawnY }, world);
    const withMarker: SimState = {
      ...base,
      markers: [createMarkerPoint(1, pxToFixed(1000), floorTopY, 2, 0)],
      nextMarkerId: 2,
    };

    // 換位按下幀：判定中最後一幀，或起手中且距後搖第 1 幀仍在 6F 緩衝內的最早幀
    const swapFrame = Math.max(1, MELEE_RECOVERY_START - (goldenConfig.input.bufferFrames - 1));
    expect(swapFrame).toBeLessThan(MELEE_RECOVERY_START);

    const masks = Array<InputMask>(MELEE_RECOVERY_START + 1).fill(INPUT_BITS.RIGHT);
    masks[0] = INPUT_BITS.RIGHT | INPUT_BITS.ATTACK;
    masks[swapFrame] = INPUT_BITS.RIGHT | INPUT_BITS.SWAP_1;

    let s = withMarker;
    const states: SimState[] = [];
    const lines: string[] = [];
    for (let i = 0; i < masks.length; i++) {
      const r = step(s, masks[i], goldenConfig, { world });
      s = r.state;
      states.push(s);
      lines.push(...formatStateTransitionLines(extractStateTransitions(r.events)));
    }

    for (let i = swapFrame; i < MELEE_RECOVERY_START; i++) {
      expect(states[i].player.state).toBe('MeleeAttack');
      expect(states[i].player.melee.phase === 'startup' || states[i].player.melee.phase === 'active').toBe(true);
      expect(states[i].inputBuffer.action).toBe('swap1');
      // 期間照常向右移動
      expect(states[i].player.vx).toBeGreaterThan(0);
    }
    expect(states[MELEE_RECOVERY_START].player.state).toBe('Swap');
    expect(states[MELEE_RECOVERY_START].inputBuffer.action).toBeNull();
    expect(lines).toEqual([
      'F0 Idle -> MeleeAttack (melee_attack)',
      `F${MELEE_RECOVERY_START} MeleeAttack -> Swap (swap_cancel_melee)`,
    ]);
  });

  it('e) 起手中起跳後於空中按換位：仍不立即觸發，跳躍不會吃掉換位緩衝，後搖第 1 幀觸發', () => {
    const { world, floorTopY, spawnX, spawnY } = createMeleeTestWorld();
    const base = createInitialSimState(goldenConfig, 609, { x: spawnX, y: spawnY }, world);
    const withMarker: SimState = {
      ...base,
      markers: [createMarkerPoint(1, pxToFixed(1000), floorTopY, 2, 0)],
      nextMarkerId: 2,
    };
    const swapFrame = MELEE_RECOVERY_START - 1;
    const masks = Array<InputMask>(MELEE_RECOVERY_START + 1).fill(INPUT_BITS.JUMP);
    masks[0] = INPUT_BITS.ATTACK;
    masks[1] = INPUT_BITS.JUMP;
    masks[swapFrame] = INPUT_BITS.JUMP | INPUT_BITS.SWAP_1;
    const run = runMeleeSequence(withMarker, masks, goldenConfig, world);

    expect(run.states[1].player.onGround).toBe(false);
    expect(run.states[1].player.state).toBe('MeleeAttack');
    expect(run.states[swapFrame].player.state).toBe('MeleeAttack');
    expect(run.states[swapFrame].inputBuffer.action).toBe('swap1');
    expect(run.states[MELEE_RECOVERY_START].player.state).toBe('Swap');
  });
});
