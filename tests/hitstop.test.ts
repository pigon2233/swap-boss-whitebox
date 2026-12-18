// tests/hitstop.test.ts｜T-11B 驗收：純整數確定性 Hitstop 頓幀（平 A 1/2 段 3F、3 段收尾 5F、受擊扣血 6F、Math.max 不降級、物理與計時凍結、頓幀寫入 6F 緩衝絕不吃鍵、設定驗證與確定性重播）。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  parseTunablesJson,
  validateTunablesConfig,
  type TunablesConfig,
} from '../src/sim/config';
import { pxToFixed } from '../src/sim/fixed';
import { hashSimState } from '../src/sim/hash';
import { INPUT_BITS, INPUT_MASK_NONE, type InputMask } from '../src/sim/input';
import { createMarkerPoint } from '../src/sim/marker';
import { createInitialSimState, resetWhiteboxState, type SimState } from '../src/sim/state';
import { step } from '../src/sim/step';
import {
  createAabb,
  createHazardZone,
  createRoomBounds,
  createSolidRect,
  createWorld,
  type WorldData,
} from '../src/sim/world';
import { createFakeHitOnPlayer } from './helpers/fake-hit';
import {
  applyAttackHitsToTargets,
  createFakeTargetInFrontOf,
  toAttackTargets,
  type FakeTarget,
} from './helpers/fake-target';

const root = fileURLToPath(new URL('..', import.meta.url));
const goldenRaw = readFileSync(resolve(root, 'tests/fixtures/golden-tunables.json'), 'utf8');
const goldenConfig = parseTunablesJson(goldenRaw);

