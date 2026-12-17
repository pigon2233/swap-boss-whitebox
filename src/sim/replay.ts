// src/sim/replay.ts｜輸入錄製格式、驗證與確定性重播執行器（GDD 第 9.2、9.4、10.9 節）。
// 硬規則：
// - 純整數模擬層，禁用浮點數、非確定性隨機、系統時鐘、瀏覽器全域物件與物件字串化雜湊。
// - 狀態雜湊與設定檔雜湊一律使用 src/sim/hash.ts，不另建任何雜湊實作。
// - 錄製格式包含每幀輸入位元遮罩清單、設定檔雜湊、隨機種子與調參事件（生效幀號＋新設定內容）。

import {
  canonicalizeJsonValue,
  normalizeLineEndings,
  validateTunablesConfig,
  type TunablesConfig,
} from './config';
import type { DamageSource } from './damage';
import { assertSafeInteger } from './fixed';
import { hashConfig, hashSimState, isValidHashHex } from './hash';
import { assertInputMask, type InputMask } from './input';
import {
  extractStateTransitions,
  formatStateTransitionLines,
  type SimEvent,
  type StateTransitionLogEntry,
} from './log';
import {
  assertSimStateIntegers,
  createInitialSimState,
  type SimState,
  type SpawnPoint,
} from './state';
import { step, type StepOptions } from './step';
import type { WorldData } from './world';

/** 輸入錄製格式版本（結構常數）。 */
export const REPLAY_FORMAT_VERSION = 1;

/** 起始狀態雜湊不一致時的幀索引標記（結構常數）。 */
export const INITIAL_HASH_MISMATCH_INDEX = -1;

/** 錄製期間的單筆調參事件：生效幀號＋新設定內容（GDD 第 10.9 節）。 */
export interface ReplayTunableEvent {
  /** 調參開始生效的模擬幀號（於該幀呼叫 step 前套用，非負整數）。 */
  readonly frame: number;
  /** 該幀起套用的完整新設定內容。 */
  readonly config: TunablesConfig;
  /** 新設定內容的正規化雜湊（選填；提供時會驗證與 hashConfig(config) 一致）。 */
  readonly configHash?: string;
}

/** 確定性重播紀錄格式（GDD 第 9.2、10.9 節）。 */
export interface ReplayRecord {
  readonly version: number;
  readonly seed: number;
  readonly configHash: string;
  readonly spawn?: SpawnPoint;
  readonly inputs: readonly InputMask[];
  readonly tunableEvents: readonly ReplayTunableEvent[];
  /** 可選：錄製當下起始狀態雜湊（frame 0 步進前）。 */
  readonly initialHash?: string;
  /** 可選：錄製當下逐幀狀態雜湊（長度等於 inputs.length）。 */
  readonly frameHashes?: readonly string[];
}

/** 建立 ReplayRecord 的參數。 */
export interface CreateReplayRecordParams {
  readonly seed: number;
  readonly configHash: string;
  readonly spawn?: SpawnPoint;
  readonly inputs: readonly InputMask[];
  readonly tunableEvents?: readonly ReplayTunableEvent[];
  readonly initialHash?: string;
  readonly frameHashes?: readonly string[];
}

/** 重播執行選項。 */
export interface ReplayRunOptions {
  /** 白盒世界資料（傳給 step 的 options.world）。 */
  readonly world?: WorldData;
  /** 可選的每幀假傷害來源注入函式（供單元測試注入傷害來源，不依賴後續系統）。 */
  readonly getDamageSources?: (
    frame: number,
    state: SimState,
  ) => readonly DamageSource[] | undefined;
  /** 可選的起始模擬狀態；未提供時由 createInitialSimState(initialConfig, record.seed, spawn, world) 建立。 */
  readonly initialState?: SimState;
  /** 是否嚴格驗證 initialConfig 雜湊必等於 record.configHash（預設 true）。 */
  readonly verifyConfigHash?: boolean;
  /** 是否保留每一幀步進後的完整 SimState 快照（預設 false）。 */
  readonly captureStates?: boolean;
}

/** 單幀雜湊比對不一致紀錄。 */
export interface ReplayFrameMismatch {
  /** -1 代表 initialHash 不一致；0..N-1 代表第 i 幀步進後雜湊不一致。 */
  readonly frameIndex: number;
  readonly expectedHash: string;
  readonly actualHash: string;
}

