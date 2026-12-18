// tests/damage.test.ts｜T-05 驗收：玩家受擊、擊退、65F 無敵、20F 硬直、Dead、inCombat、白盒重置與 AttackInstanceID 去重。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseTunablesJson, type TunablesConfig } from '../src/sim/config';
import type { DamageSource } from '../src/sim/damage';
import { pxToFixed } from '../src/sim/fixed';
import { hashSimState } from '../src/sim/hash';
import { INPUT_BITS, INPUT_MASK_NONE, type InputMask } from '../src/sim/input';
import {
  extractStateTransitions,
  formatStateTransitionLines,
  type StateTransitionLogEntry,
} from '../src/sim/log';
import { createRngState, nextRng } from '../src/sim/rng';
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
  createFakeHitMissed,
  createFakeHitOnPlayer,
} from './helpers/fake-hit';

const root = fileURLToPath(new URL('..', import.meta.url));
const goldenRaw = readFileSync(resolve(root, 'tests/fixtures/golden-tunables.json'), 'utf8');
const goldenConfig = parseTunablesJson(goldenRaw);

/** 建立測試用白盒平地房間（含地板與左右房間邊界）。 */
function createDamageTestWorld(): {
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
  const spawnX = pxToFixed(500);
  const spawnY = floorTopY - goldenConfig.player.hitbox.height;
  return { world, floorTopY, spawnX, spawnY };
}

/** 深度凍結工具，確保純函式絕不修改任何傳入參數。 */
function deepFreeze<T>(obj: T): T {
  if (obj !== null && typeof obj === 'object') {
    Object.freeze(obj);
    for (const value of Object.values(obj as Record<string, unknown>)) {
      deepFreeze(value);
    }
  }
  return obj;
}

describe('玩家受擊扣血與擊退方向（GDD 第 10.4 節）', () => {
  it('攻擊來源在玩家右側時：正確扣血、向左擊退 (-1536, -1024)、覆寫原速度、維持朝向並進入 HurtStun', () => {
    const { world, spawnX, spawnY } = createDamageTestWorld();
    let state = createInitialSimState(goldenConfig, 101, { x: spawnX, y: spawnY }, world);

    // 先向右跑數幀，確保原本有向右速度與朝向 +1
    for (let i = 0; i < 4; i++) {
      state = step(state, INPUT_BITS.RIGHT, goldenConfig, { world }).state;
    }
    expect(state.player.vx).toBeGreaterThan(0);
    expect(state.player.facing).toBe(1);
    expect(state.player.hp).toBe(goldenConfig.player.hp);

    // 注入來源中心在玩家右側的假傷害（傷害 2）
    const hitFromRight = createFakeHitOnPlayer(state.player, {
      damage: 2,
      attackInstanceId: 1,
      side: 'right',
    });
    const res = step(state, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [hitFromRight],
    });

    expect(res.state.player.hp).toBe(goldenConfig.player.hp - 2);
    expect(res.state.player.state).toBe('HurtStun');
    expect(res.state.player.stateFrame).toBe(0);
    expect(res.state.player.invulnFrames).toBe(goldenConfig.damage.hitInvulnFrames);
    expect(res.state.player.vx).toBe(-goldenConfig.damage.knockbackHorizontalSpeed);
    expect(res.state.player.vy).toBe(goldenConfig.damage.knockbackVerticalSpeed);
    expect(res.state.player.facing).toBe(1);
    expect(res.state.player.hitAttackInstanceIds).toEqual([1]);

    const transitions = extractStateTransitions(res.events);
    expect(transitions).toContainEqual({
      frame: state.frame,
      from: 'Run',
      to: 'HurtStun',
      reason: 'hurt',
    });
  });

  it('攻擊來源在玩家左側時向右擊退；中心 x 相同時取玩家面向的反方向', () => {
    const { world, spawnX, spawnY } = createDamageTestWorld();
    const base = createInitialSimState(goldenConfig, 102, { x: spawnX, y: spawnY }, world);

    // 情境 A：來源在左側 → 向右擊退 (+1536, -1024)
    const hitFromLeft = createFakeHitOnPlayer(base.player, {
      damage: 1,
      attackInstanceId: 10,
      side: 'left',
    });
    const resLeft = step(base, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [hitFromLeft],
    });
    expect(resLeft.state.player.vx).toBe(goldenConfig.damage.knockbackHorizontalSpeed);
    expect(resLeft.state.player.vy).toBe(goldenConfig.damage.knockbackVerticalSpeed);

    // 情境 B：來源與玩家中心 x 相同，玩家面向右（facing = 1）→ 向左擊退 (-1536)
    const hitCenterFacingRight = createFakeHitOnPlayer(base.player, {
      damage: 1,
      attackInstanceId: 11,
      side: 'center',
    });
    const resCenterR = step(base, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [hitCenterFacingRight],
    });
    expect(resCenterR.state.player.facing).toBe(1);
    expect(resCenterR.state.player.vx).toBe(-goldenConfig.damage.knockbackHorizontalSpeed);

    // 情境 C：來源與玩家中心 x 相同，玩家面向左（facing = -1）→ 向右擊退 (+1536)
    const facingLeft = step(base, INPUT_BITS.LEFT, goldenConfig, { world }).state;
    expect(facingLeft.player.facing).toBe(-1);
    const hitCenterFacingLeft = createFakeHitOnPlayer(facingLeft.player, {
      damage: 1,
      attackInstanceId: 12,
      side: 'center',
    });
    const resCenterL = step(facingLeft, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [hitCenterFacingLeft],
    });
    expect(resCenterL.state.player.vx).toBe(goldenConfig.damage.knockbackHorizontalSpeed);
  });

  it('未重疊的傷害來源與傷害為 0 的來源皆不扣血、不進入硬直', () => {
    const { world, spawnX, spawnY } = createDamageTestWorld();
    const initial = createInitialSimState(goldenConfig, 103, { x: spawnX, y: spawnY }, world);

    const missed = createFakeHitMissed(initial.player, 2, 20);
    const zeroDmg = createFakeHitOnPlayer(initial.player, {
      damage: 0,
      attackInstanceId: 21,
      side: 'right',
    });

    const res = step(initial, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [missed, zeroDmg],
    });
    expect(res.state.player.hp).toBe(goldenConfig.player.hp);
    expect(res.state.player.state).toBe('Idle');
    expect(res.state.player.invulnFrames).toBe(0);
    expect(res.state.player.hitAttackInstanceIds).toEqual([]);
  });
});

