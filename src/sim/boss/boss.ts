// src/sim/boss/boss.ts｜資料驅動木樁 Boss 狀態、狀態機、水平突進碰撞、五招判定與受擊死亡結算（GDD 第 5、10.7 節）。
// 全程純整數定點運算（1px = 256 單位），零浮點數，零非確定性 API，所有遊戲數值皆從 TunablesConfig 讀取。

import { moveAndCollideAabb } from '../collision';
import type { TunablesConfig } from '../config';
import {
  createDamageSource,
  doesCircleOverlapAabbInt,
  getPlayerHurtbox,
  type DamageSource,
} from '../damage';
import { assertSafeInteger, divFloor, maxInt, mulInt } from '../fixed';
import {
  containsIntId,
  createAttackTarget,
  type AttackHitResult,
  type AttackTarget,
} from '../hitbox';
import {
  cloneMarkers,
  getPlayerMarkerFootPosition,
  removeMarkersInRadius,
  type MarkerPoint,
} from '../marker';
import type { RngState } from '../rng';
import type { Facing, PlayerState } from '../state';
import { findNewestMarker } from '../swap';
import {
  aabbBottom,
  aabbCenterX,
  createAabb,
  type Aabb,
  type SolidRect,
  type WorldData,
} from '../world';
import {
  BOSS_MOVE_IDS,
  getBossMoveSpec,
  type BossMoveId,
} from './moves';
import { selectNextBossMove } from './scheduler';

/** 內建木樁 Boss 之固定攻擊目標識別碼（負數保留值，絕不與測試用正整數假目標 ID 衝突）。 */
export const BOSS_TARGET_ID = -1;

/** 木樁 Boss 狀態階段列舉。 */
export type BossPhase =
  | 'opening'
  | 'telegraph'
  | 'active'
  | 'segment_gap'
  | 'recovery'
  | 'dead';

/** Boss 階段固定整數雜湊代碼（供 hashSimState 序列化使用）。 */
export const BOSS_PHASE_IDS: Readonly<Record<BossPhase, number>> = {
  opening: 0,
  telegraph: 1,
  active: 2,
  segment_gap: 3,
  recovery: 4,
  dead: 5,
};

/** 木樁 Boss 完整模擬狀態（所有座標、尺寸、血量與計數器皆為安全整數）。 */
export interface BossState {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly facing: Facing;
  readonly hp: number;
  readonly maxHp: number;
  readonly phase: BossPhase;
  /** 目前階段已進行幀數（0 起算，階段轉換時重設為 0，階段 6 幀末遞增）。 */
  readonly phaseFrame: number;
  /** 目前執行的招式 ID（opening／dead 為 null）。 */
  readonly currentMove: BossMoveId | null;
  /** 上一次由排程器抽取的主招式 ID（ultimate_recovery 不覆寫此值）。 */
  readonly lastScheduledMove: BossMoveId | null;
  /** 多段招式目前段數（1-based；非多段或非進行中為 0）。 */
  readonly segmentIndex: number;
  /** 當前判定段之唯一 AttackInstanceID（非判定中為 0）。 */
  readonly attackInstanceId: number;
  /** 定位招式（落點陷阱）鎖定之目標中心 x（定點整數；未鎖定時為 0）。 */
  readonly targetX: number;
  /** 定位招式（落點陷阱）鎖定之目標中心 y（定點整數；未鎖定時為 0）。 */
  readonly targetY: number;
  /** 抹點震波當前判定是否已於判定第 1 幀執行過清除半徑內紀錄點。 */
  readonly markerWipeApplied: boolean;
  /** 本輪已對 Boss 結算過傷害的玩家平 A AttackInstanceID 清單（防單次揮刀多段命中）。 */
  readonly hitByAttackInstanceIds: readonly number[];
}

/** Boss 階段 3 狀態機步進結果。 */
export interface BossStateMachineResult {
  readonly boss: BossState;
  readonly rng: RngState;
  readonly nextAttackInstanceId: number;
}

