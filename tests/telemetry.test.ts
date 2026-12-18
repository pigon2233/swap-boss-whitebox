// tests/telemetry.test.ts｜T-15 驗收：H1–H3 遙測事件、收集器統計、確定性雜湊不變量與 JSON／CSV 匯出測試。
// 規格依據：docs/gdd.md 第 7.2、7.3、10.8、10.9 節與 tasks.md T-15。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatTelemetryPanelSummary } from '../src/debug/overlay';
import { createFrameControlState } from '../src/debug/frame-control';
import { advanceOneFrame } from '../src/main';
import { createKeyboardLatch, handleKeyDown, handleKeyUp } from '../src/render/input-keyboard';
import {
  buildTelemetryExportFilename,
  classifyDodgeMethod,
  computeH2SwapDodgeRatio,
  computeSwapLatencyReport,
  createTelemetryCollector,
  exportTelemetryCsv,
  exportTelemetryJson,
  TELEMETRY_CSV_HEADERS,
  TelemetryCollector,
} from '../src/debug/telemetry';
import { parseTunablesJson, type TunablesConfig } from '../src/sim/config';
import { createDamageSource } from '../src/sim/damage';
import { pxToFixed } from '../src/sim/fixed';
import { hashSimState } from '../src/sim/hash';
import { INPUT_BITS, INPUT_MASK_NONE, type InputMask } from '../src/sim/input';
import { createMarkerPoint } from '../src/sim/marker';
import { createInitialSimState, type SimState, type SpawnPoint } from '../src/sim/state';
import { step, type StepOptions } from '../src/sim/step';
import {
  createBossMoveEndedEvent,
  createBossMoveStartedEvent,
  createBossSegmentEndedEvent,
  createBossSegmentStartedEvent,
  createDashStartedEvent,
  createPlayerDamagedEvent,
  createSwapCompletedEvent,
  createSwapStartedEvent,
} from '../src/sim/telemetry-events';
import { createAabb, createRoomFromConfig, type WorldData } from '../src/sim/world';

const TUNABLES_RAW = readFileSync(resolve(process.cwd(), 'config/tunables.json'), 'utf8');
const TEST_SPAWN: SpawnPoint = { x: pxToFixed(100), y: pxToFixed(510) };

function loadConfig(): TunablesConfig {
  return parseTunablesJson(TUNABLES_RAW);
}

/** 推進指定幀數並視需要餵給遙測收集器。 */
function runFrames(
  initialState: SimState,
  count: number,
  mask: InputMask,
  config: TunablesConfig,
  world: WorldData,
  collector?: TelemetryCollector,
  extraOptions?: Omit<StepOptions, 'world'>,
): SimState {
  let state = initialState;
  for (let i = 0; i < count; i++) {
    const res = step(state, mask, config, { world, ...extraOptions });
    state = res.state;
    if (collector !== undefined) {
      collector.consumeStep(res, config);
    }
  }
  return state;
}

/** 建立可快速連續放點與低換位間隔的測試設定（僅用於縮短多狀態驗證腳本，絕不修改 config/tunables.json）。 */
function makeFastTestConfig(): TunablesConfig {
  const base = loadConfig();
  return {
    ...base,
    marker: {
      ...base.marker,
      cooldownFrames: 1,
      usesLeft: 20,
    },
    swap: {
      ...base.swap,
      intervalFrames: 4,
    },
    boss: {
      ...base.boss,
      openingWaitFrames: 9999,
    },
  };
}

describe('T-15 確定性不變量：開啟遙測前後逐幀 SimState 與 hashSimState 100% 完全相同', () => {
  it('同一輸入序列於啟用遙測與停用遙測（或無收集器）下，每幀雜湊與最終狀態 100% 一致', () => {
    const config = loadConfig();
    const world = createRoomFromConfig(config);
    const seed = 20261219;

    // 構造涵蓋放點、移動、平 A、雙模衝刺、雙槽換位（I/O）、Boss 互動與手動重置的長輸入序列
    const inputs: InputMask[] = [];
    const pushRepeat = (mask: InputMask, n: number) => {
      for (let i = 0; i < n; i++) {
        inputs.push(mask);
      }
    };

    pushRepeat(INPUT_MASK_NONE, 4);
    pushRepeat(INPUT_BITS.PLACE_MARKER, 1);
    pushRepeat(INPUT_BITS.RIGHT, 25);
    pushRepeat(INPUT_BITS.ATTACK, 1);
    pushRepeat(INPUT_BITS.RIGHT, 4);
    pushRepeat(INPUT_BITS.SWAP_1, 1);
    pushRepeat(INPUT_MASK_NONE, 10);
    pushRepeat(INPUT_BITS.DASH | INPUT_BITS.RIGHT, 1);
    pushRepeat(INPUT_MASK_NONE, 20);
    pushRepeat(INPUT_BITS.DASH | INPUT_BITS.LEFT, 1);
    pushRepeat(INPUT_MASK_NONE, 150);
    pushRepeat(INPUT_BITS.PLACE_MARKER, 1);
    pushRepeat(INPUT_BITS.RIGHT, 20);
    pushRepeat(INPUT_BITS.SWAP_2, 1);
    pushRepeat(INPUT_MASK_NONE, 90);
    pushRepeat(INPUT_BITS.RESET, 1);
    pushRepeat(INPUT_BITS.RIGHT, 30);

    const runOnce = (telemetryEnabled: boolean) => {
      let state = createInitialSimState(config, seed, TEST_SPAWN, world);
      const collector = createTelemetryCollector(config, {
        enabled: telemetryEnabled,
        seed,
      });
      const hashes: string[] = [hashSimState(state)];
      for (let i = 0; i < inputs.length; i++) {
        const res = step(state, inputs[i], config, { world });
        state = res.state;
        collector.consumeStep(res, config);
        hashes.push(hashSimState(state));
      }
      return { state, hashes, snapshot: collector.getSnapshot() };
    };

    const withTelemetry = runOnce(true);
    const withoutTelemetry = runOnce(false);

    expect(withTelemetry.hashes).toEqual(withoutTelemetry.hashes);
    expect(withTelemetry.state).toEqual(withoutTelemetry.state);

    // 啟用時確實收集到資料與已封存輪次；停用時零收集
    expect(withTelemetry.snapshot.completedRounds.length).toBe(1);
    expect(withTelemetry.snapshot.completedRounds[0].totalSwaps).toBeGreaterThanOrEqual(2);
    expect(withoutTelemetry.snapshot.completedRounds.length).toBe(0);
    expect(withoutTelemetry.snapshot.currentRound.totalSwaps).toBe(0);
    expect(withoutTelemetry.snapshot.currentRound.framesObserved).toBe(0);
  });
});