/** 建立寬敞的測試用白盒平地房間。 */
function createHitstopTestWorld(): {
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

/** 深度凍結工具，確保純函式絕不突變傳入狀態或設定。 */
function deepFreeze<T>(obj: T): T {
  if (obj !== null && typeof obj === 'object') {
    Object.freeze(obj);
    for (const value of Object.values(obj as Record<string, unknown>)) {
      deepFreeze(value);
    }
  }
  return obj;
}

describe('平 A 1/2 段（3F）與第 3 段重斬收尾（5F）命中頓幀', () => {
  it('揮空不觸發頓幀；第 1、2 段命中觸發 3F，第 3 段收尾命中觸發 5F', () => {
    const { world, spawnX, spawnY } = createHitstopTestWorld();
    const initial = createInitialSimState(goldenConfig, 1101, { x: spawnX, y: spawnY }, world);
    expect(initial.hitstopFrames).toBe(0);

    const startup = goldenConfig.melee.startupFrames;
    const active = goldenConfig.melee.activeFrames;
    const recovery = goldenConfig.melee.recoveryFrames;
    const total = startup + active + recovery;
    const h12 = goldenConfig.feedback.hitstopMeleeFrames;
    const h3 = goldenConfig.feedback.hitstopFinisherFrames;
    expect(h12).toBe(3);
    expect(h3).toBe(5);

    // 1. 揮空（無目標）：整段平 A 的 hitstopFrames 皆維持 0
    let whiffState = initial;
    for (let f = 0; f <= total; f++) {
      const mask = f === 0 ? INPUT_BITS.ATTACK : INPUT_MASK_NONE;
      whiffState = step(whiffState, mask, goldenConfig, { world }).state;
      expect(whiffState.hitstopFrames).toBe(0);
    }

    // 2. 完整三段連擊命中假目標：第 1 段 3F、第 2 段 3F、第 3 段 5F
    let state = initial;
    let targets: readonly FakeTarget[] = [
      createFakeTargetInFrontOf(initial.player, { id: 1, hp: 50 }),
    ];

    const seg1Len = total + h12;
    const seg2Start = seg1Len;
    const seg2Len = total + h12;
    const seg3Start = seg2Start + seg2Len;
    const totalFrames = seg3Start + total + h3 + 2;

    const masks = Array<InputMask>(totalFrames).fill(INPUT_MASK_NONE);
    masks[0] = INPUT_BITS.ATTACK;
    masks[startup + active + h12 + 1] = INPUT_BITS.ATTACK; // 第 1 段後搖預約第 2 段
    masks[seg2Start + startup + active + h12 + 1] = INPUT_BITS.ATTACK; // 第 2 段後搖預約第 3 段

    const states: SimState[] = [];
    for (let f = 0; f < masks.length; f++) {
      const res = step(state, masks[f], goldenConfig, {
        world,
        attackTargets: toAttackTargets(targets),
      });
      state = res.state;
      states.push(state);
      if (res.attackHits.length > 0) {
        targets = applyAttackHitsToTargets(targets, res.attackHits);
      }
    }

    // 第 1 段命中於幀 startup：hitstopFrames = 3 -> 2 -> 1 -> 0
    const hit1Frame = startup;
    expect(states[hit1Frame].player.melee.comboStep).toBe(1);
    expect(states[hit1Frame].hitstopFrames).toBe(h12);
    expect(states[hit1Frame + 1].hitstopFrames).toBe(h12 - 1);
    expect(states[hit1Frame + 2].hitstopFrames).toBe(h12 - 2);
    expect(states[hit1Frame + 3].hitstopFrames).toBe(0);

    // 第 2 段命中於幀 seg2Start + startup：hitstopFrames = 3 -> 2 -> 1 -> 0
    const hit2Frame = seg2Start + startup;
    expect(states[hit2Frame].player.melee.comboStep).toBe(2);
    expect(states[hit2Frame].hitstopFrames).toBe(h12);
    expect(states[hit2Frame + 1].hitstopFrames).toBe(h12 - 1);
    expect(states[hit2Frame + 2].hitstopFrames).toBe(h12 - 2);
    expect(states[hit2Frame + 3].hitstopFrames).toBe(0);

    // 第 3 段收尾命中於幀 seg3Start + startup：hitstopFrames = 5 -> 4 -> 3 -> 2 -> 1 -> 0
    const hit3Frame = seg3Start + startup;
    expect(states[hit3Frame].player.melee.comboStep).toBe(3);
    expect(states[hit3Frame].hitstopFrames).toBe(h3);
    for (let k = 1; k <= h3; k++) {
      expect(states[hit3Frame + k].hitstopFrames).toBe(h3 - k);
    }
    expect(targets[0].hitCount).toBe(3);
    expect(targets[0].totalDamageTaken).toBe(4);
  });
});

describe('玩家受擊扣血（6F）與不觸發邊界條件', () => {
  it('非無敵受擊真正扣血觸發 6F 頓幀；無敵期間、0 傷害與重複 AttackInstanceID 不觸發頓幀', () => {
    const { world, spawnX, spawnY } = createHitstopTestWorld();
    const initial = createInitialSimState(goldenConfig, 1102, { x: spawnX, y: spawnY }, world);
    expect(goldenConfig.feedback.hitstopHurtFrames).toBe(6);

    // 1. 0 傷害來源不扣血 → 不觸發頓幀
    const zeroHit = step(initial, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [
        createFakeHitOnPlayer(initial.player, { damage: 0, attackInstanceId: 1 }),
      ],
    }).state;
    expect(zeroHit.hitstopFrames).toBe(0);

    // 2. 無敵期間（invulnFrames > 0）受擊不扣血 → 不觸發頓幀
    const invulnState: SimState = {
      ...initial,
      player: {
        ...initial.player,
        invulnFrames: 10,
      },
    };
    const invulnHit = step(invulnState, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [
        createFakeHitOnPlayer(invulnState.player, { damage: 2, attackInstanceId: 2 }),
      ],
    }).state;
    expect(invulnHit.player.hp).toBe(goldenConfig.player.hp);
    expect(invulnHit.hitstopFrames).toBe(0);

    // 3. 重複 AttackInstanceID 不扣血 → 不觸發頓幀
    const dupState: SimState = {
      ...initial,
      player: {
        ...initial.player,
        hitAttackInstanceIds: [99],
      },
    };
    const dupHit = step(dupState, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [
        createFakeHitOnPlayer(dupState.player, { damage: 2, attackInstanceId: 99 }),
      ],
    }).state;
    expect(dupHit.player.hp).toBe(goldenConfig.player.hp);
    expect(dupHit.hitstopFrames).toBe(0);

    // 4. 非無敵真正扣血 → 觸發 6F 頓幀，並逐幀倒數至 0
    let hurtState = step(initial, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [
        createFakeHitOnPlayer(initial.player, { damage: 1, attackInstanceId: 10 }),
      ],
    }).state;
    expect(hurtState.player.hp).toBe(goldenConfig.player.hp - 1);
    expect(hurtState.hitstopFrames).toBe(goldenConfig.feedback.hitstopHurtFrames);

    for (let k = 1; k <= goldenConfig.feedback.hitstopHurtFrames; k++) {
      hurtState = step(hurtState, INPUT_MASK_NONE, goldenConfig, { world }).state;
      expect(hurtState.hitstopFrames).toBe(goldenConfig.feedback.hitstopHurtFrames - k);
    }

    // 5. 頓幀中按下 RESET 或呼叫 resetWhiteboxState，hitstopFrames 立即歸 0
    const hurtAgain = step(initial, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [
        createFakeHitOnPlayer(initial.player, { damage: 1, attackInstanceId: 11 }),
      ],
    }).state;
    expect(hurtAgain.hitstopFrames).toBe(goldenConfig.feedback.hitstopHurtFrames);
    expect(resetWhiteboxState(hurtAgain, goldenConfig, world).state.hitstopFrames).toBe(0);
    expect(step(hurtAgain, INPUT_BITS.RESET, goldenConfig, { world }).state.hitstopFrames).toBe(0);
  });

  it('Swap 傳送中受擊真正扣血（傷害來源或 Hazard）亦觸發 6F 受擊頓幀', () => {
    const { world, floorTopY, spawnX, spawnY } = createHitstopTestWorld();
    const base = createInitialSimState(goldenConfig, 1103, { x: spawnX, y: spawnY }, world);
    const targetFootX = pxToFixed(700);
    const withMarker: SimState = {
      ...base,
      markers: [createMarkerPoint(1, targetFootX, floorTopY, 2, 0)],
      nextMarkerId: 2,
    };

    // 情境 A：Swap 第 1 幀原位受擊扣血 → hitstopHurtFrames (6F)
    const hitInSwap = step(withMarker, INPUT_BITS.SWAP_1, goldenConfig, {
      world,
      damageSources: [
        createFakeHitOnPlayer(withMarker.player, { damage: 1, attackInstanceId: 21 }),
      ],
    }).state;
    expect(hitInSwap.player.state).toBe('Swap');
    expect(hitInSwap.player.hp).toBe(goldenConfig.player.hp - 1);
    expect(hitInSwap.hitstopFrames).toBe(goldenConfig.feedback.hitstopHurtFrames);

    // 情境 B：Swap 第 3 幀落點進 Hazard 扣血 → hitstopHurtFrames (6F)
    const targetTopX = targetFootX - Math.floor(goldenConfig.player.hitbox.width / 2);
    const hazardAtTarget = createHazardZone(
      'swap-hazard',
      createAabb(targetTopX, spawnY, goldenConfig.player.hitbox.width, goldenConfig.player.hitbox.height),
      1,
    );
    let s = step(withMarker, INPUT_BITS.SWAP_1, goldenConfig, { world, hazardZones: [hazardAtTarget] }).state;
    expect(s.hitstopFrames).toBe(0);
    s = step(s, INPUT_MASK_NONE, goldenConfig, { world, hazardZones: [hazardAtTarget] }).state;
    expect(s.hitstopFrames).toBe(0);
    s = step(s, INPUT_MASK_NONE, goldenConfig, { world, hazardZones: [hazardAtTarget] }).state;
    expect(s.player.hp).toBe(goldenConfig.player.hp - 1);
    expect(s.hitstopFrames).toBe(goldenConfig.feedback.hitstopHurtFrames);
  });
});

