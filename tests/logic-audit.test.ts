// tests/logic-audit.test.ts｜T-11D 回歸：頓幀中放開跳鍵、下劈回彈與跳高截斷、衝刺優先於預約連段、
// 頓幀與 4F 換位／緩衝換位、平 A 邊走邊跳鎖朝向（2/4/7）、衝刺結束速度與大座標整數確定性。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseTunablesJson } from '../src/sim/config';
import { createDamageSource } from '../src/sim/damage';
import { pxToFixed } from '../src/sim/fixed';
import { hashSimState } from '../src/sim/hash';
import type { AttackTarget } from '../src/sim/hitbox';
import { INPUT_BITS, INPUT_MASK_NONE, type InputMask } from '../src/sim/input';
import { createMarkerPoint } from '../src/sim/marker';
import { createInitialSimState, type SimState } from '../src/sim/state';
import { step, type StepOptions } from '../src/sim/step';
import {
  createAabb,
  createRoomBounds,
  createSolidRect,
  createWorld,
  type WorldData,
} from '../src/sim/world';

const root = fileURLToPath(new URL('..', import.meta.url));
const config = parseTunablesJson(
  readFileSync(resolve(root, 'tests/fixtures/golden-tunables.json'), 'utf8'),
);
const move = config.player.move;
const { JUMP, ATTACK, DASH, SWAP_1, LEFT, RIGHT, DOWN } = INPUT_BITS;
const FLOOR_Y = pxToFixed(1000);
const GROUND_Y = FLOOR_Y - config.player.hitbox.height;

const world: WorldData = createWorld(createRoomBounds(0, 0, pxToFixed(2000), pxToFixed(1050)), [
  createSolidRect('floor', 'floor', createAabb(0, FLOOR_Y, pxToFixed(2000), pxToFixed(50))),
]);

function ground(): SimState {
  return createInitialSimState(config, 7, { x: pxToFixed(800), y: GROUND_Y }, world);
}

/** 高空中的玩家（避免測試途中落地）。 */
function airborne(vy: number): SimState {
  const base = createInitialSimState(
    config,
    7,
    { x: pxToFixed(800), y: pxToFixed(500) },
    world,
  );
  return { ...base, player: { ...base.player, vy } };
}

function run(
  state: SimState,
  masks: readonly InputMask[],
  options: Omit<StepOptions, 'world'> = {},
): SimState[] {
  const out: SimState[] = [];
  let s = state;
  for (const mask of masks) {
    s = step(s, mask, config, { world, ...options }).state;
    out.push(s);
  }
  return out;
}

/** 涵蓋整個房間的假目標，任何方向的平 A 都會命中。 */
const ROOM_TARGET: AttackTarget = {
  id: 1,
  box: createAabb(0, 0, pxToFixed(2000), pxToFixed(1050)),
};