describe('T-15 換位來源狀態、I/O 雙槽計數與雙模衝刺統計', () => {
  it('正確統計全部 7 種來源狀態換位（含 Idle/Run、Air、MeleeAttack、IDash、NormalDash、PlaceMarker、HurtStunBuffered）與 #1/#2 雙槽', () => {
    const config = makeFastTestConfig();
    const world = createRoomFromConfig(config);
    const collector = createTelemetryCollector(config, { seed: 101 });

    // 先放好 #1（左）與 #2（右）兩個紀錄點
    let state = createInitialSimState(config, 101, TEST_SPAWN, world);
    state = runFrames(state, 2, INPUT_MASK_NONE, config, world, collector);
    expect(state.player.onGround).toBe(true);

    // 放 #1
    state = runFrames(state, 1, INPUT_BITS.PLACE_MARKER, config, world, collector);
    state = runFrames(state, 20, INPUT_BITS.RIGHT, config, world, collector);
    // 放 #2
    state = runFrames(state, 1, INPUT_BITS.PLACE_MARKER, config, world, collector);
    state = runFrames(state, 20, INPUT_BITS.RIGHT, config, world, collector);
    expect(state.markers.map((m) => m.slot)).toEqual([1, 2]);

    // 1. Idle/Run 來源 + #1 槽（SWAP_1）
    state = runFrames(state, 10, INPUT_MASK_NONE, config, world, collector);
    expect(state.player.state).toBe('Idle');
    state = runFrames(state, 1, INPUT_BITS.SWAP_1, config, world, collector);
    expect(state.player.state).toBe('Swap');
    state = runFrames(state, 6, INPUT_MASK_NONE, config, world, collector);

    // 2. Air 來源 + #2 槽（SWAP_2）
    state = runFrames(state, 1, INPUT_BITS.JUMP, config, world, collector);
    state = runFrames(state, 2, INPUT_MASK_NONE, config, world, collector);
    expect(state.player.state).toBe('Air');
    state = runFrames(state, 1, INPUT_BITS.SWAP_2, config, world, collector);
    expect(state.player.state).toBe('Swap');
    state = runFrames(state, 10, INPUT_MASK_NONE, config, world, collector);
    // 等著地
    while (!state.player.onGround) {
      state = runFrames(state, 1, INPUT_MASK_NONE, config, world, collector);
    }

    // 3. MeleeAttack 後搖取消 + #1 槽
    // startup(2) + active(4) = 6F，在 active 期間按下 SWAP_1，進入 recovery 第 1 幀自動發動換位取消
    state = runFrames(state, 1, INPUT_BITS.ATTACK, config, world, collector);
    expect(state.player.state).toBe('MeleeAttack');
    state = runFrames(state, 3, INPUT_MASK_NONE, config, world, collector);
    state = runFrames(state, 1, INPUT_BITS.SWAP_1, config, world, collector);
    state = runFrames(state, 10, INPUT_MASK_NONE, config, world, collector);

    // 4. IDash 取消 + #2 槽（無敵衝刺冷卻就緒）
    expect(state.player.dash.iDashCooldownFrames).toBe(0);
    state = runFrames(state, 1, INPUT_BITS.DASH, config, world, collector);
    expect(state.player.state).toBe('IDash');
    state = runFrames(state, 2, INPUT_MASK_NONE, config, world, collector);
    state = runFrames(state, 1, INPUT_BITS.SWAP_2, config, world, collector);
    expect(state.player.state).toBe('Swap');
    state = runFrames(state, 10, INPUT_MASK_NONE, config, world, collector);

    // 5. NormalDash 取消 + #1 槽（此時 IDash 冷卻中，按 DASH 自動發一般衝刺）
    expect(state.player.dash.iDashCooldownFrames).toBeGreaterThan(0);
    state = runFrames(state, 1, INPUT_BITS.DASH, config, world, collector);
    expect(state.player.state).toBe('NormalDash');
    state = runFrames(state, 2, INPUT_MASK_NONE, config, world, collector);
    state = runFrames(state, 1, INPUT_BITS.SWAP_1, config, world, collector);
    expect(state.player.state).toBe('Swap');
    state = runFrames(state, 10, INPUT_MASK_NONE, config, world, collector);

    // 6. PlaceMarker 後搖取消 + #2 槽（先確保著地與冷卻 0）
    while (!state.player.onGround || state.player.placeMarkerCooldownFrames > 0) {
      state = runFrames(state, 1, INPUT_MASK_NONE, config, world, collector);
    }
    state = runFrames(state, 1, INPUT_BITS.PLACE_MARKER, config, world, collector);
    expect(state.player.state).toBe('PlaceMarker');
    state = runFrames(state, 2, INPUT_MASK_NONE, config, world, collector);
    state = runFrames(state, 1, INPUT_BITS.SWAP_2, config, world, collector);
    expect(state.player.state).toBe('Swap');
    state = runFrames(state, 10, INPUT_MASK_NONE, config, world, collector);

    // 7. HurtStunBuffered（硬直結束由 6F 緩衝發動）+ #1 槽
    // 等待先前無敵清空
    while (state.player.invulnFrames > 0) {
      state = runFrames(state, 1, INPUT_MASK_NONE, config, world, collector);
    }
    const hurtBox = createAabb(
      state.player.x,
      state.player.y,
      state.player.width,
      state.player.height,
    );
    state = runFrames(state, 1, INPUT_MASK_NONE, config, world, collector, {
      damageSources: [createDamageSource(hurtBox, 1, 9001)],
    });
    expect(state.player.state).toBe('HurtStun');
    // 跑過 6F 受擊頓幀與 17F 硬直，在硬直剩 3F 時按下 SWAP_1（落於 6F 緩衝內）
    state = runFrames(
      state,
      config.feedback.hitstopHurtFrames + config.damage.hurtStunFrames - 3,
      INPUT_MASK_NONE,
      config,
      world,
      collector,
    );
    expect(state.player.state).toBe('HurtStun');
    state = runFrames(state, 1, INPUT_BITS.SWAP_1, config, world, collector);
    // 硬直尚未結束，應仍在 HurtStun
    expect(state.player.state).toBe('HurtStun');
    state = runFrames(state, 10, INPUT_MASK_NONE, config, world, collector);

    const round = collector.getCurrentRound();
    expect(round.totalSwaps).toBe(7);
    expect(round.completedSwaps).toBe(7);
    expect(round.cancelledSwaps).toBe(0);
    expect(round.swapsBySource['Idle/Run']).toBe(1);
    expect(round.swapsBySource.Air).toBe(1);
    expect(round.swapsBySource.MeleeAttack).toBe(1);
    expect(round.swapsBySource.IDash).toBe(1);
    expect(round.swapsBySource.NormalDash).toBe(1);
    expect(round.swapsBySource.PlaceMarker).toBe(1);
    expect(round.swapsBySource.HurtStunBuffered).toBe(1);
    expect(round.swapsBySlot[1]).toBe(4);
    expect(round.swapsBySlot[2]).toBe(3);
    expect(round.iDashCount).toBe(1);
    expect(round.normalDashCount).toBe(1);
  });

  it('第 3 幀推擠失敗取消換位時記錄 cancelledSwaps 且不計入 H3 完成樣本', () => {
    const config = makeFastTestConfig();
    const baseWorld = createRoomFromConfig(config);
    // 在房間中央放一塊大型實心磚，把 #1 紀錄點深埋其中（>16px 無法推出）
    const trapBlock = {
      id: 'solid_trap_block',
      kind: 'wall' as const,
      box: createAabb(pxToFixed(500), pxToFixed(300), pxToFixed(200), pxToFixed(200)),
    };
    const world: WorldData = {
      ...baseWorld,
      solids: [...baseWorld.solids, trapBlock],
    };

    const baseState = createInitialSimState(config, 42, TEST_SPAWN, world);
    const buriedMarker = createMarkerPoint(1, pxToFixed(600), pxToFixed(420), 2, 0, 1);
    let state: SimState = {
      ...baseState,
      markers: [buriedMarker],
      nextMarkerId: 2,
    };

    const collector = createTelemetryCollector(config, { seed: 42 });
    state = runFrames(state, 1, INPUT_BITS.SWAP_1, config, world, collector);
    expect(state.player.state).toBe('Swap');
    state = runFrames(state, 5, INPUT_MASK_NONE, config, world, collector);

    const round = collector.getCurrentRound();
    expect(round.totalSwaps).toBe(1);
    expect(round.completedSwaps).toBe(0);
    expect(round.cancelledSwaps).toBe(1);
    expect(round.h3SwapLatency.count).toBe(0);
    expect(round.h3SwapLatency.avgFrames).toBe(0);
  });
});

