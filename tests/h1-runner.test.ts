// tests/h1-runner.test.ts｜T-16 H1 批次驗證工具、候選佈局與反應式腳本單元測試（GDD 第 7.2、10.8 節）。

import { describe, expect, it } from 'vitest';
import { TELEMETRY_BOSS_MOVES } from '../src/debug/telemetry';
import { overlapsSolidOrOutOfBounds } from '../src/sim/collision';
import { hashSimState } from '../src/sim/hash';
import { INPUT_BITS, INPUT_MASK_ALL } from '../src/sim/input';
import { getPlayerTopLeftFromMarker } from '../src/sim/marker';
import { createRoomFromConfig } from '../src/sim/world';
import {
  BOSS_MOVE_LABELS,
  createH1InitialState,
  evaluateH1PrototypeVerdict,
  formatH1BatchReport,
  loadDefaultTunablesConfig,
  loadH1LayoutsFixture,
  runH1BatchVerification,
  runH1SingleRound,
  type H1PrototypeCellResult,
} from '../tools/h1-runner';
import { decideH1PlayerInput } from './fixtures/h1-script';

describe('T-16｜H1 候選佈局與反應式腳本', () => {
  it('h1-layouts.json 包含 4 套真實地形候選佈局，雙槽點與起始站位皆合法不卡牆不出界', () => {
    const config = loadDefaultTunablesConfig();
    const fixture = loadH1LayoutsFixture();
    const world = createRoomFromConfig(config);

    const ids = fixture.layouts.map((l) => l.id);
    expect(ids).toEqual(['dual_ground', 'ground_and_platform', 'dual_platform', 'near_wall']);
    expect(fixture.roundsPerCase).toBe(10);

    for (let i = 0; i < fixture.layouts.length; i++) {
      const layout = fixture.layouts[i];
      const spawnBox = {
        x: layout.playerSpawn.x,
        y: layout.playerSpawn.y,
        width: config.player.hitbox.width,
        height: config.player.hitbox.height,
      };
      expect(
        overlapsSolidOrOutOfBounds(spawnBox, world.solids, world.bounds),
        `佈局 ${layout.id} 起始站位不可重疊實心或出界`,
      ).toBe(false);

      const state = createH1InitialState(layout, fixture.baseSeed, config, world, null);
      expect(state.player.placeMarkerCooldownFrames).toBe(0);
      expect(state.markers.length).toBe(2);
      expect(state.markers.map((m) => m.slot)).toEqual([1, 2]);
      expect(state.markers[0].usesLeft).toBe(config.marker.usesLeft);
      expect(state.markers[1].usesLeft).toBe(config.marker.usesLeft);

      for (let m = 0; m < state.markers.length; m++) {
        const topLeft = getPlayerTopLeftFromMarker(
          state.markers[m],
          config.player.hitbox.width,
          config.player.hitbox.height,
        );
        const markerPlayerBox = {
          x: topLeft.x,
          y: topLeft.y,
          width: config.player.hitbox.width,
          height: config.player.hitbox.height,
        };
        expect(
          overlapsSolidOrOutOfBounds(markerPlayerBox, world.solids, world.bounds),
          `佈局 ${layout.id} 槽位 #${state.markers[m].slot} 落點不可重疊實心或出界`,
        ).toBe(false);
      }
    }
  });

  it('decideH1PlayerInput 為純確定性唯讀腳本，絕不修改 SimState 且使用 T-11F 專屬雙槽換位位元', () => {
    const config = loadDefaultTunablesConfig();
    const fixture = loadH1LayoutsFixture();
    const world = createRoomFromConfig(config);
    const groundAndPlatform = fixture.layouts.find((l) => l.id === 'ground_and_platform');
    expect(groundAndPlatform).toBeDefined();

    // 情境 1：全場地板掃擊前搖末段 → 應按 SWAP_1 傳送上低高台 (#1)
    const baseState = createH1InitialState(groundAndPlatform!, 1000, config, world, null);
    const sweepTelegraphState = {
      ...baseState,
      boss: {
        ...baseState.boss,
        phase: 'telegraph' as const,
        currentMove: 'floor_sweep' as const,
        phaseFrame: config.boss.moves.floorSweep.telegraphFrames - 4,
      },
    };
    const hashBefore = hashSimState(sweepTelegraphState);
    const mask1 = decideH1PlayerInput(sweepTelegraphState, config);
    const mask2 = decideH1PlayerInput(sweepTelegraphState, config);
    const hashAfter = hashSimState(sweepTelegraphState);

    expect(mask1).toBe(mask2);
    expect(mask1 & ~INPUT_MASK_ALL).toBe(0);
    expect((mask1 & INPUT_BITS.SWAP_1) !== 0).toBe(true);
    expect(hashAfter).toBe(hashBefore);

    // 情境 2：雙高台且 #1 已耗盡、僅剩 #2 高台點 → 應按 SWAP_2 傳送上高高台 (#2)
    const dualPlatform = fixture.layouts.find((l) => l.id === 'dual_platform')!;
    const dpState = createH1InitialState(dualPlatform, 1000, config, world, null);
    const dpSlot2OnlyState = {
      ...dpState,
      markers: dpState.markers.filter((m) => m.slot === 2),
      boss: {
        ...dpState.boss,
        phase: 'telegraph' as const,
        currentMove: 'floor_sweep' as const,
        phaseFrame: config.boss.moves.floorSweep.telegraphFrames - 4,
      },
    };
    const maskSlot2 = decideH1PlayerInput(dpSlot2OnlyState, config);
    expect((maskSlot2 & INPUT_BITS.SWAP_2) !== 0).toBe(true);
    expect((maskSlot2 & INPUT_BITS.SWAP_1) === 0).toBe(true);
  });
});

