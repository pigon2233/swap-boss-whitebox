// src/sim/swap.ts｜4F 換位核心：純整數方向選點、第 3 幀交換與 8 向推擠、失敗取消、8F 間隔與傳送中受擊／Hazard 處理。
// 規格依據：GDD v0.9 第 2.1、2.2、3、8、9.2、9.3、10.4、10.5 節。
// 全程純整數定點運算（1px = 256 單位），零浮點數，所有遊戲數值皆從 TunablesConfig 讀取。

import { aabbOverlaps, getSolidContacts, overlapsSolidOrOutOfBounds } from './collision';
import type { TunablesConfig } from './config';
import {
  assertDamageSource,
  computeKnockbackDirection,
  getPlayerHurtbox,
  hasAttackInstanceHitPlayer,
  type DamageSource,
} from './damage';
import { absInt, assertSafeInteger, divFloor, maxInt, mulInt, signInt } from './fixed';
import type { AxisValue } from './input';
import { transitionPlayerState, type SimEvent } from './log';
import {
  applyMarkerSwapExchange,
  clearAllMarkers,
  cloneMarkers,
  getPlayerMarkerFootPosition,
  getPlayerTopLeftFromMarker,
  type MarkerPoint,
} from './marker';
import {
  createIdleMeleeState,
  createInitialSwapState,
  type Facing,
  type PlayerState,
  type PlayerStateKind,
} from './state';
import { aabbCenterX, type Aabb, type HazardZone, type WorldData } from './world';

/** 45° 純整數夾角判定倍數常數（cos²(45°) = 1/2，數學結構常數）。 */
const ANGLE_45_DOT_SQ_MULTIPLIER = 2n;

/** 第 3 幀推擠 8 方向名稱（固定搜尋優先序，GDD 第 10.5 節）。 */
export type SwapPushDirectionName = 'N' | 'S' | 'E' | 'W' | 'NE' | 'NW' | 'SE' | 'SW';

/** 單一推擠方向單位向量（y 軸向下為正）。 */
export interface SwapPushDirection {
  readonly name: SwapPushDirectionName;
  readonly dx: AxisValue;
  readonly dy: AxisValue;
}

/**
 * 固定 8 方向推擠搜尋順序（GDD 第 10.5 節）：
 * N → S → E → W → NE → NW → SE → SW。
 */
export const SWAP_PUSH_DIRECTIONS: readonly SwapPushDirection[] = [
  { name: 'N', dx: 0, dy: -1 },
  { name: 'S', dx: 0, dy: 1 },
  { name: 'E', dx: 1, dy: 0 },
  { name: 'W', dx: -1, dy: 0 },
  { name: 'NE', dx: 1, dy: -1 },
  { name: 'NW', dx: -1, dy: -1 },
  { name: 'SE', dx: 1, dy: 1 },
  { name: 'SW', dx: -1, dy: 1 },
];

/** 驗證並彙整換位相關設定參數（全部由 TunablesConfig 讀取）。 */
export interface SwapConfigParams {
  readonly teleportFrames: number;
  readonly teleportHitboxSplitFrames: number;
  readonly intervalFrames: number;
  readonly pushOutMaxDistance: number;
  readonly pushStepUnit: number;
  readonly pushMaxSteps: number;
}

/** 第 3 幀防卡牆推擠成功結果。 */
export interface SwapPushOutResult {
  readonly x: number;
  readonly y: number;
  readonly direction: SwapPushDirectionName | 'NONE';
  /** 實際推擠步數（整數像素，0 代表原目標點無重疊）。 */
  readonly distancePx: number;
}

/** 發動換位成功回傳結果（純函式）。 */
export interface StartSwapResult {
  readonly player: PlayerState;
  readonly targetMarker: MarkerPoint;
  readonly event: SimEvent | null;
}

/** 階段 4 傳送移動、第 3 幀推擠與取消回傳結果（純函式）。 */
export interface SwapMoveStepResult {
  readonly player: PlayerState;
  readonly markers: readonly MarkerPoint[];
  readonly events: readonly SimEvent[];
  /** 是否於第 3 幀觸發推擠失敗取消並退出 Swap 狀態。 */
  readonly cancelled: boolean;
  /** 若因累積致命傷轉入 Dead，通知外層同步清空輸入緩衝與重設紀錄點 ID。 */
  readonly fatalCleared: boolean;
}