/** Boss 抹點震波清除結果。 */
export interface BossMarkerWipeResult {
  readonly boss: BossState;
  readonly markers: readonly MarkerPoint[];
  readonly removedMarkers: readonly MarkerPoint[];
}

/** 深度複製 BossState（確保陣列欄位完全獨立）。 */
export function cloneBossState(boss: BossState): BossState {
  return {
    ...boss,
    hitByAttackInstanceIds: [...boss.hitByAttackInstanceIds],
  };
}

/** 取得地板頂面 y 座標（優先讀取 world 中 kind === 'floor' 的 solid，否則退回 config.room.floor.y）。 */
export function resolveBossFloorTopY(config: TunablesConfig, world?: WorldData): number {
  if (world !== undefined) {
    for (let i = 0; i < world.solids.length; i++) {
      if (world.solids[i].kind === 'floor') {
        return assertSafeInteger(world.solids[i].box.y, 'world.floor.y');
      }
    }
  }
  return assertSafeInteger(config.room.floor.y, 'config.room.floor.y');
}

/** 建立初始木樁 Boss 狀態（站立於房間右側地板上、滿血 40、開場待機 60F）。 */
export function createInitialBossState(
  config: TunablesConfig,
  world?: WorldData,
): BossState {
  const width = assertSafeInteger(config.boss.hitbox.width, 'config.boss.hitbox.width');
  const height = assertSafeInteger(config.boss.hitbox.height, 'config.boss.hitbox.height');
  const hp = assertSafeInteger(config.boss.hp, 'config.boss.hp');
  const boundsOriginX = world !== undefined ? assertSafeInteger(world.bounds.x, 'world.bounds.x') : 0;
  const spawnX = assertSafeInteger(
    boundsOriginX + assertSafeInteger(config.boss.spawnX, 'config.boss.spawnX'),
    'boss.spawnX',
  );
  const floorTopY = resolveBossFloorTopY(config, world);
  const spawnY = assertSafeInteger(floorTopY - height, 'boss.spawnY');

  return {
    x: spawnX,
    y: spawnY,
    width,
    height,
    facing: -1,
    hp,
    maxHp: hp,
    phase: 'opening',
    phaseFrame: 0,
    currentMove: null,
    lastScheduledMove: null,
    segmentIndex: 0,
    attackInstanceId: 0,
    targetX: 0,
    targetY: 0,
    markerWipeApplied: false,
    hitByAttackInstanceIds: [],
  };
}