describe('65F 無敵期間忽略命中與同一 AttackInstanceID 去重（GDD 第 9.3、10.4 節）', () => {
  it('受擊當幀起 65F 內（含同幀第二傷害源、20F 硬直與 45F 可操作無敵）再被打一律不扣血，第 66 幀可再次扣血', () => {
    const { world, spawnX, spawnY } = createDamageTestWorld();
    let state = createInitialSimState(goldenConfig, 201, { x: spawnX, y: spawnY }, world);

    // 第 0 幀同時傳入兩個不同 AttackInstanceID 的重疊傷害源：只應吃第一個，第二個當幀即被無敵忽略
    const hit1 = createFakeHitOnPlayer(state.player, {
      damage: 2,
      attackInstanceId: 100,
      side: 'right',
    });
    const hit2SameFrame = createFakeHitOnPlayer(state.player, {
      damage: 2,
      attackInstanceId: 101,
      side: 'left',
    });
    state = step(state, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [hit1, hit2SameFrame],
    }).state;

    expect(state.player.hp).toBe(3);
    expect(state.player.invulnFrames).toBe(65);
    expect(state.player.hitAttackInstanceIds).toEqual([100]);
    expect(state.hitstopFrames).toBe(goldenConfig.feedback.hitstopHurtFrames);

    // 受擊頓幀（hitstopHurtFrames）期間：無敵計數、硬直幀數與血量皆凍結，再注入傷害來源亦忽略
    for (let h = 1; h <= goldenConfig.feedback.hitstopHurtFrames; h++) {
      const hitDuringHitstop = createFakeHitOnPlayer(state.player, {
        damage: 1,
        attackInstanceId: 900 + h,
        side: 'left',
      });
      state = step(state, INPUT_MASK_NONE, goldenConfig, {
        world,
        damageSources: [hitDuringHitstop],
      }).state;
      expect(state.player.hp).toBe(3);
      expect(state.player.invulnFrames).toBe(goldenConfig.damage.hitInvulnFrames);
      expect(state.player.stateFrame).toBe(0);
    }
    expect(state.hitstopFrames).toBe(0);

    // 後續連續 65 個活動幀（第 1..65 幀），每幀都注入全新 AttackInstanceID 的重疊傷害源：全部必須被忽略
    for (let f = 1; f <= goldenConfig.damage.hitInvulnFrames; f++) {
      const followUpHit = createFakeHitOnPlayer(state.player, {
        damage: 1,
        attackInstanceId: 1000 + f,
        side: 'left',
      });
      const prevStunFrame = state.player.stateFrame;
      const res = step(state, INPUT_MASK_NONE, goldenConfig, {
        world,
        damageSources: [followUpHit],
      });
      state = res.state;

      expect(state.player.hp).toBe(3);
      expect(state.player.invulnFrames).toBe(goldenConfig.damage.hitInvulnFrames - f);
      // 驗證硬直期間沒有被重算硬直
      if (f <= goldenConfig.damage.hurtStunFrames) {
        expect(state.player.state).toBe('HurtStun');
        expect(state.player.stateFrame).toBe(prevStunFrame + 1);
      }
    }

    // 第 65 幀結束時無敵剛好歸零
    expect(state.player.invulnFrames).toBe(0);
    expect(state.player.state).not.toBe('HurtStun');

    // 第 66 幀注入新 AttackInstanceID → 必須再次扣血並進 HurtStun
    const hitAfterInvuln = createFakeHitOnPlayer(state.player, {
      damage: 1,
      attackInstanceId: 2000,
      side: 'right',
    });
    const finalRes = step(state, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [hitAfterInvuln],
    });
    expect(finalRes.state.player.hp).toBe(2);
    expect(finalRes.state.player.state).toBe('HurtStun');
    expect(finalRes.state.player.invulnFrames).toBe(goldenConfig.damage.hitInvulnFrames);
  });

  it('同一 AttackInstanceID 即使過了無敵期間亦絕不重複扣血；不同 ID 才扣血', () => {
    const { world, spawnX, spawnY } = createDamageTestWorld();
    let state = createInitialSimState(goldenConfig, 202, { x: spawnX, y: spawnY }, world);

    // 第 0 幀以 AttackInstanceID = 555 命中一次
    const sameId = 555;
    state = step(state, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [
        createFakeHitOnPlayer(state.player, {
          damage: 1,
          attackInstanceId: sameId,
          side: 'right',
        }),
      ],
    }).state;
    expect(state.player.hp).toBe(4);

    // 推進受擊頓幀＋65F 無敵＋緩衝幀讓無敵完全結束
    const waitFrames =
      goldenConfig.feedback.hitstopHurtFrames + goldenConfig.damage.hitInvulnFrames + 5;
    for (let i = 0; i < waitFrames; i++) {
      state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
    }
    expect(state.player.invulnFrames).toBe(0);
    expect(state.player.state).toBe('Idle');

    // 再次注入完全相同的 AttackInstanceID = 555 → 必須忽略不扣血
    const replaySameId = step(state, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [
        createFakeHitOnPlayer(state.player, {
          damage: 2,
          attackInstanceId: sameId,
          side: 'right',
        }),
      ],
    });
    expect(replaySameId.state.player.hp).toBe(4);
    expect(replaySameId.state.player.state).toBe('Idle');
    expect(replaySameId.state.player.invulnFrames).toBe(0);

    // 換成不同 AttackInstanceID = 556 → 正常扣血
    const diffId = step(replaySameId.state, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [
        createFakeHitOnPlayer(replaySameId.state.player, {
          damage: 2,
          attackInstanceId: 556,
          side: 'right',
        }),
      ],
    });
    expect(diffId.state.player.hp).toBe(2);
    expect(diffId.state.player.state).toBe('HurtStun');
  });
});

