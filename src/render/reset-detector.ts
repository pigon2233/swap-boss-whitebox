// src/render/reset-detector.ts｜渲染層白盒重置偵測：只讀比對前後兩次觀測的 SimState，絕不回寫。
// 白盒重置（按 R 或死亡自動重置）後 state.frame 仍持續遞增，無法以幀號倒退判斷，
// 因此改用「只有重置才會發生」的狀態變化辨識，供鏡頭與視覺回饋重新初始化。

import { INPUT_BITS } from '../sim/input';
import type { SimState } from '../sim/state';

/** 重置偵測器（僅由渲染器閉包持有）。 */
export interface ResetDetector {
  /** 觀測本次繪製的狀態；自上次觀測後發生過白盒重置時回傳 true。 */
  observe(state: SimState): boolean;
}

/** 偵測所需的上次觀測快照。 */
interface ResetObservation {
  readonly frame: number;
  readonly resetHeld: boolean;
  readonly dead: boolean;
  readonly hp: number;
  readonly nextAttackInstanceId: number;
  readonly nextMarkerId: number;
}

function observeState(state: SimState): ResetObservation {
  return {
    frame: state.frame,
    resetHeld: (state.prevInputMask & INPUT_BITS.RESET) !== 0,
    dead: state.player.state === 'Dead',
    hp: state.player.hp,
    nextAttackInstanceId: state.nextAttackInstanceId,
    nextMarkerId: state.nextMarkerId,
  };
}

/**
 * 判斷兩次觀測之間是否發生白盒重置：
 * - 重播倒帶（幀號倒退）、reset 鍵新按下、死亡後復活、回血、攻擊實例 ID 倒退；
 * - 紀錄點 ID 倒退（死亡清點也會倒退，故排除目前為 Dead 的情況）。
 * 後幾項涵蓋同一畫面補跑多步、繪製時 reset 鍵已放開的情況。
 */
function isResetBetween(prev: ResetObservation, next: ResetObservation): boolean {
  return (
    next.frame < prev.frame ||
    (next.resetHeld && !prev.resetHeld) ||
    (prev.dead && !next.dead) ||
    next.hp > prev.hp ||
    next.nextAttackInstanceId < prev.nextAttackInstanceId ||
    (!next.dead && next.nextMarkerId < prev.nextMarkerId)
  );
}

/** 建立重置偵測器；首次觀測一律回傳 false。 */
export function createResetDetector(): ResetDetector {
  let last: ResetObservation | null = null;
  return {
    observe(state: SimState): boolean {
      const next = observeState(state);
      const reset = last !== null && isResetBetween(last, next);
      last = next;
      return reset;
    },
  };
}
