// src/debug/tuner.ts｜瀏覽器即時調參狀態管理、安全整數驗證、設定雜湊更新與錄製器事件產出（GDD 第 9.2、9.4、10.9 節）。
// 硬規則：
// - 不寫死任何遊戲預設數值；預設設定一律由載入之 config/tunables.json 注入。
// - 每次修改皆經由 src/sim/config.ts 的 validateTunablesConfig 驗證並以 src/sim/hash.ts 重新計算 configHash。
// - 產出的調參事件完全符合 src/sim/replay.ts 與 src/debug/recorder.ts 的 ReplayTunableEvent 格式。

import {
  normalizeLineEndings,
  validateTunablesConfig,
  type TunablesConfig,
} from '../sim/config';
import { assertSafeInteger, divFloor, FIXED_SCALE } from '../sim/fixed';
import { hashConfig } from '../sim/hash';
import {
  clonePlainData,
  validateTunableEvent,
  type ReplayTunableEvent,
} from '../sim/replay';

const JSON_INDENT_SPACES = 2;
const FIXED_HALF_PX_STEP = divFloor(FIXED_SCALE, 2);
const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

/** 允許為負值（或 <= 0）的向上垂直速度欄位（y 軸向下為正，GDD 第 10 節）。 */
const NON_POSITIVE_FIELDS = new Set<string>([
  'player.move.jumpVelocity',
  'player.move.jumpCutVelocity',
  'player.move.wallJumpVerticalVelocity',
  'melee.downHitBounceVelocity',
  'damage.knockbackVerticalSpeed',
]);

/** 允許任意安全整數（可正可負）的座標欄位。 */
const SIGNED_COORDINATE_FIELDS = new Set<string>([
  'boss.spawnX',
  'room.bounds.x',
  'room.bounds.y',
  'room.floor.x',
  'room.floor.y',
]);

/** 必須為嚴格正整數（>= 1）的欄位。 */
const STRICT_POSITIVE_FIELDS = new Set<string>([
  'meta.fps',
  'meta.fixedPointScale',
  'player.hp',
  'player.hitbox.width',
  'player.hitbox.height',
  'player.move.maxRunSpeed',
  'player.move.maxFallSpeed',
  'melee.comboLength',
  'melee.activeFrames',
  'melee.hitboxHorizontal.width',
  'melee.hitboxHorizontal.height',
  'melee.hitboxUp.width',
  'melee.hitboxUp.height',
  'melee.hitboxDown.width',
  'melee.hitboxDown.height',
  'dash.iDash.activeFrames',
  'dash.normalDash.activeFrames',
  'marker.maxCount',
  'marker.usesLeft',
  'swap.teleportFrames',
  'boss.hp',
  'boss.hitbox.width',
  'boss.hitbox.height',
  'boss.moves.floorSweep.hitboxHeight',
  'boss.moves.tripleCharge.hitCount',
  'boss.moves.tripleCharge.activeFramesPerHit',
  'boss.moves.tripleCharge.hitbox.width',
  'boss.moves.tripleCharge.hitbox.height',
  'boss.moves.trapDrop.hitbox.width',
  'boss.moves.trapDrop.hitbox.height',
  'whitebox.h1BatchRounds',
  'feedback.hitstopMeleeFrames',
  'feedback.hitstopFinisherFrames',
  'feedback.hitstopHurtFrames',
  'feedback.cameraZoomPercent',
  'room.bounds.width',
  'room.bounds.height',
  'room.floor.width',
  'room.floor.height',
]);

/** 修改後需要同步重建渲染器（以立即套用縮放或判定框顯示尺寸）的路徑前綴。 */
const RENDER_RELOAD_PATHS = new Set<string>([
  'feedback.cameraZoomPercent',
  'boss.moves.floorSweep.hitboxHeight',
  'boss.moves.tripleCharge.hitbox.width',
  'boss.moves.tripleCharge.hitbox.height',
  'boss.moves.markerEraser.radius',
  'boss.moves.trapDrop.hitbox.width',
  'boss.moves.trapDrop.hitbox.height',
]);