describe('T-16｜H1 批次驗證工具執行與判定', () => {
  it('確定性：同種子、同佈局兩次執行（原型模式與標準排程模式）結果 100% 相同', () => {
    const config = loadDefaultTunablesConfig();
    const fixture = loadH1LayoutsFixture();
    const world = createRoomFromConfig(config);
    const layout = fixture.layouts[1]; // ground_and_platform

    const protoRunA = runH1SingleRound({
      roundIndex: 1,
      seed: 1005,
      layout,
      config,
      world,
      durationFrames: 360,
      mode: 'prototype',
      targetPrototype: 'floor_sweep',
      playerScript: decideH1PlayerInput,
    });
    const protoRunB = runH1SingleRound({
      roundIndex: 1,
      seed: 1005,
      layout,
      config,
      world,
      durationFrames: 360,
      mode: 'prototype',
      targetPrototype: 'floor_sweep',
      playerScript: decideH1PlayerInput,
    });
    expect(protoRunA).toEqual(protoRunB);

    const stdRunA = runH1SingleRound({
      roundIndex: 1,
      seed: 1005,
      layout,
      config,
      world,
      durationFrames: 900,
      mode: 'standard',
      targetPrototype: null,
      playerScript: decideH1PlayerInput,
    });
    const stdRunB = runH1SingleRound({
      roundIndex: 1,
      seed: 1005,
      layout,
      config,
      world,
      durationFrames: 900,
      mode: 'standard',
      targetPrototype: null,
      playerScript: decideH1PlayerInput,
    });
    expect(stdRunA).toEqual(stdRunB);
  });

  it('不同種子在標準排程下可產生不同 Boss 出招順序', () => {
    const config = loadDefaultTunablesConfig();
    const fixture = loadH1LayoutsFixture();
    const world = createRoomFromConfig(config);
    const layout = fixture.layouts[2]; // dual_platform

    const sequences = new Set<string>();
    for (let i = 0; i < 10; i++) {
      const res = runH1SingleRound({
        roundIndex: i + 1,
        seed: fixture.baseSeed + i,
        layout,
        config,
        world,
        durationFrames: 900,
        mode: 'standard',
        targetPrototype: null,
        playerScript: decideH1PlayerInput,
      });
      expect(res.bossMoveSequence.length).toBeGreaterThanOrEqual(4);
      sequences.add(res.bossMoveSequence.join('>'));
    }

    expect(sequences.size).toBeGreaterThan(1);
  });

  it('4 套候選佈局 × 5 個原型 × 10 輪皆可正常跑完並產出有效結果表與 H1 判定（無 NaN、無例外）', () => {
    const report = runH1BatchVerification({
      roundsPerCase: 10,
      prototypeDurationFrames: 360,
      standardDurationFrames: 900,
    });

    expect(report.layouts.length).toBe(4);
    expect(report.prototypes).toEqual(TELEMETRY_BOSS_MOVES);
    expect(report.prototypeMatrix.length).toBe(20);
    expect(report.standardSchedule.length).toBe(4);

    // 驗證每一個儲存格皆完成 10 輪且所有數值為有限非負數（零 NaN / Infinity）
    for (let i = 0; i < report.prototypeMatrix.length; i++) {
      const cell = report.prototypeMatrix[i];
      expect(cell.rounds.length).toBe(10);
      expect(cell.damagedRounds + cell.zeroDamageRounds).toBe(10);
      expect(Number.isFinite(cell.totalHitsTaken)).toBe(true);
      expect(Number.isFinite(cell.prototypeHitsTaken)).toBe(true);
      expect(Number.isFinite(cell.totalDamageTaken)).toBe(true);
      expect(Number.isFinite(cell.totalChainHits)).toBe(true);
      expect(Number.isFinite(cell.h2SwapDodgeRatio)).toBe(true);
      expect(Number.isFinite(cell.h2SwapDodgePercent)).toBe(true);
      expect(cell.h2SwapDodgeRatio).toBeGreaterThanOrEqual(0);
      expect(cell.h2SwapDodgeRatio).toBeLessThanOrEqual(1);
      expect(Number.isFinite(cell.totalBossDamageDealt)).toBe(true);

      // 驗證每輪種子嚴格為 baseSeed + i
      for (let r = 0; r < cell.rounds.length; r++) {
        // 每一輪第一招必為指定原型（含 ultimate_recovery），避免空跑卻算成零受傷
        expect(cell.rounds[r].bossMoveSequence[0]).toBe(cell.prototype);
        expect(cell.rounds[r].seed).toBe(report.baseSeed + r);
      }
    }

    // 驗證標準隨機排程下每個佈局皆因不同種子產生多種出招順序
    for (let i = 0; i < report.standardSchedule.length; i++) {
      const std = report.standardSchedule[i];
      expect(std.rounds.length).toBe(10);
      expect(std.distinctMoveSequenceCount).toBeGreaterThan(1);
      expect(Number.isFinite(std.summary.h2SwapDodgeRatio)).toBe(true);
      expect(Number.isFinite(std.summary.h3SwapLatency.avgFrames)).toBe(true);
    }

    // 驗證純文字結果表格式（LF 換行、無 NaN、包含所有佈局、所有原型與 H1 判定）
    const formatted = formatH1BatchReport(report);
    expect(formatted.includes('\r')).toBe(false);
    expect(formatted.endsWith('\n')).toBe(true);
    expect(formatted.includes('NaN')).toBe(false);
    expect(formatted.includes('Infinity')).toBe(false);
    for (const layout of report.layouts) {
      expect(formatted.includes(layout.id)).toBe(true);
      expect(formatted.includes(layout.name)).toBe(true);
    }
    for (const proto of TELEMETRY_BOSS_MOVES) {
      expect(formatted.includes(proto)).toBe(true);
      expect(formatted.includes(BOSS_MOVE_LABELS[proto])).toBe(true);
    }
    expect(formatted.includes('H1 通過判定')).toBe(true);
    expect(
      formatted.includes('【通過 PASS】') || formatted.includes('【未通過 FAIL】'),
    ).toBe(true);
  });

  it('evaluateH1PrototypeVerdict 嚴格依 GDD 第 7.2 與 10.8 節計算通過／未通過條件', () => {
    const fixture = loadH1LayoutsFixture();
    const makeStubCell = (
      layoutId: string,
      layoutName: string,
      prototype: (typeof TELEMETRY_BOSS_MOVES)[number],
      totalHitsTaken: number,
      prototypeHitsTaken: number,
    ): H1PrototypeCellResult => ({
      layoutId,
      layoutName,
      prototype,
      roundsCount: 10,
      baseSeed: 1000,
      rounds: [],
      summary: {
        roundCount: 10,
        victories: 0,
        defeats: 0,
        aborted: 10,
        inProgress: 0,
        totalFramesObserved: 6000,
        totalSwaps: 0,
        completedSwaps: 0,
        cancelledSwaps: 0,
        swapsBySource: {
          'Idle/Run': 0,
          Air: 0,
          MeleeAttack: 0,
          IDash: 0,
          NormalDash: 0,
          PlaceMarker: 0,
          HurtStunBuffered: 0,
        },
        swapsBySlot: { 1: 0, 2: 0 },
        iDashCount: 0,
        normalDashCount: 0,
        totalHitsTaken,
        chainHitCount: 0,
        perMove: {
          floor_sweep: {
            hitsTaken: prototype === 'floor_sweep' ? prototypeHitsTaken : 0,
            damageTaken: 0,
            dodgesTotal: 0,
            dodgesByMethod: { swap: 0, iDash: 0, normalDash: 0, positioning: 0 },
          },
          triple_dash: {
            hitsTaken: prototype === 'triple_dash' ? prototypeHitsTaken : 0,
            damageTaken: 0,
            dodgesTotal: 0,
            dodgesByMethod: { swap: 0, iDash: 0, normalDash: 0, positioning: 0 },
          },
          marker_wipe_wave: {
            hitsTaken: prototype === 'marker_wipe_wave' ? prototypeHitsTaken : 0,
            damageTaken: 0,
            dodgesTotal: 0,
            dodgesByMethod: { swap: 0, iDash: 0, normalDash: 0, positioning: 0 },
          },
          landing_trap: {
            hitsTaken: prototype === 'landing_trap' ? prototypeHitsTaken : 0,
            damageTaken: 0,
            dodgesTotal: 0,
            dodgesByMethod: { swap: 0, iDash: 0, normalDash: 0, positioning: 0 },
          },
          ultimate_recovery: {
            hitsTaken: 0,
            damageTaken: 0,
            dodgesTotal: 0,
            dodgesByMethod: { swap: 0, iDash: 0, normalDash: 0, positioning: 0 },
          },
        },
        dodgesTotal: 0,
        dodgesByMethod: { swap: 0, iDash: 0, normalDash: 0, positioning: 0 },
        h2SwapDodgeRatio: 0,
        h2SwapDodgePercent: 0,
        h3SwapLatency: { samples: [], count: 0, avgFrames: 0, minFrames: 0, maxFrames: 0 },
        damageTakenTotal: totalHitsTaken,
        damageDealtTotal: 0,
      },
      totalHitsTaken,
      prototypeHitsTaken,
      totalDamageTaken: totalHitsTaken,
      totalChainHits: 0,
      damagedRounds: totalHitsTaken > 0 ? 1 : 0,
      zeroDamageRounds: totalHitsTaken > 0 ? 9 : 10,
      h2SwapDodgeRatio: 0,
      h2SwapDodgePercent: 0,
      totalBossDamageDealt: 0,
    });

    // 情境 A：每套佈局都至少吃過招，且全部 5 原型皆至少有一套佈局受傷 → PASS
    const passCells: H1PrototypeCellResult[] = [];
    for (let l = 0; l < fixture.layouts.length; l++) {
      const layout = fixture.layouts[l];
      for (let p = 0; p < TELEMETRY_BOSS_MOVES.length; p++) {
        const proto = TELEMETRY_BOSS_MOVES[p];
        const hit = l === p % fixture.layouts.length ? 2 : 0;
        const directHit = proto === 'ultimate_recovery' ? 0 : hit;
        passCells.push(makeStubCell(layout.id, layout.name, proto, hit, directHit));
      }
    }
    const passVerdict = evaluateH1PrototypeVerdict(fixture.layouts, TELEMETRY_BOSS_MOVES, passCells);
    expect(passVerdict.passed).toBe(true);
    expect(passVerdict.passedDamagingPrototypes).toBe(true);
    expect(passVerdict.noSingleLayoutZeroDamageAllFive).toBe(true);
    expect(passVerdict.everyPrototypeHasFailureLayout).toBe(true);
    expect(passVerdict.zeroDamageLayouts).toEqual([]);
    expect(passVerdict.zeroFailurePrototypes).toEqual([]);

    // 情境 B：若 dual_platform 零受傷通殺全部 5 原型 → FAIL
    const failZeroLayoutCells = passCells.map((c) =>
      c.layoutId === 'dual_platform'
        ? makeStubCell(c.layoutId, c.layoutName, c.prototype, 0, 0)
        : c,
    );
    const failLayoutVerdict = evaluateH1PrototypeVerdict(
      fixture.layouts,
      TELEMETRY_BOSS_MOVES,
      failZeroLayoutCells,
    );
    expect(failLayoutVerdict.passed).toBe(false);
    expect(failLayoutVerdict.noSingleLayoutZeroDamageAllFive).toBe(false);
    expect(failLayoutVerdict.zeroDamageLayouts).toEqual(['dual_platform']);
  });
});
