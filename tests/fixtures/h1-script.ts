// tests/fixtures/h1-script.ts｜H1 批次驗證用 100% 確定性反應式玩家腳本（GDD 第 5、7.2、10.8 節，適配 T-11F 固定雙槽位換位）。
// 設計硬規則：
// - 純函式：只讀取唯讀 SimState 與 TunablesConfig 決定本幀 InputMask，絕不作弊、絕不修改 SimState。
// - 零 Math.random、零 Date／performance、零外部可變狀態，保證同輸入狀態 100% 輸出相同按鍵位元。
// - 嚴格使用真實按鍵位元（INPUT_BITS.SWAP_1 / SWAP_2 / PLACE_MARKER / LEFT / RIGHT / JUMP / DASH / ATTACK）。

import { getBossBox, getBossFootCenter } from '../../src/sim/boss/boss';
import type { TunablesConfig } from '../../src/sim/config';
import { absInt, divFloor } from '../../src/sim/fixed';
import {
  createInputMask,
  INPUT_BITS,
  INPUT_MASK_NONE,
  type InputBit,
  type InputMask,
} from '../../src/sim/input';
import {
  getPlayerMarkerFootPosition,
  type MarkerPoint,
  type MarkerSlot,
} from '../../src/sim/marker';
import { selectSwapTargetMarkerBySlot } from '../../src/sim/swap';
import type { SimState } from '../../src/sim/state';
import { aabbBottom, aabbCenterX, aabbRight } from '../../src/sim/world';

/** 腳本結構常數（僅為演算法邊界倍數，所有距離／幀數門檻皆由 TunablesConfig 推算）。 */
const HALF_DIVISOR = 2;
const QUARTER_DIVISOR = 4;

/** 檢查該按鍵位元上一幀是否為未按下（確保按下邊緣可確實觸發）。 */
function canTriggerPressEdge(state: SimState, bit: InputBit): boolean {
  return (state.prevInputMask & bit) === 0;
}

/** 檢查目前狀態是否允許直接發動換位（對應 GDD 第 2.2、10.5 節）。 */
function isPlayerSwapReadyNow(state: SimState): boolean {
  const p = state.player;
  if (p.swap.intervalFrames > 0) {
    return false;
  }
  if (p.state === 'Dead' || p.state === 'HurtStun' || p.state === 'Swap') {
    return false;
  }
  if (p.state === 'MeleeAttack' && (p.melee.phase === 'startup' || p.melee.phase === 'active')) {
    return false;
  }
  return true;
}

/** 檢查目前狀態是否可嘗試發動衝刺（無敵衝刺或一般衝刺任一就緒）。 */
function canPlayerDashNow(state: SimState): boolean {
  const p = state.player;
  if (
    p.state === 'Dead' ||
    p.state === 'HurtStun' ||
    p.state === 'Swap' ||
    p.state === 'IDash' ||
    p.state === 'NormalDash'
  ) {
    return false;
  }
  if (p.state === 'MeleeAttack' && (p.melee.phase === 'startup' || p.melee.phase === 'active')) {
    return false;
  }
  const iDashReady = !state.inCombat || p.dash.iDashCooldownFrames === 0;
  const normalDashReady =
    p.dash.normalDashCooldownFrames === 0 && (p.onGround || p.dash.airNormalDashUsesLeft > 0);
  return iDashReady || normalDashReady;
}

/** 將固定槽位編號（1 | 2）轉為對應的 T-11F 專屬換位按鍵位元。 */
function slotToSwapBit(slot: MarkerSlot): InputBit {
  return slot === 1 ? INPUT_BITS.SWAP_1 : INPUT_BITS.SWAP_2;
}

/** 純整數 BigInt 判斷點 (px, py) 是否位於圓心 (cx, cy)、半徑 radius 之內（含邊界）。 */
function isPointWithinRadiusInt(
  px: number,
  py: number,
  cx: number,
  cy: number,
  radius: number,
): boolean {
  const dx = BigInt(px) - BigInt(cx);
  const dy = BigInt(py) - BigInt(cy);
  const r = BigInt(radius);
  return dx * dx + dy * dy <= r * r;
}

/** 取得目前場上指定槽位紀錄點（唯讀）。 */
function getSlotMarker(state: SimState, slot: MarkerSlot): MarkerPoint | null {
  return selectSwapTargetMarkerBySlot(state.markers, slot);
}