/** 調參面板分類名稱。 */
export type TunableCategory =
  | '換位與紀錄點'
  | '雙模衝刺'
  | '移動手感'
  | '平 A 與頓幀'
  | '受擊與木樁 Boss';

/** 瀏覽器調參面板單一欄位宣告（純結構描述，不含任何遊戲預設值）。 */
export interface TunableFieldSpec {
  readonly path: string;
  readonly category: TunableCategory;
  readonly label: string;
  readonly unit: string;
  readonly step: number;
  readonly note?: string;
}

/** 瀏覽器即時調參面板預設呈現的核心手感／換位／衝刺／Boss 關鍵參數清單。 */
export const TUNABLE_FIELD_SPECS: readonly TunableFieldSpec[] = [
  // 換位與紀錄點
  { path: 'swap.intervalFrames', category: '換位與紀錄點', label: '換位間隔', unit: 'F', step: 1 },
  { path: 'swap.teleportFrames', category: '換位與紀錄點', label: '換位總幀數', unit: 'F', step: 1 },
  {
    path: 'swap.teleportHitboxSplitFrames',
    category: '換位與紀錄點',
    label: '原位受擊框幀數',
    unit: 'F',
    step: 1,
  },
  {
    path: 'swap.pushOutMaxDistance',
    category: '換位與紀錄點',
    label: '落點推擠距離',
    unit: 'u',
    step: FIXED_SCALE,
    note: '1px = 256u',
  },
  { path: 'marker.cooldownFrames', category: '換位與紀錄點', label: '放點冷卻', unit: 'F', step: 1 },
  {
    path: 'marker.placeRecoveryFrames',
    category: '換位與紀錄點',
    label: '放點後搖',
    unit: 'F',
    step: 1,
  },
  { path: 'marker.usesLeft', category: '換位與紀錄點', label: '每點可用次數', unit: '次', step: 1 },

  // 雙模衝刺
  { path: 'dash.iDash.cooldownFrames', category: '雙模衝刺', label: '無敵衝刺冷卻', unit: 'F', step: 1 },
  { path: 'dash.iDash.activeFrames', category: '雙模衝刺', label: '無敵衝刺持續', unit: 'F', step: 1 },
  { path: 'dash.iDash.invulnFrames', category: '雙模衝刺', label: '無敵衝刺無敵幀', unit: 'F', step: 1 },
  {
    path: 'dash.iDash.speed',
    category: '雙模衝刺',
    label: '無敵衝刺速度',
    unit: 'u/F',
    step: FIXED_SCALE,
  },
  {
    path: 'dash.normalDash.cooldownFrames',
    category: '雙模衝刺',
    label: '一般衝刺冷卻',
    unit: 'F',
    step: 1,
  },
  {
    path: 'dash.normalDash.activeFrames',
    category: '雙模衝刺',
    label: '一般衝刺持續',
    unit: 'F',
    step: 1,
  },
  {
    path: 'dash.normalDash.speed',
    category: '雙模衝刺',
    label: '一般衝刺速度',
    unit: 'u/F',
    step: FIXED_SCALE,
  },
  { path: 'dash.normalDash.airUses', category: '雙模衝刺', label: '空中一般衝刺次數', unit: '次', step: 1 },
  {
    path: 'dash.endSpeedCap',
    category: '雙模衝刺',
    label: '衝刺結束速度上限',
    unit: 'u/F',
    step: FIXED_HALF_PX_STEP,
  },

  // 移動手感
  {
    path: 'player.move.maxRunSpeed',
    category: '移動手感',
    label: '最大跑速',
    unit: 'u/F',
    step: FIXED_HALF_PX_STEP,
  },
  {
    path: 'player.move.groundAccel',
    category: '移動手感',
    label: '地面加速度',
    unit: 'u/F²',
    step: FIXED_HALF_PX_STEP,
  },
  {
    path: 'player.move.groundDecel',
    category: '移動手感',
    label: '地面減速度',
    unit: 'u/F²',
    step: FIXED_HALF_PX_STEP,
  },
  {
    path: 'player.move.airAccel',
    category: '移動手感',
    label: '空中加速度',
    unit: 'u/F²',
    step: FIXED_HALF_PX_STEP,
  },
  {
    path: 'player.move.airDecel',
    category: '移動手感',
    label: '空中減速度',
    unit: 'u/F²',
    step: FIXED_HALF_PX_STEP,
  },
  {
    path: 'player.move.gravity',
    category: '移動手感',
    label: '重力',
    unit: 'u/F²',
    step: FIXED_HALF_PX_STEP,
  },
  {
    path: 'player.move.maxFallSpeed',
    category: '移動手感',
    label: '最大落速',
    unit: 'u/F',
    step: FIXED_SCALE,
  },
  {
    path: 'player.move.jumpVelocity',
    category: '移動手感',
    label: '跳躍初速（負值向上）',
    unit: 'u/F',
    step: FIXED_SCALE,
  },
  {
    path: 'player.move.jumpCutVelocity',
    category: '移動手感',
    label: '放開跳截斷速度',
    unit: 'u/F',
    step: FIXED_HALF_PX_STEP,
  },
  { path: 'input.bufferFrames', category: '移動手感', label: '輸入緩衝', unit: 'F', step: 1 },
  { path: 'input.coyoteFrames', category: '移動手感', label: '土狼時間', unit: 'F', step: 1 },

  // 平 A 與頓幀
  { path: 'melee.startupFrames', category: '平 A 與頓幀', label: '平 A 起手', unit: 'F', step: 1 },
  { path: 'melee.activeFrames', category: '平 A 與頓幀', label: '平 A 判定', unit: 'F', step: 1 },
  { path: 'melee.recoveryFrames', category: '平 A 與頓幀', label: '平 A 後搖', unit: 'F', step: 1 },
  {
    path: 'feedback.hitstopMeleeFrames',
    category: '平 A 與頓幀',
    label: '平 A 頓幀（1/2 段）',
    unit: 'F',
    step: 1,
  },
  {
    path: 'feedback.hitstopFinisherFrames',
    category: '平 A 與頓幀',
    label: '平 A 收尾頓幀（3 段）',
    unit: 'F',
    step: 1,
  },
  { path: 'feedback.hitstopHurtFrames', category: '平 A 與頓幀', label: '受擊頓幀', unit: 'F', step: 1 },
  { path: 'feedback.cameraZoomPercent', category: '平 A 與頓幀', label: '鏡頭倍率', unit: '%', step: 1 },

  // 受擊與木樁 Boss
  { path: 'damage.hurtStunFrames', category: '受擊與木樁 Boss', label: '受擊硬直', unit: 'F', step: 1 },
  { path: 'damage.hitInvulnFrames', category: '受擊與木樁 Boss', label: '受擊總無敵幀', unit: 'F', step: 1 },
  {
    path: 'boss.openingWaitFrames',
    category: '受擊與木樁 Boss',
    label: 'Boss 開場等待',
    unit: 'F',
    step: 1,
  },
  {
    path: 'boss.moves.floorSweep.telegraphFrames',
    category: '受擊與木樁 Boss',
    label: '地板掃擊前搖',
    unit: 'F',
    step: 1,
  },
  {
    path: 'boss.moves.floorSweep.activeFrames',
    category: '受擊與木樁 Boss',
    label: '地板掃擊判定',
    unit: 'F',
    step: 1,
  },
  {
    path: 'boss.moves.tripleCharge.telegraphFrames',
    category: '受擊與木樁 Boss',
    label: '連三段突進前搖',
    unit: 'F',
    step: 1,
  },
  {
    path: 'boss.moves.tripleCharge.dashSpeed',
    category: '受擊與木樁 Boss',
    label: '連三段突進速度',
    unit: 'u/F',
    step: FIXED_SCALE,
  },
  {
    path: 'boss.moves.markerEraser.telegraphFrames',
    category: '受擊與木樁 Boss',
    label: '抹點震波前搖',
    unit: 'F',
    step: 1,
  },
  {
    path: 'boss.moves.markerEraser.radius',
    category: '受擊與木樁 Boss',
    label: '抹點震波半徑',
    unit: 'u',
    step: FIXED_SCALE,
    note: '1px = 256u',
  },
  {
    path: 'boss.moves.trapDrop.telegraphFrames',
    category: '受擊與木樁 Boss',
    label: '落點陷阱前搖',
    unit: 'F',
    step: 1,
  },
  {
    path: 'boss.moves.ultimateRecovery.recoveryFrames',
    category: '受擊與木樁 Boss',
    label: '大招收招硬直',
    unit: 'F',
    step: 1,
  },
];

