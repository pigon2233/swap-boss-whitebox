# fix-render-terrain｜M1 白盒地形未繪製修正

## 工作卡 id
fix-render-terrain（M1 白盒實機截圖：地板、2 座平台、左右牆未顯示）

## 根因
- `src/render/scene.ts` 的 `createSceneRenderer().draw()` 與 `drawSceneFrame()` 先呼叫 `src/render/canvas.ts` 的 `renderScene()` 繪製背景、地形與玩家。
- `renderScene()` 直接把定點數房間尺寸（`world.bounds.width = 307200`、`height = 153600`）傳入 `computeViewportScale()`，
  得到 `scaleX = floor(1200×100 / 307200) = 0`、`scaleY = floor(600×100 / 153600) = 0`，所有地形矩形寬高歸零，畫面只剩白底。
- 玩家、紀錄點、判定框則走 `scene.ts` 內的 `computeRoomPixelScale()`（先 `fixedToPx` 轉像素：1200×600 → 縮放 100%），所以正常顯示。

## 修正內容
- `src/render/scene.ts`
  - 不再呼叫 `canvas.ts` 的 `renderScene()`（移除該 import 與 `RenderInput`）。
  - 新增 `buildTerrainRenderDescriptors(world, canvasWidth, canvasHeight)`（匯出、純函式）：以 `computeRoomPixelScale` ＋ `scaleAabbToCanvasRect` 換算 `world.solids` 全部地形，
    與玩家／紀錄點／判定框共用同一像素縮放基準。
  - 新增 `drawBackgroundAndTerrain()`：白底（`WHITEBOX_COLORS.background`）清除整個畫布，再以灰底 `#cccccc`＋黑框 `#000000` 繪製全部地形。
  - `draw()` 與 `drawSceneFrame()` 改為：`drawBackgroundAndTerrain` → `drawCombatVisuals`（紀錄點、換位疊層、玩家、判定框）。
    玩家原本即由 `drawCombatVisuals` 覆蓋重繪，移除 `renderScene` 不影響玩家顯示。
  - 渲染層仍只讀 `SimState`／`WorldData`，不回寫任何欄位。
- 未修改 `src/render/canvas.ts`、`src/main.ts`、`src/sim/**`、`config/**`。

## 實際修改的檔案清單
- `src/render/scene.ts`（修改）
- `tests/render-scene.test.ts`（新建）
- `logs/fix-render-terrain.md`（新建）

## 新增測試（tests/render-scene.test.ts）
以 `config/tunables.json` ＋ `createRoomFromConfig` ＋ `createInitialSimState` 建立世界與初始狀態（出生點設於地板頂面），
用假 `CanvasRenderingContext2D` 記錄 `fillRect`／`strokeRect` 及當下 `fillStyle`／`strokeStyle`：
1. 第一筆為白底整畫布清除；地板 1、平台 2、牆 2 皆以灰色 `fillRect`＋黑框 `strokeRect` 繪製，`w > 0 && h > 0`，且位於 1200×600 範圍內。
2. 地形像素座標與 `config.room` ÷ 256 一致（地板 y = 550px、左牆 x = 0、右牆右緣 = 1200），2 座平台高度不同。
3. 玩家 fillRect 腳底（y + h）等於地板頂邊（550），不歸零。
4. 繪製前後 `state`／`world` JSON 快照完全相同（不回寫）。

## 驗收指令與結果
| 指令 | 結果 |
|---|---|
| `npm run typecheck` | 通過（`tsc --noEmit` 無錯誤） |
| `npm run build` | 通過（25 modules，`dist/assets/index-*.js` 69.12 kB，built in 160ms） |
| `npx vitest run` | 通過：Test Files 18 passed (18)、Tests 199 passed (199)；含 `tests/render-scene.test.ts (4 tests)` |

## 未解決問題
- `src/render/canvas.ts` 的 `renderScene()` 本身仍有定點／像素單位混用 bug（本卡不在允許修改範圍）。目前已無呼叫端使用它，
  建議另開工作卡修正或移除，避免日後誤用。
- 未做 git commit／push，未刪除任何檔案。