/** 驗證 BossState 所有欄位整數與語意合法性（每幀整數斷言之一部分）。 */
export function assertBossStateIntegers(boss: BossState): void {
  assertSafeInteger(boss.x, 'boss.x');
  assertSafeInteger(boss.y, 'boss.y');
  const width = assertSafeInteger(boss.width, 'boss.width');
  const height = assertSafeInteger(boss.height, 'boss.height');
  const hp = assertSafeInteger(boss.hp, 'boss.hp');
  const maxHp = assertSafeInteger(boss.maxHp, 'boss.maxHp');
  const phaseFrame = assertSafeInteger(boss.phaseFrame, 'boss.phaseFrame');
  const segmentIndex = assertSafeInteger(boss.segmentIndex, 'boss.segmentIndex');
  const attackInstanceId = assertSafeInteger(boss.attackInstanceId, 'boss.attackInstanceId');
  assertSafeInteger(boss.targetX, 'boss.targetX');
  assertSafeInteger(boss.targetY, 'boss.targetY');

  if (width <= 0 || height <= 0) {
    throw new Error(`boss 碰撞盒寬高必須為正整數：width=${width}, height=${height}`);
  }
  if (boss.facing !== 1 && boss.facing !== -1) {
    throw new Error(`boss.facing 必須為 1 或 -1，實際值：${String(boss.facing)}`);
  }
  if (maxHp <= 0) {
    throw new Error(`boss.maxHp 必須為正整數，實際值：${maxHp}`);
  }
  if (hp < 0 || hp > maxHp) {
    throw new Error(`boss.hp 必須介於 0..${maxHp}，實際值：${hp}`);
  }
  if (BOSS_PHASE_IDS[boss.phase] === undefined) {
    throw new Error(`boss.phase 無效：${String(boss.phase)}`);
  }
  if (phaseFrame < 0) {
    throw new Error(`boss.phaseFrame 不可為負數，實際值：${phaseFrame}`);
  }
  if (boss.currentMove !== null && BOSS_MOVE_IDS[boss.currentMove] === undefined) {
    throw new Error(`boss.currentMove 無效：${String(boss.currentMove)}`);
  }
  if (boss.lastScheduledMove !== null && BOSS_MOVE_IDS[boss.lastScheduledMove] === undefined) {
    throw new Error(`boss.lastScheduledMove 無效：${String(boss.lastScheduledMove)}`);
  }
  if (segmentIndex < 0) {
    throw new Error(`boss.segmentIndex 不可為負數，實際值：${segmentIndex}`);
  }
  if (attackInstanceId < 0) {
    throw new Error(`boss.attackInstanceId 不可為負數，實際值：${attackInstanceId}`);
  }
  if (typeof boss.markerWipeApplied !== 'boolean') {
    throw new Error(
      `boss.markerWipeApplied 必須為布林值，實際型別：${typeof boss.markerWipeApplied}`,
    );
  }
  for (let i = 0; i < boss.hitByAttackInstanceIds.length; i++) {
    assertSafeInteger(boss.hitByAttackInstanceIds[i], `boss.hitByAttackInstanceIds[${i}]`);
  }
}

/** 取得 Boss 碰撞盒 AABB。 */
export function getBossBox(boss: BossState): Aabb {
  return {
    x: boss.x,
    y: boss.y,
    width: boss.width,
    height: boss.height,
  };
}

/** 取得 Boss 底部中心座標（GDD 第 10.7 節：判定框偏移與抹點震波圓心原點）。 */
export function getBossFootCenter(boss: BossState): { readonly x: number; readonly y: number } {
  const box = getBossBox(boss);
  return {
    x: aabbCenterX(box),
    y: aabbBottom(box),
  };
}

/** 計算 Boss 面向玩家之水平朝向（中心 x 相同時維持目前朝向）。 */
export function computeBossFacingTowardPlayer(
  boss: BossState,
  player: PlayerState,
): Facing {
  const bossCenterX = aabbCenterX(getBossBox(boss));
  const playerCenterX = aabbCenterX(getPlayerHurtbox(player));
  if (playerCenterX < bossCenterX) {
    return -1;
  }
  if (playerCenterX > bossCenterX) {
    return 1;
  }
  return boss.facing;
}

/** 將活著的 Boss 包裝成一般化 AttackTarget（供玩家平 A 判定結算使用；死亡時回傳 null）。 */
export function createBossAttackTarget(boss: BossState): AttackTarget | null {
  if (boss.phase === 'dead' || boss.hp <= 0) {
    return null;
  }
  return createAttackTarget(BOSS_TARGET_ID, getBossBox(boss), boss.hitByAttackInstanceIds);
}

/**
 * 依指定招式啟動 Boss 起始階段（前搖 → 判定 → 後搖；自動跳過 0 幀階段，例如 ultimate_recovery 直接進 recovery）。
 */