/** 即時調參不可變狀態。 */
export interface TunerState {
  readonly defaultConfig: TunablesConfig;
  readonly defaultConfigHash: string;
  readonly currentConfig: TunablesConfig;
  readonly currentConfigHash: string;
  readonly changeHistory: readonly ReplayTunableEvent[];
}

/** 單次參數變更套用結果（含相容 recorder.ts 之 ReplayTunableEvent）。 */
export interface TunerApplyResult {
  readonly state: TunerState;
  readonly event: ReplayTunableEvent;
  readonly changed: boolean;
  readonly path: string;
  readonly previousValue: number;
  readonly nextValue: number;
}

/** 重置回預設設定結果（含相容 recorder.ts 之 ReplayTunableEvent）。 */
export interface TunerResetResult {
  readonly state: TunerState;
  readonly event: ReplayTunableEvent;
  readonly changed: boolean;
}

/** 檢查該調參路徑是否需要通知渲染層重建（例如鏡頭縮放倍率變更）。 */
export function isRenderReloadRequiredPath(path: string): boolean {
  return RENDER_RELOAD_PATHS.has(path);
}

/** 拆解並檢查巢狀路徑分段（防止空路徑與原型污染鍵名）。 */
function parseTunablePath(path: string): readonly string[] {
  if (typeof path !== 'string' || path.trim().length === 0) {
    throw new Error('調參路徑不可為空字串');
  }
  const segments = path.split('.');
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.length === 0 || seg.trim() !== seg) {
      throw new Error(`調參路徑格式不合法：${path}`);
    }
    if (FORBIDDEN_PATH_SEGMENTS.has(seg)) {
      throw new Error(`禁止存取的調參路徑鍵名：${path}`);
    }
  }
  return segments;
}