describe('硬直 20F 期間不可操作、擊退衰減與硬直結束緩衝消耗（GDD 第 2.1、2.2、10.4 節）', () => {
  it('硬直 20F 期間鎖定方向與跳躍輸入，水平速度每幀以 groundDecel 衰減並受重力碰撞；第 21 幀恢復可操作且保留 45F 無敵', () => {
    const { world, spawnX, spawnY } = createDamageTestWorld();
    const initial = createInitialSimState(goldenConfig, 301, { x: spawnX, y: spawnY }, world);

    // 受右側攻擊，向左擊退 (-1536, -1024)
    const hurtStart = step(initial, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [
        createFakeHitOnPlayer(initial.player, {
          damage: 1,
          attackInstanceId: 300,
          side: 'right',
        }),
      ],
    }).state;
    expect(hurtStart.player.state).toBe('HurtStun');
    expect(hurtStart.player.vx).toBe(-1536);
    expect(hurtStart.player.vy).toBe(-1024);

    // 比較兩條分支：分支 A 在頓幀與 20F 硬直中狂按右鍵＋跳鍵；分支 B 完全不按鍵
    let branchInput = hurtStart;
    let branchNeutral = hurtStart;
    const vxHistory: number[] = [];

    // 先度過受擊頓幀（hitstopHurtFrames），頓幀期間物理與硬直計時完全凍結
    for (let h = 1; h <= goldenConfig.feedback.hitstopHurtFrames; h++) {
      const spamMask: InputMask =
        h % 2 === 1 ? INPUT_BITS.RIGHT | INPUT_BITS.JUMP : INPUT_BITS.LEFT;
      branchInput = step(branchInput, spamMask, goldenConfig, { world }).state;
      branchNeutral = step(branchNeutral, INPUT_MASK_NONE, goldenConfig, { world }).state;
      expect(branchInput.player.state).toBe('HurtStun');
      expect(branchInput.player.x).toBe(hurtStart.player.x);
      expect(branchInput.player.y).toBe(hurtStart.player.y);
      expect(branchInput.player.vx).toBe(hurtStart.player.vx);
      expect(branchInput.player.vy).toBe(hurtStart.player.vy);
    }

    for (let f = 1; f <= goldenConfig.damage.hurtStunFrames; f++) {
      // 交替按鍵以持續產生按下邊緣，驗證硬直中完全不可操作
      const spamMask: InputMask =
        f % 2 === 1 ? INPUT_BITS.RIGHT | INPUT_BITS.JUMP : INPUT_BITS.LEFT;
      branchInput = step(branchInput, spamMask, goldenConfig, { world }).state;
      branchNeutral = step(branchNeutral, INPUT_MASK_NONE, goldenConfig, { world }).state;

      vxHistory.push(branchNeutral.player.vx);

      // 硬直 20F 期間不可操作：位置、速度、朝向、狀態完全一致，且始終維持 HurtStun
      expect(branchInput.player.state).toBe('HurtStun');
      expect(branchInput.player.x).toBe(branchNeutral.player.x);
      expect(branchInput.player.y).toBe(branchNeutral.player.y);
      expect(branchInput.player.vx).toBe(branchNeutral.player.vx);
      expect(branchInput.player.vy).toBe(branchNeutral.player.vy);
      expect(branchInput.player.facing).toBe(1);
    }

    // 驗證水平速度每幀以 groundDecel 向 0 衰減
    const expectedVxHistory: number[] = [];
    let simVx = -goldenConfig.damage.knockbackHorizontalSpeed;
    for (let k = 0; k < 7; k++) {
      simVx = Math.min(0, simVx + goldenConfig.player.move.groundDecel);
      expectedVxHistory.push(simVx);
    }
    expect(vxHistory.slice(0, 7)).toEqual(expectedVxHistory);
    // 20F 後應仍保留剛好 45F 可操作無敵（65 - 20 = 45）
    expect(branchNeutral.player.invulnFrames).toBe(45);
    expect(branchNeutral.player.stateFrame).toBe(goldenConfig.damage.hurtStunFrames);

    // 第 21 幀：立即退出 HurtStun 並接受移動輸入
    const recovered = step(branchNeutral, INPUT_BITS.RIGHT, goldenConfig, { world });
    expect(recovered.state.player.state).not.toBe('HurtStun');
    expect(recovered.state.player.facing).toBe(1);
    expect(recovered.state.player.vx).toBeGreaterThan(0);
    // 可操作第 1 幀末無敵剩 44F
    expect(recovered.state.player.invulnFrames).toBe(44);
    expect(extractStateTransitions(recovered.events)).toContainEqual({
      frame: branchNeutral.frame,
      from: 'HurtStun',
      to: recovered.state.player.onGround ? 'Idle' : 'Air',
      reason: 'hurt_stun_end',
    });
  });

  it('硬直末段按下的跳躍鍵會進入 6F 緩衝，硬直結束且已在地面時於恢復第 1 幀自動消耗起跳', () => {
    const { world, spawnX, spawnY } = createDamageTestWorld();
    const initial = createInitialSimState(goldenConfig, 302, { x: spawnX, y: spawnY }, world);

    // 調小擊退垂直初速確保 20F 硬直內落地，以精準驗證硬直末段緩衝起跳
    const quickLandConfig: TunablesConfig = {
      ...goldenConfig,
      damage: {
        ...goldenConfig.damage,
        knockbackVerticalSpeed: -256,
      },
    };

    let state = step(initial, INPUT_MASK_NONE, quickLandConfig, {
      world,
      damageSources: [
        createFakeHitOnPlayer(initial.player, {
          damage: 1,
          attackInstanceId: 305,
          side: 'right',
        }),
      ],
    }).state;

    // 先跑完受擊頓幀（hitstopHurtFrames）
    for (let h = 1; h <= quickLandConfig.feedback.hitstopHurtFrames; h++) {
      state = step(state, INPUT_MASK_NONE, quickLandConfig, { world }).state;
      expect(state.player.state).toBe('HurtStun');
    }

    // 跑完 20F 硬直，在第 18 幀（距硬直結束剩 3 幀，位於 6F 緩衝窗口內）按下 JUMP
    for (let f = 1; f <= quickLandConfig.damage.hurtStunFrames; f++) {
      const mask = f === 18 ? INPUT_BITS.JUMP : INPUT_MASK_NONE;
      state = step(state, mask, quickLandConfig, { world }).state;
      expect(state.player.state).toBe('HurtStun');
    }
    expect(state.player.onGround).toBe(true);
    expect(state.inputBuffer.action).toBe('jump');

    // 第 21 幀即使不再按鍵，也應於退出硬直當幀立即消費緩衝起跳
    const afterStun = step(state, INPUT_MASK_NONE, quickLandConfig, { world });
    expect(afterStun.state.player.state).toBe('Air');
    expect(afterStun.state.player.vy).toBe(quickLandConfig.player.move.jumpVelocity);
    expect(afterStun.state.inputBuffer.action).toBeNull();
  });
});