function beginBossMove(
  boss: BossState,
  moveId: BossMoveId,
  nextLastScheduledMove: BossMoveId | null,
  player: PlayerState,
  markers: readonly MarkerPoint[],
  nextAttackInstanceId: number,
  config: TunablesConfig,
): { readonly boss: BossState; readonly nextAttackInstanceId: number } {
  const spec = getBossMoveSpec(moveId, config);
  const facing = computeBossFacingTowardPlayer(boss, player);

  // 落點陷阱：前搖開始第 1 幀鎖定最新放置的紀錄點，場上無紀錄點則鎖定該幀玩家腳下中心，鎖定後不追蹤
  let targetX = 0;
  let targetY = 0;
  if (spec.markerEffect === 'target_latest_marker') {
    const newest = findNewestMarker(markers);
    if (newest !== null) {
      targetX = newest.x;
      targetY = newest.y;
    } else {
      const foot = getPlayerMarkerFootPosition(player);
      targetX = foot.x;
      targetY = foot.y;
    }
  }

  if (spec.telegraphFrames > 0) {
    return {
      boss: {
        ...cloneBossState(boss),
        facing,
        phase: 'telegraph',
        phaseFrame: 0,
        currentMove: moveId,
        lastScheduledMove: nextLastScheduledMove,
        segmentIndex: 0,
        attackInstanceId: 0,
        targetX,
        targetY,
        markerWipeApplied: false,
      },
      nextAttackInstanceId,
    };
  }

  if (spec.activeFrames > 0 && spec.segmentCount > 0) {
    const safeId = assertSafeInteger(nextAttackInstanceId, 'nextAttackInstanceId');
    return {
      boss: {
        ...cloneBossState(boss),
        facing,
        phase: 'active',
        phaseFrame: 0,
        currentMove: moveId,
        lastScheduledMove: nextLastScheduledMove,
        segmentIndex: 1,
        attackInstanceId: safeId,
        targetX,
        targetY,
        markerWipeApplied: false,
      },
      nextAttackInstanceId: assertSafeInteger(safeId + 1, 'nextAttackInstanceId'),
    };
  }

  return {
    boss: {
      ...cloneBossState(boss),
      facing,
      phase: 'recovery',
      phaseFrame: 0,
      currentMove: moveId,
      lastScheduledMove: nextLastScheduledMove,
      segmentIndex: 0,
      attackInstanceId: 0,
      targetX,
      targetY,
      markerWipeApplied: false,
    },
    nextAttackInstanceId,
  };
}

/**
 * 階段 3「狀態機」推進木樁 Boss（純函式，對應 GDD 第 10.7 節）：
 * - dead：停止出招與狀態推進。
 * - opening：等待 config.boss.openingWaitFrames（初值 60F）後抽取第一招。
 * - telegraph：前搖滿 telegraphFrames 後轉入 active（段 1）並分配新 AttackInstanceID。
 * - active：每段判定滿 activeFrames 後，若尚有下一段進 segment_gap（或 0F 直進下一段），否則進 recovery。
 * - segment_gap：段間滿 gapFramesBetweenHits 後進入下一段 active，重新鎖定面向玩家並分配新獨立 AttackInstanceID。
 * - recovery：後搖滿 recoveryFrames 後立即排程下一招（無額外招間冷卻；floor_sweep 後固定接 ultimate_recovery）。
 */