describe('T-11D 頓幀中放開跳鍵（可變跳高截斷不漏、不誤切）', () => {
  function frozenRising(): SimState {
    const base = airborne(move.jumpVelocity);
    return { ...base, hitstopFrames: 3, prevInputMask: JUMP };
  }

  it('頓幀任一幀放開跳鍵：頓幀中速度不動，第 1 個活動幀截斷一次', () => {
    for (let releaseAt = 0; releaseAt < 3; releaseAt++) {
      const masks = [0, 1, 2].map((i) => (i >= releaseAt ? INPUT_MASK_NONE : JUMP));
      const states = run(frozenRising(), [...masks, INPUT_MASK_NONE, INPUT_MASK_NONE]);
      for (let i = 0; i < 3; i++) {
        expect(states[i].player.vy).toBe(move.jumpVelocity);
        expect(states[i].player.jumpCutApplied).toBe(false);
      }
      expect(states[3].player.vy).toBe(move.jumpCutVelocity);
      expect(states[3].player.jumpCutApplied).toBe(true);
      expect(states[4].player.vy).toBe(move.jumpCutVelocity + move.gravity);
    }
  });

  it('全程按住不截斷；結束後才放開則於放開當幀截斷', () => {
    const states = run(frozenRising(), [JUMP, JUMP, JUMP, JUMP, INPUT_MASK_NONE]);
    expect(states[3].player.vy).toBe(move.jumpVelocity + move.gravity);
    expect(states[4].player.vy).toBe(move.jumpCutVelocity);
  });

  it('頓幀中放開後又重按：原跳躍照樣截斷，重按進緩衝不被吃掉', () => {
    const states = run(frozenRising(), [INPUT_MASK_NONE, JUMP, JUMP, JUMP]);
    expect(states[2].inputBuffer.action).toBe('jump');
    expect(states[2].inputBuffer.ttl).toBe(config.input.bufferFrames);
    expect(states[3].player.vy).toBe(move.jumpCutVelocity);
  });

  it('頓幀放開紀錄只在第 1 個活動幀生效，不會殘留砍掉下一次跳躍', () => {
    const base: SimState = { ...ground(), hitstopFrames: 2, prevInputMask: JUMP };
    const states = run(base, [INPUT_MASK_NONE, INPUT_MASK_NONE, INPUT_MASK_NONE, JUMP, JUMP, JUMP]);
    expect(states[3].player.vy).toBe(move.jumpVelocity);
    expect(states[5].player.vy).toBe(move.jumpVelocity + move.gravity + move.gravity);
  });

  it('重置會清除頓幀中的跳鍵放開紀錄', () => {
    const released = run(frozenRising(), [INPUT_MASK_NONE])[0];
    const reset = run(released, [INPUT_BITS.RESET])[0];
    const fresh = ground();
    expect(Object.keys(reset).sort()).toEqual(Object.keys(fresh).sort());
    expect(reset.hitstopFrames).toBe(0);
    expect(reset.hitstopJumpReleased).toBe(false);
  });
});

describe('T-11D 下劈回彈不受可變跳高截斷影響', () => {
  it('按住跳起跳 → 下劈命中回彈 → 任何時點放開跳鍵，軌跡皆與全程按住相同', () => {
    const { startupFrames } = config.melee;
    const hitFrame = 1 + startupFrames;
    const freeze = config.feedback.hitstopMeleeFrames;
    const total = 24;
    const simulate = (releaseAt: number): SimState[] => {
      const masks = Array.from({ length: total }, (_, f) => {
        let mask = f < releaseAt ? JUMP : INPUT_MASK_NONE;
        if (f === 1) mask |= ATTACK | DOWN;
        return mask;
      });
      return run(ground(), masks, { attackTargets: [ROOM_TARGET] });
    };

    const held = simulate(total);
    expect(held[hitFrame].player.melee.downBounceApplied).toBe(true);
    expect(held[hitFrame].player.vy).toBe(config.melee.downHitBounceVelocity);
    expect(held[hitFrame + freeze + 1].player.vy).toBe(
      config.melee.downHitBounceVelocity + move.gravity,
    );

    for (let releaseAt = hitFrame + 1; releaseAt < total; releaseAt++) {
      const released = simulate(releaseAt);
      expect(released.map((s) => s.player.vy)).toEqual(held.map((s) => s.player.vy));
      expect(released.map((s) => s.player.y)).toEqual(held.map((s) => s.player.y));
    }
  });

  it('回彈落地後的下一次跳躍仍可正常截斷', () => {
    const bounced = airborne(0);
    const hit = run(bounced, [DOWN | ATTACK, ...Array(config.melee.startupFrames).fill(0)], {
      attackTargets: [ROOM_TARGET],
    });
    let s = hit[hit.length - 1];
    expect(s.player.melee.downBounceApplied).toBe(true);
    for (let i = 0; i < 200 && !s.player.onGround; i++) s = run(s, [0])[0];
    expect(s.player.onGround).toBe(true);
    const jump = run(s, [0, 0, JUMP, JUMP, 0]);
    expect(jump[4].player.vy).toBe(move.jumpCutVelocity);
  });
});