/** 依優先序 (#1 → #2) 找出第一個滿足條件的現存紀錄點槽位。 */
function findMatchingSlot(
  state: SimState,
  predicate: (marker: MarkerPoint) => boolean,
): MarkerSlot | null {
  const m1 = getSlotMarker(state, 1);
  if (m1 !== null && predicate(m1)) {
    return 1;
  }
  const m2 = getSlotMarker(state, 2);
  if (m2 !== null && predicate(m2)) {
    return 2;
  }
  return null;
}

/** 嘗試選擇可立即發動的槽位換位按鍵（符合條件且可產生按下邊緣）。 */
function chooseSwapBitIfReady(
  state: SimState,
  predicate: (marker: MarkerPoint) => boolean,
): InputBit | null {
  if (!isPlayerSwapReadyNow(state)) {
    return null;
  }
  const slot = findMatchingSlot(state, predicate);
  if (slot === null) {
    return null;
  }
  const bit = slotToSwapBit(slot);
  return canTriggerPressEdge(state, bit) ? bit : null;
}

/** 計算房間左右可活動內壁 X 邊界（考慮實心左右牆）。 */
function getRoomInnerBoundsX(config: TunablesConfig): { readonly minX: number; readonly maxX: number } {
  let minX = config.room.bounds.x;
  let maxX = config.room.bounds.x + config.room.bounds.width;
  const roomMidX = config.room.bounds.x + divFloor(config.room.bounds.width, HALF_DIVISOR);

  for (let i = 0; i < config.room.walls.length; i++) {
    const wall = config.room.walls[i];
    const wallCenter = wall.x + divFloor(wall.width, HALF_DIVISOR);
    if (wallCenter < roomMidX) {
      const wallRight = wall.x + wall.width;
      if (wallRight > minX) {
        minX = wallRight;
      }
    } else if (wall.x < maxX) {
      maxX = wall.x;
    }
  }
  return { minX, maxX };
}

/** 判斷從 originX 往遠離 dangerX 的方向移動是否貼近牆壁，若是則改回場內方向。 */
function pickEscapeDirX(
  originX: number,
  dangerX: number,
  margin: number,
  config: TunablesConfig,
): -1 | 1 {
  const { minX, maxX } = getRoomInnerBoundsX(config);
  const preferLeft = originX <= dangerX;
  if (preferLeft) {
    return originX - minX > margin ? -1 : 1;
  }
  return maxX - originX > margin ? 1 : -1;
}

/** 判斷玩家碰撞盒是否處於或緊鄰落點陷阱威脅範圍內。 */
function isNearLandingTrap(state: SimState, config: TunablesConfig): boolean {
  const p = state.player;
  const boss = state.boss;
  const trapW = config.boss.moves.trapDrop.hitbox.width;
  const trapH = config.boss.moves.trapDrop.hitbox.height;
  const margin = p.width;

  const trapLeft = boss.targetX - divFloor(trapW, HALF_DIVISOR) - margin;
  const trapRight = boss.targetX + divFloor(trapW, HALF_DIVISOR) + margin;
  const trapTop = boss.targetY - divFloor(trapH, HALF_DIVISOR) - margin;
  const trapBottom = boss.targetY + divFloor(trapH, HALF_DIVISOR) + margin;

  const pRight = p.x + p.width;
  const pBottom = p.y + p.height;
  return pRight > trapLeft && p.x < trapRight && pBottom > trapTop && p.y < trapBottom;
}

/**
 * 依唯讀 SimState 與 TunablesConfig 決定本幀玩家輸入遮罩（100% 確定性反應式腳本）。
 *
 * 對應 GDD 第 5 節各招正確答案：
 * 1. floor_sweep（全場地板掃擊）：有高台點則於前搖後段換位上高台；無高台點則嘗試向高台移動／跳躍或衝刺。
 * 2. triple_dash（連三段突進）：於地面面對逼近突進時以衝刺（同鍵雙模）與拉距走位應對，衝刺冷卻時視情況換位脫離。
 * 3. marker_wipe_wave（抹點震波）：若身處震波半徑內，於前搖後段換位至半徑外紀錄點；無安全點則朝外衝刺逃離。
 * 4. landing_trap（落點陷阱）：絕不往陷阱換位，若鄰近鎖定點則以走位（必要時補衝刺）遠離。
 * 5. ultimate_recovery（大招收招硬直）：有更靠近 Boss 的紀錄點則換位貼近並打三段平 A；否則跑近輸出。
 * 6. 空檔：場上不足上限個紀錄點且站於地面冷卻就緒時，於安全位置以 PLACE_MARKER 補點。
 */