export function stepBossStateMachine(
  boss: BossState,
  player: PlayerState,
  markers: readonly MarkerPoint[],
  rng: RngState,
  nextAttackInstanceId: number,
  config: TunablesConfig,
): BossStateMachineResult {
  if (boss.phase === 'dead' || boss.hp <= 0) {
    return {
      boss: {
        ...cloneBossState(boss),
        hp: 0,
        phase: 'dead',
        currentMove: null,
        segmentIndex: 0,
        attackInstanceId: 0,
        markerWipeApplied: false,
      },
      rng: { ...rng },
      nextAttackInstanceId,
    };
  }

  const openingWait = assertSafeInteger(
    config.boss.openingWaitFrames,
    'config.boss.openingWaitFrames',
  );

  // 1. 開場等待階段
  if (boss.phase === 'opening') {
    if (boss.phaseFrame >= openingWait) {
      const picked = selectNextBossMove(null, boss.lastScheduledMove, rng, config);
      const started = beginBossMove(
        boss,
        picked.move,
        picked.nextLastScheduledMove,
        player,
        markers,
        nextAttackInstanceId,
        config,
      );
      return {
        boss: started.boss,
        rng: picked.rng,
        nextAttackInstanceId: started.nextAttackInstanceId,
      };
    }
    return {
      boss: {
        ...cloneBossState(boss),
        facing: computeBossFacingTowardPlayer(boss, player),
      },
      rng: { ...rng },
      nextAttackInstanceId,
    };
  }

  // 防禦性檢查：非 opening／dead 必有 currentMove
  if (boss.currentMove === null) {
    const picked = selectNextBossMove(null, boss.lastScheduledMove, rng, config);
    const started = beginBossMove(
      boss,
      picked.move,
      picked.nextLastScheduledMove,
      player,
      markers,
      nextAttackInstanceId,
      config,
    );
    return {
      boss: started.boss,
      rng: picked.rng,
      nextAttackInstanceId: started.nextAttackInstanceId,
    };
  }

  const spec = getBossMoveSpec(boss.currentMove, config);

  // 2. 前搖階段
  if (boss.phase === 'telegraph') {
    if (boss.phaseFrame >= spec.telegraphFrames) {
      if (spec.activeFrames > 0 && spec.segmentCount > 0) {
        const safeId = assertSafeInteger(nextAttackInstanceId, 'nextAttackInstanceId');
        const activeFacing = computeBossFacingTowardPlayer(boss, player);
        return {
          boss: {
            ...cloneBossState(boss),
            facing: activeFacing,
            phase: 'active',
            phaseFrame: 0,
            segmentIndex: 1,
            attackInstanceId: safeId,
            markerWipeApplied: false,
          },
          rng: { ...rng },
          nextAttackInstanceId: assertSafeInteger(safeId + 1, 'nextAttackInstanceId'),
        };
      }
      return {
        boss: {
          ...cloneBossState(boss),
          phase: 'recovery',
          phaseFrame: 0,
          segmentIndex: 0,
          attackInstanceId: 0,
          markerWipeApplied: false,
        },
        rng: { ...rng },
        nextAttackInstanceId,
      };
    }

    // 前搖期間面向玩家（落點陷阱鎖定目標座標不追蹤）
    return {
      boss: {
        ...cloneBossState(boss),
        facing: computeBossFacingTowardPlayer(boss, player),
      },
      rng: { ...rng },
      nextAttackInstanceId,
    };
  }

  // 3. 判定中階段
  if (boss.phase === 'active') {
    if (boss.phaseFrame >= spec.activeFrames) {
      // 尚有後續判定段（例如 triple_dash 第 1 -> 2 或 2 -> 3 段）
      if (boss.segmentIndex < spec.segmentCount) {
        if (spec.segmentGapFrames > 0) {
          return {
            boss: {
              ...cloneBossState(boss),
              facing: computeBossFacingTowardPlayer(boss, player),
              phase: 'segment_gap',
              phaseFrame: 0,
              attackInstanceId: 0,
            },
            rng: { ...rng },
            nextAttackInstanceId,
          };
        }
        const safeId = assertSafeInteger(nextAttackInstanceId, 'nextAttackInstanceId');
        return {
          boss: {
            ...cloneBossState(boss),
            facing: computeBossFacingTowardPlayer(boss, player),
            phase: 'active',
            phaseFrame: 0,
            segmentIndex: assertSafeInteger(boss.segmentIndex + 1, 'boss.segmentIndex'),
            attackInstanceId: safeId,
            markerWipeApplied: false,
          },
          rng: { ...rng },
          nextAttackInstanceId: assertSafeInteger(safeId + 1, 'nextAttackInstanceId'),
        };
      }

      // 全部判定段結束：進後搖（若 recoveryFrames === 0 則直接排程下一招）
      if (spec.recoveryFrames > 0) {
        return {
          boss: {
            ...cloneBossState(boss),
            phase: 'recovery',
            phaseFrame: 0,
            segmentIndex: 0,
            attackInstanceId: 0,
          },
          rng: { ...rng },
          nextAttackInstanceId,
        };
      }

      const picked = selectNextBossMove(boss.currentMove, boss.lastScheduledMove, rng, config);
      const started = beginBossMove(
        boss,
        picked.move,
        picked.nextLastScheduledMove,
        player,
        markers,
        nextAttackInstanceId,
        config,
      );
      return {
        boss: started.boss,
        rng: picked.rng,
        nextAttackInstanceId: started.nextAttackInstanceId,
      };
    }

    return {
      boss: cloneBossState(boss),
      rng: { ...rng },
      nextAttackInstanceId,
    };
  }

  // 4. 多段招式段間階段（triple_dash 段間 8F）
  if (boss.phase === 'segment_gap') {
    if (boss.phaseFrame >= spec.segmentGapFrames) {
      const safeId = assertSafeInteger(nextAttackInstanceId, 'nextAttackInstanceId');
      return {
        boss: {
          ...cloneBossState(boss),
          facing: computeBossFacingTowardPlayer(boss, player),
          phase: 'active',
          phaseFrame: 0,
          segmentIndex: assertSafeInteger(boss.segmentIndex + 1, 'boss.segmentIndex'),
          attackInstanceId: safeId,
          markerWipeApplied: false,
        },
        rng: { ...rng },
        nextAttackInstanceId: assertSafeInteger(safeId + 1, 'nextAttackInstanceId'),
      };
    }

    return {
      boss: {
        ...cloneBossState(boss),
        facing: computeBossFacingTowardPlayer(boss, player),
      },
      rng: { ...rng },
      nextAttackInstanceId,
    };
  }

  // 5. 後搖階段（含 ultimate_recovery 的 90F 收招硬直）
  if (boss.phaseFrame >= spec.recoveryFrames) {
    const picked = selectNextBossMove(boss.currentMove, boss.lastScheduledMove, rng, config);
    const started = beginBossMove(
      boss,
      picked.move,
      picked.nextLastScheduledMove,
      player,
      markers,
      nextAttackInstanceId,
      config,
    );
    return {
      boss: started.boss,
      rng: picked.rng,
      nextAttackInstanceId: started.nextAttackInstanceId,
    };
  }

  return {
    boss: cloneBossState(boss),
    rng: { ...rng },
    nextAttackInstanceId,
  };
}

