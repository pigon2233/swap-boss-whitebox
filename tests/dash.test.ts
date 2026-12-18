// tests/dash.test.ts｜T-08 驗收：同鍵雙模衝刺（戰鬥中雙模切換、脫戰永遠無敵且不進冷卻、位移 180px／160px、結束速度截斷、冷卻起算與僅戰鬥倒數、空中 1 次限制、無敵幀獨立、平 A 後搖取消與 6F 緩衝、渲染顏色區分）。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  COMBAT_VISUAL_COLORS,
  resolvePlayerVisualStyle,
} from '../src/render/scene';
import { parseTunablesJson, type TunablesConfig } from '../src/sim/config';
import { isIDashReady } from '../src/sim/dash';
import { pxToFixed } from '../src/sim/fixed';
import { hashSimState } from '../src/sim/hash';
import { INPUT_BITS, INPUT_MASK_NONE, type InputMask } from '../src/sim/input';
import {
  extractStateTransitions,
  formatStateTransitionLines,
  transitionPlayerState,
} from '../src/sim/log';
import { createInitialSimState, type SimState } from '../src/sim/state';
import { step } from '../src/sim/step';
import {
  createAabb,
  createRoomBounds,
  createSolidRect,
  createWorld,
  type WorldData,
} from '../src/sim/world';
import { createFakeHitOnPlayer } from './helpers/fake-hit';

const root = fileURLToPath(new URL('..', import.meta.url));
const goldenRaw = readFileSync(resolve(root, 'tests/fixtures/golden-tunables.json'), 'utf8');
const goldenConfig = parseTunablesJson(goldenRaw);

/** 建立寬敞的測試用白盒平地房間（寬度足夠連續衝刺測試）。 */
function createDashTestWorld(): {
  world: WorldData;
  floorTopY: number;
  spawnX: number;
  spawnY: number;
} {
  const bounds = createRoomBounds(0, 0, pxToFixed(1600), pxToFixed(600));
  const floorTopY = pxToFixed(550);
  const floor = createSolidRect(
    'floor',
    'floor',
    createAabb(0, floorTopY, pxToFixed(1600), pxToFixed(50)),
  );
  const world = createWorld(bounds, [floor]);
  const spawnX = pxToFixed(300);
  const spawnY = floorTopY - goldenConfig.player.hitbox.height;
  return { world, floorTopY, spawnX, spawnY };
}

/** 深度凍結工具，驗證純函式不修改傳入物件。 */
function deepFreeze<T>(obj: T): T {
  if (obj !== null && typeof obj === 'object') {
    Object.freeze(obj);
    for (const value of Object.values(obj as Record<string, unknown>)) {
      deepFreeze(value);
    }
  }
  return obj;
}

/** 執行輸入序列並收集逐幀狀態。 */
function runFrames(
  initial: SimState,
  masks: readonly InputMask[],
  config: TunablesConfig,
  world: WorldData,
): { state: SimState; states: SimState[] } {
  let state = initial;
  const states: SimState[] = [];
  for (let i = 0; i < masks.length; i++) {
    state = step(state, masks[i], config, { world }).state;
    states.push(state);
  }
  return { state, states };
}