describe('T-15 成功迴避定義、歸類優先序與 H2 換位占比（GDD §7.3、§10.8）', () => {
  it('嚴格遵守優先序：換位 > 無敵衝刺 > 一般衝刺 > 走位，且 0 迴避時 H2 不為 NaN／Infinity', () => {
    expect(
      classifyDodgeMethod({ usedSwap: true, usedIDash: true, usedNormalDash: true }),
    ).toBe('swap');
    expect(
      classifyDodgeMethod({ usedSwap: false, usedIDash: true, usedNormalDash: true }),
    ).toBe('iDash');
    expect(
      classifyDodgeMethod({ usedSwap: false, usedIDash: false, usedNormalDash: true }),
    ).toBe('normalDash');
    expect(
      classifyDodgeMethod({ usedSwap: false, usedIDash: false, usedNormalDash: false }),
    ).toBe('positioning');

    // 0 迴避安全邊界
    expect(computeH2SwapDodgeRatio(0, 0)).toBe(0);
    expect(Number.isNaN(computeH2SwapDodgeRatio(0, 0))).toBe(false);
    expect(Number.isFinite(computeH2SwapDodgeRatio(0, 0))).toBe(true);

    const config = loadConfig();
    const collector = createTelemetryCollector(config, { seed: 7 });
    const emptyRound = collector.getCurrentRound();
    expect(emptyRound.dodgesTotal).toBe(0);
    expect(emptyRound.h2SwapDodgeRatio).toBe(0);
    expect(Number.isNaN(emptyRound.h2SwapDodgeRatio)).toBe(false);
    expect(Number.isFinite(emptyRound.h2SwapDodgeRatio)).toBe(true);

    // 招 1：floor_sweep 期間同時發動一般衝刺、無敵衝刺、換位 → 歸類「換位」
    collector.consumeEvents([
      createBossMoveStartedEvent(10, 'floor_sweep', 'telegraph'),
      createDashStartedEvent(20, 'NormalDash', 'Idle', 'dash'),
      createDashStartedEvent(30, 'IDash', 'Idle', 'dash'),
      createSwapStartedEvent(40, 40, 1, 1, 'Idle', 'swap'),
      createSwapCompletedEvent(44, 1, 'Idle', 'swap_end'),
      createBossSegmentStartedEvent(58, 'floor_sweep', 1, 1),
      createBossSegmentEndedEvent(88, 'floor_sweep', 1, 1, true),
      createBossMoveEndedEvent(100, 'floor_sweep', false),
    ]);

    // 招 2：ultimate_recovery 無判定框 → 不應產生迴避或吃招
    collector.consumeEvents([
      createBossMoveStartedEvent(100, 'ultimate_recovery', 'recovery'),
      createBossMoveEndedEvent(190, 'ultimate_recovery', false),
    ]);

    // 招 3：triple_dash 三段分別用 normalDash、normalDash+iDash（歸 iDash）、純走位
    collector.consumeEvents([
      createBossMoveStartedEvent(200, 'triple_dash', 'telegraph'),
      createDashStartedEvent(220, 'NormalDash', 'Run', 'dash'),
      createBossSegmentStartedEvent(236, 'triple_dash', 1, 2),
      createBossSegmentEndedEvent(248, 'triple_dash', 1, 2, true),
      // 第 2 段段間發動 normalDash + iDash → 歸 iDash
      createDashStartedEvent(250, 'NormalDash', 'Run', 'dash'),
      createDashStartedEvent(252, 'IDash', 'Run', 'dash'),
      createBossSegmentStartedEvent(256, 'triple_dash', 2, 3),
      createBossSegmentEndedEvent(268, 'triple_dash', 2, 3, true),
      // 第 3 段無換位無衝刺 → 歸走位
      createBossSegmentStartedEvent(276, 'triple_dash', 3, 4),
      createBossSegmentEndedEvent(288, 'triple_dash', 3, 4, true),
      createBossMoveEndedEvent(312, 'triple_dash', false),
    ]);

    // 招 4：landing_trap 期間雖有換位但仍吃到傷害 → 計入吃招，不計入成功迴避
    collector.consumeEvents([
      createBossMoveStartedEvent(320, 'landing_trap', 'telegraph'),
      createSwapStartedEvent(330, 330, 2, 2, 'Idle', 'swap'),
      createSwapCompletedEvent(334, 2, 'Idle', 'swap_end'),
      createBossSegmentStartedEvent(356, 'landing_trap', 1, 5),
      createPlayerDamagedEvent({
        frame: 360,
        damageTaken: 2,
        playerHpBefore: 5,
        playerHpAfter: 3,
        fatal: false,
        duringSwap: false,
        sourceKind: 'boss',
        bossMove: 'landing_trap',
        bossSegmentIndex: 1,
        attackInstanceId: 5,
      }),
      createBossSegmentEndedEvent(380, 'landing_trap', 1, 5, true),
      createBossMoveEndedEvent(404, 'landing_trap', false),
    ]);

    // 招 5：marker_wipe_wave 以換位成功迴避 → 累計第 2 次換位迴避（2 / 5 = 40%）
    collector.consumeEvents([
      createBossMoveStartedEvent(410, 'marker_wipe_wave', 'telegraph'),
      createSwapStartedEvent(440, 440, 1, 1, 'Air', 'swap'),
      createSwapCompletedEvent(444, 1, 'Idle', 'swap_end'),
      createBossSegmentStartedEvent(452, 'marker_wipe_wave', 1, 6),
      createBossSegmentEndedEvent(456, 'marker_wipe_wave', 1, 6, true),
      createBossMoveEndedEvent(486, 'marker_wipe_wave', false),
    ]);

    const r = collector.getCurrentRound();
    expect(r.dodgesTotal).toBe(5);
    expect(r.dodgesByMethod).toEqual({
      swap: 2,
      iDash: 1,
      normalDash: 1,
      positioning: 1,
    });
    expect(r.h2SwapDodgeRatio).toBeCloseTo(0.4, 6);
    expect(r.h2SwapDodgePercent).toBeCloseTo(40, 6);

    expect(r.perMove.floor_sweep.dodgesByMethod.swap).toBe(1);
    expect(r.perMove.triple_dash.dodgesTotal).toBe(3);
    expect(r.perMove.triple_dash.dodgesByMethod).toEqual({
      swap: 0,
      iDash: 1,
      normalDash: 1,
      positioning: 1,
    });
    expect(r.perMove.landing_trap.hitsTaken).toBe(1);
    expect(r.perMove.landing_trap.damageTaken).toBe(2);
    expect(r.perMove.landing_trap.dodgesTotal).toBe(0);
    expect(r.perMove.marker_wipe_wave.dodgesByMethod.swap).toBe(1);
    expect(r.perMove.ultimate_recovery.dodgesTotal).toBe(0);
    expect(r.perMove.ultimate_recovery.hitsTaken).toBe(0);
  });

  it('實戰 step()：判定與玩家重疊但因無敵衝刺未扣血，仍算未命中並歸類為無敵衝刺成功迴避', () => {
    const base = loadConfig();
    // 讓全場地板掃擊縮短成 10F 判定（短於 12F 無敵衝刺），驗證「重疊但無敵未扣血 = 成功迴避 (iDash)」
    const config: TunablesConfig = {
      ...base,
      boss: {
        ...base.boss,
        openingWaitFrames: 2,
        scheduleWeights: [1, 0, 0, 0], // 只出 floor_sweep
        moves: {
          ...base.boss.moves,
          floorSweep: {
            ...base.boss.moves.floorSweep,
            telegraphFrames: 6,
            activeFrames: 10,
            recoveryFrames: 4,
          },
        },
      },
    };
    const world = createRoomFromConfig(config);
    let state = createInitialSimState(config, 99, TEST_SPAWN, world);
    const collector = createTelemetryCollector(config, { seed: 99 });

    // 等開場 2F 進入 floor_sweep telegraph，跑 5F 前搖（第 6 幀將開始 active）
    state = runFrames(state, 7, INPUT_MASK_NONE, config, world, collector);
    expect(state.boss.currentMove).toBe('floor_sweep');
    expect(state.boss.phase).toBe('telegraph');

    // 在進入 active 前 1 幀發動無敵衝刺（startup 1F → 隔幀進入 active 且獲 12F 無敵，全程覆蓋 10F 地板掃擊）
    state = runFrames(state, 1, INPUT_BITS.DASH, config, world, collector);
    expect(state.player.state).toBe('IDash');

    // 跑完 10F 判定與後搖，玩家始終在地板掃擊高度內但因無敵 0 扣血
    state = runFrames(state, 16, INPUT_MASK_NONE, config, world, collector);
    expect(state.player.hp).toBe(config.player.hp);

    const round = collector.getCurrentRound();
    expect(round.perMove.floor_sweep.hitsTaken).toBe(0);
    expect(round.perMove.floor_sweep.dodgesTotal).toBe(1);
    expect(round.perMove.floor_sweep.dodgesByMethod.iDash).toBe(1);
    expect(round.totalHitsTaken).toBe(0);
  });

  it('玩家死亡後 Boss 繼續空揮後續段數，絕不誤計為成功迴避', () => {
    const config = loadConfig();
    const collector = createTelemetryCollector(config, { seed: 55 });

    collector.consumeEvents([
      createBossMoveStartedEvent(10, 'triple_dash', 'telegraph'),
      createBossSegmentStartedEvent(46, 'triple_dash', 1, 1),
      createPlayerDamagedEvent({
        frame: 48,
        damageTaken: 5,
        playerHpBefore: 5,
        playerHpAfter: 0,
        fatal: true,
        duringSwap: false,
        sourceKind: 'boss',
        bossMove: 'triple_dash',
        bossSegmentIndex: 1,
        attackInstanceId: 1,
      }),
      createBossSegmentEndedEvent(58, 'triple_dash', 1, 1, false),
      createBossSegmentStartedEvent(66, 'triple_dash', 2, 2),
      createBossSegmentEndedEvent(78, 'triple_dash', 2, 2, false),
      createBossSegmentStartedEvent(86, 'triple_dash', 3, 3),
      createBossSegmentEndedEvent(98, 'triple_dash', 3, 3, false),
      createBossMoveEndedEvent(122, 'triple_dash', false),
    ]);

    const round = collector.getCurrentRound();
    expect(round.perMove.triple_dash.hitsTaken).toBe(1);
    expect(round.perMove.triple_dash.dodgesTotal).toBe(0);
    expect(round.dodgesTotal).toBe(0);
  });
});