describe('Math.max 不降級（避免短頓幀覆蓋長頓幀）', () => {
  it('同幀平 A 命中（3F）且玩家受擊扣血（6F）時取最大值 6F；反之平 A 設為 9F、受擊設為 6F 時維持 9F 不被降級', () => {
    const { world, spawnX, spawnY } = createHitstopTestWorld();
    const initial = createInitialSimState(goldenConfig, 1104, { x: spawnX, y: spawnY }, world);
    const target = createFakeTargetInFrontOf(initial.player, { id: 50, hp: 20 });

    // 先推進到平 A 進入判定中前 1 幀（startup - 1）
    let beforeActive = initial;
    for (let f = 0; f < goldenConfig.melee.startupFrames; f++) {
      beforeActive = step(
        beforeActive,
        f === 0 ? INPUT_BITS.ATTACK : INPUT_MASK_NONE,
        goldenConfig,
        { world },
      ).state;
    }
    expect(beforeActive.player.state).toBe('MeleeAttack');

    // 情境 A：預設設定（平 A 3F vs 受擊 6F）同幀觸發 → 必須取 Math.max(3, 6) = 6
    const resBothDefault = step(beforeActive, INPUT_MASK_NONE, goldenConfig, {
      world,
      attackTargets: toAttackTargets([target]),
      damageSources: [
        createFakeHitOnPlayer(beforeActive.player, { damage: 1, attackInstanceId: 301 }),
      ],
    });
    expect(resBothDefault.attackHits).toHaveLength(1);
    expect(resBothDefault.state.player.hp).toBe(goldenConfig.player.hp - 1);
    expect(resBothDefault.state.hitstopFrames).toBe(goldenConfig.feedback.hitstopHurtFrames);

    // 情境 B：自訂平 A 頓幀（9F）大於受擊頓幀（6F），同幀先觸發平 A 9F、再結算受擊 6F → 不得降級為 6F，必須維持 9F！
    const longerMeleeConfig: TunablesConfig = {
      ...goldenConfig,
      feedback: {
        ...goldenConfig.feedback,
        hitstopMeleeFrames: 9,
        hitstopHurtFrames: 6,
      },
    };
    const resLongerMelee = step(beforeActive, INPUT_MASK_NONE, longerMeleeConfig, {
      world,
      attackTargets: toAttackTargets([target]),
      damageSources: [
        createFakeHitOnPlayer(beforeActive.player, { damage: 1, attackInstanceId: 302 }),
      ],
    });
    expect(resLongerMelee.attackHits).toHaveLength(1);
    expect(resLongerMelee.state.player.hp).toBe(goldenConfig.player.hp - 1);
    expect(resLongerMelee.state.hitstopFrames).toBe(9);
  });
});