/** 讀取巢狀路徑上的整數參數值（支援一般物件屬性與陣列整數索引）。 */
export function getTunableValueByPath(config: TunablesConfig, path: string): number {
  const segments = parseTunablePath(path);
  let cursor: unknown = config;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (cursor === null || typeof cursor !== 'object') {
      throw new Error(`調參路徑不存在：${path}`);
    }
    if (Array.isArray(cursor)) {
      if (!/^\d+$/.test(seg)) {
        throw new Error(`陣列調參路徑索引無效：${path}`);
      }
      const idx = Number(seg);
      if (idx < 0 || idx >= cursor.length) {
        throw new Error(`陣列調參路徑超出範圍：${path}`);
      }
      cursor = cursor[idx];
    } else {
      const record = cursor as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(record, seg)) {
        throw new Error(`調參路徑不存在：${path}`);
      }
      cursor = record[seg];
    }
  }

  if (typeof cursor !== 'number') {
    throw new Error(`調參目標並非整數數值欄位：${path}`);
  }
  return assertSafeInteger(cursor, path);
}

/** 判斷房間幾何陣列路徑是否屬於可為負數之座標 x/y。 */
function isRoomCoordPath(path: string): boolean {
  return (
    SIGNED_COORDINATE_FIELDS.has(path) ||
    /^room\.(platforms|walls)\.\d+\.(x|y)$/.test(path)
  );
}

/** 判斷房間幾何陣列路徑是否屬於必須為正數之寬高 width/height。 */
function isRoomSizePath(path: string): boolean {
  return /^room\.(platforms|walls)\.\d+\.(width|height)$/.test(path);
}