describe('T-15 連鎖吃招（180F 滑動視窗邊界與無敵 0 扣血忽略）', () => {
  it('精準驗證邊界：距上次實際扣血 <= 180F 計入，> 180F 不計入；無敵格擋不計入', () => {
    const config = loadConfig();
    expect(config.whitebox.chainHitWindowFrames).toBe(180);

    // 1. 精準邊界 <= 180F：F100 與 F280（差值恰為 180）→ 計入 1 次連鎖吃招
    const cInside = createTelemetryCollector(config);
    cInside.consumeEvents([
      createPlayerDamagedEvent({
        frame: 100,
        damageTaken: 1,
        playerHpBefore: 5,
        playerHpAfter: 4,
        fatal: false,
        duringSwap: false,
        sourceKind: 'boss',
        bossMove: 'triple_dash',
        bossSegmentIndex: 1,
        attackInstanceId: 1,
      }),
      createPlayerDamagedEvent({
        frame: 280,
        damageTaken: 1,
        playerHpBefore: 4,
        playerHpAfter: 3,
        fatal: false,
        duringSwap: false,
        sourceKind: 'boss',
        bossMove: 'triple_dash',
        bossSegmentIndex: 2,
        attackInstanceId: 2,
      }),
    ]);
    expect(cInside.getCurrentRound().totalHitsTaken).toBe(2);
    expect(cInside.getCurrentRound().chainHitCount).toBe(1);

    // 2. 精準邊界 > 180F：F100 與 F281（差值 181）→ 不計入連鎖吃招
    const cOutside = createTelemetryCollector(config);
    cOutside.consumeEvents([
      createPlayerDamagedEvent({
        frame: 100,
        damageTaken: 1,
        playerHpBefore: 5,
        playerHpAfter: 4,
        fatal: false,
        duringSwap: false,
        sourceKind: 'boss',
        bossMove: 'triple_dash',
        bossSegmentIndex: 1,
        attackInstanceId: 1,
      }),
      createPlayerDamagedEvent({
        frame: 281,
        damageTaken: 1,
        playerHpBefore: 4,
        playerHpAfter: 3,
        fatal: false,
        duringSwap: false,
        sourceKind: 'boss',
        bossMove: 'triple_dash',
        bossSegmentIndex: 2,
        attackInstanceId: 2,
      }),
    ]);
    expect(cOutside.getCurrentRound().totalHitsTaken).toBe(2);
    expect(cOutside.getCurrentRound().chainHitCount).toBe(0);

    // 3. 實戰 step()：第 1 次扣血 → 無敵期間重疊（0 扣血不發事件）→ 超過 180F 後再扣血不連鎖，180F 內再扣血必連鎖
    const testCfg = makeFastTestConfig();
    const world = createRoomFromConfig(testCfg);
    let state = createInitialSimState(testCfg, 12, TEST_SPAWN, world);
    const collector = createTelemetryCollector(testCfg, { seed: 12 });

    const hitPlayer = (attackId: number): void => {
      const box = createAabb(
        state.player.x,
        state.player.y,
        state.player.width,
        state.player.height,
      );
      state = runFrames(state, 1, INPUT_MASK_NONE, testCfg, world, collector, {
        damageSources: [createDamageSource(box, 1, attackId)],
      });
    };

    // Hit 1（frame 0）
    hitPlayer(1001);
    expect(state.player.hp).toBe(4);
    expect(collector.getCurrentRound().totalHitsTaken).toBe(1);
    expect(collector.getCurrentRound().chainHitCount).toBe(0);

    // 過 10 幀仍在 65F 無敵期間，再次重疊不同 AttackInstanceID → 0 扣血，絕不計入吃招或連鎖
    state = runFrames(state, 10, INPUT_MASK_NONE, testCfg, world, collector);
    hitPlayer(1002);
    expect(state.player.hp).toBe(4);
    expect(collector.getCurrentRound().totalHitsTaken).toBe(1);
    expect(collector.getCurrentRound().chainHitCount).toBe(0);

    // 等無敵結束後（距 Hit 1 共約 80F <= 180F）再吃第 2 刀 → 觸發 1 次連鎖吃招
    while (state.player.invulnFrames > 0 || state.hitstopFrames > 0) {
      state = runFrames(state, 1, INPUT_MASK_NONE, testCfg, world, collector);
    }
    hitPlayer(1003);
    expect(state.player.hp).toBe(3);
    expect(collector.getCurrentRound().totalHitsTaken).toBe(2);
    expect(collector.getCurrentRound().chainHitCount).toBe(1);

    // 等待 185 幀（> 180F）後再吃第 3 刀 → 不增加連鎖吃招
    state = runFrames(state, 185, INPUT_MASK_NONE, testCfg, world, collector);
    hitPlayer(1004);
    expect(state.player.hp).toBe(2);
    expect(collector.getCurrentRound().totalHitsTaken).toBe(3);
    expect(collector.getCurrentRound().chainHitCount).toBe(1);
  });
});