describe('頓幀期間物理與所有計時器完全凍結', () => {
  it('hitstopFrames > 0 時凍結位移、速度、stateFrame、無敵計數、衝刺／放點／換位間隔與移動計時，僅 hitstopFrames - 1 與 frame + 1', () => {
    const { world, floorTopY } = createHitstopTestWorld();
    const base = createInitialSimState(
      goldenConfig,
      1105,
      { x: pxToFixed(400), y: pxToFixed(250) },
      world,
    );

    const frozenSeedState: SimState = {
      ...base,
      frame: 10,
      hitstopFrames: 4,
      markers: [createMarkerPoint(1, pxToFixed(700), floorTopY, 2, 2)],
      nextMarkerId: 2,
      player: {
        ...base.player,
        state: 'Air',
        stateFrame: 7,
        vx: 1024,
        vy: -1280,
        onGround: false,
        invulnFrames: 12,
        coyoteFrames: 4,
        wallJumpLockFrames: 5,
        wallJumpLockDir: 1,
        placeMarkerCooldownFrames: 90,
        dash: {
          ...base.player.dash,
          iDashCooldownFrames: 80,
          normalDashCooldownFrames: 15,
        },
        swap: {
          ...base.player.swap,
          intervalFrames: 6,
        },
      },
    };

    let state = frozenSeedState;
    for (let h = 1; h <= 4; h++) {
      const res = step(state, INPUT_BITS.RIGHT, goldenConfig, { world });
      state = res.state;

      // frame 遞增、hitstopFrames 遞減、prevInputMask 照常更新
      expect(state.frame).toBe(10 + h);
      expect(state.hitstopFrames).toBe(4 - h);
      expect(state.prevInputMask).toBe(INPUT_BITS.RIGHT);
      expect(res.events).toEqual([]);
      expect(res.attackHits).toEqual([]);

      // 物理位置、速度與全部計時器完全凍結
      expect(state.player.x).toBe(frozenSeedState.player.x);
      expect(state.player.y).toBe(frozenSeedState.player.y);
      expect(state.player.vx).toBe(frozenSeedState.player.vx);
      expect(state.player.vy).toBe(frozenSeedState.player.vy);
      expect(state.player.state).toBe('Air');
      expect(state.player.stateFrame).toBe(7);
      expect(state.player.invulnFrames).toBe(12);
      expect(state.player.coyoteFrames).toBe(4);
      expect(state.player.wallJumpLockFrames).toBe(5);
      expect(state.player.wallJumpLockDir).toBe(1);
      expect(state.player.placeMarkerCooldownFrames).toBe(90);
      expect(state.player.dash.iDashCooldownFrames).toBe(80);
      expect(state.player.dash.normalDashCooldownFrames).toBe(15);
      expect(state.player.swap.intervalFrames).toBe(6);
      expect(state.rng).toEqual(frozenSeedState.rng);
    }

    // 頓幀歸零後第一個活動幀（frame 14 -> 15）：物理位移與所有計時器立刻恢復推進！
    const resumed = step(state, INPUT_BITS.RIGHT, goldenConfig, { world }).state;
    expect(resumed.hitstopFrames).toBe(0);
    expect(resumed.frame).toBe(15);
    expect(resumed.player.x).not.toBe(frozenSeedState.player.x);
    expect(resumed.player.y).not.toBe(frozenSeedState.player.y);
    expect(resumed.player.stateFrame).toBe(8);
    expect(resumed.player.invulnFrames).toBe(11);
    expect(resumed.player.coyoteFrames).toBe(3);
    expect(resumed.player.wallJumpLockFrames).toBe(4);
    expect(resumed.player.placeMarkerCooldownFrames).toBe(89);
    expect(resumed.player.dash.iDashCooldownFrames).toBe(79);
    expect(resumed.player.dash.normalDashCooldownFrames).toBe(14);
    expect(resumed.player.swap.intervalFrames).toBe(5);
  });
});

