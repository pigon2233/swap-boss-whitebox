// src/debug/recorder.ts｜輸入錄製器、調參事件紀錄與重播 JSON 匯出／匯入比對工具（GDD 第 9.2、9.4、10.9 節）。
// 只讀取模擬層純函式與型別，絕不修改模擬狀態；供測試、T-13 即時調參與 T-14 瀏覽器操作介面共接。

import { normalizeLineEndings, validateTunablesConfig, type TunablesConfig } from '../sim/config';
import { assertSafeInteger } from '../sim/fixed';
import { hashConfig, hashSimState } from '../sim/hash';
import { assertInputMask, type InputMask } from '../sim/input';
import {
  clonePlainData,
  createReplayRecord,
  parseReplayRecordJson,
  replaySimulation,
  validateReplayRecord,
  verifyReplayHashes,
  type ReplayFrameMismatch,
  type ReplayRecord,
  type ReplayRunOptions,
  type ReplayRunResult,
  type ReplayTunableEvent,
} from '../sim/replay';
import { assertSimStateIntegers, type SimState, type SpawnPoint } from '../sim/state';

/** 開始錄製時的起始參數。 */
export interface StartRecordingOptions {
  readonly seed: number;
  readonly config: TunablesConfig;
  readonly spawn?: SpawnPoint;
  /** 可選：若提供起始模擬狀態，會以 hashSimState 記錄 initialHash 供重播比對。 */
  readonly initialState?: SimState;
}

/** 錄製器唯讀狀態摘要（供除錯介面顯示）。 */
export interface RecorderStatus {
  readonly recording: boolean;
  readonly frameCount: number;
  readonly tunableEventCount: number;
  readonly seed: number | null;
  readonly configHash: string | null;
}

/** 重播驗證報告（供單元測試與 T-14 瀏覽器介面顯示逐幀雜湊比對結果）。 */
export interface ReplayVerificationReport {
  /** 是否與紀錄內保存之雜湊完全一致（若紀錄未附 frameHashes 則以 initialHash 比對或視為無預期基準）。 */
  readonly matched: boolean;
  /** 是否具備可比對之預期雜湊（至少包含 initialHash 或 frameHashes）。 */
  readonly hasExpectedHashes: boolean;
  readonly mismatches: readonly ReplayFrameMismatch[];
  readonly run: ReplayRunResult;
}

/**
 * 即時輸入與調參事件錄製器。
 * 記錄：每幀輸入位元遮罩清單、起始設定檔雜湊、隨機種子、調參事件（生效幀號＋新設定內容），
 * 並可同步記錄逐幀狀態雜湊（使用 src/sim/hash.ts 唯一雜湊實作）以驗證重播一致性。
 */
export class InputRecorder {
  private recording = false;
  private seed: number | null = null;
  private configHash: string | null = null;
  private spawn: SpawnPoint | undefined = undefined;
  private initialHash: string | undefined = undefined;
  private inputs: InputMask[] = [];
  private tunableEvents: ReplayTunableEvent[] = [];
  private frameHashes: string[] = [];
  private hasCompleteFrameHashes = true;
  private lastRecord: ReplayRecord | null = null;

  /** 開始一段新的錄製（重設暫存緩衝）。 */
  start(options: StartRecordingOptions): void {
    const safeSeed = assertSafeInteger(options.seed, 'recorder.seed');
    validateTunablesConfig(options.config);

    let safeSpawn: SpawnPoint | undefined;
    if (options.spawn !== undefined) {
      safeSpawn = {
        x: assertSafeInteger(options.spawn.x, 'recorder.spawn.x'),
        y: assertSafeInteger(options.spawn.y, 'recorder.spawn.y'),
      };
    }

    let computedInitialHash: string | undefined;
    if (options.initialState !== undefined) {
      assertSimStateIntegers(options.initialState);
      computedInitialHash = hashSimState(options.initialState);
    }

    this.recording = true;
    this.seed = safeSeed;
    this.configHash = hashConfig(options.config);
    this.spawn = safeSpawn;
    this.initialHash = computedInitialHash;
    this.inputs = [];
    this.tunableEvents = [];
    this.frameHashes = [];
    this.hasCompleteFrameHashes = true;
  }

  /**
   * 錄入單幀輸入位元遮罩。
   * 若同時傳入該幀 step 後之新狀態，會同步以 hashSimState 記錄該幀雜湊供後續重播比對。
   */
  recordFrame(inputMask: InputMask, stateAfterStep?: SimState): void {
    if (!this.recording) {
      throw new Error('錄製器尚未啟動，請先呼叫 start()');
    }
    const safeMask = assertInputMask(inputMask, 'recorder.inputMask');
    this.inputs.push(safeMask);

    if (stateAfterStep !== undefined && this.hasCompleteFrameHashes) {
      assertSimStateIntegers(stateAfterStep);
      this.frameHashes.push(hashSimState(stateAfterStep));
    } else {
      this.hasCompleteFrameHashes = false;
    }
  }

