// src/sim/log.ts｜狀態轉換日誌與 step 附加事件定義（GDD 第 9.4、10.9 節）。
// 規格：每次狀態轉換須記錄幀號、前狀態、後狀態、觸發原因；
// events 為 step 的附加輸出，不屬於模擬狀態，不納入狀態雜湊。

import { assertSafeInteger } from './fixed';
import type { PlayerState, PlayerStateKind } from './state';

/** 單筆玩家狀態轉換紀錄（幀號、前狀態、後狀態、觸發原因）。 */
export interface StateTransitionLogEntry {
  readonly frame: number;
  readonly from: PlayerStateKind;
  readonly to: PlayerStateKind;
  readonly reason: string;
}

/** step 附加輸出事件：狀態轉換事件。 */
export interface StateTransitionEvent {
  readonly type: 'state_transition';
  readonly frame: number;
  readonly from: PlayerStateKind;
  readonly to: PlayerStateKind;
  readonly reason: string;
}

/** step 附加輸出事件聯集（不屬於模擬狀態、不納入狀態雜湊）。 */
export type SimEvent = StateTransitionEvent;

/** 狀態轉換結果（純函式回傳新玩家狀態與轉換事件）。 */
export interface PlayerTransitionResult {
  readonly player: PlayerState;
  readonly event: StateTransitionEvent | null;
}

/** 狀態轉換選項。 */
export interface TransitionOptions {
  /** 是否允許同狀態自我轉換並重置 stateFrame 與記錄日誌（預設 false）。 */
  readonly allowSameState?: boolean;
}

/** 建立並驗證單筆狀態轉換紀錄。 */
export function createStateTransitionEntry(
  frame: number,
  from: PlayerStateKind,
  to: PlayerStateKind,
  reason: string,
): StateTransitionLogEntry {
  const safeFrame = assertSafeInteger(frame, 'transition.frame');
  if (safeFrame < 0) {
    throw new Error(`狀態轉換幀號不可為負數，實際值：${safeFrame}`);
  }
  if (reason.trim().length === 0) {
    throw new Error('狀態轉換觸發原因不可為空字串');
  }
  return {
    frame: safeFrame,
    from,
    to,
    reason,
  };
}

/** 建立狀態轉換附加事件。 */
export function createStateTransitionEvent(
  frame: number,
  from: PlayerStateKind,
  to: PlayerStateKind,
  reason: string,
): StateTransitionEvent {
  const entry = createStateTransitionEntry(frame, from, to, reason);
  return {
    type: 'state_transition',
    frame: entry.frame,
    from: entry.from,
    to: entry.to,
    reason: entry.reason,
  };
}

/**
 * 統一的玩家狀態轉換入口（純函式，對應 GDD 第 9.3、9.4 節與技術鐵則第 8、9 條）：
 * - 轉換時重設 stateFrame = 0，並產出含幀號、前狀態、後狀態、原因的狀態轉換事件。
 * - 無敵幀 invulnFrames 為獨立計數器，狀態轉換時絕不清除或修改。
 * - 不修改傳入的 player 物件。
 */
export function transitionPlayerState(
  player: PlayerState,
  nextState: PlayerStateKind,
  frame: number,
  reason: string,
  options?: TransitionOptions,
): PlayerTransitionResult {
  const allowSameState = options?.allowSameState === true;
  if (player.state === nextState && !allowSameState) {
    return {
      player: { ...player },
      event: null,
    };
  }

  const event = createStateTransitionEvent(frame, player.state, nextState, reason);
  const nextPlayer: PlayerState = {
    ...player,
    state: nextState,
    stateFrame: 0,
  };
  return {
    player: nextPlayer,
    event,
  };
}

/** 不可變地將狀態轉換紀錄附加至日誌陣列。 */
export function appendStateTransition(
  log: readonly StateTransitionLogEntry[],
  entry: StateTransitionLogEntry,
): readonly StateTransitionLogEntry[] {
  const validated = createStateTransitionEntry(entry.frame, entry.from, entry.to, entry.reason);
  return [...log, validated];
}

/** 從 step 附加事件中萃取所有狀態轉換紀錄。 */
export function extractStateTransitions(
  events: readonly SimEvent[],
): readonly StateTransitionLogEntry[] {
  const entries: StateTransitionLogEntry[] = [];
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (ev.type === 'state_transition') {
      entries.push({
        frame: ev.frame,
        from: ev.from,
        to: ev.to,
        reason: ev.reason,
      });
    }
  }
  return entries;
}

/** 將單筆狀態轉換紀錄格式化為固定單行文字（供重播比對與除錯疊層使用）。 */
export function formatStateTransitionLine(entry: StateTransitionLogEntry): string {
  const validated = createStateTransitionEntry(entry.frame, entry.from, entry.to, entry.reason);
  return `F${validated.frame} ${validated.from} -> ${validated.to} (${validated.reason})`;
}

/** 將狀態轉換日誌格式化為逐行陣列。 */
export function formatStateTransitionLines(
  entries: readonly StateTransitionLogEntry[],
): readonly string[] {
  const lines: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    lines.push(formatStateTransitionLine(entries[i]));
  }
  return lines;
}