describe('T-15 H3 換位輸入到傳送完成幀數（含即時、6F 緩衝與 Hitstop 頓幀邊界）', () => {
  it('即時換位精準為 4F、平 A 緩衝換位為 4F+緩衝等待、頓幀期間按換位與傳送中受擊頓幀皆精準納入幀數差', () => {
    const config = makeFastTestConfig();
    const world = createRoomFromConfig(config);
    const collector = createTelemetryCollector(config, { seed: 303 });

    // 空樣本安全檢查
    expect(computeSwapLatencyReport([])).toEqual({
      samples: [],
      count: 0,
      avgFrames: 0,
      minFrames: 0,
      maxFrames: 0,
    });

    // 準備 #1 紀錄點
    let state = createInitialSimState(config, 303, TEST_SPAWN, world);
    state = runFrames(state, 2, INPUT_MASK_NONE, config, world, collector);
    state = runFrames(state, 1, INPUT_BITS.PLACE_MARKER, config, world, collector);
    state = runFrames(state, 20, INPUT_BITS.RIGHT, config, world, collector);

    // 案例 A：Idle 即時換位 → 4F
    state = runFrames(state, 1, INPUT_BITS.SWAP_1, config, world, collector);
    state = runFrames(state, 5, INPUT_MASK_NONE, config, world, collector);
    expect(collector.getCurrentRound().h3SwapLatency.samples).toEqual([4]);

    // 案例 B：平 A 進行中（active 第 1 幀 = stateFrame 2）按下 SWAP_1，
    // 需等待剩餘 4F active（F2, F3, F4, F5）到 recovery 第 1 幀（stateFrame 6）才啟動換位 → 延遲 = 4F 緩衝 + 4F 傳送 = 8F
    state = runFrames(state, 1, INPUT_BITS.ATTACK, config, world, collector); // stateFrame 0 -> 1
    state = runFrames(state, 1, INPUT_MASK_NONE, config, world, collector); // stateFrame 1 -> 2
    expect(state.player.state).toBe('MeleeAttack');
    expect(state.player.stateFrame).toBe(2);
    state = runFrames(state, 1, INPUT_BITS.SWAP_1, config, world, collector); // pressed at active F0
    state = runFrames(state, 12, INPUT_MASK_NONE, config, world, collector);
    expect(collector.getCurrentRound().h3SwapLatency.samples).toEqual([4, 8]);

    // 案例 C：傳送途中受擊觸發 6F 受擊頓幀（hitstopHurtFrames = 6）
    // 即時按 SWAP_1（4F 傳送）＋ 傳送第 2 幀被打凍結 6F → 總耗時 = 4 + 6 = 10F
    const swapStartFrame = state.frame;
    state = runFrames(state, 1, INPUT_BITS.SWAP_1, config, world, collector); // swap F1 (stateFrame 0 -> 1)
    expect(state.player.state).toBe('Swap');
    const hitBox = createAabb(
      state.player.x,
      state.player.y,
      state.player.width,
      state.player.height,
    );
    // swap F2 受擊，觸發 6F 頓幀
    state = runFrames(state, 1, INPUT_MASK_NONE, config, world, collector, {
      damageSources: [createDamageSource(hitBox, 1, 7777)],
    });
    expect(state.hitstopFrames).toBe(config.feedback.hitstopHurtFrames);
    // 跑完 6F 頓幀＋剩餘 2F 傳送＋第 5 幀結束
    state = runFrames(state, 12, INPUT_MASK_NONE, config, world, collector);
    expect(state.frame).toBeGreaterThan(swapStartFrame + 10);

    const h3 = collector.getCurrentRound().h3SwapLatency;
    expect(h3.samples).toEqual([4, 8, 10]);
    expect(h3.count).toBe(3);
    expect(h3.minFrames).toBe(4);
    expect(h3.maxFrames).toBe(10);
    expect(h3.avgFrames).toBeCloseTo((4 + 8 + 10) / 3, 6);
  });

  it('頓幀（hitstopFrames > 0）期間按下換位鍵，頓幀解凍後立即啟動並正確計入 H3 總幀數', () => {
    const config = makeFastTestConfig();
    const world = createRoomFromConfig(config);
    const collector = createTelemetryCollector(config, { seed: 404 });

    let state = createInitialSimState(config, 404, TEST_SPAWN, world);
    state = runFrames(state, 2, INPUT_MASK_NONE, config, world, collector);
    state = runFrames(state, 1, INPUT_BITS.PLACE_MARKER, config, world, collector);
    state = runFrames(state, 18, INPUT_BITS.RIGHT, config, world, collector);
    state = runFrames(state, 5, INPUT_MASK_NONE, config, world, collector);
    expect(state.player.state).toBe('Idle');

    // 模擬目前處於 3F 頓幀凍結（例如剛命中平 A 進入頓幀），在頓幀第 1 幀按下 SWAP_1
    const frozenState: SimState = {
      ...state,
      hitstopFrames: 3,
    };
    // 頓幀第 1 幀（hitstop 3 -> 2）：按下 SWAP_1，寫入緩衝（inputFrame = f）
    let next = runFrames(frozenState, 1, INPUT_BITS.SWAP_1, config, world, collector);
    // 頓幀第 2、3 幀（hitstop 2 -> 1 -> 0）：凍結等待
    next = runFrames(next, 2, INPUT_MASK_NONE, config, world, collector);
    expect(next.hitstopFrames).toBe(0);
    expect(next.player.state).toBe('Idle');
    // 解凍第 1 幀（f + 3）立即啟動 Swap，4F 後於 f + 7 完成 → 總延遲 = 3 + 4 = 7F
    next = runFrames(next, 6, INPUT_MASK_NONE, config, world, collector);

    const h3 = collector.getCurrentRound().h3SwapLatency;
    expect(h3.samples).toEqual([7]);
    expect(h3.avgFrames).toBe(7);
  });
});