/** 檢查單一參數值的整數與語意範圍約束（搭配 validateTunablesConfig 雙重把關）。 */
function validateTunableFieldSemantics(
  path: string,
  nextValue: number,
  nextConfig: TunablesConfig,
): void {
  const safeValue = assertSafeInteger(nextValue, path);

  if (NON_POSITIVE_FIELDS.has(path)) {
    if (safeValue > 0) {
      throw new Error(`${path} 代表向上垂直速度，必須小於或等於 0，實際值：${safeValue}`);
    }
  } else if (isRoomCoordPath(path)) {
    // 座標欄位允許任意安全整數
  } else if (STRICT_POSITIVE_FIELDS.has(path) || isRoomSizePath(path)) {
    if (safeValue <= 0) {
      throw new Error(`${path} 必須為正整數，實際值：${safeValue}`);
    }
  } else if (safeValue < 0) {
    throw new Error(`${path} 不可為負數，實際值：${safeValue}`);
  }

  // 跨欄位語意約束
  if (nextConfig.swap.teleportHitboxSplitFrames > nextConfig.swap.teleportFrames) {
    throw new Error(
      `swap.teleportHitboxSplitFrames（${nextConfig.swap.teleportHitboxSplitFrames}）不可大於 swap.teleportFrames（${nextConfig.swap.teleportFrames}）`,
    );
  }
  if (nextConfig.melee.comboLength > nextConfig.melee.damagePerCombo.length) {
    throw new Error(
      `melee.comboLength（${nextConfig.melee.comboLength}）不可大於 melee.damagePerCombo 長度（${nextConfig.melee.damagePerCombo.length}）`,
    );
  }
}

/** 以不可變方式在深拷貝副本上設定巢狀路徑之整數值。 */
function setTunableValueOnClone(
  config: TunablesConfig,
  path: string,
  nextValue: number,
): { readonly config: TunablesConfig; readonly previousValue: number } {
  const previousValue = getTunableValueByPath(config, path);
  const cloned = clonePlainData(config);
  const segments = parseTunablePath(path);

  let cursor: unknown = cloned;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (Array.isArray(cursor)) {
      cursor = cursor[Number(seg)];
    } else {
      cursor = (cursor as Record<string, unknown>)[seg];
    }
  }

  const lastSeg = segments[segments.length - 1];
  if (Array.isArray(cursor)) {
    cursor[Number(lastSeg)] = nextValue;
  } else {
    (cursor as Record<string, unknown>)[lastSeg] = nextValue;
  }

  return {
    config: cloned,
    previousValue,
  };
}

/** 建立初始即時調參狀態（驗證並深拷貝預設設定，計算初始 configHash）。 */
export function createTunerState(initialConfig: TunablesConfig): TunerState {
  const cloned = clonePlainData(initialConfig);
  validateTunablesConfig(cloned);
  const initialHash = hashConfig(cloned);

  return {
    defaultConfig: cloned,
    defaultConfigHash: initialHash,
    currentConfig: clonePlainData(cloned),
    currentConfigHash: initialHash,
    changeHistory: [],
  };
}

/** 產出符合 src/debug/recorder.ts 與 src/sim/replay.ts 格式之單筆調參事件。 */
export function createTunableEventForRecorder(
  effectiveFrame: number,
  config: TunablesConfig,
): ReplayTunableEvent {
  const safeFrame = assertSafeInteger(effectiveFrame, 'tunableEvent.frame');
  const cloned = clonePlainData(config);
  validateTunablesConfig(cloned);
  const configHash = hashConfig(cloned);
  return validateTunableEvent(
    {
      frame: safeFrame,
      config: cloned,
      configHash,
    },
    'tuner.event',
  );
}

/**
 * 套用單一巢狀路徑參數變更（純函式，不修改原 TunerState）：
 * - 驗證 path、nextValue（安全整數與語意範圍）與完整 TunablesConfig；
 * - 立即重新計算 configHash 並產出 ReplayTunableEvent（記錄生效幀號與完整新設定）；
 * - 若數值未變，回傳 changed: false 且不重複寫入 changeHistory。
 */