/**
 * 階段 4「移動與碰撞」推進木樁 Boss（純函式，對應 GDD 第 10.7 節）：
 * - 僅於 triple_dash 的 active 階段沿鎖定朝向以 config.boss.moves.tripleCharge.dashSpeed 水平衝刺；
 * - 遇實心牆（wall／boundary）或房間邊界停止，不被浮空平台卡住。
 */
export function stepBossMoveAndCollide(
  boss: BossState,
  world: WorldData,
  config: TunablesConfig,
): BossState {
  if (boss.phase !== 'active' || boss.currentMove === null) {
    return cloneBossState(boss);
  }

  const spec = getBossMoveSpec(boss.currentMove, config);
  if (spec.dashSpeed <= 0) {
    return cloneBossState(boss);
  }

  const dx = mulInt(boss.facing, spec.dashSpeed);
  const wallSolids: SolidRect[] = [];
  for (let i = 0; i < world.solids.length; i++) {
    const s = world.solids[i];
    if (s.kind === 'wall' || s.kind === 'boundary') {
      wallSolids.push(s);
    }
  }
  const bossMoveWorld: WorldData = {
    bounds: world.bounds,
    solids: wallSolids,
    hazards: [],
  };

  const moved = moveAndCollideAabb(getBossBox(boss), dx, 0, bossMoveWorld);
  return {
    ...cloneBossState(boss),
    x: moved.x,
    y: moved.y,
  };
}