describe('衝刺階段、速度模型、位移 180px／160px 與結束速度截斷（GDD 第 3、10.3 節）', () => {
  it('無敵衝刺（IDash）：依設定啟動(0) ＋ 持續(3840) ＋ 後搖(0)，位移精確 180px，結束當幀速度截斷為 +endSpeedCap／vy=0，次幀恢復減速與重力', () => {
    const { world, spawnX } = createDashTestWorld();
    const startY = pxToFixed(250);
    const initial = createInitialSimState(goldenConfig, 101, { x: spawnX, y: startY }, world);
    const { startupFrames, activeFrames, recoveryFrames, speed, cooldownFrames } =
      goldenConfig.dash.iDash;
    const totalDashFrames = startupFrames + activeFrames + recoveryFrames;

    // 幀 0 按衝刺（無左右輸入 → 朝目前朝向 +1），之後無輸入跑滿衝刺＋2 幀
    const masks: InputMask[] = [
      INPUT_BITS.DASH,
      ...Array<InputMask>(totalDashFrames + 2).fill(INPUT_MASK_NONE),
    ];
    const run = runFrames(initial, masks, goldenConfig, world);

    // 啟動階段（0..startupFrames-1）：速度 0，未移動
    for (let f = 0; f < startupFrames; f++) {
      expect(run.states[f].player.state).toBe('IDash');
      expect(run.states[f].player.dash.phase).toBe('startup');
      expect(run.states[f].player.vx).toBe(0);
      expect(run.states[f].player.vy).toBe(0);
      expect(run.states[f].player.x).toBe(spawnX);
      expect(run.states[f].player.y).toBe(startY);
      expect(run.states[f].player.dash.iDashCooldownFrames).toBe(0);
    }

    // 持續階段（startupFrames..startupFrames+activeFrames-1）：每幀以 speed 水平移動，暫停重力
    for (let k = 1; k <= activeFrames; k++) {
      const f = startupFrames + k - 1;
      expect(run.states[f].player.state).toBe('IDash');
      expect(run.states[f].player.dash.phase).toBe('active');
      expect(run.states[f].player.vx).toBe(speed);
      expect(run.states[f].player.vy).toBe(0);
      expect(run.states[f].player.y).toBe(startY);
      expect(run.states[f].player.x).toBe(spawnX + speed * k);
      expect(run.states[f].player.dash.iDashCooldownFrames).toBe(0);
    }

    // 後搖階段（startupFrames+activeFrames..totalDashFrames-1）：速度為 0，總位移精確 180px
    for (let f = startupFrames + activeFrames; f < totalDashFrames; f++) {
      expect(run.states[f].player.state).toBe('IDash');
      expect(run.states[f].player.dash.phase).toBe('recovery');
      expect(run.states[f].player.vx).toBe(0);
      expect(run.states[f].player.x - spawnX).toBe(speed * activeFrames);
      expect(run.states[f].player.y).toBe(startY);
      expect(run.states[f].player.dash.iDashCooldownFrames).toBe(0);
    }

    // 結束當幀（索引 totalDashFrames）：退出 IDash → Air，速度截斷為 +endSpeedCap，vy = 0，冷卻起算
    expect(run.states[totalDashFrames].player.state).toBe('Air');
    expect(run.states[totalDashFrames].player.dash.phase).toBe('none');
    expect(run.states[totalDashFrames].player.vx).toBe(goldenConfig.dash.endSpeedCap);
    expect(run.states[totalDashFrames].player.vy).toBe(0);
    expect(run.states[totalDashFrames].player.dash.iDashCooldownFrames).toBe(cooldownFrames - 1);

    // 結束後次幀（索引 totalDashFrames + 1）：恢復重力與空中減速
    expect(run.states[totalDashFrames + 1].player.vy).toBe(goldenConfig.player.move.gravity);
    expect(run.states[totalDashFrames + 1].player.vx).toBe(
      goldenConfig.dash.endSpeedCap - goldenConfig.player.move.airDecel,
    );
  });

  it('一般衝刺（NormalDash）：依設定啟動(0) ＋ 持續(4096) ＋ 後搖(0)，向左衝刺位移精確 -160px，結束當幀速度截斷為 -endSpeedCap／vy=0', () => {
    const { world, spawnY } = createDashTestWorld();
    const base = createInitialSimState(goldenConfig, 102, { x: pxToFixed(600), y: spawnY }, world);
    const onCooldown: SimState = {
      ...base,
      inCombat: true,
      player: {
        ...base.player,
        dash: {
          ...base.player.dash,
          iDashCooldownFrames: 100,
        },
      },
    };
    const { startupFrames, activeFrames, recoveryFrames, speed, cooldownFrames } =
      goldenConfig.dash.normalDash;
    const totalDashFrames = startupFrames + activeFrames + recoveryFrames;

    // 幀 0 按左＋衝刺，之後無輸入跑滿衝刺＋2 幀
    const masks: InputMask[] = [
      INPUT_BITS.LEFT | INPUT_BITS.DASH,
      ...Array<InputMask>(totalDashFrames + 2).fill(INPUT_MASK_NONE),
    ];
    const run = runFrames(onCooldown, masks, goldenConfig, world);

    // 啟動階段
    expect(run.states[0].player.state).toBe('NormalDash');
    expect(run.states[0].player.facing).toBe(-1);
    expect(run.states[0].player.dash.phase).toBe('startup');
    expect(run.states[0].player.vx).toBe(0);

    // 持續階段
    for (let k = 1; k <= activeFrames; k++) {
      const f = startupFrames + k - 1;
      expect(run.states[f].player.state).toBe('NormalDash');
      expect(run.states[f].player.dash.phase).toBe('active');
      expect(run.states[f].player.vx).toBe(-speed);
    }

    // 後搖階段
    const lastRecoveryFrame = totalDashFrames - 1;
    expect(run.states[lastRecoveryFrame].player.state).toBe('NormalDash');
    expect(run.states[lastRecoveryFrame].player.dash.phase).toBe('recovery');
    expect(run.states[lastRecoveryFrame].player.x - pxToFixed(600)).toBe(-speed * activeFrames);
    expect(run.states[lastRecoveryFrame].player.dash.normalDashCooldownFrames).toBe(0);

    // 結束當幀：退出 NormalDash → Run，vx 截斷為 -endSpeedCap，vy = 0，冷卻起算
    expect(run.states[totalDashFrames].player.state).toBe('Run');
    expect(run.states[totalDashFrames].player.vx).toBe(-goldenConfig.dash.endSpeedCap);
    expect(run.states[totalDashFrames].player.vy).toBe(0);
    expect(run.states[totalDashFrames].player.dash.normalDashCooldownFrames).toBe(
      cooldownFrames - 1,
    );

    // 結束後次幀：地面減速
    expect(run.states[totalDashFrames + 1].player.vx).toBe(
      Math.min(0, -goldenConfig.dash.endSpeedCap + goldenConfig.player.move.groundDecel),
    );
  });
});

