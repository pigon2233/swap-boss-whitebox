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
import { extractStateTransitions, formatStateTransitionLines } from '../src/sim/log';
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

describe('三段平 A 階段幀數（起手 4F／判定中 5F／後搖 9F，GDD 第 2.1、3、10.2 節）', () => {
  it('單段平 A 精確分開記錄起手 4F、判定中 5F、後搖 9F（共 18F），只在判定中產生作用中 Hitbox，第 19 幀退回 Idle', () => {
    const { world, spawnX, spawnY } = createMeleeTestWorld();
    const initial = createInitialSimState(goldenConfig, 101, { x: spawnX, y: spawnY }, world);

    // 第 0 幀按平 A，之後連續 18 幀無輸入（共 19 幀）
    const masks: InputMask[] = [INPUT_BITS.ATTACK, ...Array<InputMask>(18).fill(INPUT_MASK_NONE)];
    const run = runMeleeSequence(initial, masks, goldenConfig, world);

    const phases: MeleePhase[] = run.states.map((s) => s.player.melee.phase);
    const hitboxCounts = run.states.map((s) => s.player.activeHitboxes.length);

    // 幀 0..3（4F）：起手 startup，無判定框
    expect(phases.slice(0, 4)).toEqual(['startup', 'startup', 'startup', 'startup']);
    expect(hitboxCounts.slice(0, 4)).toEqual([0, 0, 0, 0]);

    // 幀 4..8（5F）：判定中 active，有 1 個作用中判定框
    expect(phases.slice(4, 9)).toEqual(['active', 'active', 'active', 'active', 'active']);
    expect(hitboxCounts.slice(4, 9)).toEqual([1, 1, 1, 1, 1]);

    // 幀 9..17（9F）：後搖 recovery，無判定框
    expect(phases.slice(9, 18)).toEqual(Array<MeleePhase>(9).fill('recovery'));
    expect(hitboxCounts.slice(9, 18)).toEqual(Array<number>(9).fill(0));

    // 前 18 幀皆維持 MeleeAttack、連段第 1 段、同一 AttackInstanceID
    for (let i = 0; i < 18; i++) {
      expect(run.states[i].player.state).toBe('MeleeAttack');
      expect(run.states[i].player.melee.comboStep).toBe(1);
      expect(run.states[i].player.melee.attackInstanceId).toBe(1);
    }

    // 第 19 幀（索引 18）：後搖結束退出 MeleeAttack 回 Idle，清空平 A 子狀態
    expect(run.states[18].player.state).toBe('Idle');
    expect(run.states[18].player.melee.phase).toBe('none');
    expect(run.states[18].player.melee.direction).toBe('none');
    expect(run.states[18].player.melee.comboStep).toBe(0);
    expect(run.states[18].player.melee.attackInstanceId).toBe(0);
    expect(run.states[18].player.activeHitboxes).toEqual([]);
  });
});