describe('頓幀期間按鍵寫入 6F 輸入緩衝，結束第一個活動幀立刻觸發（絕不吃鍵）', () => {
  it('6F 頓幀第 1 幀按下並隨即放開：跳／攻擊／衝刺／換位皆鎖存於緩衝、頓幀期間不消耗且不過期，於第一個活動幀立刻觸發', () => {
    const { world, floorTopY, spawnX, spawnY } = createHitstopTestWorld();
    const base = createInitialSimState(goldenConfig, 1106, { x: spawnX, y: spawnY }, world);
    const frozenIdle: SimState = {
      ...base,
      hitstopFrames: goldenConfig.feedback.hitstopHurtFrames, // 6F 頓幀
      markers: [
        createMarkerPoint(1, pxToFixed(760), floorTopY, 2, 0, 1),
        createMarkerPoint(2, pxToFixed(920), floorTopY, 2, 0, 2),
      ],
      nextMarkerId: 3,
    };

    const cases: ReadonlyArray<{
      readonly name: string;
      readonly inputBit: InputMask;
      readonly expectedBufferedAction: 'jump' | 'attack' | 'dash' | 'swap1' | 'swap2';
      readonly assertTriggered: (afterResume: SimState) => void;
    }> = [
      {
        name: '跳躍（JUMP）',
        inputBit: INPUT_BITS.JUMP,
        expectedBufferedAction: 'jump',
        assertTriggered: (s) => {
          expect(s.player.state).toBe('Air');
          expect(s.player.vy).toBe(goldenConfig.player.move.jumpVelocity);
        },
      },
      {
        name: '平 A（ATTACK）',
        inputBit: INPUT_BITS.ATTACK,
        expectedBufferedAction: 'attack',
        assertTriggered: (s) => {
          expect(s.player.state).toBe('MeleeAttack');
          expect(s.player.melee.comboStep).toBe(1);
        },
      },
      {
        name: '衝刺（DASH）',
        inputBit: INPUT_BITS.DASH,
        expectedBufferedAction: 'dash',
        assertTriggered: (s) => {
          expect(s.player.state).toBe('IDash');
        },
      },
      {
        name: '換位 #1（SWAP_1）',
        inputBit: INPUT_BITS.SWAP_1,
        expectedBufferedAction: 'swap1',
        assertTriggered: (s) => {
          expect(s.player.state).toBe('Swap');
          expect(s.player.swap.targetMarkerId).toBe(1);
        },
      },
      {
        name: '換位 #2（SWAP_2）',
        inputBit: INPUT_BITS.SWAP_2,
        expectedBufferedAction: 'swap2',
        assertTriggered: (s) => {
          expect(s.player.state).toBe('Swap');
          expect(s.player.swap.targetMarkerId).toBe(2);
        },
      },
    ];

    for (const c of cases) {
      let s = frozenIdle;
      // 頓幀第 1 幀按下該鍵
      s = step(s, c.inputBit, goldenConfig, { world }).state;
      expect(s.hitstopFrames).toBe(5);
      expect(s.prevInputMask).toBe(c.inputBit);
      expect(s.player.state).toBe('Idle'); // 頓幀期間不得消耗觸發
      expect(s.inputBuffer.action).toBe(c.expectedBufferedAction);
      expect(s.inputBuffer.ttl).toBe(goldenConfig.input.bufferFrames);

      // 頓幀第 2..6 幀全部放開按鍵：緩衝必須完整保留且不消耗、不過期
      for (let h = 2; h <= 6; h++) {
        s = step(s, INPUT_MASK_NONE, goldenConfig, { world }).state;
        expect(s.hitstopFrames).toBe(6 - h);
        expect(s.prevInputMask).toBe(INPUT_MASK_NONE);
        expect(s.player.state).toBe('Idle');
        expect(s.inputBuffer.action).toBe(c.expectedBufferedAction);
        expect(s.inputBuffer.ttl).toBe(goldenConfig.input.bufferFrames);
      }
      expect(s.hitstopFrames).toBe(0);

      // 頓幀結束後第一個活動幀（不再按任何鍵）：立刻消費緩衝觸發對應動作！
      const resumed = step(s, INPUT_MASK_NONE, goldenConfig, { world }).state;
      c.assertTriggered(resumed);
      expect(resumed.inputBuffer.action).toBeNull();
    }
  });

  it('實戰平 A 命中觸發 3F 頓幀時按下跳躍鍵並放開，頓幀結束第一個活動幀立刻起跳且維持 MeleeAttack（v0.10 邊走邊跳）', () => {
    const { world, spawnX, spawnY } = createHitstopTestWorld();
    let state = createInitialSimState(goldenConfig, 1107, { x: spawnX, y: spawnY }, world);
    const target = createFakeTargetInFrontOf(state.player, { id: 88, hp: 20 });
    const attackTargets = toAttackTargets([target]);

    // 幀 0..startup：出刀並於幀 startup 命中觸發 3F 頓幀
    for (let f = 0; f <= goldenConfig.melee.startupFrames; f++) {
      state = step(state, f === 0 ? INPUT_BITS.ATTACK : INPUT_MASK_NONE, goldenConfig, {
        world,
        attackTargets,
      }).state;
    }
    expect(state.hitstopFrames).toBe(goldenConfig.feedback.hitstopMeleeFrames);
    expect(state.player.onGround).toBe(true);

    // 頓幀第 1 幀按跳、第 2..3 幀放開：全程留在地面，跳躍鎖存進緩衝
    state = step(state, INPUT_BITS.JUMP, goldenConfig, { world, attackTargets }).state;
    expect(state.player.onGround).toBe(true);
    expect(state.inputBuffer.action).toBe('jump');

    state = step(state, INPUT_MASK_NONE, goldenConfig, { world, attackTargets }).state;
    state = step(state, INPUT_MASK_NONE, goldenConfig, { world, attackTargets }).state;
    expect(state.hitstopFrames).toBe(0);
    expect(state.player.onGround).toBe(true);
    expect(state.inputBuffer.action).toBe('jump');

    // 頓幀結束第一個活動幀：無額外按鍵立刻起跳！
    const resumed = step(state, INPUT_MASK_NONE, goldenConfig, { world, attackTargets }).state;
    expect(resumed.player.state).toBe('MeleeAttack');
    expect(resumed.player.onGround).toBe(false);
    expect(resumed.player.vy).toBe(goldenConfig.player.move.jumpVelocity);
    expect(resumed.inputBuffer.action).toBeNull();
  });

  it('頓幀期間後按新動作覆蓋舊緩衝，且同幀多鍵遵守 換位 #1 > 換位 #2 > 衝刺 > 跳 > 平 A 優先序', () => {
    const { world, spawnX, spawnY } = createHitstopTestWorld();
    const base = createInitialSimState(goldenConfig, 1108, { x: spawnX, y: spawnY }, world);
    let state: SimState = { ...base, hitstopFrames: 3 };

    // 頓幀第 1 幀按 ATTACK
    state = step(state, INPUT_BITS.ATTACK, goldenConfig, { world }).state;
    expect(state.inputBuffer.action).toBe('attack');

    // 頓幀第 2 幀同時按 JUMP 與 SWAP_2 → 覆蓋為 swap2（換位 #2 > 跳）
    state = step(state, INPUT_BITS.JUMP | INPUT_BITS.SWAP_2, goldenConfig, { world }).state;
    expect(state.inputBuffer.action).toBe('swap2');

    // 頓幀第 3 幀同時按 SWAP_1 與 DASH → 覆蓋為 swap1（換位 #1 > 衝刺）
    state = step(state, INPUT_BITS.SWAP_1 | INPUT_BITS.DASH, goldenConfig, { world }).state;
    expect(state.inputBuffer.action).toBe('swap1');
    expect(state.hitstopFrames).toBe(0);
  });
});