describe('同鍵雙模選擇條件、冷卻起算時機與僅戰鬥中倒數（GDD 第 2.1、3、8、10.3 節）', () => {
  it('戰鬥中無敵衝刺冷卻 150F 從結束當幀起算：第 150 幀仍發動 NormalDash，第 151 幀（結束幀 + 150）再度發動 IDash', () => {
    const { world, spawnX, spawnY } = createDashTestWorld();
    const initial = createInitialSimState(goldenConfig, 201, { x: spawnX, y: spawnY }, world);
    // 單測 150F 衝刺冷卻計時，隔離木樁 Boss 以免受擊頓幀偏移冷卻幀數
    let state: SimState = {
      ...initial,
      boss: { ...initial.boss, hp: 0, phase: 'dead' },
    };
    expect(state.inCombat).toBe(true);
    expect(isIDashReady(state.player, state.inCombat)).toBe(true);

    const iDashTotal =
      goldenConfig.dash.iDash.startupFrames +
      goldenConfig.dash.iDash.activeFrames +
      goldenConfig.dash.iDash.recoveryFrames;
    const iDashCd = goldenConfig.dash.iDash.cooldownFrames;

    // 1. 第 0 幀發動第一次 IDash（幀 0..iDashTotal-1 為衝刺，幀 iDashTotal 結束並起算冷卻）
    state = runFrames(
      state,
      [INPUT_BITS.DASH, ...Array<InputMask>(iDashTotal).fill(INPUT_MASK_NONE)],
      goldenConfig,
      world,
    ).state;
    // 現在剛跑完結束當幀，iDashCooldownFrames 應為 iDashCd - 1
    expect(state.frame).toBe(iDashTotal + 1);
    expect(state.player.dash.iDashCooldownFrames).toBe(iDashCd - 1);
    expect(isIDashReady(state.player, state.inCombat)).toBe(false);

    // 2. 冷卻中按下衝刺 → 自動切換為 NormalDash（一般衝刺），且 iDash 冷卻持續倒數
    const normalDashStart = step(state, INPUT_BITS.DASH, goldenConfig, { world }).state;
    expect(normalDashStart.player.state).toBe('NormalDash');
    expect(normalDashStart.player.dash.iDashCooldownFrames).toBe(iDashCd - 2);

    // 3. 驗證精確冷卻邊界：從結束當幀起算 iDashCd → 最後一個冷卻幀（cd=1）仍發動 NormalDash，次幀（cd=0）發動 IDash
    const atLastCooldownBefore = runFrames(
      state,
      Array<InputMask>(iDashCd - 2).fill(INPUT_MASK_NONE),
      goldenConfig,
      world,
    ).state;
    expect(atLastCooldownBefore.frame).toBe(iDashTotal + iDashCd - 1);
    expect(atLastCooldownBefore.player.dash.iDashCooldownFrames).toBe(1);

    const pressAtLastCd = step(atLastCooldownBefore, INPUT_BITS.DASH, goldenConfig, { world }).state;
    expect(pressAtLastCd.player.state).toBe('NormalDash');

    // 再推進 1 幀不按鍵，冷卻歸零
    const atReadyBefore = step(atLastCooldownBefore, INPUT_MASK_NONE, goldenConfig, { world }).state;
    expect(atReadyBefore.frame).toBe(iDashTotal + iDashCd);
    expect(atReadyBefore.player.dash.iDashCooldownFrames).toBe(0);
    expect(isIDashReady(atReadyBefore.player, atReadyBefore.inCombat)).toBe(true);

    // 按衝刺 → 成功發動 IDash！
    const pressAtReady = step(atReadyBefore, INPUT_BITS.DASH, goldenConfig, { world }).state;
    expect(pressAtReady.player.state).toBe('IDash');
  });

  it('一般衝刺冷卻 21F 從結束當幀起算：阻擋精確 21 幀，第 22 幀（結束幀 + 21）可再次發動一般衝刺', () => {
    const { world, spawnX, spawnY } = createDashTestWorld();
    const base = createInitialSimState(goldenConfig, 202, { x: spawnX, y: spawnY }, world);
    const readyForNormal: SimState = {
      ...base,
      inCombat: true,
      player: {
        ...base.player,
        dash: {
          ...base.player.dash,
          iDashCooldownFrames: 150,
        },
      },
    };

    const normalTotal =
      goldenConfig.dash.normalDash.startupFrames +
      goldenConfig.dash.normalDash.activeFrames +
      goldenConfig.dash.normalDash.recoveryFrames;
    const normalCd = goldenConfig.dash.normalDash.cooldownFrames;

    // 幀 0 按衝刺 → NormalDash，幀 normalTotal 結束當幀起算 normalCd 冷卻（末值 normalCd - 1）
    const afterEnd = runFrames(
      readyForNormal,
      [INPUT_BITS.DASH, ...Array<InputMask>(normalTotal).fill(INPUT_MASK_NONE)],
      goldenConfig,
      world,
    ).state;
    expect(afterEnd.frame).toBe(normalTotal + 1);
    expect(afterEnd.player.dash.normalDashCooldownFrames).toBe(normalCd - 1);

    // 再過 normalCd - 2 幀到達最後一個冷卻幀（normalDashCooldownFrames === 1）
    const atLastCd = runFrames(
      afterEnd,
      Array<InputMask>(normalCd - 2).fill(INPUT_MASK_NONE),
      goldenConfig,
      world,
    ).state;
    expect(atLastCd.frame).toBe(normalTotal + normalCd - 1);
    expect(atLastCd.player.dash.normalDashCooldownFrames).toBe(1);

    // 最後冷卻幀按衝刺 → 仍被冷卻阻擋（保持緩衝）；次幀（normalTotal + normalCd）自動由緩衝發動 NormalDash！
    const lastCdRes = step(atLastCd, INPUT_BITS.DASH, goldenConfig, { world }).state;
    expect(lastCdRes.player.state).not.toBe('NormalDash');
    expect(lastCdRes.inputBuffer.action).toBe('dash');
    expect(lastCdRes.player.dash.normalDashCooldownFrames).toBe(0);

    const readyRes = step(lastCdRes, INPUT_MASK_NONE, goldenConfig, { world }).state;
    expect(readyRes.player.state).toBe('NormalDash');
  });

  it('脫戰（inCombat === false）：永遠發動無敵衝刺、結束不進冷卻，且既有冷卻在脫戰期間不倒數', () => {
    const { world, spawnX, spawnY } = createDashTestWorld();
    const base = createInitialSimState(goldenConfig, 203, { x: spawnX, y: spawnY }, world);

    // 情境 A：脫戰發動衝刺 → 必為 IDash，結束後 iDashCooldownFrames 維持 0，立刻可連發第二次 IDash
    const outOfCombat: SimState = { ...base, inCombat: false };
    const afterFirst = runFrames(
      outOfCombat,
      [INPUT_BITS.DASH, ...Array<InputMask>(15).fill(INPUT_MASK_NONE)],
      goldenConfig,
      world,
    ).state;
    expect(afterFirst.player.dash.iDashCooldownFrames).toBe(0);
    const secondDash = step(afterFirst, INPUT_BITS.DASH, goldenConfig, { world }).state;
    expect(secondDash.player.state).toBe('IDash');

    // 情境 B：戰鬥中殘留 80F 冷卻，切到脫戰後跑 10 幀 → 冷卻凍結在 80F 不倒數；脫戰按衝刺仍發動 IDash 且結束維持 80F
    const pausedCooldown: SimState = {
      ...base,
      inCombat: false,
      player: {
        ...base.player,
        dash: {
          ...base.player.dash,
          iDashCooldownFrames: 80,
          normalDashCooldownFrames: 12,
        },
      },
    };
    const afterWait = runFrames(
      pausedCooldown,
      Array<InputMask>(10).fill(INPUT_MASK_NONE),
      goldenConfig,
      world,
    ).state;
    expect(afterWait.player.dash.iDashCooldownFrames).toBe(80);
    expect(afterWait.player.dash.normalDashCooldownFrames).toBe(12);

    const dashWhileOutOfCombat = runFrames(
      afterWait,
      [INPUT_BITS.DASH, ...Array<InputMask>(15).fill(INPUT_MASK_NONE)],
      goldenConfig,
      world,
    );
    expect(dashWhileOutOfCombat.states[0].player.state).toBe('IDash');
    // 脫戰結束不進新冷卻也不倒數，維持 80
    expect(dashWhileOutOfCombat.state.player.dash.iDashCooldownFrames).toBe(80);

    // 切回戰鬥中後，冷卻才重新開始倒數
    const backInCombat: SimState = { ...dashWhileOutOfCombat.state, inCombat: true };
    const oneCombatFrame = step(backInCombat, INPUT_MASK_NONE, goldenConfig, { world }).state;
    expect(oneCombatFrame.player.dash.iDashCooldownFrames).toBe(79);
  });
});