/** 階段 3 傳送結束（第 5 幀）回傳結果（純函式）。 */
export interface FinishSwapResult {
  readonly player: PlayerState;
  readonly markers: readonly MarkerPoint[];
  readonly events: readonly SimEvent[];
  /** 是否正常還原速度進入基礎狀態（非受擊硬直、非致命 Dead）。 */
  readonly justEndedSwap: boolean;
  /** 若因傳送中致命傷進入 Dead，通知外層同步清空輸入緩衝與重設紀錄點 ID。 */
  readonly fatalCleared: boolean;
}

/** 階段 5 傳送中受擊與 Hazard 結算回傳結果（純函式）。 */
export interface SwapTeleportDamageResult {
  readonly player: PlayerState;
  readonly hit: boolean;
  readonly fatal: boolean;
  readonly damageTaken: number;
  readonly fromHazard: boolean;
}

/** 複製玩家狀態（確保所有巢狀物件與陣列欄位完全獨立）。 */
function clonePlayerForSwap(player: PlayerState): PlayerState {
  return {
    ...player,
    hitAttackInstanceIds: [...player.hitAttackInstanceIds],
    melee: {
      ...player.melee,
      hitTargetIds: [...player.melee.hitTargetIds],
    },
    dash: {
      ...player.dash,
    },
    activeHitboxes: [...player.activeHitboxes],
    swap: {
      ...player.swap,
    },
  };
}

/**
 * 依 GDD 第 10.3 節規則還原地面水平速度：
 * 若著地時 |vx| > maxRunSpeed（例如衝刺被換位取消後落於地面），截斷為 maxRunSpeed 並維持同向；
 * 其餘情況原樣還原。
 */
function clampGroundRestoredVx(vx: number, config: TunablesConfig): number {
  const safeVx = assertSafeInteger(vx, 'swap.restoredVx');
  const maxRunSpeed = assertSafeInteger(
    config.player.move.maxRunSpeed,
    'config.player.move.maxRunSpeed',
  );
  if (maxRunSpeed < 0) {
    throw new Error(`config.player.move.maxRunSpeed 不可為負數，實際值：${maxRunSpeed}`);
  }
  if (absInt(safeVx) <= maxRunSpeed) {
    return safeVx;
  }
  return mulInt(signInt(safeVx), maxRunSpeed);
}

/** 驗證並讀取所有換位設定參數（零寫死遊戲數值）。 */
export function getSwapConfigParams(config: TunablesConfig): SwapConfigParams {
  const teleportFrames = assertSafeInteger(
    config.swap.teleportFrames,
    'config.swap.teleportFrames',
  );
  const teleportHitboxSplitFrames = assertSafeInteger(
    config.swap.teleportHitboxSplitFrames,
    'config.swap.teleportHitboxSplitFrames',
  );
  const intervalFrames = assertSafeInteger(
    config.swap.intervalFrames,
    'config.swap.intervalFrames',
  );
  const pushOutMaxDistance = assertSafeInteger(
    config.swap.pushOutMaxDistance,
    'config.swap.pushOutMaxDistance',
  );
  const pushStepUnit = assertSafeInteger(
    config.meta.fixedPointScale,
    'config.meta.fixedPointScale',
  );

  if (teleportFrames <= 0) {
    throw new Error(`config.swap.teleportFrames 必須為正整數，實際值：${teleportFrames}`);
  }
  if (teleportHitboxSplitFrames < 0 || teleportHitboxSplitFrames > teleportFrames) {
    throw new Error(
      `config.swap.teleportHitboxSplitFrames 須介於 0..${teleportFrames}，實際值：${teleportHitboxSplitFrames}`,
    );
  }
  if (intervalFrames < 0) {
    throw new Error(`config.swap.intervalFrames 不可為負數，實際值：${intervalFrames}`);
  }
  if (pushOutMaxDistance < 0) {
    throw new Error(
      `config.swap.pushOutMaxDistance 不可為負數，實際值：${pushOutMaxDistance}`,
    );
  }
  if (pushStepUnit <= 0) {
    throw new Error(`config.meta.fixedPointScale 必須為正整數，實際值：${pushStepUnit}`);
  }

  const pushMaxSteps = divFloor(pushOutMaxDistance, pushStepUnit);

  return {
    teleportFrames,
    teleportHitboxSplitFrames,
    intervalFrames,
    pushOutMaxDistance,
    pushStepUnit,
    pushMaxSteps,
  };
}

/** 比較兩紀錄點何者較新（先比 placedFrame，同幀比 id，再比陣列索引）。 */
function isNewerMarker(
  candidate: MarkerPoint,
  candidateIndex: number,
  current: MarkerPoint,
  currentIndex: number,
): boolean {
  if (candidate.placedFrame !== current.placedFrame) {
    return candidate.placedFrame > current.placedFrame;
  }
  if (candidate.id !== current.id) {
    return candidate.id > current.id;
  }
  return candidateIndex > currentIndex;
}