describe('T-15 血量傷害結算、重置封存輪次歸零與 JSON／CSV 匯出格式', () => {
  it('手動按 R、死亡自動重置、擊敗 Boss 後重置皆正確封存已結束輪次並把當前輪歸零，且跨輪不串聯連鎖吃招', () => {
    const base = loadConfig();
    const config: TunablesConfig = {
      ...base,
      boss: {
        ...base.boss,
        hp: 2, // 方便快速驗證擊敗 Boss
        openingWaitFrames: 9999,
      },
      whitebox: {
        ...base.whitebox,
        deathResetFrames: 10,
      },
    };
    const world = createRoomFromConfig(config);
    const collector = createTelemetryCollector(config, { seed: 505 });
    let state = createInitialSimState(config, 505, TEST_SPAWN, world);

    // 第 1 輪：對 Boss 造成 1 點傷害、玩家受 1 點傷害，接著按 R 手動重置
    const nearBossX = state.boss.x - pxToFixed(40);
    state = {
      ...state,
      player: {
        ...state.player,
        x: nearBossX,
        facing: 1,
      },
    };
    // 平 A 第 1 段打中 Boss（扣 1 HP）
    state = runFrames(state, 1, INPUT_BITS.ATTACK, config, world, collector);
    state = runFrames(state, 12, INPUT_MASK_NONE, config, world, collector);
    expect(state.boss.hp).toBe(1);

    // 玩家吃 1 點傷
    const pBox1 = createAabb(state.player.x, state.player.y, state.player.width, state.player.height);
    state = runFrames(state, 1, INPUT_MASK_NONE, config, world, collector, {
      damageSources: [createDamageSource(pBox1, 1, 5001)],
    });
    expect(state.player.hp).toBe(4);

    // 按 R 手動重置 → 第 1 輪封存（outcome: aborted, resetReason: reset_input）
    state = runFrames(state, 1, INPUT_BITS.RESET, config, world, collector);
    expect(state.player.hp).toBe(config.player.hp);
    expect(state.boss.hp).toBe(config.boss.hp);

    const afterR1 = collector.getSnapshot();
    expect(afterR1.completedRounds.length).toBe(1);
    expect(afterR1.completedRounds[0].roundIndex).toBe(1);
    expect(afterR1.completedRounds[0].outcome).toBe('aborted');
    expect(afterR1.completedRounds[0].resetReason).toBe('reset_input');
    expect(afterR1.completedRounds[0].playerRemainingHp).toBe(4);
    expect(afterR1.completedRounds[0].bossRemainingHp).toBe(1);
    expect(afterR1.completedRounds[0].damageTakenTotal).toBe(1);
    expect(afterR1.completedRounds[0].damageDealtTotal).toBe(1);

    // 當前輪已歸零為第 2 輪
    expect(afterR1.currentRound.roundIndex).toBe(2);
    expect(afterR1.currentRound.totalSwaps).toBe(0);
    expect(afterR1.currentRound.totalHitsTaken).toBe(0);
    expect(afterR1.currentRound.damageTakenTotal).toBe(0);
    expect(afterR1.currentRound.damageDealtTotal).toBe(0);
    expect(afterR1.currentRound.playerRemainingHp).toBe(config.player.hp);
    expect(afterR1.currentRound.bossRemainingHp).toBe(config.boss.hp);

    // 第 2 輪：立即吃致命傷 5 點（距第 1 輪受擊僅數幀，但因已重置，絕不可誤算為跨輪連鎖吃招！）
    const pBox2 = createAabb(state.player.x, state.player.y, state.player.width, state.player.height);
    state = runFrames(state, 1, INPUT_MASK_NONE, config, world, collector, {
      damageSources: [createDamageSource(pBox2, 5, 5002)],
    });
    expect(state.player.state).toBe('Dead');
    expect(collector.getCurrentRound().chainHitCount).toBe(0);

    // 等 6F 頓幀 ＋ 10F deathResetFrames 觸發自動重置
    state = runFrames(
      state,
      config.feedback.hitstopHurtFrames + config.whitebox.deathResetFrames + 1,
      INPUT_MASK_NONE,
      config,
      world,
      collector,
    );
    expect(state.player.state).not.toBe('Dead');

    const afterR2 = collector.getSnapshot();
    expect(afterR2.completedRounds.length).toBe(2);
    expect(afterR2.completedRounds[1].roundIndex).toBe(2);
    expect(afterR2.completedRounds[1].outcome).toBe('defeat');
    expect(afterR2.completedRounds[1].resetReason).toBe('death_auto_reset');
    expect(afterR2.completedRounds[1].playerRemainingHp).toBe(0);
    expect(afterR2.completedRounds[1].damageTakenTotal).toBe(5);
    expect(afterR2.completedRounds[1].chainHitCount).toBe(0);
    expect(afterR2.currentRound.roundIndex).toBe(3);

    // 第 3 輪：擊敗 Boss（2 HP）後按 R 重置 → outcome: victory
    state = {
      ...state,
      player: {
        ...state.player,
        x: nearBossX,
        facing: 1,
      },
    };
    state = runFrames(state, 1, INPUT_BITS.ATTACK, config, world, collector);
    state = runFrames(state, 15, INPUT_MASK_NONE, config, world, collector);
    state = runFrames(state, 1, INPUT_BITS.ATTACK, config, world, collector);
    state = runFrames(state, 15, INPUT_MASK_NONE, config, world, collector);
    expect(state.boss.phase).toBe('dead');
    expect(state.boss.hp).toBe(0);
    expect(collector.getCurrentRound().outcome).toBe('victory');

    state = runFrames(state, 1, INPUT_BITS.RESET, config, world, collector);
    const finalSnap = collector.getSnapshot();
    expect(finalSnap.completedRounds.length).toBe(3);
    expect(finalSnap.completedRounds[2].outcome).toBe('victory');
    expect(finalSnap.completedRounds[2].bossRemainingHp).toBe(0);
    expect(finalSnap.completedRounds[2].damageDealtTotal).toBe(2);
    expect(finalSnap.completedSummary.victories).toBe(1);
    expect(finalSnap.completedSummary.defeats).toBe(1);
    expect(finalSnap.completedSummary.aborted).toBe(1);

    // 驗證 JSON 匯出（嚴格 LF 換行、有效結構）
    const jsonText = exportTelemetryJson(finalSnap, true);
    expect(jsonText.includes('\r')).toBe(false);
    expect(jsonText.endsWith('\n')).toBe(true);
    const parsed = JSON.parse(jsonText) as typeof finalSnap;
    expect(parsed.version).toBe(1);
    expect(parsed.completedRounds.length).toBe(3);
    expect(parsed.completedSummary.roundCount).toBe(3);
    expect(parsed.overallSummary.roundCount).toBe(4);
    expect(buildTelemetryExportFilename(finalSnap, 'json')).toBe('telemetry-3rounds-r4.json');

    // 驗證 CSV 匯出（嚴格 LF 換行、欄數一致、含已完成與當前輪）
    const csvWithCurrent = exportTelemetryCsv(finalSnap);
    expect(csvWithCurrent.includes('\r')).toBe(false);
    expect(csvWithCurrent.endsWith('\n')).toBe(true);
    const csvLines = csvWithCurrent.trimEnd().split('\n');
    expect(csvLines.length).toBe(1 + 3 + 1); // header + 3 completed + 1 current
    expect(csvLines[0]).toBe(TELEMETRY_CSV_HEADERS.join(','));
    for (let i = 1; i < csvLines.length; i++) {
      expect(csvLines[i].split(',').length).toBe(TELEMETRY_CSV_HEADERS.length);
    }
    expect(csvLines[1]).toContain('1,completed,aborted,reset_input');
    expect(csvLines[2]).toContain('2,completed,defeat,death_auto_reset');
    expect(csvLines[3]).toContain('3,completed,victory,reset_input');
    expect(csvLines[4]).toContain('4,current,in_progress,');

    const csvCompletedOnly = exportTelemetryCsv(finalSnap, { includeCurrentRound: false });
    expect(csvCompletedOnly.trimEnd().split('\n').length).toBe(1 + 3);
    expect(buildTelemetryExportFilename(finalSnap, 'csv')).toBe('telemetry-3rounds-r4.csv');

    // 驗證除錯面板顯示摘要純函式
    const panelSummary = formatTelemetryPanelSummary(finalSnap);
    expect(panelSummary.statusLabel).toContain('收集中');
    expect(panelSummary.roundText).toContain('已封存 3 輪');
    expect(panelSummary.perMoveLines.length).toBe(5);

    // 驗證清除歷史
    collector.clearHistory();
    const cleared = collector.getSnapshot();
    expect(cleared.completedRounds.length).toBe(0);
    expect(cleared.currentRound.roundIndex).toBe(1);
    expect(cleared.overallSummary.totalSwaps).toBe(0);
  });

  it('實戰 step()：全場地板掃擊前搖期間換位至高台點 → 精準歸類為換位成功迴避且 H2 = 100%', () => {
    const base = loadConfig();
    const config: TunablesConfig = {
      ...base,
      boss: {
        ...base.boss,
        openingWaitFrames: 2,
        scheduleWeights: [1, 0, 0, 0], // 只出 floor_sweep
      },
    };
    const world = createRoomFromConfig(config);
    const collector = createTelemetryCollector(config, { seed: 606 });
    const baseState = createInitialSimState(config, 606, TEST_SPAWN, world);
    // 在第 1 座平台頂面預先配置 #1 紀錄點（高於地板掃擊 48px 高度）
    const highPlat = config.room.platforms[0];
    const markerOnPlat = createMarkerPoint(
      1,
      highPlat.x + Math.floor(highPlat.width / 2),
      highPlat.y,
      2,
      0,
      1,
    );
    let state: SimState = {
      ...baseState,
      markers: [markerOnPlat],
      nextMarkerId: 2,
    };

    // 跑過 2F 開場待機進入 floor_sweep telegraph
    state = runFrames(state, 5, INPUT_MASK_NONE, config, world, collector);
    expect(state.boss.currentMove).toBe('floor_sweep');
    expect(state.boss.phase).toBe('telegraph');

    // 前搖期間按 SWAP_1 傳送至高台安全點，等待完整 48F 前搖 + 30F 判定結束
    state = runFrames(state, 1, INPUT_BITS.SWAP_1, config, world, collector);
    state = runFrames(state, 85, INPUT_MASK_NONE, config, world, collector);

    const round = collector.getCurrentRound();
    expect(round.playerRemainingHp).toBe(config.player.hp);
    expect(round.perMove.floor_sweep.hitsTaken).toBe(0);
    expect(round.perMove.floor_sweep.dodgesTotal).toBe(1);
    expect(round.perMove.floor_sweep.dodgesByMethod.swap).toBe(1);
    expect(round.h2SwapDodgeRatio).toBe(1);
    expect(round.h3SwapLatency.samples).toEqual([4]);
  });

  it('主迴圈 advanceOneFrame 串接遙測：僅於啟用時收集、停用時零收集且狀態雜湊完全相同', () => {
    const config = loadConfig();
    const world = createRoomFromConfig(config);
    const runViaMainLoop = (enabled: boolean) => {
      let state = createInitialSimState(config, 707, TEST_SPAWN, world);
      let ctrl = createFrameControlState(config.meta.fps);
      let latch = createKeyboardLatch();
      const collector = createTelemetryCollector(config, { enabled, seed: 707 });

      // 放點 → 移動 → 按 I 鍵換位
      latch = handleKeyDown(latch, { code: 'KeyU' } as KeyboardEvent);
      latch = handleKeyUp(latch, { code: 'KeyU' } as KeyboardEvent);
      for (let i = 0; i < 20; i++) {
        if (i === 1) {
          latch = handleKeyDown(latch, { code: 'KeyD' } as KeyboardEvent);
        }
        if (i === 18) {
          latch = handleKeyUp(latch, { code: 'KeyD' } as KeyboardEvent);
          latch = handleKeyDown(latch, { code: 'KeyI' } as KeyboardEvent);
          latch = handleKeyUp(latch, { code: 'KeyI' } as KeyboardEvent);
        }
        const adv = advanceOneFrame(state, ctrl, 16_667, config, world, latch, {
          onStepExecuted: (_mask, _nextState, stepResult) => {
            if (collector.isEnabled()) {
              collector.consumeStep(stepResult, config);
            }
          },
        });
        state = adv.state;
        ctrl = adv.frameControl;
        latch = adv.latch;
      }
      return { hash: hashSimState(state), snapshot: collector.getSnapshot() };
    };

    const onRun = runViaMainLoop(true);
    const offRun = runViaMainLoop(false);
    expect(onRun.hash).toBe(offRun.hash);
    expect(onRun.snapshot.currentRound.totalSwaps).toBe(1);
    expect(offRun.snapshot.currentRound.totalSwaps).toBe(0);
    expect(offRun.snapshot.currentRound.framesObserved).toBe(0);
  });
});

