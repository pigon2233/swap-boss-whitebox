// tests/fixtures/scripts/update-golden.ts｜重新產生 tests/golden/*.golden.json 黃金雜湊檔（npm run golden:update）。
// 刻意變更模擬行為時執行，並須在對應工作卡 logs/<id>.md 記錄原因與差異（tasks.md 規則）。

import { mkdirSync, writeFileSync } from 'node:fs';
import {
  buildGoldenSnapshot,
  formatGoldenSnapshotJson,
  getGoldenSnapshotPath,
  GOLDEN_DIR,
  GOLDEN_SCENARIO_IDS,
} from './golden-scenarios';

function main(): void {
  mkdirSync(GOLDEN_DIR, { recursive: true });

  for (let i = 0; i < GOLDEN_SCENARIO_IDS.length; i++) {
    const scenarioId = GOLDEN_SCENARIO_IDS[i];
    const snapshot = buildGoldenSnapshot(scenarioId);
    const outPath = getGoldenSnapshotPath(scenarioId);
    const content = formatGoldenSnapshotJson(snapshot);
    writeFileSync(outPath, content, { encoding: 'utf8' });
    console.log(
      `[golden:update] ${scenarioId} -> ${snapshot.frameCount}F | config=${snapshot.configHash} | initial=${snapshot.initialHash} | final=${snapshot.finalHash} | transitions=${snapshot.transitionLines.length}`,
    );
  }
}

main();