describe('HP 歸零進 Dead、Dead 鎖定輸入、inCombat 與白盒重置（GDD 第 2.1、10.4、10.8 節）', () => {
  it('inCombat 從載入起為 true，且經過受擊、死亡與重置後皆為 true', () => {
    const { world, spawnX, spawnY } = createDamageTestWorld();
    const initial = createInitialSimState(goldenConfig, 401, { x: spawnX, y: spawnY }, world);
    expect(initial.inCombat).toBe(true);

    const afterMove = step(initial, INPUT_BITS.RIGHT, goldenConfig, { world }).state;
    expect(afterMove.inCombat).toBe(true);

    const afterReset = step(afterMove, INPUT_BITS.RESET, goldenConfig, { world }).state;
    expect(afterReset.inCombat).toBe(true);
  });

  it('HP 歸零（含過量傷害）立即進入 Dead、鎖定全部輸入與緩衝、並關閉受擊判定', () => {
    const { world, spawnX, spawnY } = createDamageTestWorld();
    let state = createInitialSimState(goldenConfig, 402, { x: spawnX, y: spawnY }, world);

    // 先讓玩家移動並帶有緩衝，接著給予過量致命傷（99 > 5）
    state = step(state, INPUT_BITS.RIGHT, goldenConfig, { world }).state;
    const fatalHit = createFakeHitOnPlayer(state.player, {
      damage: 99,
      attackInstanceId: 400,
      side: 'right',
    });
    const deadRes = step(state, INPUT_BITS.RIGHT | INPUT_BITS.SWAP_1, goldenConfig, {
      world,
      damageSources: [fatalHit],
    });
    state = deadRes.state;

    expect(state.player.hp).toBe(0);
    expect(state.player.state).toBe('Dead');
    expect(state.player.stateFrame).toBe(0);
    expect(state.player.vx).toBe(0);
    expect(state.player.vy).toBe(0);
    expect(state.inputBuffer.action).toBeNull();
    expect(extractStateTransitions(deadRes.events)).toContainEqual({
      frame: 1,
      from: 'Run',
      to: 'Dead',
      reason: 'fatal_damage',
    });

    const deadX = state.player.x;
    const deadY = state.player.y;

    // Dead 期間輸入方向、跳、攻擊並注入新傷害來源：全部鎖定與忽略
    const nextRes = step(
      state,
      INPUT_BITS.LEFT | INPUT_BITS.JUMP | INPUT_BITS.SWAP_1,
      goldenConfig,
      {
        world,
        damageSources: [
          createFakeHitOnPlayer(state.player, {
            damage: 2,
            attackInstanceId: 401,
            side: 'left',
          }),
        ],
      },
    );
    expect(nextRes.state.player.state).toBe('Dead');
    expect(nextRes.state.player.x).toBe(deadX);
    expect(nextRes.state.player.y).toBe(deadY);
    expect(nextRes.state.player.vx).toBe(0);
    expect(nextRes.state.player.vy).toBe(0);
    expect(nextRes.state.inputBuffer.action).toBeNull();
    expect(nextRes.state.player.hitAttackInstanceIds).toEqual([400]);
    expect(nextRes.events).toEqual([]);
  });

  it('Dead 後精確滿 60F 自動重置白盒房：回復滿血、回出生點、清空已命中 ID、RNG 回到該輪種子、inCombat 為 true', () => {
    const { world, spawnX, spawnY } = createDamageTestWorld();
    const roundSeed = 202605;
    let state = createInitialSimState(goldenConfig, roundSeed, { x: spawnX, y: spawnY }, world);
    const initialRng = createRngState(roundSeed);

    // 故意先移動離開出生點並推進 RNG 數步，確保重置真的把位置與 RNG 還原
    for (let i = 0; i < 6; i++) {
      state = step(state, INPUT_BITS.RIGHT, goldenConfig, { world }).state;
    }
    const advancedRng = nextRng(nextRng(state.rng).rng).rng;
    expect(advancedRng.state).not.toBe(initialRng.state);
    state = { ...state, rng: advancedRng };
    expect(state.player.x).not.toBe(spawnX);

    // 給予致命傷進入 Dead
    state = step(state, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [
        createFakeHitOnPlayer(state.player, {
          damage: goldenConfig.player.hp,
          attackInstanceId: 500,
          side: 'right',
        }),
      ],
    }).state;
    expect(state.player.state).toBe('Dead');
    expect(state.player.stateFrame).toBe(0);
    expect(state.hitstopFrames).toBe(goldenConfig.feedback.hitstopHurtFrames);

    // 先經過受擊頓幀（hitstopHurtFrames），期間 Dead 與 stateFrame 皆凍結
    for (let h = 1; h <= goldenConfig.feedback.hitstopHurtFrames; h++) {
      state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
      expect(state.player.state).toBe('Dead');
      expect(state.player.stateFrame).toBe(0);
    }

    // 經過 59 個活動幀（第 1..59 幀）：全程仍應處於 Dead 且未重置
    for (let f = 1; f < goldenConfig.whitebox.deathResetFrames; f++) {
      state = step(state, INPUT_MASK_NONE, goldenConfig, { world }).state;
      expect(state.player.state).toBe('Dead');
      expect(state.player.hp).toBe(0);
      expect(state.player.stateFrame).toBe(f);
    }

    // 第 60 幀：觸發自動重置！
    const resetRes = step(state, INPUT_MASK_NONE, goldenConfig, { world });
    const resetState = resetRes.state;

    expect(resetState.player.state).toBe('Idle');
    expect(resetState.player.stateFrame).toBe(0);
    expect(resetState.player.hp).toBe(goldenConfig.player.hp);
    expect(resetState.player.x).toBe(spawnX);
    expect(resetState.player.y).toBe(spawnY);
    expect(resetState.player.vx).toBe(0);
    expect(resetState.player.vy).toBe(0);
    expect(resetState.player.invulnFrames).toBe(0);
    expect(resetState.player.hitAttackInstanceIds).toEqual([]);
    expect(resetState.inCombat).toBe(true);
    expect(resetState.rng).toEqual(initialRng);
    expect(extractStateTransitions(resetRes.events)).toContainEqual({
      frame: state.frame,
      from: 'Dead',
      to: 'Idle',
      reason: 'death_auto_reset',
    });

    // 重置後同一 AttackInstanceID = 500 在新一輪可正常再次命中
    const hitNextRound = step(resetState, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [
        createFakeHitOnPlayer(resetState.player, {
          damage: 1,
          attackInstanceId: 500,
          side: 'right',
        }),
      ],
    });
    expect(hitNextRound.state.player.hp).toBe(goldenConfig.player.hp - 1);
  });

  it('任何狀態下按 reset 輸入皆立即重置，且按住不放不會於次幀重複重置', () => {
    const { world, spawnX, spawnY } = createDamageTestWorld();
    const roundSeed = 9090;
    const initialRng = createRngState(roundSeed);
    let state = createInitialSimState(goldenConfig, roundSeed, { x: spawnX, y: spawnY }, world);

    // 情境 1：在 HurtStun 狀態按 reset 立即重置
    state = step(state, INPUT_BITS.RIGHT, goldenConfig, { world }).state;
    state = { ...state, rng: nextRng(state.rng).rng };
    state = step(state, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [
        createFakeHitOnPlayer(state.player, {
          damage: 2,
          attackInstanceId: 600,
          side: 'right',
        }),
      ],
    }).state;
    expect(state.player.state).toBe('HurtStun');
    expect(state.player.hp).toBe(3);

    const resetFromHurt = step(state, INPUT_BITS.RESET, goldenConfig, { world });
    expect(resetFromHurt.state.player.state).toBe('Idle');
    expect(resetFromHurt.state.player.hp).toBe(goldenConfig.player.hp);
    expect(resetFromHurt.state.player.x).toBe(spawnX);
    expect(resetFromHurt.state.player.y).toBe(spawnY);
    expect(resetFromHurt.state.player.invulnFrames).toBe(0);
    expect(resetFromHurt.state.player.hitAttackInstanceIds).toEqual([]);
    expect(resetFromHurt.state.inCombat).toBe(true);
    expect(resetFromHurt.state.rng).toEqual(initialRng);
    expect(extractStateTransitions(resetFromHurt.events)).toEqual([
      {
        frame: state.frame,
        from: 'HurtStun',
        to: 'Idle',
        reason: 'reset_input',
      },
    ]);

    // 下一幀持續按住 RESET 同時按 RIGHT：因無按下邊緣不應再次重置，玩家正常開始向右跑
    const holdResetNextFrame = step(
      resetFromHurt.state,
      INPUT_BITS.RESET | INPUT_BITS.RIGHT,
      goldenConfig,
      { world },
    );
    expect(holdResetNextFrame.state.player.state).toBe('Run');
    expect(holdResetNextFrame.state.player.vx).toBe(goldenConfig.player.move.groundAccel);

    // 情境 2：在 Dead 狀態（未滿 60F）放開後再按 reset，立即重置不需等滿 60F
    const deadState = step(holdResetNextFrame.state, INPUT_MASK_NONE, goldenConfig, {
      world,
      damageSources: [
        createFakeHitOnPlayer(holdResetNextFrame.state.player, {
          damage: 5,
          attackInstanceId: 601,
          side: 'left',
        }),
      ],
    }).state;
    expect(deadState.player.state).toBe('Dead');

    const resetFromDead = step(deadState, INPUT_BITS.RESET, goldenConfig, { world });
    expect(resetFromDead.state.player.state).toBe('Idle');
    expect(resetFromDead.state.player.hp).toBe(goldenConfig.player.hp);
    expect(resetFromDead.state.player.x).toBe(spawnX);
    expect(resetFromDead.state.inCombat).toBe(true);
    expect(resetFromDead.state.rng).toEqual(initialRng);
    expect(extractStateTransitions(resetFromDead.events)).toEqual([
      {
        frame: deadState.frame,
        from: 'Dead',
        to: 'Idle',
        reason: 'reset_input',
      },
    ]);
  });
});