/** 計算全場地板掃擊之判定框（全房間寬 × 地板頂面上方 hitboxHeight 高）。 */
export function computeFloorSweepBox(world: WorldData, config: TunablesConfig): Aabb {
  const floorTopY = resolveBossFloorTopY(config, world);
  const height = assertSafeInteger(
    config.boss.moves.floorSweep.hitboxHeight,
    'config.boss.moves.floorSweep.hitboxHeight',
  );
  return createAabb(
    world.bounds.x,
    assertSafeInteger(floorTopY - height, 'floorSweep.y'),
    world.bounds.width,
    height,
  );
}

/** 計算連三段突進當前段之判定框（以 Boss 底部中心為原點，向面對方向延伸 72×64px）。 */
export function computeTripleDashBox(boss: BossState, config: TunablesConfig): Aabb {
  const foot = getBossFootCenter(boss);
  const w = assertSafeInteger(
    config.boss.moves.tripleCharge.hitbox.width,
    'config.boss.moves.tripleCharge.hitbox.width',
  );
  const h = assertSafeInteger(
    config.boss.moves.tripleCharge.hitbox.height,
    'config.boss.moves.tripleCharge.hitbox.height',
  );
  const x = boss.facing === 1 ? foot.x : assertSafeInteger(foot.x - w, 'tripleDash.x');
  const y = assertSafeInteger(foot.y - h, 'tripleDash.y');
  return createAabb(x, y, w, h);
}

/** 計算落點陷阱之判定框（以鎖定目標點為中心 80×80px）。 */
export function computeLandingTrapBox(boss: BossState, config: TunablesConfig): Aabb {
  const w = assertSafeInteger(
    config.boss.moves.trapDrop.hitbox.width,
    'config.boss.moves.trapDrop.hitbox.width',
  );
  const h = assertSafeInteger(
    config.boss.moves.trapDrop.hitbox.height,
    'config.boss.moves.trapDrop.hitbox.height',
  );
  const x = assertSafeInteger(boss.targetX - divFloor(w, 2), 'landingTrap.x');
  const y = assertSafeInteger(boss.targetY - divFloor(h, 2), 'landingTrap.y');
  return createAabb(x, y, w, h);
}

/**
 * 階段 5b 抹點震波清點（純函式，對應 GDD 第 10.7 節）：
 * - 僅於 marker_wipe_wave 判定第 1 幀（phase === 'active' && phaseFrame === 0 && !markerWipeApplied）執行；
 * - 使用純整數 BigInt 平方距離移除半徑內所有紀錄點，倖存點嚴格維持原 slot 絕不改號。
 */
export function applyBossMarkerWipeIfDue(
  boss: BossState,
  markers: readonly MarkerPoint[],
  config: TunablesConfig,
): BossMarkerWipeResult {
  if (
    boss.phase !== 'active' ||
    boss.currentMove === null ||
    boss.phaseFrame !== 0 ||
    boss.markerWipeApplied
  ) {
    return {
      boss: cloneBossState(boss),
      markers: cloneMarkers(markers),
      removedMarkers: [],
    };
  }

  const spec = getBossMoveSpec(boss.currentMove, config);
  if (spec.markerEffect !== 'wipe_in_radius') {
    return {
      boss: cloneBossState(boss),
      markers: cloneMarkers(markers),
      removedMarkers: [],
    };
  }

  const foot = getBossFootCenter(boss);
  const wiped = removeMarkersInRadius(markers, foot.x, foot.y, spec.radius);
  return {
    boss: {
      ...cloneBossState(boss),
      markerWipeApplied: true,
    },
    markers: wiped.markers,
    removedMarkers: wiped.removed,
  };
}

/**
 * 階段 5c 建構本幀 Boss 對玩家之一般化 DamageSource 清單（純函式，接入既有 damage.ts／swap.ts 管線）：
 * - 非 active 階段、死亡或傷害為 0 時回傳空陣列；
 * - 圓形招式（marker_wipe_wave）先以純整數 BigInt 平方距離驗證與玩家受擊框是否重疊，
 *   真正落於圓內才產出 DamageSource（確保與一般受擊及 4F Swap 傳送受擊皆使用精確圓形判定）。
 */
