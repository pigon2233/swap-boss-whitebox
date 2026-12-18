// src/sim/config.ts｜參數檔型別定義、整數驗證與正規化 JSON 序列化（GDD 第 9.2、9.4、10.9 節）。

import { assertAllIntegers, assertSafeInteger } from './fixed';

export interface Size2D {
  readonly width: number;
  readonly height: number;
}

export interface TunablesConfig {
  readonly meta: {
    readonly fps: number;
    readonly fixedPointScale: number;
    readonly note: string;
  };
  readonly player: {
    readonly hitbox: Size2D;
    readonly hp: number;
    readonly move: {
      readonly maxRunSpeed: number;
      readonly groundAccel: number;
      readonly groundDecel: number;
      readonly airAccel: number;
      readonly airDecel: number;
      readonly gravity: number;
      readonly maxFallSpeed: number;
      readonly jumpVelocity: number;
      readonly jumpCutVelocity: number;
      readonly wallSlideMaxFallSpeed: number;
      readonly wallJumpHorizontalVelocity: number;
      readonly wallJumpVerticalVelocity: number;
      readonly wallJumpInputLockFrames: number;
    };
  };
  readonly input: {
    readonly bufferFrames: number;
    readonly coyoteFrames: number;
  };
  readonly melee: {
    readonly comboLength: number;
    readonly startupFrames: number;
    readonly activeFrames: number;
    readonly recoveryFrames: number;
    readonly hitboxHorizontal: Size2D;
    readonly hitboxUp: Size2D;
    readonly hitboxDown: Size2D;
    readonly damagePerCombo: readonly number[];
    readonly downHitBounceVelocity: number;
  };
  readonly dash: {
    readonly iDash: {
      readonly startupFrames: number;
      readonly activeFrames: number;
      readonly recoveryFrames: number;
      readonly cooldownFrames: number;
      readonly speed: number;
      readonly invulnFrames: number;
    };
    readonly normalDash: {
      readonly startupFrames: number;
      readonly activeFrames: number;
      readonly recoveryFrames: number;
      readonly cooldownFrames: number;
      readonly speed: number;
      readonly airUses: number;
    };
    readonly endSpeedCap: number;
  };
  readonly marker: {
    readonly placeStartupFrames: number;
    readonly placeRecoveryFrames: number;
    readonly cooldownFrames: number;
    readonly maxCount: number;
    readonly usesLeft: number;
  };
  readonly swap: {
    readonly teleportFrames: number;
    readonly teleportHitboxSplitFrames: number;
    readonly intervalFrames: number;
    readonly pushOutMaxDistance: number;
  };
  readonly damage: {
    readonly hurtStunFrames: number;
    readonly hitInvulnFrames: number;
    readonly knockbackHorizontalSpeed: number;
    readonly knockbackVerticalSpeed: number;
    readonly bossKeyMoveDamage: number;
  };
  readonly boss: {
    readonly hitbox: Size2D;
    readonly hp: number;
    readonly spawnX: number;
    readonly openingWaitFrames: number;
    readonly scheduleWeights: readonly number[];
    readonly moves: {
      readonly floorSweep: {
        readonly telegraphFrames: number;
        readonly activeFrames: number;
        readonly recoveryFrames: number;
        readonly hitboxHeight: number;
        readonly damage: number;
      };
      readonly tripleCharge: {
        readonly telegraphFrames: number;
        readonly hitCount: number;
        readonly activeFramesPerHit: number;
        readonly gapFramesBetweenHits: number;
        readonly recoveryFrames: number;
        readonly hitbox: Size2D;
        readonly dashSpeed: number;
        readonly damagePerHit: number;
      };
      readonly markerEraser: {
        readonly telegraphFrames: number;
        readonly activeFrames: number;
        readonly recoveryFrames: number;
        readonly radius: number;
        readonly damage: number;
      };
      readonly trapDrop: {
        readonly telegraphFrames: number;
        readonly activeFrames: number;
        readonly recoveryFrames: number;
        readonly hitbox: Size2D;
        readonly damage: number;
      };
      readonly ultimateRecovery: {
        readonly telegraphFrames: number;
        readonly activeFrames: number;
        readonly recoveryFrames: number;
        readonly damage: number;
      };
    };
  };
  readonly whitebox: {
    readonly chainHitWindowFrames: number;
    readonly deathResetFrames: number;
    readonly h1BatchRounds: number;
  };
  /** 打擊頓幀與回饋設定（T-11B，全正整數）。 */
  readonly feedback: {
    readonly hitstopMeleeFrames: number;
    readonly hitstopFinisherFrames: number;
    readonly hitstopHurtFrames: number;
    readonly cameraZoomPercent: number;
  };
  /** 白盒房間幾何（T-07）：房間邊界、地面、2 座不同高度平台與左右實心牆（定點整數，y 軸向下為正）。 */
  readonly room: {
    readonly bounds: RectConfig;
    readonly floor: RectConfig;
    readonly platforms: readonly RectConfig[];
    readonly walls: readonly RectConfig[];
  };
}