describe('橫劈、上劈、下劈輸入方式與精確判定框（GDD 第 10.2 節）', () => {
  it('地面平 A ＝ 橫劈（68×32px 前方垂直置中）；地面按住下＋平 A 仍視為橫劈；向左面向時判定框在左側', () => {
    const { world, spawnX, spawnY } = createMeleeTestWorld();
    const initial = createInitialSimState(goldenConfig, 102, { x: spawnX, y: spawnY }, world);

    // 1. 面向右橫劈
    const rightRun = runMeleeSequence(
      initial,
      [INPUT_BITS.ATTACK, ...Array<InputMask>(4).fill(INPUT_MASK_NONE)],
      goldenConfig,
      world,
    );
    const rightActive = rightRun.states[4].player;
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
      [INPUT_BITS.DOWN | INPUT_BITS.ATTACK, ...Array<InputMask>(4).fill(INPUT_MASK_NONE)],
      goldenConfig,
      world,
    );
    expect(groundDownRun.states[4].player.melee.direction).toBe('horizontal');

    // 3. 面向左橫劈（按住左＋平 A）
    const leftRun = runMeleeSequence(
      initial,
      [INPUT_BITS.LEFT | INPUT_BITS.ATTACK, ...Array<InputMask>(4).fill(INPUT_MASK_NONE)],
      goldenConfig,
      world,
    );
    const leftActive = leftRun.states[4].player;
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

    const run = runMeleeSequence(
      initial,
      [INPUT_BITS.UP | INPUT_BITS.ATTACK, ...Array<InputMask>(10).fill(INPUT_MASK_NONE)],
      goldenConfig,
      world,
      [targetAbove, targetFront],
    );

    const activePlayer = run.states[4].player;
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

  it('空中按住下＋平 A ＝ 下劈（40×68px 腳下水平置中），且空中平 A 不改變水平速度、垂直照常受重力', () => {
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

    // 空中按下＋平 A，且過程中刻意按住左鍵驗證空中平 A 不改變水平速度 vx
    const masks: InputMask[] = [
      INPUT_BITS.DOWN | INPUT_BITS.ATTACK,
      ...Array<InputMask>(8).fill(INPUT_BITS.LEFT),
    ];
    const run = runMeleeSequence(airMoving, masks, goldenConfig, world);

    // 確認整個起手與判定中水平速度 vx 維持精確 512，且垂直速度每幀受重力 +64
    for (let i = 0; i < 9; i++) {
      expect(run.states[i].player.vx).toBe(512);
      expect(run.states[i].player.vy).toBe(goldenConfig.player.move.gravity * (i + 1));
    }

    const activePlayer = run.states[4].player;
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

    // 每一段 18F（幀 0..17, 18..35, 36..53）：
    // - 幀 0：按平 A 發動第 1 段（後搖為幀 9..17）
    // - 幀 11（第 1 段後搖第 3 幀）：按平 A 預約接續第 2 段
    // - 幀 29（第 2 段後搖第 3 幀）：按平 A 預約接續第 3 段
    // - 第 3 段結束（幀 54）自然退回 Idle，幀 55 再按平 A 應重新從第 1 段開始（傷害 1）
    const masks = Array<InputMask>(75).fill(INPUT_MASK_NONE);
    masks[0] = INPUT_BITS.ATTACK;
    masks[11] = INPUT_BITS.ATTACK;
    masks[29] = INPUT_BITS.ATTACK;
    masks[55] = INPUT_BITS.ATTACK;

    const run = runMeleeSequence(initial, masks, goldenConfig, world, [target]);

    // 驗證每段連段編號與攻擊實例 ID
    expect(run.states[4].player.melee.comboStep).toBe(1);
    expect(run.states[18].player.melee.comboStep).toBe(2);
    expect(run.states[18].player.melee.phase).toBe('startup');
    expect(run.states[36].player.melee.comboStep).toBe(3);
    expect(run.states[36].player.melee.phase).toBe('startup');
    expect(run.states[54].player.state).toBe('Idle');
    expect(run.states[54].player.melee.comboStep).toBe(0);
    // 第 3 段後搖結束後再按平 A → 回到第 1 段
    expect(run.states[55].player.state).toBe('MeleeAttack');
    expect(run.states[55].player.melee.comboStep).toBe(1);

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

    // 情境 A：第 1 段 active 末段（幀 7，距後搖第 1 幀幀 9 僅 2 幀 ≤ 6F）按下平 A → 進入後搖即預約第 2 段
    const masksBuffered = Array<InputMask>(25).fill(INPUT_MASK_NONE);
    masksBuffered[0] = INPUT_BITS.ATTACK;
    masksBuffered[7] = INPUT_BITS.ATTACK;
    const runBuffered = runMeleeSequence(initial, masksBuffered, goldenConfig, world);
    expect(runBuffered.states[9].player.melee.phase).toBe('recovery');
    expect(runBuffered.states[9].player.melee.comboQueued).toBe(true);
    expect(runBuffered.states[18].player.melee.comboStep).toBe(2);

    // 情境 B：第 1 段起手早段（幀 2，距後搖幀 9 有 7 幀 > 6F）按下平 A → 緩衝在第 8 幀已過期，不應接續第 2 段
    const masksExpired = Array<InputMask>(25).fill(INPUT_MASK_NONE);
    masksExpired[0] = INPUT_BITS.ATTACK;
    masksExpired[2] = INPUT_BITS.ATTACK;
    const runExpired = runMeleeSequence(initial, masksExpired, goldenConfig, world);
    expect(runExpired.states[9].player.melee.phase).toBe('recovery');
    expect(runExpired.states[9].player.melee.comboQueued).toBe(false);
    expect(runExpired.states[18].player.state).toBe('Idle');

    // 情境 C：後搖結束未接續，幀 19 再按平 A → 連段已重置回第 1 段
    const masksReset = Array<InputMask>(25).fill(INPUT_MASK_NONE);
    masksReset[0] = INPUT_BITS.ATTACK;
    masksReset[19] = INPUT_BITS.ATTACK;
    const runReset = runMeleeSequence(initial, masksReset, goldenConfig, world);
    expect(runReset.states[18].player.state).toBe('Idle');
    expect(runReset.states[19].player.state).toBe('MeleeAttack');
    expect(runReset.states[19].player.melee.comboStep).toBe(1);
  });
});

describe('AttackInstanceID 去重與多目標命中（GDD 第 9.3 節）', () => {
  it('同一 AttackInstanceID 在整個 5F 判定中對同一目標只結算 1 次傷害，但可同時命中不同目標', () => {
    const { world, spawnX, spawnY } = createMeleeTestWorld();
    const initial = createInitialSimState(goldenConfig, 301, { x: spawnX, y: spawnY }, world);

    // 兩個重疊於橫劈判定框內的不同目標
    const targetA = createFakeTargetInFrontOf(initial.player, { id: 101, hp: 10, distancePx: 5 });
    const targetB = createFakeTargetInFrontOf(initial.player, { id: 102, hp: 10, distancePx: 25 });
    // 遠處目標（不會被命中）
    const targetFar = createFakeTargetInFrontOf(initial.player, { id: 103, hp: 10, distancePx: 120 });

    const masks: InputMask[] = [INPUT_BITS.ATTACK, ...Array<InputMask>(18).fill(INPUT_MASK_NONE)];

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

    // 5 幀 active 中，目標 101 與 102 各自只被命中剛好 1 次，遠處 103 為 0 次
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

    // 執行下劈（幀 0 按下＋平 A，幀 4 進入 active 命中下方目標，幀 9 進入後搖時按衝刺取消發動空中一般衝刺）
    const masks = Array<InputMask>(12).fill(INPUT_MASK_NONE);
    masks[0] = INPUT_BITS.DOWN | INPUT_BITS.ATTACK;
    masks[9] = INPUT_BITS.DASH;

    const run = runMeleeSequence(
      airNoDash,
      masks,
      goldenConfig,
      world,
      [belowTarget1, belowTarget2],
    );

    // 幀 4（active 第 1 幀）：命中兩個目標，但僅觸發一次下劈回彈
    const frame4Hits = run.allHits.filter((h) => h.frame === 4);
    expect(frame4Hits).toHaveLength(2);
    expect(frame4Hits.filter((h) => h.triggeredDownBounce)).toHaveLength(1);

    // 命中當幀結束：vy 精確等於 downHitBounceVelocity (-1792)，空中一般衝刺次數重置為 1
    expect(run.states[4].player.vy).toBe(goldenConfig.melee.downHitBounceVelocity);
    expect(run.states[4].player.dash.airNormalDashUsesLeft).toBe(
      goldenConfig.dash.normalDash.airUses,
    );
    expect(run.states[4].player.melee.downBounceApplied).toBe(true);

    // 幀 5 起玩家向上彈起（y 減小）
    expect(run.states[5].player.y).toBeLessThan(run.states[4].player.y);

    // 幀 9（後搖第 1 幀）：因下劈重置了空中一般衝刺次數，此刻按衝刺成功取消後搖並發動空中 NormalDash！
    expect(run.states[9].player.state).toBe('NormalDash');
    expect(run.states[9].player.dash.airNormalDashUsesLeft).toBe(0);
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

    // 自訂單段共 2 + 3 + 4 = 9F；幀 6 預約第 2 段，幀 15 預約第 3 段
    const masks = Array<InputMask>(27).fill(INPUT_MASK_NONE);
    masks[0] = INPUT_BITS.ATTACK;
    masks[6] = INPUT_BITS.ATTACK;
    masks[15] = INPUT_BITS.ATTACK;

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
