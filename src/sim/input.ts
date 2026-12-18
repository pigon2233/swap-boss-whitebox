// src/sim/input.ts｜每幀輸入位元遮罩定義、旗標組合與按下／放開邊緣取樣（GDD 第 9.2、10.6 節）。

import { assertSafeInteger } from './fixed';

/** 每幀輸入位元遮罩旗標常數（左右上下、jump、dash、attack、place_marker、swap1、reset、swap2）。 */
export const INPUT_BITS = {
  LEFT: 1 << 0,
  RIGHT: 1 << 1,
  UP: 1 << 2,
  DOWN: 1 << 3,
  JUMP: 1 << 4,
  DASH: 1 << 5,
  ATTACK: 1 << 6,
  PLACE_MARKER: 1 << 7,
  SWAP_1: 1 << 8,
  RESET: 1 << 9,
  SWAP_2: 1 << 10,
} as const;

export type InputBit = (typeof INPUT_BITS)[keyof typeof INPUT_BITS];

/** 單幀輸入位元遮罩（非負整數，只使用 INPUT_BITS 已定義的位元）。 */
export type InputMask = number;

/** 無任何按鍵按下的空遮罩。 */
export const INPUT_MASK_NONE: InputMask = 0;

/** 所有合法輸入位元的聯集遮罩。 */
export const INPUT_MASK_ALL: InputMask =
  INPUT_BITS.LEFT |
  INPUT_BITS.RIGHT |
  INPUT_BITS.UP |
  INPUT_BITS.DOWN |
  INPUT_BITS.JUMP |
  INPUT_BITS.DASH |
  INPUT_BITS.ATTACK |
  INPUT_BITS.PLACE_MARKER |
  INPUT_BITS.SWAP_1 |
  INPUT_BITS.RESET |
  INPUT_BITS.SWAP_2;

/** 可讀性輸入旗標物件，用於建構測試或外部輸入轉遮罩。 */
export interface InputFlags {
  readonly left?: boolean;
  readonly right?: boolean;
  readonly up?: boolean;
  readonly down?: boolean;
  readonly jump?: boolean;
  readonly dash?: boolean;
  readonly attack?: boolean;
  readonly placeMarker?: boolean;
  readonly swap1?: boolean;
  readonly swap2?: boolean;
  readonly reset?: boolean;
}

/** 方向軸數值（y 軸向下為正：右/下為 +1，左/上為 -1，無輸入或同時按下為 0）。 */
export type AxisValue = -1 | 0 | 1;

/** 單幀輸入取樣結果（包含本幀按住、上幀遮罩、按下邊緣、放開邊緣與方向軸）。 */
export interface InputFrame {
  readonly held: InputMask;
  readonly prev: InputMask;
  readonly pressed: InputMask;
  readonly released: InputMask;
  readonly moveX: AxisValue;
  readonly moveY: AxisValue;
}

/** 驗證輸入遮罩為合法安全整數，且未包含未定義位元。 */
export function assertInputMask(mask: number, label = 'inputMask'): InputMask {
  const safe = assertSafeInteger(mask, label);
  if (safe < INPUT_MASK_NONE || safe > INPUT_MASK_ALL || (safe & ~INPUT_MASK_ALL) !== 0) {
    throw new Error(`${label} 包含無效的輸入位元，實際值：${safe}`);
  }
  return safe;
}

/** 依布林旗標組合輸入位元遮罩。 */
export function createInputMask(flags: InputFlags): InputMask {
  let mask = INPUT_MASK_NONE;
  if (flags.left) mask |= INPUT_BITS.LEFT;
  if (flags.right) mask |= INPUT_BITS.RIGHT;
  if (flags.up) mask |= INPUT_BITS.UP;
  if (flags.down) mask |= INPUT_BITS.DOWN;
  if (flags.jump) mask |= INPUT_BITS.JUMP;
  if (flags.dash) mask |= INPUT_BITS.DASH;
  if (flags.attack) mask |= INPUT_BITS.ATTACK;
  if (flags.placeMarker) mask |= INPUT_BITS.PLACE_MARKER;
  if (flags.swap1) mask |= INPUT_BITS.SWAP_1;
  if (flags.swap2) mask |= INPUT_BITS.SWAP_2;
  if (flags.reset) mask |= INPUT_BITS.RESET;
  return mask;
}

/** 判斷指定按鍵位元於遮罩中是否為按下狀態。 */
export function hasInput(mask: InputMask, bit: InputBit): boolean {
  const safeMask = assertInputMask(mask, 'mask');
  return (safeMask & bit) !== 0;
}

/**
 * 計算按下邊緣遮罩（GDD 第 10.6 節）：
 * 本模擬幀為按下、且上一模擬幀為未按下。持續按住不會重複產生邊緣。
 */
export function getPressedMask(currentMask: InputMask, prevMask: InputMask): InputMask {
  const current = assertInputMask(currentMask, 'currentMask');
  const prev = assertInputMask(prevMask, 'prevMask');
  return current & ~prev;
}

/**
 * 計算放開邊緣遮罩：本模擬幀為未按下、且上一模擬幀為按下。
 */
export function getReleasedMask(currentMask: InputMask, prevMask: InputMask): InputMask {
  const current = assertInputMask(currentMask, 'currentMask');
  const prev = assertInputMask(prevMask, 'prevMask');
  return prev & ~current;
}

/** 取得水平輸入軸（右為 +1，左為 -1，同時按下或都未按為 0）。 */
export function getMoveX(mask: InputMask): AxisValue {
  const safeMask = assertInputMask(mask, 'mask');
  const right = (safeMask & INPUT_BITS.RIGHT) !== 0 ? 1 : 0;
  const left = (safeMask & INPUT_BITS.LEFT) !== 0 ? 1 : 0;
  return (right - left) as AxisValue;
}

/** 取得垂直輸入軸（y 軸向下為正：下為 +1，上為 -1，同時按下或都未按為 0）。 */
export function getMoveY(mask: InputMask): AxisValue {
  const safeMask = assertInputMask(mask, 'mask');
  const down = (safeMask & INPUT_BITS.DOWN) !== 0 ? 1 : 0;
  const up = (safeMask & INPUT_BITS.UP) !== 0 ? 1 : 0;
  return (down - up) as AxisValue;
}

/**
 * 階段 1「輸入取樣」：由本幀遮罩與狀態內上一幀遮罩算出完整單幀輸入資訊。
 */
export function sampleInputFrame(currentMask: InputMask, prevMask: InputMask): InputFrame {
  const held = assertInputMask(currentMask, 'currentMask');
  const prev = assertInputMask(prevMask, 'prevMask');
  return {
    held,
    prev,
    pressed: held & ~prev,
    released: prev & ~held,
    moveX: getMoveX(held),
    moveY: getMoveY(held),
  };
}