export function buildBossDamageSourcesForPlayer(
  boss: BossState,
  player: PlayerState,
  world: WorldData,
  config: TunablesConfig,
): readonly DamageSource[] {
  if (
    boss.phase !== 'active' ||
    boss.currentMove === null ||
    boss.attackInstanceId <= 0
  ) {
    return [];
  }

  const spec = getBossMoveSpec(boss.currentMove, config);
  if (spec.damage <= 0 || spec.hitboxShape === 'none') {
    return [];
  }

  if (spec.hitboxShape === 'floor_band') {
    const box = computeFloorSweepBox(world, config);
    const bossCenterX = aabbCenterX(getBossBox(boss));
    return [createDamageSource(box, spec.damage, boss.attackInstanceId, bossCenterX)];
  }

  if (spec.hitboxShape === 'boss_front') {
    const box = computeTripleDashBox(boss, config);
    const bossCenterX = aabbCenterX(getBossBox(boss));
    return [createDamageSource(box, spec.damage, boss.attackInstanceId, bossCenterX)];
  }

  if (spec.hitboxShape === 'target_centered_box') {
    const box = computeLandingTrapBox(boss, config);
    return [createDamageSource(box, spec.damage, boss.attackInstanceId, boss.targetX)];
  }

  // circle_from_boss_foot（抹點震波：以 Boss 底部中心為圓心、BigInt 平方距離精確判定）
  const foot = getBossFootCenter(boss);
  const hurtbox = getPlayerHurtbox(player);
  if (!doesCircleOverlapAabbInt(foot.x, foot.y, spec.radius, hurtbox)) {
    return [];
  }
  return [createDamageSource(hurtbox, spec.damage, boss.attackInstanceId, foot.x)];
}

/**
 * 階段 5a 將玩家平 A 命中結果套用至木樁 Boss（純函式，對應 GDD 第 10.7 節）：
 * - 單次揮刀以 attackInstanceId 去重，不硬直、不擊退；
 * - HP 歸 0 時進入 dead 階段並立即停止出招。
 */
export function applyPlayerMeleeHitsToBoss(
  boss: BossState,
  hits: readonly AttackHitResult[],
): BossState {
  if (boss.phase === 'dead' || boss.hp <= 0 || hits.length === 0) {
    return cloneBossState(boss);
  }

  let nextHp = boss.hp;
  const nextHitIds: number[] = [...boss.hitByAttackInstanceIds];

  for (let i = 0; i < hits.length; i++) {
    const hit = hits[i];
    if (hit.targetId !== BOSS_TARGET_ID) {
      continue;
    }
    if (containsIntId(nextHitIds, hit.attackInstanceId)) {
      continue;
    }
    nextHitIds.push(hit.attackInstanceId);
    if (hit.damage > 0) {
      nextHp = maxInt(0, assertSafeInteger(nextHp - hit.damage, 'boss.hp'));
    }
  }

  if (nextHp === 0) {
    return {
      ...cloneBossState(boss),
      hp: 0,
      phase: 'dead',
      phaseFrame: 0,
      currentMove: null,
      segmentIndex: 0,
      attackInstanceId: 0,
      markerWipeApplied: false,
      hitByAttackInstanceIds: nextHitIds,
    };
  }

  return {
    ...cloneBossState(boss),
    hp: nextHp,
    hitByAttackInstanceIds: nextHitIds,
  };
}

/**
 * 階段 6「計時器」幀末推進 Boss 階段幀數（純函式；dead 時不推進）。
 */
export function tickBossTimers(boss: BossState): BossState {
  if (boss.phase === 'dead') {
    return cloneBossState(boss);
  }
  return {
    ...cloneBossState(boss),
    phaseFrame: assertSafeInteger(boss.phaseFrame + 1, 'boss.phaseFrame'),
  };
}