/** 找出最新放置的紀錄點（場上無點時回傳 null）。 */
export function findNewestMarker(markers: readonly MarkerPoint[]): MarkerPoint | null {
  if (markers.length === 0) {
    return null;
  }
  let newest = markers[0];
  let newestIndex = 0;
  for (let i = 1; i < markers.length; i++) {
    const candidate = markers[i];
    if (isNewerMarker(candidate, i, newest, newestIndex)) {
      newest = candidate;
      newestIndex = i;
    }
  }
  return newest;
}

/**
 * 純整數判斷「方向向量 D」與「玩家→紀錄點向量 M」之夾角是否 ≤ 45°（GDD 第 10.5 節）：
 * - 條件：D·M > 0 且 (D·M)² × 2 ≥ |D|² × |M|²。
 * - 全程使用 BigInt 整數運算，零浮點數、無三角函式、無 2^53 溢位風險。
 */
export function isWithinSwapDirectionCone(
  dirX: AxisValue,
  dirY: AxisValue,
  vecX: number,
  vecY: number,
): boolean {
  const safeVx = assertSafeInteger(vecX, 'markerVector.x');
  const safeVy = assertSafeInteger(vecY, 'markerVector.y');
  if (dirX === 0 && dirY === 0) {
    return false;
  }

  const dx = BigInt(dirX);
  const dy = BigInt(dirY);
  const mx = BigInt(safeVx);
  const my = BigInt(safeVy);

  const dot = dx * mx + dy * my;
  if (dot <= 0n) {
    return false;
  }

  const dLenSq = dx * dx + dy * dy;
  const mLenSq = mx * mx + my * my;
  if (mLenSq === 0n) {
    return false;
  }

  return dot * dot * ANGLE_45_DOT_SQ_MULTIPLIER >= dLenSq * mLenSq;
}

/**
 * 方向選點（純函式、純整數判定，對應 GDD 第 2.2、10.5 節）：
 * 1. 場上無紀錄點回傳 null；
 * 2. 無方向輸入（moveX === 0 && moveY === 0）時選最新放置的點；
 * 3. 有方向輸入時，以玩家腳下中心至各點向量 M 篩選夾角 ≤ 45° 之候選；
 *    候選中取 |M|² 最小者，同距離取較新放置的點；
 * 4. 若無任何符合夾角條件之候選，回退選最新放置的點。
 */
export function selectSwapTargetMarker(
  player: PlayerState,
  markers: readonly MarkerPoint[],
  moveX: AxisValue,
  moveY: AxisValue,
): MarkerPoint | null {
  if (markers.length === 0) {
    return null;
  }
  if (moveX === 0 && moveY === 0) {
    return findNewestMarker(markers);
  }

  const playerFoot = getPlayerMarkerFootPosition(player);

  let bestCandidate: MarkerPoint | null = null;
  let bestCandidateIndex = -1;
  let bestDistSq = 0n;

  for (let i = 0; i < markers.length; i++) {
    const marker = markers[i];
    const mx = assertSafeInteger(marker.x - playerFoot.x, 'swapVec.x');
    const my = assertSafeInteger(marker.y - playerFoot.y, 'swapVec.y');

    if (!isWithinSwapDirectionCone(moveX, moveY, mx, my)) {
      continue;
    }

    const bx = BigInt(mx);
    const by = BigInt(my);
    const distSq = bx * bx + by * by;

    if (
      bestCandidate === null ||
      distSq < bestDistSq ||
      (distSq === bestDistSq && isNewerMarker(marker, i, bestCandidate, bestCandidateIndex))
    ) {
      bestCandidate = marker;
      bestCandidateIndex = i;
      bestDistSq = distSq;
    }
  }

  if (bestCandidate !== null) {
    return bestCandidate;
  }
  return findNewestMarker(markers);
}

/**
 * 第 3 幀防卡牆推擠搜尋（純函式、純整數，對應 GDD 第 10.5 節）：
 * - 先檢查目標點本身是否無重疊實心且位於房間邊界內（d = 0）；
 * - 否則對 d = 1..maxSteps（單位為 config.meta.fixedPointScale，即 1px），
 *   每個 d 依固定順序 N → S → E → W → NE → NW → SE → SW 檢查；
 * - 推擠僅避開實心地形與房間邊界，不避開 Hazard；
 * - 第一個不重疊的位置即為落點；全部失敗回傳 null（觸發換位取消）。
 */