describe('feedback 正整數驗證與頓幀確定性重播', () => {
  it('feedback 任一欄位非正整數（0、負數、浮點數）或缺少區塊皆於 validateTunablesConfig 拋錯', () => {
    const fields = [
      'hitstopMeleeFrames',
      'hitstopFinisherFrames',
      'hitstopHurtFrames',
      'cameraZoomPercent',
    ] as const;

    for (const field of fields) {
      for (const badValue of [0, -1, 1.5]) {
        const badConfig: TunablesConfig = {
          ...goldenConfig,
          feedback: {
            ...goldenConfig.feedback,
            [field]: badValue,
          },
        };
        expect(() => validateTunablesConfig(badConfig)).toThrow();
      }
    }
  });

  it('含頓幀與頓幀中按鍵緩衝的完整序列重跑兩次，逐幀狀態雜湊完全一致且絕不突變傳入狀態', () => {
    const { world, spawnX, spawnY } = createHitstopTestWorld();
    const frozenWorld = deepFreeze(structuredClone(world));
    const frozenConfig = deepFreeze(structuredClone(goldenConfig));
    const initial = createInitialSimState(frozenConfig, 1109, { x: spawnX, y: spawnY }, frozenWorld);
    const target = createFakeTargetInFrontOf(initial.player, { id: 99, hp: 50 });

    const masks: InputMask[] = [
      INPUT_BITS.ATTACK,
      INPUT_MASK_NONE,
      INPUT_MASK_NONE, // 命中觸發 3F 頓幀
      INPUT_BITS.JUMP, // 頓幀第 1 幀按跳
      INPUT_MASK_NONE,
      INPUT_MASK_NONE,
      INPUT_MASK_NONE, // 第一個活動幀立刻起跳
      INPUT_BITS.RIGHT,
      INPUT_BITS.RIGHT,
    ];

    const runOnce = () => {
      let s = initial;
      const hashes: string[] = [];
      for (let i = 0; i < masks.length; i++) {
        const frozenState = deepFreeze(structuredClone(s));
        const res = step(frozenState, masks[i], frozenConfig, {
          world: frozenWorld,
          attackTargets: toAttackTargets([target]),
        });
        s = res.state;
        hashes.push(hashSimState(s));
      }
      return hashes;
    };

    expect(runOnce()).toEqual(runOnce());
  });
});