describe('空中一般衝刺 1 次限制與無敵衝刺空中不另限次數（GDD 第 10.3 節）', () => {
  it('空中一般衝刺僅限 1 次（過了 21F 冷卻仍不可再發），著地後立即重置為 1；空中無敵衝刺不消耗一般衝刺次數', () => {
    const { world, floorTopY } = createDashTestWorld();
    // 高空起始，確保 40 幀內尚未著地
    const airStart = createInitialSimState(
      goldenConfig,
      301,
      { x: pxToFixed(300), y: pxToFixed(40) },
      world,
    );

    // 1. 空中先發動一次 IDash：不得消耗 airNormalDashUsesLeft（仍為 1）
    const afterAirIDash = runFrames(
      airStart,
      [INPUT_BITS.DASH, ...Array<InputMask>(15).fill(INPUT_MASK_NONE)],
      goldenConfig,
      world,
    ).state;
    expect(afterAirIDash.player.onGround).toBe(false);
    expect(afterAirIDash.player.dash.airNormalDashUsesLeft).toBe(1);
    expect(afterAirIDash.player.dash.iDashCooldownFrames).toBeGreaterThan(0);

    // 2. 接著在空中發動一次 NormalDash：消耗唯一一次空中一般衝刺（1 -> 0）
    const afterAirNormalDash = runFrames(
      afterAirIDash,
      [INPUT_BITS.DASH, ...Array<InputMask>(13).fill(INPUT_MASK_NONE)],
      goldenConfig,
      world,
    );
    expect(afterAirNormalDash.states[0].player.state).toBe('NormalDash');
    expect(afterAirNormalDash.state.player.dash.airNormalDashUsesLeft).toBe(0);

    // 3. 把一般衝刺冷卻清空（設為 0），仍在空中再按衝刺 → 因次數為 0 不得發動 NormalDash
    const stillInAirNoUses: SimState = {
      ...afterAirNormalDash.state,
      player: {
        ...afterAirNormalDash.state.player,
        y: pxToFixed(50),
        vy: 0,
        onGround: false,
        dash: {
          ...afterAirNormalDash.state.player.dash,
          normalDashCooldownFrames: 0,
          airNormalDashUsesLeft: 0,
        },
      },
    };
    const blockedAirDash = step(stillInAirNoUses, INPUT_BITS.DASH, goldenConfig, { world }).state;
    expect(blockedAirDash.player.state).toBe('Air');
    expect(blockedAirDash.player.dash.airNormalDashUsesLeft).toBe(0);

    // 4. 著地後立即重置為 1，且地面可再度發動 NormalDash
    const justAboveFloor: SimState = {
      ...stillInAirNoUses,
      player: {
        ...stillInAirNoUses.player,
        y: floorTopY - goldenConfig.player.hitbox.height - 64,
        vy: 256,
      },
    };
    const landed = step(justAboveFloor, INPUT_MASK_NONE, goldenConfig, { world }).state;
    expect(landed.player.onGround).toBe(true);
    expect(landed.player.dash.airNormalDashUsesLeft).toBe(1);
    const dashAfterLand = step(landed, INPUT_BITS.DASH, goldenConfig, { world }).state;
    expect(dashAfterLand.player.state).toBe('NormalDash');
  });
});