export function findSwapPushOutPosition(
  targetX: number,
  targetY: number,
  width: number,
  height: number,
  world: WorldData,
  config: TunablesConfig,
): SwapPushOutResult | null {
  const safeTargetX = assertSafeInteger(targetX, 'swap.targetX');
  const safeTargetY = assertSafeInteger(targetY, 'swap.targetY');
  const safeW = assertSafeInteger(width, 'player.width');
  const safeH = assertSafeInteger(height, 'player.height');
  const { pushStepUnit, pushMaxSteps } = getSwapConfigParams(config);

  const initialBox: Aabb = {
    x: safeTargetX,
    y: safeTargetY,
    width: safeW,
    height: safeH,
  };
  if (!overlapsSolidOrOutOfBounds(initialBox, world.solids, world.bounds)) {
    return {
      x: safeTargetX,
      y: safeTargetY,
      direction: 'NONE',
      distancePx: 0,
    };
  }

  for (let d = 1; d <= pushMaxSteps; d++) {
    const offset = mulInt(d, pushStepUnit);
    for (let dirIdx = 0; dirIdx < SWAP_PUSH_DIRECTIONS.length; dirIdx++) {
      const dir = SWAP_PUSH_DIRECTIONS[dirIdx];
      const candidateX = assertSafeInteger(
        safeTargetX + mulInt(dir.dx, offset),
        'swapPush.x',
      );
      const candidateY = assertSafeInteger(
        safeTargetY + mulInt(dir.dy, offset),
        'swapPush.y',
      );
      const candidateBox: Aabb = {
        x: candidateX,
        y: candidateY,
        width: safeW,
        height: safeH,
      };
      if (!overlapsSolidOrOutOfBounds(candidateBox, world.solids, world.bounds)) {
        return {
          x: candidateX,
          y: candidateY,
          direction: dir.name,
          distancePx: d,
        };
      }
    }
  }

  return null;
}

/** 檢查玩家目前是否滿足換位前置條件（場上至少 1 個紀錄點且已過 8F 間隔）。 */
export function canStartSwap(
  player: PlayerState,
  markers: readonly MarkerPoint[],
): boolean {
  return markers.length > 0 && player.swap.intervalFrames === 0;
}

/**
 * 嘗試發動 4F 換位（純函式，對應 GDD 第 2.2、8、10.5 節）：
 * - 場上無紀錄點或尚在 8F 間隔內時回傳 null（不消耗輸入緩衝）。
 * - 成功時：
 *   - 依方向選點選出目標紀錄點；
 *   - 記錄玩家原位、原腳底座標、目標玩家左上角與原始速度（savedVx／savedVy）；
 *   - 4F 期間暫停重力、凍結速度為 0；位置暫留原位（第 1–2 幀受擊框於原位）；
 *   - 維持朝向不變、維持既有獨立無敵幀不變（換位本身不提供無敵、不造成傷害）；
 *   - 自換位開始幀起算 intervalFrames（若第 3 幀推擠失敗取消則歸 0）；
 *   - 轉入 Swap 狀態（stateFrame = 0）。
 */
export function tryStartSwap(
  player: PlayerState,
  markers: readonly MarkerPoint[],
  moveX: AxisValue,
  moveY: AxisValue,
  frame: number,
  config: TunablesConfig,
  reason = 'swap',
): StartSwapResult | null {
  const safeFrame = assertSafeInteger(frame, 'frame');
  if (!canStartSwap(player, markers)) {
    return null;
  }

  const targetMarker = selectSwapTargetMarker(player, markers, moveX, moveY);
  if (targetMarker === null) {
    return null;
  }

  const { intervalFrames } = getSwapConfigParams(config);
  const originFoot = getPlayerMarkerFootPosition(player);
  const targetTopLeft = getPlayerTopLeftFromMarker(targetMarker, player.width, player.height);

  const swapBase: PlayerState = {
    ...clonePlayerForSwap(player),
    vx: 0,
    vy: 0,
    melee: createIdleMeleeState(),
    activeHitboxes: [],
    swap: {
      intervalFrames,
      targetMarkerId: targetMarker.id,
      originX: player.x,
      originY: player.y,
      originFootX: originFoot.x,
      originFootY: originFoot.y,
      targetX: targetTopLeft.x,
      targetY: targetTopLeft.y,
      savedVx: player.vx,
      savedVy: player.vy,
      movedToTarget: false,
      hazardHitApplied: false,
      pendingHit: false,
      pendingHitFatal: false,
      pendingKnockbackDir: 0,
    },
  };

  const transition = transitionPlayerState(swapBase, 'Swap', safeFrame, reason, {
    allowSameState: true,
  });

  return {
    player: transition.player,
    targetMarker,
    event: transition.event,
  };
}