  /**
   * 錄入一筆調參事件（生效幀號＋新設定內容，GDD 第 10.9 節）。
   * 生效幀號必須為非負整數且不得小於前一筆已錄入的調參事件幀號。
   */
  recordTunableChange(effectiveFrame: number, newConfig: TunablesConfig): void {
    if (!this.recording) {
      throw new Error('錄製器尚未啟動，請先呼叫 start()');
    }
    const safeFrame = assertSafeInteger(effectiveFrame, 'recorder.tunableEvent.frame');
    if (safeFrame < 0) {
      throw new Error(`調參事件生效幀號不可為負數，實際值：${safeFrame}`);
    }
    if (
      this.tunableEvents.length > 0 &&
      safeFrame < this.tunableEvents[this.tunableEvents.length - 1].frame
    ) {
      throw new Error(
        `調參事件生效幀號必須非遞減：目前 ${safeFrame}，前一筆 ${this.tunableEvents[this.tunableEvents.length - 1].frame}`,
      );
    }

    const clonedConfig = clonePlainData(newConfig);
    validateTunablesConfig(clonedConfig);
    this.tunableEvents.push({
      frame: safeFrame,
      config: clonedConfig,
      configHash: hashConfig(clonedConfig),
    });
  }

  /** 便利方法：以「目前尚未錄入的下一幀索引」作為生效幀號錄入調參事件。 */
  recordTunableChangeAtNextFrame(newConfig: TunablesConfig): void {
    this.recordTunableChange(this.inputs.length, newConfig);
  }

  /** 停止錄製並輸出不可變的 ReplayRecord。 */
  stop(): ReplayRecord {
    if (!this.recording || this.seed === null || this.configHash === null) {
      throw new Error('錄製器目前未在錄製中');
    }

    const includeFrameHashes =
      this.hasCompleteFrameHashes && this.frameHashes.length === this.inputs.length;

    const record = createReplayRecord({
      seed: this.seed,
      configHash: this.configHash,
      spawn: this.spawn,
      inputs: this.inputs,
      tunableEvents: this.tunableEvents,
      initialHash: this.initialHash,
      ...(includeFrameHashes ? { frameHashes: this.frameHashes } : {}),
    });

    this.recording = false;
    this.lastRecord = record;
    return record;
  }

  /** 取得目前錄製狀態摘要。 */
  getStatus(): RecorderStatus {
    return {
      recording: this.recording,
      frameCount: this.inputs.length,
      tunableEventCount: this.tunableEvents.length,
      seed: this.seed,
      configHash: this.configHash,
    };
  }

  /** 取得最近一次停止錄製所產出的 ReplayRecord（尚未錄製過時回傳 null）。 */
  getLastRecord(): ReplayRecord | null {
    return this.lastRecord;
  }
}

const JSON_INDENT_SPACES = 2;

/** 將 ReplayRecord 匯出為 LF 換行之標準 JSON 字串（供下載或存檔）。 */
export function exportReplayJson(record: ReplayRecord, pretty = true): string {
  const validated = validateReplayRecord(record);
  const raw = pretty
    ? JSON.stringify(validated, null, JSON_INDENT_SPACES)
    : JSON.stringify(validated);
  return `${normalizeLineEndings(raw)}\n`;
}

/** 從匯出的 JSON 字串載入並驗證 ReplayRecord。 */
export function importReplayJson(rawJson: string): ReplayRecord {
  return parseReplayRecordJson(rawJson);
}

/**
 * 載入並重播一份 ReplayRecord，若紀錄內含錄製時雜湊（initialHash / frameHashes），
 * 逐幀比對並回傳完整驗證報告。
 */
export function verifyReplayRecord(
  record: ReplayRecord,
  initialConfig: TunablesConfig,
  options?: ReplayRunOptions,
): ReplayVerificationReport {
  const validated = validateReplayRecord(record);
  const run = replaySimulation(validated, initialConfig, options);

  const hasInitial = validated.initialHash !== undefined;
  const hasFrames = validated.frameHashes !== undefined;
  const hasExpectedHashes = hasInitial || hasFrames;

  if (!hasExpectedHashes) {
    return {
      matched: true,
      hasExpectedHashes: false,
      mismatches: [],
      run,
    };
  }

  const expectedFrameHashes = validated.frameHashes ?? run.frameHashes;
  const mismatches = verifyReplayHashes(
    validated.initialHash,
    expectedFrameHashes,
    run.initialHash,
    run.frameHashes,
  );

  return {
    matched: mismatches.length === 0,
    hasExpectedHashes: true,
    mismatches,
    run,
  };
}