describe('無敵幀獨立計數器（GDD 第 2.1、2.2、9.3 節）', () => {
  it('IDash 全程 12F active 階段無敵（可穿過敵人傷害來源不扣血），NormalDash 無無敵會受傷', () => {
    const { world, spawnX, spawnY } = createDashTestWorld();
    const initial = createInitialSimState(goldenConfig, 401, { x: spawnX, y: spawnY }, world);

    // 1. IDash：幀 0 啟動，幀 1..12 全部 12 個 active 幀注入傷害皆必須免疫
    let iDashState = step(initial, INPUT_BITS.DASH, goldenConfig, { world }).state;
    expect(iDashState.player.state).toBe('IDash');
    for (let f = 1; f <= 12; f++) {
      const res = step(iDashState, INPUT_MASK_NONE, goldenConfig, {
        world,
        damageSources: [
          createFakeHitOnPlayer(iDashState.player, {
            damage: 2,
            attackInstanceId: 500 + f,
            side: 'right',
          }),
        ],
      });
      iDashState = res.state;
      expect(iDashState.player.hp).toBe(goldenConfig.player.hp);
      expect(iDashState.player.state).toBe('IDash');
      expect(iDashState.player.invulnFrames).toBe(12 - f);
    }
    // 幀 13（後搖第 1 幀）：12F 無敵已歸零，此時受擊會正常扣血進 HurtStun
    const hitInRecovery = step(iDashState, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [
        createFakeHitOnPlayer(iDashState.player, {
          damage: 2,
          attackInstanceId: 600,
          side: 'right',
        }),
      ],
    });
    expect(hitInRecovery.state.player.hp).toBe(goldenConfig.player.hp - 2);
    expect(hitInRecovery.state.player.state).toBe('HurtStun');

    // 2. NormalDash：active 幀沒有無敵，直接受擊扣血進 HurtStun
    const forNormal: SimState = {
      ...initial,
      player: {
        ...initial.player,
        dash: {
          ...initial.player.dash,
          iDashCooldownFrames: 100,
        },
      },
    };
    const normalFrame0 = step(forNormal, INPUT_BITS.DASH, goldenConfig, { world }).state;
    const hitInNormalActive = step(normalFrame0, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [
        createFakeHitOnPlayer(normalFrame0.player, {
          damage: 2,
          attackInstanceId: 700,
          side: 'right',
        }),
      ],
    });
    expect(hitInNormalActive.state.player.hp).toBe(goldenConfig.player.hp - 2);
    expect(hitInNormalActive.state.player.state).toBe('HurtStun');
  });

  it('IDash 中途轉換至其他狀態時剩餘無敵幀不被清除且獨立倒數；既有更長無敵幀不會被 IDash 縮短', () => {
    const { world, spawnX, spawnY } = createDashTestWorld();
    const initial = createInitialSimState(goldenConfig, 402, { x: spawnX, y: spawnY }, world);

    // 執行到 IDash active 第 2 幀（剩 10F 無敵），再透過狀態轉換退出 IDash（模擬換位取消）
    let state = runFrames(
      initial,
      [INPUT_BITS.DASH, INPUT_MASK_NONE, INPUT_MASK_NONE],
      goldenConfig,
      world,
    ).state;
    expect(state.player.state).toBe('IDash');
    expect(state.player.invulnFrames).toBe(10);

    const cancelled = step(state, INPUT_MASK_NONE, goldenConfig, {
      world,
      hooks: {
        onStateMachine: (ctx) => {
          const t = transitionPlayerState(ctx.player, 'Idle', ctx.frame, 'external_cancel');
          return {
            player: {
              ...t.player,
              dash: { ...t.player.dash, phase: 'none', direction: 0 },
            },
            events: t.event ? [t.event] : [],
          };
        },
      },
    }).state;
    // 帶速取消後於階段 4 仍保有水平速度因此進入 Run；獨立無敵計數器未被清除，只自然倒數 10 -> 9
    expect(cancelled.player.state).toBe('Run');
    expect(cancelled.player.invulnFrames).toBe(9);

    // 若玩家原本已有 40F 受擊無敵，發動 IDash 不應將無敵縮短成 12F
    const withLongInvuln: SimState = {
      ...initial,
      player: {
        ...initial.player,
        invulnFrames: 40,
      },
    };
    const afterLongInvulnDash = runFrames(
      withLongInvuln,
      [INPUT_BITS.DASH, INPUT_MASK_NONE],
      goldenConfig,
      world,
    ).state;
    expect(afterLongInvulnDash.player.state).toBe('IDash');
    expect(afterLongInvulnDash.player.dash.phase).toBe('active');
    expect(afterLongInvulnDash.player.invulnFrames).toBe(38);
  });
});