/** 內部共用：套用傳送途中累積的待處理非致命硬直與擊退（無敵 65F 從套用當幀起算）。 */
function applyPendingSwapHurt(
  player: PlayerState,
  preservedIntervalFrames: number,
  frame: number,
  reason: string,
  config: TunablesConfig,
): { readonly player: PlayerState; readonly event: SimEvent | null } {
  const knockbackDir: Facing =
    player.swap.pendingKnockbackDir !== 0
      ? player.swap.pendingKnockbackDir
      : player.facing === 1
        ? -1
        : 1;

  const knockbackVx = mulInt(
    knockbackDir,
    assertSafeInteger(
      config.damage.knockbackHorizontalSpeed,
      'config.damage.knockbackHorizontalSpeed',
    ),
  );
  const knockbackVy = assertSafeInteger(
    config.damage.knockbackVerticalSpeed,
    'config.damage.knockbackVerticalSpeed',
  );
  const hitInvulnFrames = assertSafeInteger(
    config.damage.hitInvulnFrames,
    'config.damage.hitInvulnFrames',
  );
  if (hitInvulnFrames < 0) {
    throw new Error(`config.damage.hitInvulnFrames 不可為負數，實際值：${hitInvulnFrames}`);
  }

  const hurtBase: PlayerState = {
    ...clonePlayerForSwap(player),
    vx: knockbackVx,
    vy: knockbackVy,
    invulnFrames: maxInt(player.invulnFrames, hitInvulnFrames),
    onGround: knockbackVy < 0 ? false : player.onGround,
    coyoteFrames: 0,
    jumpCutApplied: false,
    wallJumpLockFrames: 0,
    wallJumpLockDir: 0,
    activeHitboxes: [],
    swap: createInitialSwapState(preservedIntervalFrames),
  };

  const transition = transitionPlayerState(hurtBase, 'HurtStun', frame, reason, {
    allowSameState: true,
  });
  return {
    player: transition.player,
    event: transition.event,
  };
}

/** 內部共用：套用傳送途中累積的致命傷進入 Dead 並清除全部紀錄點。 */
function applyPendingSwapFatal(
  player: PlayerState,
  frame: number,
  reason: string,
): { readonly player: PlayerState; readonly event: SimEvent | null } {
  const deadBase: PlayerState = {
    ...clonePlayerForSwap(player),
    vx: 0,
    vy: 0,
    hp: 0,
    coyoteFrames: 0,
    jumpCutApplied: false,
    wallJumpLockFrames: 0,
    wallJumpLockDir: 0,
    activeHitboxes: [],
    placeMarkerCooldownFrames: 0,
    swap: createInitialSwapState(0),
  };
  const transition = transitionPlayerState(deadBase, 'Dead', frame, reason, {
    allowSameState: true,
  });
  return {
    player: transition.player,
    event: transition.event,
  };
}

/**
 * 階段 4「移動與碰撞」處理 Swap 傳送（純函式，對應 GDD 第 2.2、10.5 節）：
 * - 第 1–2 幀（stateFrame < teleportHitboxSplitFrames）：位置留在原位、速度凍結為 0、紀錄點不動。
 * - 第 3 幀（stateFrame >= teleportHitboxSplitFrames 且 !movedToTarget）：
 *   執行 16px 8 向防卡牆推擠（N → S → E → W → NE → NW → SE → SW）：
 *   - 推擠成功：玩家移至推擠後落點並更新地形接觸、movedToTarget = true、
 *     該紀錄點移至玩家原位且 usesLeft -= 1（歸零銷毀）。
 *   - 推擠失敗：取消換位，玩家留在原位、紀錄點不動（不消耗 usesLeft）、
 *     不計入 8F 間隔（intervalFrames 歸 0）、還原凍結速度並依著地轉回 Idle／Run／Air
 *     （若第 1–2 幀已受致命或非致命傷則同步套用 Dead 或 HurtStun）。
 * - 第 4 幀（movedToTarget === true）：停留在目標落點不動、速度凍結為 0。
 */