/** 靜態地形矩形（定點整數座標，1px = 256 單位；y 軸向下為正）。 */
export interface RectConfig {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** 將字串內所有換行符（CRLF / CR）正規化為 LF（\n）。 */
export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/** 依 UTF-16 字碼順序比較字串（避免受作業系統語系影響）。 */
function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

const ASCII_CONTROL_LIMIT = 0x20;
const HEX_RADIX = 16;
const UNICODE_HEX_PAD = 4;

/** 以標準 JSON 語法跳脫字串（字串內換行已先正規化為 LF）。 */
function escapeJsonString(raw: string): string {
  const normalized = normalizeLineEndings(raw);
  let out = '"';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    const code = normalized.charCodeAt(i);
    if (ch === '"') {
      out += '\\"';
    } else if (ch === '\\') {
      out += '\\\\';
    } else if (ch === '\b') {
      out += '\\b';
    } else if (ch === '\f') {
      out += '\\f';
    } else if (ch === '\n') {
      out += '\\n';
    } else if (ch === '\r') {
      out += '\\r';
    } else if (ch === '\t') {
      out += '\\t';
    } else if (code < ASCII_CONTROL_LIMIT) {
      out += '\\u' + code.toString(HEX_RADIX).padStart(UNICODE_HEX_PAD, '0');
    } else {
      out += ch;
    }
  }
  out += '"';
  return out;
}

/**
 * 依排序鍵遞迴將任意 JSON 值序列化為正規化字串（無額外空白，換行為 LF）。
 * 供設定檔雜湊使用，完全獨立於鍵順序與縮排格式（GDD 第 10.9 節）。
 */
export function canonicalizeJsonValue(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`設定檔包含非有限數值：${String(value)}`);
    }
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (typeof value === 'string') {
    return escapeJsonString(value);
  }
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (let i = 0; i < value.length; i++) {
      items.push(canonicalizeJsonValue(value[i]));
    }
    return '[' + items.join(',') + ']';
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sortedKeys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort(compareCodeUnits);
    const entries: string[] = [];
    for (let i = 0; i < sortedKeys.length; i++) {
      const key = sortedKeys[i];
      entries.push(`${escapeJsonString(key)}:${canonicalizeJsonValue(record[key])}`);
    }
    return '{' + entries.join(',') + '}';
  }
  throw new Error(`設定檔包含不支援的型別：${typeof value}`);
}

/**
 * 將設定檔（JSON 原文或已解析物件）正規化為「排序鍵 ＋ LF 換行」的標準 JSON 字串。
 */
export function canonicalizeConfig(input: string | unknown): string {
  const parsed: unknown =
    typeof input === 'string' ? JSON.parse(normalizeLineEndings(input)) : input;
  return normalizeLineEndings(canonicalizeJsonValue(parsed));
}

/**
 * 驗證設定檔物件中所有數值皆為安全整數，且基本結構常數合法。
 */
