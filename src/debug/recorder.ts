// src/debug/recorder.ts｜輸入錄製器、調參事件紀錄與重播 JSON 匯出／匯入比對工具（GDD 第 9.2、9.4、10.9 節）。
// 只讀取模擬層純函式與型別，絕不修改模擬狀態；供測試、T-13 即時調參與 T-14 瀏覽器操作介面共接。

import { normalizeLineEndings, validateTunablesConfig, type TunablesConfig } from '../sim/config';
import { assertSafeInteger } from '../sim/fixed';
import { hashConfig, hashSimState } from '../sim/hash';
import { assertInputMask, type InputMask } from '../sim/input';
import { extractStateTransitions, type StateTransitionLogEntry } from '../sim/log';
import {
  clonePlainData,
  createReplayRecord,
  INITIAL_HASH_MISMATCH_INDEX,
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
import {
  assertSimStateIntegers,
  createInitialSimState,
  type SimState,
  type SpawnPoint,
} from '../sim/state';
import { step } from '../sim/step';
import type { WorldData } from '../sim/world';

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

/** 逐幀重播雜湊比對狀態。 */
export type ReplayHashStatus = 'IDLE' | 'MATCH' | 'MISMATCH';

/** 啟動即時重播控制器之參數。 */
export interface ReplayPlaybackStartOptions {
  readonly record: ReplayRecord;
  readonly initialConfig: TunablesConfig;
  readonly world?: WorldData;
  /** 可選：若提供自訂起始狀態則以該狀態起跑；未提供時依 record.seed 與 record.spawn 建立。 */
  readonly initialState?: SimState;
  /** 是否嚴格驗證 initialConfig 雜湊必等於 record.configHash（預設 true）。 */
  readonly verifyConfigHash?: boolean;
}

/** 即時重播控制器單步推進結果。 */
export interface ReplayPlaybackStepResult {
  readonly frameIndex: number;
  readonly inputMask: InputMask;
  readonly state: SimState;
  readonly activeConfig: TunablesConfig;
  readonly activeConfigHash: string;
  readonly configChanged: boolean;
  readonly appliedTunableEvents: readonly ReplayTunableEvent[];
  readonly transitions: readonly StateTransitionLogEntry[];
  readonly actualHash: string;
  readonly expectedHash: string | null;
  readonly frameMatched: boolean | null;
  readonly completed: boolean;
}

/** 即時重播控制器唯讀狀態摘要（供瀏覽器介面與單元測試讀取）。 */
export interface ReplayPlaybackStatus {
  /** 是否正處於即時重播推進狀態（重播中鍵盤與手動調參應鎖定）。 */
  readonly active: boolean;
  /** 是否已載入一份重播紀錄。 */
  readonly loaded: boolean;
  /** 是否已重播至最後一幀完成。 */
  readonly completed: boolean;
  /** 目前已重播的幀數（0..totalFrames）。 */
  readonly currentFrame: number;
  /** 紀錄總輸入幀數。 */
  readonly totalFrames: number;
  /** 紀錄使用的隨機種子（未載入時為 null）。 */
  readonly seed: number | null;
  /** 紀錄宣稱的起始設定檔雜湊（未載入時為 null）。 */
  readonly expectedConfigHash: string | null;
  /** 目前生效的設定檔雜湊（隨調參事件同步更新；未載入時為 null）。 */
  readonly activeConfigHash: string | null;
  /** 目前已套用的調參事件筆數。 */
  readonly appliedTunableCount: number;
  /** 紀錄總調參事件筆數。 */
  readonly totalTunableCount: number;
  /** 逐幀雜湊比對狀態：IDLE / MATCH / MISMATCH。 */
  readonly hashStatus: ReplayHashStatus;
  /** 紀錄是否包含可比對之預期雜湊（initialHash 或 frameHashes）。 */
  readonly hasExpectedHashes: boolean;
  /** 已完成比對之幀數（對應 frameHashes）。 */
  readonly checkedFrames: number;
  /** 預期總比對幀數（對應 frameHashes.length）。 */
  readonly expectedFrames: number;
  /** 累計不一致筆數（含 initialHash）。 */
  readonly mismatchCount: number;
  /** 首個不一致詳情（無不一致時為 null；frameIndex === -1 代表 initialHash 不一致）。 */
  readonly firstMismatch: ReplayFrameMismatch | null;
}

/**
 * 依錄製檔的 configHash 解析可用的起始設定：
 * 1. 優先比對專案預設設定（config/tunables.json），涵蓋標準錄製與開錄前調參寫入 frame 0 的紀錄；
 * 2. 次之比對目前調參設定（涵蓋使用者於外部以目前參數起錄的紀錄）；
 * 3. 若皆不符則拋出明確錯誤，拒絕在未知起點設定下重播。
 */
export function resolveReplayInitialConfig(
  record: ReplayRecord,
  defaultConfig: TunablesConfig,
  currentConfig: TunablesConfig,
): { readonly config: TunablesConfig; readonly source: 'default' | 'current' } {
  const validatedRecord = validateReplayRecord(record);
  validateTunablesConfig(defaultConfig);
  validateTunablesConfig(currentConfig);

  const defaultHash = hashConfig(defaultConfig);
  if (defaultHash === validatedRecord.configHash) {
    return {
      config: clonePlainData(defaultConfig),
      source: 'default',
    };
  }

  const currentHash = hashConfig(currentConfig);
  if (currentHash === validatedRecord.configHash) {
    return {
      config: clonePlainData(currentConfig),
      source: 'current',
    };
  }

  throw new Error(
    `重播起始設定檔雜湊不符：紀錄預期 ${validatedRecord.configHash}，預設設定為 ${defaultHash}，目前調參設定為 ${currentHash}`,
  );
}

/**
 * 純 TypeScript 即時重播控制器（無 DOM 依賴，供瀏覽器主迴圈與 Vitest 單元測試共用）。
 * 依固定 60Hz 步進節奏由呼叫端逐幀呼叫 stepNext()，精準套用紀錄內之輸入遮罩與調參事件，
 * 並以全專案唯一雜湊實作（src/sim/hash.ts）逐幀驗證 initialHash 與 frameHashes。
 */
export class ReplayPlaybackController {
  private record: ReplayRecord | null = null;
  private world: WorldData | undefined = undefined;
  private state: SimState | null = null;
  private activeConfig: TunablesConfig | null = null;
  private activeConfigHash: string | null = null;
  private tunableCursor = 0;
  private appliedTunableCount = 0;
  private currentFrameIndex = 0;
  private playing = false;
  private completed = false;
  private hashStatus: ReplayHashStatus = 'IDLE';
  private hasExpectedHashes = false;
  private checkedFrames = 0;
  private expectedFrames = 0;
  private mismatchCount = 0;
  private firstMismatch: ReplayFrameMismatch | null = null;

  /** 載入錄製檔並初始化即時重播起點（同步驗證 configHash 與 initialHash）。 */
  start(options: ReplayPlaybackStartOptions): ReplayPlaybackStatus {
    const validatedRecord = validateReplayRecord(options.record);
    const clonedInitialConfig = clonePlainData(options.initialConfig);
    validateTunablesConfig(clonedInitialConfig);

    const initialConfigHash = hashConfig(clonedInitialConfig);
    const shouldVerifyConfigHash = options.verifyConfigHash !== false;
    if (shouldVerifyConfigHash && initialConfigHash !== validatedRecord.configHash) {
      throw new Error(
        `重播起始設定檔雜湊不符：紀錄預期 ${validatedRecord.configHash}，實際設定為 ${initialConfigHash}`,
      );
    }

    let initialState: SimState;
    if (options.initialState !== undefined) {
      assertSimStateIntegers(options.initialState);
      initialState = options.initialState;
    } else {
      initialState = createInitialSimState(
        clonedInitialConfig,
        validatedRecord.seed,
        validatedRecord.spawn ?? { x: 0, y: 0 },
        options.world,
      );
    }

    const actualInitialHash = hashSimState(initialState);
    const hasInitial = validatedRecord.initialHash !== undefined;
    const hasFrames = validatedRecord.frameHashes !== undefined;
    const hasExpected = hasInitial || hasFrames;

    let initialStatus: ReplayHashStatus = 'IDLE';
    let firstMismatch: ReplayFrameMismatch | null = null;
    let mismatchCount = 0;

    if (hasInitial && validatedRecord.initialHash !== actualInitialHash) {
      firstMismatch = {
        frameIndex: INITIAL_HASH_MISMATCH_INDEX,
        expectedHash: validatedRecord.initialHash!,
        actualHash: actualInitialHash,
      };
      mismatchCount = 1;
      initialStatus = 'MISMATCH';
    } else if (hasExpected) {
      initialStatus = 'MATCH';
    }

    this.record = validatedRecord;
    this.world = options.world;
    this.state = initialState;
    this.activeConfig = clonedInitialConfig;
    this.activeConfigHash = initialConfigHash;
    this.tunableCursor = 0;
    this.appliedTunableCount = 0;
    this.currentFrameIndex = 0;
    this.playing = validatedRecord.inputs.length > 0;
    this.completed = validatedRecord.inputs.length === 0;
    this.hashStatus = initialStatus;
    this.hasExpectedHashes = hasExpected;
    this.checkedFrames = 0;
    this.expectedFrames = validatedRecord.frameHashes?.length ?? 0;
    this.mismatchCount = mismatchCount;
    this.firstMismatch = firstMismatch;

    return this.getStatus();
  }

  /** 推進重播 1 個固定模擬幀（套用到期調參 → 執行 step → 逐幀雜湊比對）。 */
  stepNext(): ReplayPlaybackStepResult | null {
    if (
      !this.playing ||
      this.record === null ||
      this.state === null ||
      this.activeConfig === null ||
      this.activeConfigHash === null
    ) {
      return null;
    }

    if (this.currentFrameIndex >= this.record.inputs.length) {
      this.playing = false;
      this.completed = true;
      return null;
    }

    const frameIndex = this.currentFrameIndex;
    const currentFrame = this.state.frame;
    const tunableEvents = this.record.tunableEvents;

    // 依生效幀號於該幀步進前套用所有已到期之調參事件（與 src/sim/replay.ts 行為完全一致）
    let configChanged = false;
    const appliedTunableEvents: ReplayTunableEvent[] = [];
    while (
      this.tunableCursor < tunableEvents.length &&
      tunableEvents[this.tunableCursor].frame <= currentFrame
    ) {
      const ev = tunableEvents[this.tunableCursor];
      this.activeConfig = clonePlainData(ev.config);
      this.activeConfigHash = hashConfig(this.activeConfig);
      this.appliedTunableCount += 1;
      appliedTunableEvents.push(ev);
      configChanged = true;
      this.tunableCursor += 1;
    }

    const inputMask = this.record.inputs[frameIndex];
    const stepResult = step(
      this.state,
      inputMask,
      this.activeConfig,
      this.world !== undefined ? { world: this.world } : undefined,
    );
    this.state = stepResult.state;

    const actualHash = hashSimState(this.state);
    let expectedHash: string | null = null;
    let frameMatched: boolean | null = null;

    if (this.record.frameHashes !== undefined) {
      expectedHash = this.record.frameHashes[frameIndex];
      this.checkedFrames += 1;
      frameMatched = actualHash === expectedHash;
      if (!frameMatched) {
        this.mismatchCount += 1;
        if (this.firstMismatch === null) {
          this.firstMismatch = {
            frameIndex,
            expectedHash,
            actualHash,
          };
        }
        this.hashStatus = 'MISMATCH';
      } else if (this.firstMismatch === null) {
        this.hashStatus = 'MATCH';
      }
    }

    this.currentFrameIndex += 1;
    if (this.currentFrameIndex >= this.record.inputs.length) {
      this.playing = false;
      this.completed = true;
    }

    return {
      frameIndex,
      inputMask,
      state: this.state,
      activeConfig: this.activeConfig,
      activeConfigHash: this.activeConfigHash,
      configChanged,
      appliedTunableEvents,
      transitions: extractStateTransitions(stepResult.events),
      actualHash,
      expectedHash,
      frameMatched,
      completed: this.completed,
    };
  }

  /** 手動停止目前重播（保留已比對進度與雜湊狀態供檢視）。 */
  stop(): ReplayPlaybackStatus {
    this.playing = false;
    return this.getStatus();
  }

  /** 完全重置重播控制器回 IDLE 空閒狀態。 */
  reset(): ReplayPlaybackStatus {
    this.record = null;
    this.world = undefined;
    this.state = null;
    this.activeConfig = null;
    this.activeConfigHash = null;
    this.tunableCursor = 0;
    this.appliedTunableCount = 0;
    this.currentFrameIndex = 0;
    this.playing = false;
    this.completed = false;
    this.hashStatus = 'IDLE';
    this.hasExpectedHashes = false;
    this.checkedFrames = 0;
    this.expectedFrames = 0;
    this.mismatchCount = 0;
    this.firstMismatch = null;
    return this.getStatus();
  }

  /** 目前是否正在重播推進中。 */
  isPlaying(): boolean {
    return this.playing;
  }

  /** 取得目前重播中的唯讀模擬狀態（尚未載入時為 null）。 */
  getState(): SimState | null {
    return this.state;
  }

  /** 取得目前重播生效中的設定物件（尚未載入時為 null）。 */
  getActiveConfig(): TunablesConfig | null {
    return this.activeConfig;
  }

  /** 取得唯讀重播狀態摘要（供 UI 顯示與測試斷言）。 */
  getStatus(): ReplayPlaybackStatus {
    return {
      active: this.playing,
      loaded: this.record !== null,
      completed: this.completed,
      currentFrame: this.currentFrameIndex,
      totalFrames: this.record?.inputs.length ?? 0,
      seed: this.record?.seed ?? null,
      expectedConfigHash: this.record?.configHash ?? null,
      activeConfigHash: this.activeConfigHash,
      appliedTunableCount: this.appliedTunableCount,
      totalTunableCount: this.record?.tunableEvents.length ?? 0,
      hashStatus: this.hashStatus,
      hasExpectedHashes: this.hasExpectedHashes,
      checkedFrames: this.checkedFrames,
      expectedFrames: this.expectedFrames,
      mismatchCount: this.mismatchCount,
      firstMismatch: this.firstMismatch,
    };
  }
}

/** 依紀錄內容產生易讀之預設下載檔名。 */
export function buildReplayExportFilename(record: ReplayRecord): string {
  const validated = validateReplayRecord(record);
  return `replay-seed${validated.seed}-${validated.inputs.length}f.json`;
}

/** 瀏覽器輔助：將 ReplayRecord 以 LF 換行 JSON 檔案下載。 */
export function downloadReplayJson(
  record: ReplayRecord,
  filename?: string,
): string {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    throw new Error('downloadReplayJson 僅能於瀏覽器環境呼叫');
  }
  const resolvedName = filename ?? buildReplayExportFilename(record);
  const jsonText = exportReplayJson(record, true);
  const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = resolvedName;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(objectUrl);
  return resolvedName;
}

/** 瀏覽器輔助：將 ReplayRecord 匯出為 LF 換行 JSON 並複製到剪貼簿。 */
export async function copyReplayJsonToClipboard(
  record: ReplayRecord,
): Promise<boolean> {
  const jsonText = exportReplayJson(record, true);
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