describe('T-16 第二輪核心邏輯審查回歸（跨幀追蹤器洩漏、換位致命傷與招式邊界）', () => {
  /** 建立 #1／#2 兩顆地面紀錄點且玩家已著地的初始狀態。 */
  function makeTwoMarkerState(config: TunablesConfig, world: WorldData): SimState {
    const base = createInitialSimState(config, 7, TEST_SPAWN, world);
    const floorY = config.room.floor.y;
    return {
      ...base,
      markers: [
        createMarkerPoint(1, pxToFixed(250), floorY, 2, 0, 1),
        createMarkerPoint(2, pxToFixed(400), floorY, 2, 0, 2),
      ],
      nextMarkerId: 3,
    };
  }

  function hurtOnce(state: SimState, config: TunablesConfig, world: WorldData, attackId: number) {
    const p = state.player;
    return step(state, INPUT_MASK_NONE, config, {
      world,
      damageSources: [createDamageSource(createAabb(p.x, p.y, p.width, p.height), 1, attackId)],
    });
  }

  it('換位途中停用遙測、於下一次換位途中再啟用：舊 pending 輸入不得配對到新換位', () => {
    const config = loadConfig();
    const world = createRoomFromConfig(config);
    const collector = createTelemetryCollector(config);
    let state = makeTwoMarkerState(config, world);

    state = runFrames(state, 1, INPUT_BITS.SWAP_1, config, world, collector);
    expect(state.player.state).toBe('Swap');
    collector.setEnabled(false);
    state = runFrames(state, 30, INPUT_MASK_NONE, config, world, collector);
    state = runFrames(state, 1, INPUT_BITS.SWAP_2, config, world, collector);
    expect(state.player.state).toBe('Swap');
    collector.setEnabled(true);
    state = runFrames(state, 6, INPUT_MASK_NONE, config, world, collector);
    expect(collector.getCurrentRound().h3SwapLatency.samples).toEqual([]);

    // 之後完整觀測到的換位仍精準為 4F
    state = runFrames(state, 20, INPUT_MASK_NONE, config, world, collector);
    state = runFrames(state, 1, INPUT_BITS.SWAP_1, config, world, collector);
    runFrames(state, 6, INPUT_MASK_NONE, config, world, collector);
    expect(collector.getCurrentRound().h3SwapLatency.samples).toEqual([4]);
  });

  it('模擬狀態被換回 frame 0（例如開始錄製）：封存舊輪次，且不得與新戰鬥串成連鎖吃招', () => {
    const config = loadConfig();
    const world = createRoomFromConfig(config);
    const collector = createTelemetryCollector(config);
    const fresh = createInitialSimState(config, 7, TEST_SPAWN, world);

    collector.consumeStep(hurtOnce({ ...fresh, frame: 5000 }, config, world, 9001), config);
    collector.consumeStep(hurtOnce(fresh, config, world, 9001), config);

    const snapshot = collector.getSnapshot();
    expect(snapshot.overallSummary.chainHitCount).toBe(0);
    expect(snapshot.completedRounds.length).toBe(1);
    expect(snapshot.completedRounds[0].totalHitsTaken).toBe(1);
    expect(snapshot.currentRound.totalHitsTaken).toBe(1);
    expect(snapshot.currentRound.startFrame).toBe(0);
  });

  it('傳送途中已受致命傷（HP 0、尚未轉入 Dead）時判定結束，不得計為成功迴避', () => {
    const config = loadConfig();
    const world = createRoomFromConfig(config);
    const collector = createTelemetryCollector(config);
    const base = makeTwoMarkerState(config, world);
    let state: SimState = {
      ...base,
      nextAttackInstanceId: 501,
      player: { ...base.player, hp: 1 },
      boss: {
        ...base.boss,
        phase: 'active',
        phaseFrame: config.boss.moves.markerEraser.activeFrames - 2,
        currentMove: 'marker_wipe_wave',
        lastScheduledMove: 'marker_wipe_wave',
        segmentIndex: 1,
        attackInstanceId: 500,
        markerWipeApplied: true,
      },
    };
    collector.consumeEvents([
      createBossMoveStartedEvent(0, 'marker_wipe_wave', 'telegraph'),
      createBossSegmentStartedEvent(0, 'marker_wipe_wave', 1, 500),
    ]);

    const p = state.player;
    const first = step(state, INPUT_BITS.SWAP_1, config, {
      world,
      damageSources: [createDamageSource(createAabb(p.x, p.y, p.width, p.height), 1, 9001)],
    });
    collector.consumeStep(first, config);
    state = first.state;
    expect(state.player.state).toBe('Swap');
    expect(state.player.hp).toBe(0);

    let endedWhileSwap = false;
    for (let i = 0; i < 20 && state.player.state !== 'Dead'; i++) {
      const res = step(state, INPUT_MASK_NONE, config, { world });
      collector.consumeStep(res, config);
      if (res.telemetryEvents.some((e) => e.type === 'boss_segment_ended')) {
        endedWhileSwap = res.state.player.state === 'Swap';
      }
      state = res.state;
    }
    expect(endedWhileSwap).toBe(true);
    expect(state.player.state).toBe('Dead');
    expect(collector.getCurrentRound().outcome).toBe('defeat');
    expect(collector.getCurrentRound().dodgesTotal).toBe(0);
  });

  it('後搖 0F 且連出同一招時，每次出招仍各發一次 boss_move_started／boss_move_ended', () => {
    const base = loadConfig();
    const config: TunablesConfig = {
      ...base,
      boss: {
        ...base.boss,
        openingWaitFrames: 0,
        scheduleWeights: [0, 1, 0, 0],
        moves: {
          ...base.boss.moves,
          tripleCharge: { ...base.boss.moves.tripleCharge, recoveryFrames: 0 },
        },
      },
    };
    const world = createRoomFromConfig(config);
    let state = createInitialSimState(config, 7, TEST_SPAWN, world);
    let started = 0;
    let ended = 0;
    let firstSegments = 0;
    for (let i = 0; i < 400; i++) {
      const res = step(state, INPUT_MASK_NONE, config, { world });
      for (const ev of res.telemetryEvents) {
        if (ev.type === 'boss_move_started') started += 1;
        if (ev.type === 'boss_move_ended') ended += 1;
        if (ev.type === 'boss_segment_started' && ev.segmentIndex === 1) firstSegments += 1;
      }
      state = res.state;
    }
    expect(firstSegments).toBeGreaterThan(1);
    expect(started - firstSegments).toBeGreaterThanOrEqual(0);
    expect(started - firstSegments).toBeLessThanOrEqual(1);
    expect(started - ended).toBe(1);
  });
});