/** 確定性重播完整結果。 */
export interface ReplayRunResult {
  readonly seed: number;
  readonly initialConfigHash: string;
  readonly finalConfigHash: string;
  readonly initialState: SimState;
  readonly finalState: SimState;
  readonly initialHash: string;
  /** 逐幀狀態雜湊（由 src/sim/hash.ts 的 hashSimState 計算，長度等於 inputs.length）。 */
  readonly frameHashes: readonly string[];
  /** 全部狀態轉換日誌紀錄。 */
  readonly transitions: readonly StateTransitionLogEntry[];
  /** 狀態轉換日誌逐行格式化文字（便於重播比對）。 */
  readonly transitionLines: readonly string[];
  /** 全部 step 附加事件（不屬於模擬狀態、不納入雜湊）。 */
  readonly events: readonly SimEvent[];
  /** 重播過程中實際套用的調參事件生效幀號清單。 */
  readonly appliedTunableFrames: readonly number[];
  /** 選填：逐幀完整模擬狀態（僅 captureStates 為 true 時填入）。 */
  readonly states?: readonly SimState[];
}

/** 深拷貝純 JSON 資料結構（純整數／布林／字串／陣列／一般物件，不依賴外部 API）。 */
export function clonePlainData<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      out.push(clonePlainData(value[i]));
    }
    return out as unknown as T;
  }
  const source = value as Record<string, unknown>;
  const copy: Record<string, unknown> = {};
  const keys = Object.keys(source);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    copy[key] = clonePlainData(source[key]);
  }
  return copy as T;
}