export function stepSwapMoveAndPush(
  player: PlayerState,
  markers: readonly MarkerPoint[],
  world: WorldData,
  frame: number,
  config: TunablesConfig,
): SwapMoveStepResult {
  const safeFrame = assertSafeInteger(frame, 'frame');
  const clonedMarkers = cloneMarkers(markers);

  if (player.state !== 'Swap') {
    return {
      player: clonePlayerForSwap(player),
      markers: clonedMarkers,
      events: [],
      cancelled: false,
      fatalCleared: false,
    };
  }

  const { teleportHitboxSplitFrames } = getSwapConfigParams(config);

  // 第 1–2 幀或第 4 幀：維持當前座標不動、凍結速度、暫停重力
  if (player.swap.movedToTarget || player.stateFrame < teleportHitboxSplitFrames) {
    return {
      player: {
        ...clonePlayerForSwap(player),
        vx: 0,
        vy: 0,
        activeHitboxes: [],
      },
      markers: clonedMarkers,
      events: [],
      cancelled: false,
      fatalCleared: false,
    };
  }

  // 第 3 幀：嘗試移至目標點並執行防卡牆推擠
  const pushed = findSwapPushOutPosition(
    player.swap.targetX,
    player.swap.targetY,
    player.width,
    player.height,
    world,
    config,
  );

  if (pushed !== null) {
    const landedBox: Aabb = {
      x: pushed.x,
      y: pushed.y,
      width: player.width,
      height: player.height,
    };
    const contacts = getSolidContacts(landedBox, world);

    // 同一幀將目標紀錄點移至玩家原位並消耗 usesLeft（歸零銷毀）
    const exchange = applyMarkerSwapExchange(
      clonedMarkers,
      player.swap.targetMarkerId,
      player.swap.originFootX,
      player.swap.originFootY,
    );

    const movedPlayer: PlayerState = {
      ...clonePlayerForSwap(player),
      x: pushed.x,
      y: pushed.y,
      vx: 0,
      vy: 0,
      onGround: contacts.onGround,
      onWallLeft: contacts.onWallLeft,
      onWallRight: contacts.onWallRight,
      activeHitboxes: [],
      swap: {
        ...player.swap,
        movedToTarget: true,
      },
    };

    return {
      player: movedPlayer,
      markers: exchange.markers,
      events: [],
      cancelled: false,
      fatalCleared: false,
    };
  }

  // 推擠失敗：取消換位（玩家留原位、紀錄點不動、不耗 usesLeft、不計 8F 間隔）
  const originBox: Aabb = {
    x: player.swap.originX,
    y: player.swap.originY,
    width: player.width,
    height: player.height,
  };
  const originContacts = getSolidContacts(originBox, world);

  const playerAtOrigin: PlayerState = {
    ...clonePlayerForSwap(player),
    x: player.swap.originX,
    y: player.swap.originY,
    onGround: originContacts.onGround,
    onWallLeft: originContacts.onWallLeft,
    onWallRight: originContacts.onWallRight,
  };

  // 若第 1–2 幀原位已受致命傷，取消退出時立即轉 Dead 並清除紀錄點
  if (playerAtOrigin.swap.pendingHitFatal || playerAtOrigin.hp === 0) {
    const fatalResult = applyPendingSwapFatal(
      playerAtOrigin,
      safeFrame,
      'swap_cancel_fatal_damage',
    );
    return {
      player: fatalResult.player,
      markers: clearAllMarkers(),
      events: fatalResult.event !== null ? [fatalResult.event] : [],
      cancelled: true,
      fatalCleared: true,
    };
  }

  // 若第 1–2 幀原位已受非致命傷，取消退出時套用硬直與擊退（不計 8F 間隔、不耗點次數）
  if (playerAtOrigin.swap.pendingHit) {
    const hurtResult = applyPendingSwapHurt(
      playerAtOrigin,
      0,
      safeFrame,
      'swap_cancel_pending_hurt',
      config,
    );
    return {
      player: hurtResult.player,
      markers: clonedMarkers,
      events: hurtResult.event !== null ? [hurtResult.event] : [],
      cancelled: true,
      fatalCleared: false,
    };
  }

  // 正常推擠失敗取消：還原凍結速度與著地狀態、朝向不變、不計 8F 間隔
  // 若原位著地且水平超速（例如衝刺取消後推擠失敗回地面），依 GDD 第 10.3 節截斷至最大跑速
  const rawRestoredVx = playerAtOrigin.swap.savedVx;
  const restoredVy = playerAtOrigin.swap.savedVy;
  const grounded = originContacts.onGround && restoredVy >= 0;
  const restoredVx = grounded ? clampGroundRestoredVx(rawRestoredVx, config) : rawRestoredVx;
  const nextState: PlayerStateKind = !grounded
    ? 'Air'
    : restoredVx !== 0
      ? 'Run'
      : 'Idle';

  const cancelledBase: PlayerState = {
    ...playerAtOrigin,
    vx: restoredVx,
    vy: restoredVy,
    onGround: grounded,
    activeHitboxes: [],
    swap: createInitialSwapState(0),
  };

  const transition = transitionPlayerState(
    cancelledBase,
    nextState,
    safeFrame,
    'swap_cancel_blocked',
  );

  return {
    player: transition.player,
    markers: clonedMarkers,
    events: transition.event !== null ? [transition.event] : [],
    cancelled: true,
    fatalCleared: false,
  };
}