export function applyTunableChange(
  tuner: TunerState,
  path: string,
  nextValue: number,
  effectiveFrame: number,
): TunerApplyResult {
  const safeFrame = assertSafeInteger(effectiveFrame, 'effectiveFrame');
  if (safeFrame < 0) {
    throw new Error(`調參生效幀號不可為負數，實際值：${safeFrame}`);
  }
  const safeValue = assertSafeInteger(nextValue, path);

  const { config: candidateConfig, previousValue } = setTunableValueOnClone(
    tuner.currentConfig,
    path,
    safeValue,
  );
  validateTunableFieldSemantics(path, safeValue, candidateConfig);
  validateTunablesConfig(candidateConfig);

  const nextHash = hashConfig(candidateConfig);
  const event = createTunableEventForRecorder(safeFrame, candidateConfig);
  const changed = previousValue !== safeValue;

  if (!changed) {
    return {
      state: tuner,
      event,
      changed: false,
      path,
      previousValue,
      nextValue: safeValue,
    };
  }

  return {
    state: {
      ...tuner,
      currentConfig: candidateConfig,
      currentConfigHash: nextHash,
      changeHistory: [...tuner.changeHistory, event],
    },
    event,
    changed: true,
    path,
    previousValue,
    nextValue: safeValue,
  };
}

/** 將目前調參狀態重置回預設設定，並產生對應的 ReplayTunableEvent。 */
export function resetTunerToDefault(
  tuner: TunerState,
  effectiveFrame: number,
): TunerResetResult {
  const safeFrame = assertSafeInteger(effectiveFrame, 'effectiveFrame');
  if (safeFrame < 0) {
    throw new Error(`重置調參生效幀號不可為負數，實際值：${safeFrame}`);
  }

  const restored = clonePlainData(tuner.defaultConfig);
  validateTunablesConfig(restored);
  const restoredHash = hashConfig(restored);
  const event = createTunableEventForRecorder(safeFrame, restored);
  const changed = tuner.currentConfigHash !== restoredHash;

  if (!changed) {
    return {
      state: tuner,
      event,
      changed: false,
    };
  }

  return {
    state: {
      ...tuner,
      currentConfig: restored,
      currentConfigHash: restoredHash,
      changeHistory: [...tuner.changeHistory, event],
    },
    event,
    changed: true,
  };
}

/** 檢查指定路徑的目前值是否已偏離預設設定。 */
export function isTunableModified(tuner: TunerState, path: string): boolean {
  return (
    getTunableValueByPath(tuner.currentConfig, path) !==
    getTunableValueByPath(tuner.defaultConfig, path)
  );
}

/**
 * 將目前 TunablesConfig 匯出為 LF 換行（\n）之標準 JSON 字串（純函式，相容 .gitattributes）。
 */
export function exportTunablesJson(config: TunablesConfig, pretty = true): string {
  validateTunablesConfig(config);
  const raw = pretty
    ? JSON.stringify(config, null, JSON_INDENT_SPACES)
    : JSON.stringify(config);
  return `${normalizeLineEndings(raw)}\n`;
}

/** 瀏覽器輔助：將目前設定以 JSON 檔案形式下載。 */
export function downloadTunablesJson(
  config: TunablesConfig,
  filename = 'tunables.json',
): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    throw new Error('downloadTunablesJson 僅能於瀏覽器環境呼叫');
  }
  const jsonText = exportTunablesJson(config, true);
  const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(objectUrl);
}

/** 瀏覽器輔助：將目前設定 JSON 複製到剪貼簿，成功回傳 true，不支援或失敗回傳 false。 */
export async function copyTunablesJsonToClipboard(
  config: TunablesConfig,
): Promise<boolean> {
  const jsonText = exportTunablesJson(config, true);
  if (
    typeof navigator === 'undefined' ||
    navigator.clipboard === undefined ||
    typeof navigator.clipboard.writeText !== 'function'
  ) {
    return false;
  }
  try {
    await navigator.clipboard.writeText(jsonText);
    return true;
  } catch {
    return false;
  }
}