export function validateTunablesConfig(config: TunablesConfig): void {
  assertAllIntegers(config, 'config');
  const fps = assertSafeInteger(config.meta.fps, 'config.meta.fps');
  const scale = assertSafeInteger(config.meta.fixedPointScale, 'config.meta.fixedPointScale');
  if (fps <= 0) {
    throw new Error(`config.meta.fps 必須為正整數，實際值：${fps}`);
  }
  if (scale <= 0) {
    throw new Error(`config.meta.fixedPointScale 必須為正整數，實際值：${scale}`);
  }
  if (config.player.hitbox.width <= 0 || config.player.hitbox.height <= 0) {
    throw new Error('玩家碰撞盒寬高必須為正整數');
  }
  if (config.player.hp <= 0) {
    throw new Error('玩家血量初值必須為正整數');
  }
  if (config.feedback === undefined || config.feedback === null) {
    throw new Error('config.feedback 區塊不可缺少');
  }
  const hitstopMelee = assertSafeInteger(
    config.feedback.hitstopMeleeFrames,
    'config.feedback.hitstopMeleeFrames',
  );
  const hitstopFinisher = assertSafeInteger(
    config.feedback.hitstopFinisherFrames,
    'config.feedback.hitstopFinisherFrames',
  );
  const hitstopHurt = assertSafeInteger(
    config.feedback.hitstopHurtFrames,
    'config.feedback.hitstopHurtFrames',
  );
  const cameraZoomPercent = assertSafeInteger(
    config.feedback.cameraZoomPercent,
    'config.feedback.cameraZoomPercent',
  );
  if (hitstopMelee <= 0) {
    throw new Error(`config.feedback.hitstopMeleeFrames 必須為正整數，實際值：${hitstopMelee}`);
  }
  if (hitstopFinisher <= 0) {
    throw new Error(
      `config.feedback.hitstopFinisherFrames 必須為正整數，實際值：${hitstopFinisher}`,
    );
  }
  if (hitstopHurt <= 0) {
    throw new Error(`config.feedback.hitstopHurtFrames 必須為正整數，實際值：${hitstopHurt}`);
  }
  if (cameraZoomPercent <= 0) {
    throw new Error(
      `config.feedback.cameraZoomPercent 必須為正整數，實際值：${cameraZoomPercent}`,
    );
  }

  // 驗證 Boss 區塊全部整數與語意約束（T-12，GDD 第 10.7 節）
  if (config.boss === undefined || config.boss === null) {
    throw new Error('config.boss 區塊不可缺少');
  }
  if (config.boss.hitbox.width <= 0 || config.boss.hitbox.height <= 0) {
    throw new Error('Boss 碰撞盒寬高必須為正整數');
  }
  if (config.boss.hp <= 0) {
    throw new Error(`config.boss.hp 必須為正整數，實際值：${config.boss.hp}`);
  }
  assertSafeInteger(config.boss.spawnX, 'config.boss.spawnX');
  if (config.boss.openingWaitFrames < 0) {
    throw new Error(
      `config.boss.openingWaitFrames 不可為負數，實際值：${config.boss.openingWaitFrames}`,
    );
  }
  if (config.boss.scheduleWeights.length === 0) {
    throw new Error('config.boss.scheduleWeights 不可為空');
  }
  let totalBossWeight = 0;
  for (let i = 0; i < config.boss.scheduleWeights.length; i++) {
    const w = assertSafeInteger(
      config.boss.scheduleWeights[i],
      `config.boss.scheduleWeights[${i}]`,
    );
    if (w < 0) {
      throw new Error(`config.boss.scheduleWeights[${i}] 不可為負數，實際值：${w}`);
    }
    totalBossWeight += w;
  }
  if (totalBossWeight <= 0) {
    throw new Error('config.boss.scheduleWeights 總權重必須大於 0');
  }
  if (config.boss.moves.tripleCharge.hitCount <= 0) {
    throw new Error(
      `config.boss.moves.tripleCharge.hitCount 必須為正整數，實際值：${config.boss.moves.tripleCharge.hitCount}`,
    );
  }
  if (config.boss.moves.floorSweep.hitboxHeight <= 0) {
    throw new Error('config.boss.moves.floorSweep.hitboxHeight 必須為正整數');
  }
  if (
    config.boss.moves.tripleCharge.hitbox.width <= 0 ||
    config.boss.moves.tripleCharge.hitbox.height <= 0
  ) {
    throw new Error('config.boss.moves.tripleCharge.hitbox 寬高必須為正整數');
  }
  if (config.boss.moves.tripleCharge.dashSpeed < 0) {
    throw new Error('config.boss.moves.tripleCharge.dashSpeed 不可為負數');
  }
  if (config.boss.moves.markerEraser.radius < 0) {
    throw new Error('config.boss.moves.markerEraser.radius 不可為負數');
  }
  if (
    config.boss.moves.trapDrop.hitbox.width <= 0 ||
    config.boss.moves.trapDrop.hitbox.height <= 0
  ) {
    throw new Error('config.boss.moves.trapDrop.hitbox 寬高必須為正整數');
  }
}

/** 解析並驗證設定檔 JSON 字串。 */
export function parseTunablesJson(rawJson: string): TunablesConfig {
  const parsed = JSON.parse(normalizeLineEndings(rawJson)) as TunablesConfig;
  validateTunablesConfig(parsed);
  return parsed;
}