describe('平 A 後搖可被衝刺取消與 6F 輸入緩衝（GDD 第 2.1、2.2、10.6 節）', () => {
  it('平 A 起手與判定中不可被衝刺取消；判定中末段按下衝刺透過 6F 緩衝於後搖第 1 幀自動取消發動衝刺；後搖期間按下立即取消', () => {
    const { world, spawnX, spawnY } = createDashTestWorld();
    const initial = createInitialSimState(goldenConfig, 501, { x: spawnX, y: spawnY }, world);
    const startup = goldenConfig.melee.startupFrames;
    const active = goldenConfig.melee.activeFrames;
    const recoveryStart = startup + active;

    // 情境 A：使用較短緩衝（確保起手按鍵在進後搖前過期），驗證起手與判定中不可取消且緩衝過期不會在後搖觸發
    const shortBufferConfig: TunablesConfig = {
      ...goldenConfig,
      input: {
        ...goldenConfig.input,
        bufferFrames: Math.max(1, recoveryStart - 2),
      },
    };
    const masksEarly = Array<InputMask>(recoveryStart + 3).fill(INPUT_MASK_NONE);
    masksEarly[0] = INPUT_BITS.ATTACK;
    masksEarly[1] = INPUT_BITS.DASH;
    const runEarly = runFrames(initial, masksEarly, shortBufferConfig, world);
    expect(runEarly.states[1].player.state).toBe('MeleeAttack');
    expect(runEarly.states[1].player.melee.phase).toBe('startup');
    expect(runEarly.states[recoveryStart].player.state).toBe('MeleeAttack');
    expect(runEarly.states[recoveryStart].player.melee.phase).toBe('recovery');

    // 情境 B：判定中末段按衝刺 → 判定中不可取消，進入後搖第 1 幀立刻消費緩衝取消發動 IDash！
    const pressFrame = recoveryStart - 2;
    const masksBufferedCancel = Array<InputMask>(recoveryStart + 3).fill(INPUT_MASK_NONE);
    masksBufferedCancel[0] = INPUT_BITS.ATTACK;
    masksBufferedCancel[pressFrame] = INPUT_BITS.DASH;
    const runBuffered = runFrames(initial, masksBufferedCancel, goldenConfig, world);
    expect(runBuffered.states[pressFrame].player.state).toBe('MeleeAttack');
    expect(runBuffered.states[pressFrame].player.melee.phase).toBe('active');
    expect(runBuffered.states[recoveryStart - 1].player.state).toBe('MeleeAttack');
    expect(runBuffered.states[recoveryStart - 1].player.melee.phase).toBe('active');
    expect(runBuffered.states[recoveryStart].player.state).toBe('IDash');
    expect(runBuffered.states[recoveryStart].player.melee.phase).toBe('none');
    expect(runBuffered.states[recoveryStart].player.activeHitboxes).toEqual([]);

    // 情境 C：後搖中段直接按衝刺 → 立刻取消平 A 並發動衝刺（記錄狀態轉換日誌）
    const cancelFrame = recoveryStart + 2;
    const state = runFrames(
      initial,
      [INPUT_BITS.ATTACK, ...Array<InputMask>(cancelFrame - 1).fill(INPUT_MASK_NONE)],
      goldenConfig,
      world,
    ).state;
    expect(state.player.state).toBe('MeleeAttack');
    expect(state.player.melee.phase).toBe('recovery');

    const cancelRes = step(state, INPUT_BITS.DASH, goldenConfig, { world });
    expect(cancelRes.state.player.state).toBe('IDash');
    expect(cancelRes.state.player.melee.phase).toBe('none');
    expect(extractStateTransitions(cancelRes.events)).toContainEqual({
      frame: cancelFrame,
      from: 'MeleeAttack',
      to: 'IDash',
      reason: 'dash_cancel_melee',
    });
  });
});