export function decideH1PlayerInput(state: SimState, config: TunablesConfig): InputMask {
  const p = state.player;
  const boss = state.boss;

  // 死亡、受擊硬直或 4F 傳送進行中不送額外輸入
  if (p.state === 'Dead' || p.state === 'HurtStun' || p.state === 'Swap') {
    return INPUT_MASK_NONE;
  }

  const playerFoot = getPlayerMarkerFootPosition(p);
  const bossBox = getBossBox(boss);
  const bossFoot = getBossFootCenter(boss);
  const floorTopY = config.room.floor.y;
  const sweepSafeY = floorTopY - config.boss.moves.floorSweep.hitboxHeight;
  const tripleDashSafeY = floorTopY - config.boss.moves.tripleCharge.hitbox.height;

  // =========================================================================
  // 1. 全場地板掃擊（floor_sweep）：正確答案為換位至高台紀錄點
  // =========================================================================
  if (
    boss.currentMove === 'floor_sweep' &&
    (boss.phase === 'telegraph' || boss.phase === 'active')
  ) {
    // 已在高台安全高度：原地保持站穩，避免走落平台
    if (playerFoot.y <= sweepSafeY) {
      return INPUT_MASK_NONE;
    }

    const telegraphFrames = config.boss.moves.floorSweep.telegraphFrames;
    const swapLead = config.swap.teleportFrames + config.input.bufferFrames;
    const inReactionWindow =
      boss.phase === 'active' || boss.phaseFrame >= telegraphFrames - swapLead;

    if (inReactionWindow) {
      const highSlotBit = chooseSwapBitIfReady(state, (m) => m.y <= sweepSafeY);
      if (highSlotBit !== null) {
        return highSlotBit;
      }

      // 無高台紀錄點可用：嘗試於判定將至時跳躍或衝刺掙扎（依 GDD §5 仍不足以撐完 30F 掃擊）
      const emergencyDashLead = config.dash.iDash.startupFrames + HALF_DIVISOR;
      const nearActive =
        boss.phase === 'active' || boss.phaseFrame >= telegraphFrames - emergencyDashLead;
      if (nearActive && canPlayerDashNow(state) && canTriggerPressEdge(state, INPUT_BITS.DASH)) {
        const dir = pickEscapeDirX(playerFoot.x, bossFoot.x, p.width * HALF_DIVISOR, config);
        return createInputMask({
          left: dir < 0,
          right: dir > 0,
          dash: true,
        });
      }
    }

    // 前搖早期且沒有高台點時，朝最近平台移動並嘗試跳躍
    if (findMatchingSlot(state, (m) => m.y <= sweepSafeY) === null && config.room.platforms.length > 0) {
      let nearestCenter =
        config.room.platforms[0].x + divFloor(config.room.platforms[0].width, HALF_DIVISOR);
      let nearestDist = absInt(playerFoot.x - nearestCenter);
      for (let i = 1; i < config.room.platforms.length; i++) {
        const plat = config.room.platforms[i];
        const cx = plat.x + divFloor(plat.width, HALF_DIVISOR);
        const dist = absInt(playerFoot.x - cx);
        if (dist < nearestDist) {
          nearestDist = dist;
          nearestCenter = cx;
        }
      }
      const moveLeft = nearestCenter < playerFoot.x - p.width;
      const moveRight = nearestCenter > playerFoot.x + p.width;
      const shouldJump = p.onGround && nearestDist < config.room.platforms[0].width && canTriggerPressEdge(state, INPUT_BITS.JUMP);
      return createInputMask({
        left: moveLeft,
        right: moveRight,
        jump: shouldJump,
      });
    }

    return INPUT_MASK_NONE;
  }

  // =========================================================================
  // 2. 連三段突進（triple_dash）：正確答案為衝刺閃避與走位拉距，必要時換位脫離
  // =========================================================================
  if (
    boss.currentMove === 'triple_dash' &&
    (boss.phase === 'telegraph' || boss.phase === 'active' || boss.phase === 'segment_gap')
  ) {
    // 位於高台安全高度時不會吃地面突進，維持站位
    if (playerFoot.y <= tripleDashSafeY) {
      return INPUT_MASK_NONE;
    }

    const tc = config.boss.moves.tripleCharge;
    const singleDashDistance = tc.dashSpeed * tc.activeFramesPerHit;
    const threatRange = singleDashDistance + tc.hitbox.width + p.width;
    const horizDist = absInt(playerFoot.x - bossFoot.x);
    const bossFacingPlayer =
      (boss.facing === -1 && playerFoot.x <= bossFoot.x) ||
      (boss.facing === 1 && playerFoot.x >= bossFoot.x);
    const immediateThreat = horizDist <= threatRange && bossFacingPlayer;

    const telegraphSoon =
      boss.phase === 'telegraph' &&
      boss.phaseFrame >= tc.telegraphFrames - (tc.gapFramesBetweenHits > 0 ? tc.gapFramesBetweenHits : config.input.bufferFrames);
    const gapSoon =
      boss.phase === 'segment_gap' &&
      boss.phaseFrame >= divFloor(tc.gapFramesBetweenHits, HALF_DIVISOR);
    const activeDanger = boss.phase === 'active' && horizDist <= tc.hitbox.width + tc.dashSpeed * QUARTER_DIVISOR + p.width;

    const escapeDir = pickEscapeDirX(playerFoot.x, bossFoot.x, p.width * QUARTER_DIVISOR, config);

    if (immediateThreat && (telegraphSoon || gapSoon || activeDanger)) {
      // 優先以同鍵雙模衝刺躲突進（依 GDD §5 連三段突進正確答案）
      if (canPlayerDashNow(state) && canTriggerPressEdge(state, INPUT_BITS.DASH)) {
        // 若無敵衝刺就緒且快被逼牆，直接朝 Boss 反穿
        const iDashReady = !state.inCombat || p.dash.iDashCooldownFrames === 0;
        const { minX, maxX } = getRoomInnerBoundsX(config);
        const cornered =
          (playerFoot.x <= bossFoot.x && playerFoot.x - minX <= tc.hitbox.width) ||
          (playerFoot.x > bossFoot.x && maxX - playerFoot.x <= tc.hitbox.width);
        const dashDir = iDashReady && cornered ? (playerFoot.x <= bossFoot.x ? 1 : -1) : escapeDir;
        return createInputMask({
          left: dashDir < 0,
          right: dashDir > 0,
          dash: true,
        });
      }

      // 衝刺冷卻時，若有遠離 Boss 突進威脅的紀錄點則換位脫離
      const safeSwapBit = chooseSwapBitIfReady(
        state,
        (m) => m.y <= tripleDashSafeY || absInt(m.x - bossFoot.x) > threatRange,
      );
      if (safeSwapBit !== null) {
        return safeSwapBit;
      }
    }

    // 其餘幀往安全方向走位拉開距離
    return createInputMask({
      left: escapeDir < 0,
      right: escapeDir > 0,
    });
  }

  // =========================================================================
  // 3. 抹點震波（marker_wipe_wave）：震波前換位至半徑外紀錄點，或接受點被清
  // =========================================================================
  if (
    boss.currentMove === 'marker_wipe_wave' &&
    (boss.phase === 'telegraph' || boss.phase === 'active')
  ) {
    const eraser = config.boss.moves.markerEraser;
    const dangerRadius = eraser.radius + p.width;
    const playerInDanger = isPointWithinRadiusInt(
      playerFoot.x,
      playerFoot.y,
      bossFoot.x,
      bossFoot.y,
      dangerRadius,
    );

    if (!playerInDanger) {
      // 玩家已在半徑外：依 GDD §5 接受半徑內紀錄點被清，不進圈送頭
      return INPUT_MASK_NONE;
    }

    const swapLead = config.swap.teleportFrames + config.input.bufferFrames;
    const inReactionWindow =
      boss.phase === 'active' || boss.phaseFrame >= eraser.telegraphFrames - swapLead;

    if (inReactionWindow) {
      const safeSwapBit = chooseSwapBitIfReady(
        state,
        (m) => !isPointWithinRadiusInt(m.x, m.y, bossFoot.x, bossFoot.y, dangerRadius),
      );
      if (safeSwapBit !== null) {
        return safeSwapBit;
      }
    }

    // 無半徑外安全紀錄點可用：朝遠離 Boss 方向逃跑並輔以衝刺
    const escapeDir = pickEscapeDirX(playerFoot.x, bossFoot.x, p.width * HALF_DIVISOR, config);
    const shouldDash =
      inReactionWindow && canPlayerDashNow(state) && canTriggerPressEdge(state, INPUT_BITS.DASH);
    return createInputMask({
      left: escapeDir < 0,
      right: escapeDir > 0,
      dash: shouldDash,
    });
  }

  // =========================================================================
  // 4. 落點陷阱（landing_trap）：絕不換位到陷阱點，改走位遠離
  // =========================================================================
  if (
    boss.currentMove === 'landing_trap' &&
    (boss.phase === 'telegraph' || boss.phase === 'active')
  ) {
    if (!isNearLandingTrap(state, config)) {
      return INPUT_MASK_NONE;
    }

    const escapeDir = pickEscapeDirX(
      playerFoot.x,
      boss.targetX,
      config.boss.moves.trapDrop.hitbox.width,
      config,
    );
    const trap = config.boss.moves.trapDrop;
    const nearDetonate =
      boss.phase === 'active' ||
      boss.phaseFrame >= trap.telegraphFrames - config.input.bufferFrames;
    const shouldDash =
      nearDetonate && canPlayerDashNow(state) && canTriggerPressEdge(state, INPUT_BITS.DASH);

    return createInputMask({
      left: escapeDir < 0,
      right: escapeDir > 0,
      dash: shouldDash,
    });
  }

  // =========================================================================
  // 5. 大招收招硬直（ultimate_recovery）：從遠處點換位回來後平 A 輸出
  // =========================================================================
  if (boss.currentMove === 'ultimate_recovery' && boss.phase === 'recovery') {
    const meleeReach = config.melee.hitboxHorizontal.width;
    const playerCenterX = aabbCenterX({
      x: p.x,
      y: p.y,
      width: p.width,
      height: p.height,
    });
    const bossLeft = bossBox.x;
    const bossRight = aabbRight(bossBox);
    const horizGapToBoss =
      playerCenterX < bossLeft
        ? bossLeft - (p.x + p.width)
        : playerCenterX > bossRight
          ? p.x - bossRight
          : 0;
    const verticallyAligned = p.y + p.height > bossBox.y && p.y < aabbBottom(bossBox);
    const inMeleeRange = horizGapToBoss <= meleeReach && verticallyAligned;

    if (inMeleeRange) {
      const bossCenterX = aabbCenterX(bossBox);
      const faceLeft = bossCenterX < playerCenterX;
      const faceRight = bossCenterX > playerCenterX;
      const wantAttack = canTriggerPressEdge(state, INPUT_BITS.ATTACK);
      return createInputMask({
        left: faceLeft && p.facing !== -1,
        right: faceRight && p.facing !== 1,
        attack: wantAttack,
      });
    }

    // 距離 Boss 較遠：優先找一個位於地面高度且顯著更靠近 Boss 的紀錄點換位回來
    const currentDist = absInt(playerFoot.x - bossFoot.x);
    const closeSwapBit = chooseSwapBitIfReady(
      state,
      (m) => m.y > bossBox.y && absInt(m.x - bossFoot.x) + meleeReach < currentDist,
    );
    if (closeSwapBit !== null) {
      return closeSwapBit;
    }

    // 否則直接朝 Boss 方向奔跑靠近
    const runLeft = bossFoot.x < playerFoot.x;
    return createInputMask({
      left: runLeft,
      right: !runLeft,
    });
  }

  // =========================================================================
  // 6. 開場或後搖空檔：先在空槽補點，紀錄點齊全時主動貼近 Boss 平 A 輸出（真實戰鬥節奏）
  // =========================================================================
  if (
    state.markers.length < config.marker.maxCount &&
    p.onGround &&
    p.placeMarkerCooldownFrames === 0 &&
    (p.state === 'Idle' || p.state === 'Run') &&
    canTriggerPressEdge(state, INPUT_BITS.PLACE_MARKER)
  ) {
    return INPUT_BITS.PLACE_MARKER;
  }

  if (boss.phase !== 'dead') {
    const meleeReach = config.melee.hitboxHorizontal.width;
    const playerCenterX = aabbCenterX({
      x: p.x,
      y: p.y,
      width: p.width,
      height: p.height,
    });
    const bossLeft = bossBox.x;
    const bossRight = aabbRight(bossBox);
    const horizGapToBoss =
      playerCenterX < bossLeft
        ? bossLeft - (p.x + p.width)
        : playerCenterX > bossRight
          ? p.x - bossRight
          : 0;
    const verticallyAligned = p.y + p.height > bossBox.y && p.y < aabbBottom(bossBox);

    if (horizGapToBoss <= meleeReach && verticallyAligned) {
      const bossCenterX = aabbCenterX(bossBox);
      const faceLeft = bossCenterX < playerCenterX;
      const faceRight = bossCenterX > playerCenterX;
      return createInputMask({
        left: faceLeft && p.facing !== -1,
        right: faceRight && p.facing !== 1,
        attack: canTriggerPressEdge(state, INPUT_BITS.ATTACK),
      });
    }

    const moveLeft = bossFoot.x < playerFoot.x;
    return createInputMask({
      left: moveLeft,
      right: !moveLeft,
    });
  }

  return INPUT_MASK_NONE;
}