describe('T-11D 同幀優先序 換位 > 衝刺 > 跳 > 平 A（後搖結束接段當幀）', () => {
  it('已預約下一段時，於接段當幀按下衝刺仍發動衝刺，不會被鎖進下一段吃掉', () => {
    const { startupFrames, activeFrames, recoveryFrames } = config.melee;
    const total = startupFrames + activeFrames + recoveryFrames;
    for (let dashAt = total - 1; dashAt <= total; dashAt++) {
      const masks = Array<InputMask>(total + 1).fill(INPUT_MASK_NONE);
      masks[0] = ATTACK;
      masks[startupFrames + activeFrames] = ATTACK;
      masks[dashAt] = DASH;
      const states = run(ground(), masks);
      expect(states[dashAt - 1].player.melee.comboQueued).toBe(true);
      expect(states[dashAt].player.state).toBe('IDash');
    }
  });
});

describe('T-11D 頓幀邊緣與緩衝銜接', () => {
  it('結束後第 1 幀才按下也算新邊緣；頓幀中按住不放只觸發一次', () => {
    const frozen: SimState = { ...ground(), hitstopFrames: 3 };
    const late = run(frozen, [0, 0, 0, ATTACK]);
    expect(late[3].player.state).toBe('MeleeAttack');

    const total =
      config.melee.startupFrames + config.melee.activeFrames + config.melee.recoveryFrames;
    const heldStates = run(frozen, Array<InputMask>(3 + total * 2 + 4).fill(ATTACK));
    expect(heldStates[3].player.state).toBe('MeleeAttack');
    expect(heldStates[heldStates.length - 1].nextAttackInstanceId).toBe(2);
    expect(heldStates[heldStates.length - 1].player.state).toBe('Idle');
  });

  it('平 A 命中頓幀中按換位：起手／判定中不取消，恰於後搖第 1 幀發動', () => {
    const { startupFrames, activeFrames } = config.melee;
    const freeze = config.feedback.hitstopMeleeFrames;
    const start: SimState = {
      ...ground(),
      markers: [createMarkerPoint(1, pxToFixed(1000), FLOOR_Y, 2, 0)],
      nextMarkerId: 2,
    };
    const recoveryFrame = startupFrames + activeFrames + freeze;
    for (let pressAt = startupFrames + 1; pressAt <= startupFrames + freeze; pressAt++) {
      const masks = Array<InputMask>(recoveryFrame + 1).fill(INPUT_MASK_NONE);
      masks[0] = ATTACK;
      masks[pressAt] = SWAP_1;
      const states = run(start, masks, { attackTargets: [ROOM_TARGET] });
      expect(states[recoveryFrame - 1].player.state).toBe('MeleeAttack');
      expect(states[recoveryFrame].player.state).toBe('Swap');
    }
  });
});

describe('T-11D 4F 換位途中受擊頓幀', () => {
  it('F1..F4 任一幀受擊：凍結 6F 後續跑，受擊框 F1–2 原位／F3–4 目標點，第 5 幀進硬直不卡死', () => {
    const freeze = config.feedback.hitstopHurtFrames;
    const targetX = pxToFixed(1200);
    const start: SimState = {
      ...ground(),
      markers: [createMarkerPoint(1, targetX, FLOOR_Y, 2, 0)],
      nextMarkerId: 2,
    };
    const originX = start.player.x;
    const landedX = targetX - config.player.hitbox.width / 2;
    const everywhere = createDamageSource(
      createAabb(0, 0, pxToFixed(2000), pxToFixed(1050)),
      1,
      900,
      0,
    );

    for (let hitF = 1; hitF <= config.swap.teleportFrames; hitF++) {
      let s = start;
      for (let f = 1; f <= config.swap.teleportFrames; f++) {
        s = step(s, f === 1 ? SWAP_1 : 0, config, {
          world,
          damageSources: f === hitF ? [everywhere] : [],
        }).state;
        const expectedX = f <= config.swap.teleportHitboxSplitFrames ? originX : landedX;
        expect(s.player.state).toBe('Swap');
        expect(s.player.x).toBe(expectedX);
        if (f === hitF) {
          expect(s.player.hp).toBe(config.player.hp - 1);
          expect(s.hitstopFrames).toBe(freeze);
          const frozenPlayer = s.player;
          for (let h = 0; h < freeze; h++) {
            s = step(s, 0, config, { world, damageSources: [everywhere] }).state;
            expect(s.player).toEqual(frozenPlayer);
          }
          expect(s.hitstopFrames).toBe(0);
        }
      }
      s = step(s, 0, config, { world }).state;
      expect(s.player.state).toBe('HurtStun');
      expect(s.player.invulnFrames).toBe(config.damage.hitInvulnFrames - 1);
      expect(s.markers[0].usesLeft).toBe(1);
    }
  });
});