describe('渲染顏色區分（唯讀不回寫）與確定性驗證', () => {
  it('無敵衝刺、一般衝刺、無敵衝刺就緒與冷卻中皆具不同顏色區分，且不修改深度凍結的 SimState', () => {
    const { world, spawnX, spawnY } = createDashTestWorld();
    const readyState = deepFreeze(
      createInitialSimState(goldenConfig, 601, { x: spawnX, y: spawnY }, world),
    );
    const cooldownState = deepFreeze({
      ...structuredClone(readyState),
      player: {
        ...structuredClone(readyState.player),
        dash: {
          ...structuredClone(readyState.player.dash),
          iDashCooldownFrames: 50,
        },
      },
    });
    const iDashState = deepFreeze(
      step(readyState, INPUT_BITS.DASH, goldenConfig, { world }).state,
    );
    const normalDashState = deepFreeze(
      step(cooldownState, INPUT_BITS.DASH, goldenConfig, { world }).state,
    );

    const styleReady = resolvePlayerVisualStyle(readyState);
    const styleCooldown = resolvePlayerVisualStyle(cooldownState);
    const styleIDash = resolvePlayerVisualStyle(iDashState);
    const styleNormalDash = resolvePlayerVisualStyle(normalDashState);

    expect(styleIDash.fillStyle).toBe(COMBAT_VISUAL_COLORS.iDashFill);
    expect(styleNormalDash.fillStyle).toBe(COMBAT_VISUAL_COLORS.normalDashFill);
    expect(styleIDash.fillStyle).not.toBe(styleNormalDash.fillStyle);
    expect(styleReady.showIDashReadyRing).toBe(true);
    expect(styleCooldown.showIDashReadyRing).toBe(false);
    expect(styleReady.fillStyle).not.toBe(styleCooldown.fillStyle);
  });

  it('衝刺所有數值完全由 TunablesConfig 驅動，同輸入序列重播兩次逐幀雜湊與日誌完全一致', () => {
    const { world, spawnX, spawnY } = createDashTestWorld();
    const customConfig: TunablesConfig = deepFreeze({
      ...structuredClone(goldenConfig),
      dash: {
        ...structuredClone(goldenConfig.dash),
        iDash: {
          ...structuredClone(goldenConfig.dash.iDash),
          startupFrames: 1,
          activeFrames: 6,
          recoveryFrames: 1,
          speed: 2560,
          cooldownFrames: 30,
          invulnFrames: 6,
        },
        endSpeedCap: 768,
      },
    });

    const masks: InputMask[] = [
      INPUT_BITS.DASH,
      ...Array<InputMask>(10).fill(INPUT_MASK_NONE),
      INPUT_BITS.LEFT | INPUT_BITS.DASH,
      ...Array<InputMask>(15).fill(INPUT_MASK_NONE),
    ];

    const runOnce = () => {
      let state = createInitialSimState(customConfig, 602, { x: spawnX, y: spawnY }, world);
      const hashes: string[] = [];
      const transitions = [];
      for (let i = 0; i < masks.length; i++) {
        const res = step(state, masks[i], customConfig, { world });
        state = res.state;
        hashes.push(hashSimState(state));
        transitions.push(...extractStateTransitions(res.events));
      }
      return { state, hashes, transitions };
    };

    const runA = runOnce();
    const runB = runOnce();
    expect(runA.hashes).toEqual(runB.hashes);
    expect(formatStateTransitionLines(runA.transitions)).toEqual(
      formatStateTransitionLines(runB.transitions),
    );
  });
});