/**
 * 階段 3「狀態機」處理第 5 幀傳送結束（stateFrame >= teleportFrames，純函式，對應 GDD 第 2.2、10.4、10.5 節）：
 * - 若傳送中受致命傷（HP 歸零）：進入 Dead 並清除全部紀錄點。
 * - 若傳送中受非致命傷：從第 5 幀起套用硬直（HurtStun）、擊退與 65F 無敵。
 * - 正常完成傳送：原樣還原完整速度向量、朝向不變，並依當下著地狀態進入 Idle／Run 或 Air。
 */
export function finishSwapTeleport(
  player: PlayerState,
  markers: readonly MarkerPoint[],
  frame: number,
  config: TunablesConfig,
): FinishSwapResult {
  const safeFrame = assertSafeInteger(frame, 'frame');
  const clonedMarkers = cloneMarkers(markers);

  if (player.state !== 'Swap') {
    return {
      player: clonePlayerForSwap(player),
      markers: clonedMarkers,
      events: [],
      justEndedSwap: false,
      fatalCleared: false,
    };
  }

  // 1. 傳送途中致命傷：跑完 4F 後於第 5 幀進入 Dead 並清除紀錄點
  if (player.swap.pendingHitFatal || player.hp === 0) {
    const fatalResult = applyPendingSwapFatal(player, safeFrame, 'swap_fatal_damage');
    return {
      player: fatalResult.player,
      markers: clearAllMarkers(),
      events: fatalResult.event !== null ? [fatalResult.event] : [],
      justEndedSwap: false,
      fatalCleared: true,
    };
  }

  // 2. 傳送途中非致命傷：第 5 幀起套用硬直、擊退與 65F 無敵（保留剩餘換位間隔）
  if (player.swap.pendingHit) {
    const hurtResult = applyPendingSwapHurt(
      player,
      player.swap.intervalFrames,
      safeFrame,
      'swap_pending_hurt',
      config,
    );
    return {
      player: hurtResult.player,
      markers: clonedMarkers,
      events: hurtResult.event !== null ? [hurtResult.event] : [],
      justEndedSwap: false,
      fatalCleared: false,
    };
  }

  // 3. 正常完成傳送：還原速度向量、朝向不變、依落點是否著地進入 Idle／Run 或 Air
  // 依 GDD 第 10.3 節：地面若 |vx| > maxRunSpeed 則截斷為 maxRunSpeed 並維持同向；
  // 空中維持完整衝刺速度，由次幀起以 airDecel 逐幀向 0 衰減至 <= maxRunSpeed。
  const rawRestoredVx = player.swap.savedVx;
  const restoredVy = player.swap.savedVy;
  const grounded = player.onGround && restoredVy >= 0;
  const restoredVx = grounded ? clampGroundRestoredVx(rawRestoredVx, config) : rawRestoredVx;
  const maxAirNormalDashUses = assertSafeInteger(
    config.dash.normalDash.airUses,
    'config.dash.normalDash.airUses',
  );

  const nextState: PlayerStateKind = !grounded
    ? 'Air'
    : restoredVx !== 0
      ? 'Run'
      : 'Idle';

  const endedBase: PlayerState = {
    ...clonePlayerForSwap(player),
    vx: restoredVx,
    vy: restoredVy,
    onGround: grounded,
    coyoteFrames: grounded ? 0 : player.coyoteFrames,
    jumpCutApplied: grounded ? false : player.jumpCutApplied,
    wallJumpLockFrames: grounded ? 0 : player.wallJumpLockFrames,
    wallJumpLockDir: grounded ? 0 : player.wallJumpLockDir,
    dash: {
      ...player.dash,
      airNormalDashUsesLeft: grounded
        ? maxAirNormalDashUses
        : player.dash.airNormalDashUsesLeft,
    },
    activeHitboxes: [],
    swap: createInitialSwapState(player.swap.intervalFrames),
  };

  const transition = transitionPlayerState(endedBase, nextState, safeFrame, 'swap_end');

  return {
    player: transition.player,
    markers: clonedMarkers,
    events: transition.event !== null ? [transition.event] : [],
    justEndedSwap: true,
    fatalCleared: false,
  };
}