describe('參數驅動、純函式不變性與確定性驗證', () => {
  it('所有受擊、無敵、擊退與死亡重置幀數完全由 TunablesConfig 驅動，無寫死常數', () => {
    const { world, spawnX, spawnY } = createDamageTestWorld();
    const customConfig: TunablesConfig = {
      ...goldenConfig,
      player: {
        ...goldenConfig.player,
        hp: 3,
      },
      damage: {
        ...goldenConfig.damage,
        hurtStunFrames: 4,
        hitInvulnFrames: 7,
        knockbackHorizontalSpeed: 768,
        knockbackVerticalSpeed: -512,
      },
      whitebox: {
        ...goldenConfig.whitebox,
        deathResetFrames: 5,
      },
    };

    let state = createInitialSimState(customConfig, 701, { x: spawnX, y: spawnY }, world);
    expect(state.player.hp).toBe(3);

    // 非致命傷驗證自訂擊退與 7F 無敵／4F 硬直
    state = step(state, INPUT_MASK_NONE, customConfig, {
      world,
      damageSources: [
        createFakeHitOnPlayer(state.player, {
          damage: 1,
          attackInstanceId: 700,
          side: 'right',
        }),
      ],
    }).state;
    expect(state.player.hp).toBe(2);
    expect(state.player.vx).toBe(-768);
    expect(state.player.vy).toBe(-512);
    expect(state.player.invulnFrames).toBe(7);

    // 先跑完受擊頓幀，再驗證硬直滿 4F 後第 5 幀即恢復可操作，無敵共 7F
    for (let h = 1; h <= customConfig.feedback.hitstopHurtFrames; h++) {
      state = step(state, INPUT_MASK_NONE, customConfig, { world }).state;
      expect(state.player.state).toBe('HurtStun');
    }
    for (let f = 1; f <= 4; f++) {
      state = step(state, INPUT_MASK_NONE, customConfig, { world }).state;
      expect(state.player.state).toBe('HurtStun');
    }
    state = step(state, INPUT_MASK_NONE, customConfig, { world }).state;
    expect(state.player.state).not.toBe('HurtStun');
    expect(state.player.invulnFrames).toBe(2);

    // 跑完剩餘 2F 無敵，給予 2 點致命傷驗證頓幀後 5F 自動重置
    state = step(state, INPUT_MASK_NONE, customConfig, { world }).state;
    state = step(state, INPUT_MASK_NONE, customConfig, { world }).state;
    expect(state.player.invulnFrames).toBe(0);

    state = step(state, INPUT_MASK_NONE, customConfig, {
      world,
      damageSources: [
        createFakeHitOnPlayer(state.player, {
          damage: 2,
          attackInstanceId: 701,
          side: 'left',
        }),
      ],
    }).state;
    expect(state.player.state).toBe('Dead');

    for (let h = 1; h <= customConfig.feedback.hitstopHurtFrames; h++) {
      state = step(state, INPUT_MASK_NONE, customConfig, { world }).state;
      expect(state.player.state).toBe('Dead');
    }
    for (let f = 1; f < 5; f++) {
      state = step(state, INPUT_MASK_NONE, customConfig, { world }).state;
      expect(state.player.state).toBe('Dead');
    }
    state = step(state, INPUT_MASK_NONE, customConfig, { world }).state;
    expect(state.player.state).toBe('Idle');
    expect(state.player.hp).toBe(3);
  });

  it('深度凍結 state、config、world 與 damageSources 時絕不被修改，且同序列重播兩次逐幀雜湊與日誌完全一致', () => {
    const { world, spawnX, spawnY } = createDamageTestWorld();
    const frozenConfig = deepFreeze(structuredClone(goldenConfig));
    const frozenWorld = deepFreeze(structuredClone(world));

    const runScenario = (): {
      hashes: string[];
      transitions: StateTransitionLogEntry[];
      finalState: SimState;
    } => {
      let state = createInitialSimState(frozenConfig, 808, { x: spawnX, y: spawnY }, frozenWorld);
      const hashes: string[] = [];
      const transitions: StateTransitionLogEntry[] = [];

      for (let f = 0; f < 90; f++) {
        const frozenState = deepFreeze(structuredClone(state));
        const sources: DamageSource[] = [];
        if (f === 5) {
          sources.push(
            createFakeHitOnPlayer(frozenState.player, {
              damage: 2,
              attackInstanceId: 800,
              side: 'right',
            }),
          );
        } else if (f === 10) {
          // 無敵期間注入不同 ID（應被忽略）
          sources.push(
            createFakeHitOnPlayer(frozenState.player, {
              damage: 2,
              attackInstanceId: 801,
              side: 'left',
            }),
          );
        } else if (f === 75) {
          // 無敵結束後致命傷
          sources.push(
            createFakeHitOnPlayer(frozenState.player, {
              damage: 3,
              attackInstanceId: 802,
              side: 'left',
            }),
          );
        }
        const frozenSources = deepFreeze(sources);
        const mask = f === 85 ? INPUT_BITS.RESET : f < 5 ? INPUT_BITS.RIGHT : INPUT_MASK_NONE;

        const res = step(frozenState, mask, frozenConfig, {
          world: frozenWorld,
          damageSources: frozenSources,
        });
        state = res.state;
        hashes.push(hashSimState(state));
        transitions.push(...extractStateTransitions(res.events));
      }

      return { hashes, transitions, finalState: state };
    };

    const runA = runScenario();
    const runB = runScenario();

    expect(runA.hashes).toEqual(runB.hashes);
    expect(formatStateTransitionLines(runA.transitions)).toEqual(
      formatStateTransitionLines(runB.transitions),
    );
    expect(runA.finalState).toEqual(runB.finalState);
  });
});