/** 驗證並複製單筆調參事件。 */
export function validateTunableEvent(
  raw: unknown,
  label = 'tunableEvent',
): ReplayTunableEvent {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${label} 必須為物件`);
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.frame !== 'number') {
    throw new Error(`${label}.frame 必須為整數`);
  }
  const frame = assertSafeInteger(obj.frame, `${label}.frame`);
  if (frame < 0) {
    throw new Error(`${label}.frame 不可為負數，實際值：${frame}`);
  }
  if (obj.config === null || typeof obj.config !== 'object' || Array.isArray(obj.config)) {
    throw new Error(`${label}.config 必須為設定物件`);
  }
  const clonedConfig = clonePlainData(obj.config as TunablesConfig);
  validateTunablesConfig(clonedConfig);
  const computedHash = hashConfig(clonedConfig);

  if (obj.configHash !== undefined) {
    if (!isValidHashHex(obj.configHash)) {
      throw new Error(`${label}.configHash 格式不合法：${String(obj.configHash)}`);
    }
    if (obj.configHash !== computedHash) {
      throw new Error(
        `${label}.configHash 與設定內容不符：預期 ${computedHash}，實際 ${obj.configHash}`,
      );
    }
  }

  return {
    frame,
    config: clonedConfig,
    configHash: computedHash,
  };
}

/** 驗證並深拷貝整份重播紀錄。 */
export function validateReplayRecord(raw: unknown): ReplayRecord {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('ReplayRecord 必須為物件');
  }
  const obj = raw as Record<string, unknown>;

  if (typeof obj.version !== 'number') {
    throw new Error('ReplayRecord.version 必須為整數');
  }
  const version = assertSafeInteger(obj.version, 'ReplayRecord.version');
  if (version !== REPLAY_FORMAT_VERSION) {
    throw new Error(
      `不支援的 ReplayRecord 版本：${version}（目前僅支援版本 ${REPLAY_FORMAT_VERSION}）`,
    );
  }

  if (typeof obj.seed !== 'number') {
    throw new Error('ReplayRecord.seed 必須為整數');
  }
  const seed = assertSafeInteger(obj.seed, 'ReplayRecord.seed');

  if (!isValidHashHex(obj.configHash)) {
    throw new Error(`ReplayRecord.configHash 格式不合法：${String(obj.configHash)}`);
  }
  const configHash = obj.configHash;

  let spawn: SpawnPoint | undefined;
  if (obj.spawn !== undefined) {
    if (obj.spawn === null || typeof obj.spawn !== 'object' || Array.isArray(obj.spawn)) {
      throw new Error('ReplayRecord.spawn 必須為座標物件');
    }
    const rawSpawn = obj.spawn as Record<string, unknown>;
    if (typeof rawSpawn.x !== 'number' || typeof rawSpawn.y !== 'number') {
      throw new Error('ReplayRecord.spawn.x 與 spawn.y 必須為整數');
    }
    spawn = {
      x: assertSafeInteger(rawSpawn.x, 'ReplayRecord.spawn.x'),
      y: assertSafeInteger(rawSpawn.y, 'ReplayRecord.spawn.y'),
    };
  }

  if (!Array.isArray(obj.inputs)) {
    throw new Error('ReplayRecord.inputs 必須為陣列');
  }
  const inputs: InputMask[] = [];
  for (let i = 0; i < obj.inputs.length; i++) {
    const item: unknown = obj.inputs[i];
    if (typeof item !== 'number') {
      throw new Error(`ReplayRecord.inputs[${i}] 必須為整數輸入遮罩`);
    }
    inputs.push(assertInputMask(item, `ReplayRecord.inputs[${i}]`));
  }

  if (!Array.isArray(obj.tunableEvents)) {
    throw new Error('ReplayRecord.tunableEvents 必須為陣列');
  }
  const tunableEvents: ReplayTunableEvent[] = [];
  let prevEventFrame = 0;
  for (let i = 0; i < obj.tunableEvents.length; i++) {
    const validated = validateTunableEvent(
      obj.tunableEvents[i],
      `ReplayRecord.tunableEvents[${i}]`,
    );
    if (i > 0 && validated.frame < prevEventFrame) {
      throw new Error(
        `ReplayRecord.tunableEvents 必須依生效幀號非遞減排列：第 ${i} 筆為 ${validated.frame}，前一筆為 ${prevEventFrame}`,
      );
    }
    prevEventFrame = validated.frame;
    tunableEvents.push(validated);
  }

  let initialHash: string | undefined;
  if (obj.initialHash !== undefined) {
    if (!isValidHashHex(obj.initialHash)) {
      throw new Error(`ReplayRecord.initialHash 格式不合法：${String(obj.initialHash)}`);
    }
    initialHash = obj.initialHash;
  }

  let frameHashes: string[] | undefined;
  if (obj.frameHashes !== undefined) {
    if (!Array.isArray(obj.frameHashes)) {
      throw new Error('ReplayRecord.frameHashes 必須為陣列');
    }
    if (obj.frameHashes.length !== inputs.length) {
      throw new Error(
        `ReplayRecord.frameHashes 長度（${obj.frameHashes.length}）必須等於 inputs 長度（${inputs.length}）`,
      );
    }
    frameHashes = [];
    for (let i = 0; i < obj.frameHashes.length; i++) {
      const h: unknown = obj.frameHashes[i];
      if (!isValidHashHex(h)) {
        throw new Error(`ReplayRecord.frameHashes[${i}] 格式不合法：${String(h)}`);
      }
      frameHashes.push(h);
    }
  }

  const record: ReplayRecord = {
    version,
    seed,
    configHash,
    ...(spawn !== undefined ? { spawn } : {}),
    inputs,
    tunableEvents,
    ...(initialHash !== undefined ? { initialHash } : {}),
    ...(frameHashes !== undefined ? { frameHashes } : {}),
  };

  return record;
}

/** 建立並驗證一份不可變的 ReplayRecord。 */
export function createReplayRecord(params: CreateReplayRecordParams): ReplayRecord {
  return validateReplayRecord({
    version: REPLAY_FORMAT_VERSION,
    seed: params.seed,
    configHash: params.configHash,
    spawn: params.spawn,
    inputs: params.inputs,
    tunableEvents: params.tunableEvents ?? [],
    initialHash: params.initialHash,
    frameHashes: params.frameHashes,
  });
}

/** 從 JSON 字串解析並驗證 ReplayRecord（自動正規化換行）。 */
export function parseReplayRecordJson(rawJson: string): ReplayRecord {
  const parsed: unknown = JSON.parse(normalizeLineEndings(rawJson));
  return validateReplayRecord(parsed);
}

/**
 * 將 ReplayRecord 序列化為確定性的正規化 JSON 字串（排序鍵、LF 換行）。
 * 直接複用 config.ts 的純函式序列化器，不依賴外部環境格式化差異。
 */
export function serializeReplayRecord(record: ReplayRecord): string {
  const validated = validateReplayRecord(record);
  return canonicalizeJsonValue(validated);
}

/**
 * 以錄製紀錄驅動 step 進行確定性重播，逐幀使用 src/sim/hash.ts 計算狀態雜湊。
 * 調參事件依生效幀號在該幀步進前套用，與實際錄製期間的即時調參行為一致（GDD 第 10.9 節）。
 */
export function replaySimulation(
  record: ReplayRecord,
  initialConfig: TunablesConfig,
  options?: ReplayRunOptions,
): ReplayRunResult {
  const validatedRecord = validateReplayRecord(record);
  validateTunablesConfig(initialConfig);

  const initialConfigHash = hashConfig(initialConfig);
  const shouldVerifyConfigHash = options?.verifyConfigHash !== false;
  if (shouldVerifyConfigHash && initialConfigHash !== validatedRecord.configHash) {
    throw new Error(
      `重播起始設定檔雜湊不符：紀錄預期 ${validatedRecord.configHash}，實際設定為 ${initialConfigHash}`,
    );
  }

  const world = options?.world;
  const getDamageSources = options?.getDamageSources;
  const captureStates = options?.captureStates === true;

  let currentState: SimState;
  if (options?.initialState !== undefined) {
    assertSimStateIntegers(options.initialState);
    currentState = options.initialState;
  } else {
    currentState = createInitialSimState(
      initialConfig,
      validatedRecord.seed,
      validatedRecord.spawn ?? { x: 0, y: 0 },
      world,
    );
  }

  const initialStateSnapshot = currentState;
  const initialHash = hashSimState(currentState);

  let activeConfig: TunablesConfig = initialConfig;
  let tunableCursor = 0;
  const tunableEvents = validatedRecord.tunableEvents;

  const frameHashes: string[] = [];
  const transitions: StateTransitionLogEntry[] = [];
  const allEvents: SimEvent[] = [];
  const appliedTunableFrames: number[] = [];
  const capturedStates: SimState[] | undefined = captureStates ? [] : undefined;

  for (let i = 0; i < validatedRecord.inputs.length; i++) {
    const currentFrame = currentState.frame;

    // 依生效幀號於該幀步進前套用所有已到期之調參事件（同幀多筆按順序覆蓋，最後一筆生效）
    while (
      tunableCursor < tunableEvents.length &&
      tunableEvents[tunableCursor].frame <= currentFrame
    ) {
      const ev = tunableEvents[tunableCursor];
      activeConfig = ev.config;
      appliedTunableFrames.push(ev.frame);
      tunableCursor += 1;
    }

    const damageSources =
      getDamageSources !== undefined ? getDamageSources(currentFrame, currentState) : undefined;
    const stepOptions: StepOptions = {
      ...(world !== undefined ? { world } : {}),
      ...(damageSources !== undefined ? { damageSources } : {}),
    };

    const result = step(currentState, validatedRecord.inputs[i], activeConfig, stepOptions);
    currentState = result.state;

    // 逐幀以全專案唯一雜湊實作（src/sim/hash.ts）計算狀態雜湊
    frameHashes.push(hashSimState(currentState));

    if (capturedStates !== undefined) {
      capturedStates.push(currentState);
    }

    for (let j = 0; j < result.events.length; j++) {
      allEvents.push(result.events[j]);
    }
    const frameTransitions = extractStateTransitions(result.events);
    for (let j = 0; j < frameTransitions.length; j++) {
      transitions.push(frameTransitions[j]);
    }
  }

  const finalConfigHash = hashConfig(activeConfig);
  const transitionLines = formatStateTransitionLines(transitions);

  return {
    seed: validatedRecord.seed,
    initialConfigHash,
    finalConfigHash,
    initialState: initialStateSnapshot,
    finalState: currentState,
    initialHash,
    frameHashes,
    transitions,
    transitionLines,
    events: allEvents,
    appliedTunableFrames,
    ...(capturedStates !== undefined ? { states: capturedStates } : {}),
  };
}

/** 比對預期雜湊與實際重播雜湊，回傳全部不一致之處（空陣列表示完全一致）。 */
export function verifyReplayHashes(
  expectedInitialHash: string | undefined,
  expectedFrameHashes: readonly string[],
  actualInitialHash: string,
  actualFrameHashes: readonly string[],
): readonly ReplayFrameMismatch[] {
  const mismatches: ReplayFrameMismatch[] = [];

  if (expectedInitialHash !== undefined && expectedInitialHash !== actualInitialHash) {
    mismatches.push({
      frameIndex: INITIAL_HASH_MISMATCH_INDEX,
      expectedHash: expectedInitialHash,
      actualHash: actualInitialHash,
    });
  }

  const maxLen =
    expectedFrameHashes.length >= actualFrameHashes.length
      ? expectedFrameHashes.length
      : actualFrameHashes.length;

  for (let i = 0; i < maxLen; i++) {
    const expected = i < expectedFrameHashes.length ? expectedFrameHashes[i] : '<missing>';
    const actual = i < actualFrameHashes.length ? actualFrameHashes[i] : '<missing>';
    if (expected !== actual) {
      mismatches.push({
        frameIndex: i,
        expectedHash: expected,
        actualHash: actual,
      });
    }
  }

  return mismatches;
}

/** 檢查兩次重播結果的起始雜湊、逐幀狀態雜湊與狀態轉換日誌逐行內容是否完全一致。 */
export function isReplayRunIdentical(runA: ReplayRunResult, runB: ReplayRunResult): boolean {
  if (runA.initialHash !== runB.initialHash) {
    return false;
  }
  if (runA.frameHashes.length !== runB.frameHashes.length) {
    return false;
  }
  for (let i = 0; i < runA.frameHashes.length; i++) {
    if (runA.frameHashes[i] !== runB.frameHashes[i]) {
      return false;
    }
  }
  if (runA.transitionLines.length !== runB.transitionLines.length) {
    return false;
  }
  for (let i = 0; i < runA.transitionLines.length; i++) {
    if (runA.transitionLines[i] !== runB.transitionLines[i]) {
      return false;
    }
  }
  return true;
}