/**
 * 階段 5「Hitbox／Hurtbox 結算」傳送中受擊與 Hazard 落點判定（純函式，對應 GDD 第 2.2、10.4、10.5 節）：
 * - 第 1–2 幀受擊框位於原位，第 3–4 幀受擊框位於目標落點（皆由當前 player.x／y 表示）。
 * - 無敵期間（invulnFrames > 0）或已歸零（hp === 0）一律忽略。
 * - 命中時立即扣血、記錄 AttackInstanceID 與待處理受擊（含擊退方向與是否致命），
 *   但**不中斷換位**、不立即套用硬直／擊退／65F 無敵，延後至第 5 幀套用。
 * - 若未命中一般傷害來源且本場傳送尚未受過 Hazard 傷害，檢查與玩家受擊框重疊的 Hazard 區。
 */
export function resolveSwapTeleportDamage(
  player: PlayerState,
  sources: readonly DamageSource[],
  hazards: readonly HazardZone[],
): SwapTeleportDamageResult {
  // 先驗證全部傳入傷害來源，確保每幀整數斷言涵蓋輸入
  const validatedSources: DamageSource[] = [];
  for (let i = 0; i < sources.length; i++) {
    validatedSources.push(assertDamageSource(sources[i]));
  }

  if (player.state !== 'Swap' || player.invulnFrames > 0 || player.hp === 0) {
    return {
      player: clonePlayerForSwap(player),
      hit: false,
      fatal: false,
      damageTaken: 0,
      fromHazard: false,
    };
  }

  const hurtbox = getPlayerHurtbox(player);

  // 1. 檢查一般化傷害來源（含 AttackInstanceID 去重）
  for (let i = 0; i < validatedSources.length; i++) {
    const source = validatedSources[i];
    if (source.damage === 0) {
      continue;
    }
    if (hasAttackInstanceHitPlayer(player, source.attackInstanceId)) {
      continue;
    }
    if (!aabbOverlaps(hurtbox, source.box)) {
      continue;
    }

    const nextHp = maxInt(0, assertSafeInteger(player.hp - source.damage, 'player.hp'));
    const actualDamage = assertSafeInteger(player.hp - nextHp, 'damageTaken');
    const knockbackDir = computeKnockbackDirection(player, source.sourceCenterX);
    const isFatal = nextHp === 0;

    return {
      player: {
        ...clonePlayerForSwap(player),
        hp: nextHp,
        hitAttackInstanceIds: [...player.hitAttackInstanceIds, source.attackInstanceId],
        swap: {
          ...player.swap,
          pendingHit: true,
          pendingHitFatal: player.swap.pendingHitFatal || isFatal,
          pendingKnockbackDir: knockbackDir,
        },
      },
      hit: true,
      fatal: isFatal,
      damageTaken: actualDamage,
      fromHazard: false,
    };
  }

  // 2. 檢查 Hazard 危險區重疊（第 3 幀移至目標點後落點於 Hazard 區即受傷，每場傳送至多結算一次）
  if (!player.swap.hazardHitApplied && hazards.length > 0) {
    for (let i = 0; i < hazards.length; i++) {
      const hazard = hazards[i];
      if (hazard.damage <= 0) {
        continue;
      }
      if (!aabbOverlaps(hurtbox, hazard.box)) {
        continue;
      }

      const nextHp = maxInt(0, assertSafeInteger(player.hp - hazard.damage, 'player.hp'));
      const actualDamage = assertSafeInteger(player.hp - nextHp, 'damageTaken');
      const knockbackDir = computeKnockbackDirection(player, aabbCenterX(hazard.box));
      const isFatal = nextHp === 0;

      return {
        player: {
          ...clonePlayerForSwap(player),
          hp: nextHp,
          swap: {
            ...player.swap,
            hazardHitApplied: true,
            pendingHit: true,
            pendingHitFatal: player.swap.pendingHitFatal || isFatal,
            pendingKnockbackDir: knockbackDir,
          },
        },
        hit: true,
        fatal: isFatal,
        damageTaken: actualDamage,
        fromHazard: true,
      };
    }
  }

  return {
    player: clonePlayerForSwap(player),
    hit: false,
    fatal: false,
    damageTaken: 0,
    fromHazard: false,
  };
}

/**
 * 階段 6「計時器」幀末更新換位間隔計數器（GDD 第 2.2、8 節）：
 * - intervalFrames > 0 時每幀減 1，不區分戰鬥／脫戰。
 * 純函式，不修改傳入物件。
 */
export function tickSwapInterval(player: PlayerState): PlayerState {
  const nextInterval =
    player.swap.intervalFrames > 0 ? player.swap.intervalFrames - 1 : 0;

  return {
    ...clonePlayerForSwap(player),
    swap: {
      ...player.swap,
      intervalFrames: nextInterval,
    },
  };
}