describe('T-11D 平 A 2/4/7 邊走邊跳與鎖朝向', () => {
  it('反向後退時前 6F 鎖朝向、判定框以鎖定朝向跟隨位移，後搖第 1 幀轉向', () => {
    const { startupFrames, activeFrames } = config.melee;
    const locked = startupFrames + activeFrames;
    const states = run(
      ground(),
      Array.from({ length: locked + 1 }, (_, f) => (f === 0 ? ATTACK : LEFT)),
    );
    for (let f = 0; f < locked; f++) {
      const p = states[f].player;
      expect(p.facing).toBe(1);
      expect(p.activeHitboxes).toHaveLength(f >= startupFrames ? 1 : 0);
      if (f >= startupFrames) {
        expect(p.activeHitboxes[0].box.x).toBe(p.x + p.width);
      }
    }
    expect(states[1].player.vx).toBe(-move.groundAccel);
    expect(states[2].player.vx).toBe(-move.maxRunSpeed);
    expect(states[locked].player.melee.phase).toBe('recovery');
    expect(states[locked].player.facing).toBe(-1);
    expect(states[locked].player.activeHitboxes).toHaveLength(0);
  });
});

describe('T-11D 數值一致性與大座標整數確定性', () => {
  it('衝刺結束速度等於最大跑速（GDD 10.3），按住同方向衝刺後不掉速', () => {
    expect(config.dash.endSpeedCap).toBe(move.maxRunSpeed);
    const d = config.dash.iDash;
    const total = d.startupFrames + d.activeFrames + d.recoveryFrames;
    const states = run(ground(), Array<InputMask>(total + 3).fill(RIGHT | DASH));
    expect(states.slice(total).map((s) => s.player.vx)).toEqual([
      move.maxRunSpeed,
      move.maxRunSpeed,
      move.maxRunSpeed,
    ]);
  });

  it('座標超過 2^32 時模擬位移與判定框仍精確，雜湊不因 32-bit 截斷而碰撞', () => {
    const offset = 2 ** 40;
    const farWorld = createWorld(
      createRoomBounds(offset, 0, pxToFixed(2000), pxToFixed(1050)),
      [createSolidRect('floor', 'floor', createAabb(offset, FLOOR_Y, pxToFixed(2000), pxToFixed(50)))],
    );
    let near = ground();
    let far = createInitialSimState(
      config,
      7,
      { x: offset + pxToFixed(800), y: GROUND_Y },
      farWorld,
    );
    for (let f = 0; f < 40; f++) {
      const mask = f === 5 ? RIGHT | JUMP : f === 8 ? RIGHT | ATTACK : RIGHT;
      near = step(near, mask, config, { world }).state;
      far = step(far, mask, config, { world: farWorld }).state;
      expect(far.player.x - offset).toBe(near.player.x);
      expect(far.player.y).toBe(near.player.y);
      expect(far.player.activeHitboxes.map((h) => h.box.x - offset)).toEqual(
        near.player.activeHitboxes.map((h) => h.box.x),
      );
    }
    const shifted = { ...near, player: { ...near.player, x: near.player.x + 2 ** 32 } };
    expect(hashSimState(shifted)).not.toBe(hashSimState(near));
  });
});
