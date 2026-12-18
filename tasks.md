# tasks.md｜swap-boss-whitebox 工作卡（v2，關卡 B 已通過）

狀態：v2，關卡 B 已於 2026-12-17 通過，階段 3 執行中。依 Claude 第 1 次計畫審查（`logs/plan-review-claude.md`）與 GDD v0.9 第 10 節重拆。關卡 B 通過前不得派工執行。

## 使用規則

- 執行者必須先讀 `AGENTS.md`、`docs/brief.md`、`docs/gdd.md`、`docs/decisions.md` 與自己那張工作卡。規格以 `docs/gdd.md`（v0.9）為準，第 10 節與前文衝突時以第 10 節為準。
- 「輸入檔案」列出該卡可以新增或修改的檔案；該卡可讀取其他已完成卡片的產出，但不得修改。需要修改清單外的檔案時停下回報。
- 每張卡的驗收至少包含：`npm run typecheck` 無錯、`npm run build` 通過、`npx vitest run` 全綠（含先前卡片的測試與黃金測試）。
- T-07 之後的每張卡：黃金測試必須全綠；若因刻意的行為變更需要重新產生黃金檔，須在 `logs/<id>.md` 寫明原因與差異。
- 每張卡都要跑寫死數值掃描：`src/` 內除 0、1、2 與定點比例等結構常數外，不得出現遊戲數值。
- 模擬層測試若需要傷害來源、目標或 Hazard，一律在測試內注入假物件，不得依賴後面卡片的系統。
- 驗收結果寫進 `logs/<id>.md`，寫完即停。
- 規格沒寫清楚的地方不准自己補規則，停下寫進 `logs/<id>.md`。

## 派工方式（階段 3 使用，現在不執行）

- 主力 `agy`（Antigravity CLI 1.5.32）：在專案根目錄執行 `agy -p "依 AGENTS.md 只做工作卡 T-xx，完成後寫 logs/T-xx.md 並停止" --mode accept-edits --print-timeout 30m`。
- 雜工 `pi` 1.10.0：`pi -p "依 AGENTS.md 只做工作卡 T-xx，完成後寫 logs/T-xx.md 並停止"`，必要時以 `--provider`／`--model` 指定模型。

---

## M1｜白盒骨架、60Hz 定點模擬、玩家狀態機與雙換位

### T-01　專案骨架：Vite + TypeScript + Vitest + 參數檔
- 指派：pi（雜工）
- 輸入檔案：`package.json`、`package-lock.json`、`tsconfig.json`、`vite.config.ts`、`vitest.config.ts`、`index.html`、`.gitignore`、`.gitattributes`、`config/tunables.json`、`tests/fixtures/golden-tunables.json`、`src/main.ts`、`src/sim/.gitkeep`、`src/render/.gitkeep`、`src/debug/.gitkeep`、`tests/.gitkeep`、`tests/tunables.test.ts`、`README.md`、`logs/T-01.md`
- 做什麼：建立 Vite + TypeScript + Vitest 專案與資料夾骨架 `src/sim/`、`src/render/`、`src/debug/`、`tests/`、`tests/fixtures/`。新增 scripts：`dev`、`build`、`test`（`vitest run`）、`typecheck`（`tsc --noEmit`）。建立單一參數檔 `config/tunables.json`，填入 `docs/gdd.md` 第 2.2、3、10 節全部初值；秒數一律先換成整數幀，速度一律換成每幀定點單位（1px = 256），並在 README 記錄換算方式。複製一份內容相同的 `tests/fixtures/golden-tunables.json` 作為黃金測試凍結設定。`.gitattributes` 規定 `*.json` 與 `tests/golden/**` 使用 `eol=lf`。`src/main.ts` 只顯示空白頁。對應第 9.1、9.4、10.9 節。
- 驗收方式：`npm install` 後 `npm run typecheck`、`npm run build`、`npx vitest run` 全部通過；`tests/tunables.test.ts` 驗證兩個 JSON 可載入、所有數值為整數、兩者內容一致；`git check-attr eol -- config/tunables.json` 顯示 lf。
- 依賴：無
- 狀態：[x] 完成（2026-12-17，總指揮驗收通過）

### T-02　定點整數、固定 60Hz 迴圈、世界資料、AABB 碰撞、種子 RNG 與雜湊
- 指派：agy（Antigravity 主力）
- 輸入檔案：`src/sim/fixed.ts`、`src/sim/loop.ts`、`src/sim/world.ts`、`src/sim/collision.ts`、`src/sim/rng.ts`、`src/sim/state.ts`、`src/sim/hash.ts`、`src/sim/config.ts`、`tests/fixed.test.ts`、`tests/collision.test.ts`、`tests/loop.test.ts`、`tests/hash.test.ts`、`logs/T-02.md`
- 做什麼：整數定點工具，含統一整數除法函式（向負無限大取整）；60Hz 累加器，每畫面最多補 5 步，提供暫停、逐幀、慢動作所需的「每畫面步數」控制，模擬步本身不接觸真實時間；白盒世界資料型別（AABB 實心地形、Hazard 區、房間邊界）與自寫 AABB 碰撞解析；種子 RNG，內部狀態放在模擬狀態內，加權抽取用整數取餘數；模擬狀態型別骨架；狀態雜湊只在 `src/sim/hash.ts` 實作，依固定欄位順序序列化整數；設定檔雜湊：解析 JSON、依排序鍵重新序列化、換行正規化為 LF 後雜湊；每幀整數斷言工具。對應第 9.2、10.9 節。
- 驗收方式：`npx vitest run` 通過，涵蓋：負數整數除法向負無限大取整、碰撞不穿透、同種子 RNG 序列相同、累加器在不同真實幀間隔下步數結果相同且不超過每畫面 5 步、同一狀態雜湊穩定、鍵順序不同或 CRLF／LF 不同的同一設定得到相同設定雜湊；`rg` 檢查 `src/sim/` 無 `Math.random`、`Date`、`performance`、`JSON.stringify` 用於狀態雜湊。
- 依賴：T-01
- 狀態：[x] 完成（2026-12-17，總指揮驗收通過）

### T-03　輸入遮罩、輸入緩衝與 step 骨架
- 指派：agy（Antigravity 主力）
- 輸入檔案：`src/sim/input.ts`、`src/sim/buffer.ts`、`src/sim/step.ts`、`src/sim/log.ts`、`src/sim/state.ts`、`tests/input-buffer.test.ts`、`tests/step-pure.test.ts`、`logs/T-03.md`
- 做什麼：每幀輸入位元遮罩（左右上下、jump、dash、attack、place_marker、swap、reset）與上一幀遮罩（存於狀態）以推出按下邊緣；單格輸入緩衝，依第 10.6 節：按下當幀 TTL = 6，每幀先嘗試消耗、未消耗幀末減 1；新輸入覆蓋舊的；同幀優先序 換位 > 衝刺 > 跳 > 平 A。`step(state, input, config) → { state, events }` 純函式，不修改傳入狀態，固定每幀更新順序骨架；狀態轉換日誌（幀號、前狀態、後狀態、原因）；events 為附加輸出，不納入狀態雜湊。對應第 2.2、9.2、9.4、10.6 節。
- 驗收方式：`npx vitest run` 通過，涵蓋：按下當幀與後 5 幀有效、第 7 個模擬幀失效、新輸入覆蓋、同幀優先序、按住不重複產生邊緣、step 呼叫前後傳入狀態不變。
- 依賴：T-02
- 狀態：[x] 完成（2026-12-18，總指揮驗收通過）

### T-04　玩家基礎平台移動（含貼牆滑落與蹬牆跳）
- 指派：agy（Antigravity 主力）
- 輸入檔案：`src/sim/player.ts`、`src/sim/step.ts`、`src/sim/state.ts`、`tests/player-move.test.ts`、`logs/T-04.md`
- 做什麼：依第 10.1 節初值實作左右加減速、重力、最大落速、跳躍、可變跳躍截斷、土狼時間 6F、跳躍緩衝 6F、貼牆滑落、蹬牆跳與 8F 輸入鎖定；白盒 M1 必做貼牆滑落與蹬牆跳。狀態：Idle、Run、Air。對應第 2.1、8、10.1、10.6 節。
- 驗收方式：`npx vitest run` 通過，涵蓋：加速到跑速的幀數、地面停止幀數、滿跳高度、放開跳鍵截斷、土狼時間第 6 幀可跳第 7 幀不可、貼牆滑落落速上限、蹬牆跳初速與鎖定期間忽略朝牆輸入；同一輸入序列跑兩次狀態雜湊相同。
- 依賴：T-03
- 狀態：[x] 完成（2026-12-18，總指揮驗收通過）

### T-05　玩家受擊、硬直、Dead、inCombat 與白盒重置
- 指派：agy（Antigravity 主力）
- 輸入檔案：`src/sim/damage.ts`、`src/sim/player.ts`、`src/sim/step.ts`、`src/sim/state.ts`、`tests/helpers/fake-hit.ts`、`tests/damage.test.ts`、`logs/T-05.md`
- 做什麼：玩家 HP、受擊判定入口（接受一般化的傷害來源：判定框、傷害、AttackInstanceID、來源中心 x）；依第 10.4 節：受擊當幀起 65F 無敵（含 20F 硬直）、無敵期間再被打忽略、擊退向量、硬直期間移動；Dead 鎖定輸入；`inCombat` 欄位：白盒從載入或重置起為 true；白盒重置：Dead 後 60F 自動重置或 reset 輸入立即重置，回復滿血、清空紀錄點（紀錄點欄位若不存在則略過）、RNG 回該輪種子。測試以 `tests/helpers/fake-hit.ts` 注入假傷害來源。對應第 2.1、10.4、10.8 節。
- 驗收方式：`npx vitest run` 通過，涵蓋：受擊扣血與擊退方向、65F 內再被打不扣血、硬直 20F 期間不可操作、HP 歸零進 Dead、Dead 後 60F 重置、reset 輸入立即重置、同一 AttackInstanceID 不重複扣血。
- 依賴：T-04
- 狀態：[x] 完成（2026-12-18，總指揮驗收通過）

### T-06　輸入錄製、確定性重播與黃金雜湊測試
- 指派：agy（Antigravity 主力）
- 輸入檔案：`src/sim/replay.ts`、`src/sim/hash.ts`、`src/debug/recorder.ts`、`tests/golden/`、`tests/fixtures/scripts/`、`tests/replay.test.ts`、`package.json`、`logs/T-06.md`
- 做什麼：錄製格式為每幀輸入位元遮罩清單＋設定檔雜湊＋隨機種子＋調參事件（生效幀號＋新設定內容）；重播以錄製輸入驅動 `step`，逐幀計算狀態雜湊（使用 T-02 的 `src/sim/hash.ts`，不另建雜湊實作）；黃金測試使用凍結的 `tests/fixtures/golden-tunables.json` 與固定輸入腳本，逐幀雜湊存入 `tests/golden/`；新增 script `golden:update` 供刻意變更時重新產生黃金檔。（總指揮 2026-12-18 追加）更新 `src/sim/hash.ts`，讓 `hashSimState` 涵蓋 T-03／T-04／T-05 新增的全部 `SimState` 與 `PlayerState` 欄位（含 `prevInputMask`、`inputBuffer`、牆面接觸、土狼與蹬牆鎖定計數、`inCombat`、`spawn`、`hitAttackInstanceIds` 等），欄位順序固定。對應第 9.2、9.4、10.9 節。
- 驗收方式：`npx vitest run` 通過，包含黃金雜湊測試、「同一紀錄重播兩次逐幀雜湊與狀態日誌逐行一致」、含調參事件的紀錄重播結果與當時執行一致；（總指揮追加）新增測試逐一修改 `SimState` 每個欄位（含巢狀與陣列欄位），驗證每個欄位改變都會改變狀態雜湊，且測試以型別或欄位列舉確保日後新增欄位未納入雜湊時會失敗。
- 依賴：T-05
- 狀態：[x] 完成（2026-12-18，總指揮驗收通過）

[x] 完成

[x] 完成

[x] 完成

1[x] 完成

1[x] 完成

---

## 關卡 C 手感、原創回饋與鏡頭迭代（M1.5）

### T-11B　空洞騎士／九日手感數值包與確定性 Hitstop 頓幀
- 指派：agy（Antigravity 主力）
- 允許檔案：`config/tunables.json`、`tests/fixtures/golden-tunables.json`、`src/sim/**`、`tests/**`（不含 `tests/render-scene.test.ts`）、`logs/T-11B.md`
- 做什麼：
  1. 套用空洞騎士／九日手感數值包至 `config/tunables.json` 與 `tests/fixtures/golden-tunables.json`：
     - `player.move`：`maxRunSpeed: 1408`、`groundAccel: 704`、`groundDecel: 704`、`airAccel: 512`、`airDecel: 384`、`gravity: 128`、`maxFallSpeed: 3328`、`jumpVelocity: -2816`、`jumpCutVelocity: -640`
     - `melee`：`startupFrames: 2`、`activeFrames: 4`、`recoveryFrames: 7`
     - `dash`：`iDash.recoveryFrames: 1`、`normalDash.recoveryFrames: 1`
     - 新增 `feedback` 區塊（全整數，於 `src/sim/config.ts` 補齊型別與正整數驗證）：`hitstopMeleeFrames: 3`、`hitstopFinisherFrames: 5`、`hitstopHurtFrames: 6`、`cameraZoomPercent: 175`
  2. 於 `src/sim/` 實作純整數確定性 `hitstopFrames`（初始 0，納入 `hashSimState` 與 `tests/replay.test.ts` 全欄位涵蓋測試，重置歸 0）：平 A 命中 1/2 段觸發 3F、3 段收尾觸發 5F、玩家真正扣血受擊觸發 6F（取 `Math.max` 不被短頓幀覆蓋）；頓幀期間凍結物理位移、狀態計時與冷卻倒數，但照常讀取本幀輸入寫入 6F 輸入緩衝（絕不吃鍵）。
  3. 嚴守 `src/sim/` 零浮點數字面值與零非確定性 API，新增 `tests/hitstop.test.ts`，調整受舊初值寫死影響的測試，執行 `npm run golden:update` 同步黃金重播並寫 `logs/T-11B.md`。
- 驗收方式：`npm run typecheck && npm run test && npm run build` 100% 通過；`src/sim/` 禁用 API 與浮點字面值掃描均為 0。
- 依賴：T-11
- 狀態：- [x] 完成

### T-11C　原創換位向視覺回饋與 1.75× 放大跟隨鏡頭
- 指派：agy（Antigravity 主力）
- 允許檔案：`src/render/**`、`tests/render-scene.test.ts`、`logs/T-11C.md`
- 做什麼：
  1. 依 `config.feedback.cameraZoomPercent`（175 = 1.75×）於渲染層實作跟隨玩家中心並嚴格夾限在房間邊界（`room.bounds`）內的放大鏡頭（絕不動模擬層碰撞尺寸）。
  2. 繪製深色調白盒背景（`#161a24`）＋64px 細格線／256px 主參考線＋高對比平台／地板／牆壁與頂部高光邊線。
  3. 實作原創換位向回饋（零 `Math.random`、純視覺狀態存於渲染器內部閉包、嚴禁回寫模擬狀態）：
     - 定向拉扯微震（Directional Kick）：平 A 順揮刀方向推 3px 回彈、換位沿「原位→目標點」拉扯 4px 回彈、受擊沿擊退方向震 6px。
     - 換位空間折疊視覺：原位 8F 漸隱青色剝離殘影框、原位↔目標點 10F 漸隱雙向折疊光束、傳送 4F 收縮對焦框（F1–2 高亮原位、F3–4 切換高亮目標點）。
     - 三段平 A 漸進斬擊弧（1 段薄冷白、2 段厚亮青、3 段金色重斬寬弧）。
  4. 更新 `tests/render-scene.test.ts` 驗證 1.75× 縮放、格線、地形／玩家正寬高繪製、鏡頭夾限與不回寫狀態，並寫 `logs/T-11C.md`。
- 驗收方式：`npm run typecheck && npm run test && npm run build` 100% 通過；`src/render/` 零 `Math.random`、零回寫模擬狀態。
- 依賴：T-11B
- 狀態：- [x] 完成

### T-11D　核心玩法邏輯硬核審查與邊界修正
- 指派：claude（Claude Code 核心審查／除錯）
- 允許檔案：`src/sim/**`、`src/render/**`、`tests/**`、`config/tunables.json`、`tests/fixtures/golden-tunables.json`、`tests/golden/**`、`docs/gdd.md`、`docs/decisions.md`、`tasks.md`、`logs/T-11D.md`
- 做什麼：
  1. 嚴格審查 T-11B 與 T-11C 的核心玩法邏輯邊界：Hitstop 與 6F 輸入緩衝互動、Hitstop 與 4F 換位 F1–2／F3–4 受擊框切換、平 A 邊走邊跳與朝向鎖定互動、下劈命中回彈與可變跳高截斷邊界、定點數溢位、純模擬確定性、渲染／模擬零污染分離。
  2. 修正抓到的真實缺陷並補齊回歸測試；更新 `docs/gdd.md`（v0.11）、`docs/decisions.md`、`logs/T-11D.md`，並將 T-11B／T-11C／T-11D 狀態勾選完成。
- 驗收方式：`npm run typecheck && npm run test && npm run build` 100% 通過；純模擬與渲染分離掃描全為 0。
- 依賴：T-11C
- 狀態：- [x] 完成

### T-11E　主迴圈精準 60Hz／144Hz 步頻修正與無用渲染碼清理
- 指派：agy（Antigravity 主力）
- 允許檔案：`src/main.ts`、`src/sim/loop.ts`（僅必要時，嚴禁浮點數）、`src/render/canvas.ts`（若安全且無引用則清理舊 `renderScene`）、`tests/loop.test.ts`、`tasks.md`、`logs/T-11E.md`
- 做什麼：
  1. 修正 `src/main.ts` 跨幀時間累加截斷（目前將 `deltaUs` 以 `divFloor(deltaUs, 1000)` 截斷成整數毫秒再餵 `advanceLoopMilliseconds`，導致 60Hz 實跑約 57.6 步/秒、144Hz 掉到約 51.8 步/秒）；改為直接以整數微秒 `deltaUs` 餵入 `advanceLoopMicroseconds`（並確保單調非負），讓 60Hz 與 144Hz 螢幕 1 秒內皆精準推進 60 步（不動 `src/sim/` 純整數確定性硬規則）。
  2. 於 `tests/loop.test.ts` 補上 60Hz（16667/16666 µs 交錯模擬 1 秒 60 幀）與 144Hz（6944/6945 µs 交錯模擬 1 秒 144 幀）精準推進 60 步的單元測試。
  3. 檢查 `src/render/canvas.ts` 未被任何檔案引用的舊 `renderScene()`，若確認零引用且不影響 `tests/` 則安全清理。
- 驗收方式：`npm run typecheck && npm run test && npm run build` 100% 通過；`src/sim/` 禁用 API 與浮點字面值掃描為 0。
- 依賴：T-11D
- 狀態：- [x] 完成

### T-11F　專屬雙鍵固定槽位換位（#1 與 #2）
- 指派：agy（Antigravity 主力）
- 允許檔案：`src/sim/input.ts`、`src/sim/buffer.ts`、`src/sim/state.ts`、`src/sim/marker.ts`、`src/sim/swap.ts`、`src/sim/player.ts`、`src/sim/hash.ts`、`src/render/input-keyboard.ts`、`src/render/scene.ts`、`tests/**`、`docs/gdd.md`、`tasks.md`、`logs/T-11F.md`
- 做什麼：
  1. **輸入遮罩與按鍵（`src/sim/input.ts`、`src/render/input-keyboard.ts`）**：`INPUT_BITS` 改為雙獨立換位位元 `SWAP_1: 1 << 8`、`SWAP_2: 1 << 10`（保留 `RESET: 1 << 9`），`InputFlags` 改為 `swap1?`／`swap2?`；鍵盤綁定 `KeyI`／`Digit1` → `SWAP_1`、`KeyO`／`Digit2` → `SWAP_2`，其餘按鍵維持不變無衝突。
  2. **單格 6F 輸入緩衝（`src/sim/buffer.ts`）**：`BufferedAction` 改為 `'swap1' | 'swap2' | 'dash' | 'jump' | 'attack'`，同幀優先序固定為 `['swap1', 'swap2', 'dash', 'jump', 'attack']`，`BUFFERED_ACTION_IDS` 全整數編碼並納入雜湊。
  3. **固定雙槽位規則（`src/sim/state.ts`、`src/sim/marker.ts`、`src/sim/hash.ts`）**：定義 `MarkerSlot = 1 | 2`，`MarkerPoint` 新增必填欄位 `slot: MarkerSlot`；放點時優先填 #1 空槽、次填 #2 空槽、兩槽皆滿時 FIFO 覆蓋較早放置的點（依 `placedFrame`，同幀比 `id`）並沿用被覆蓋那顆的 `slot`，另一顆未動的點絕不改號；某點 `usesLeft === 0` 耗盡或被清除時只移除該點，另一顆點絕不改號；將 `marker.slot` 納入 `hashSimState` 與 `tests/replay.test.ts` 全欄位雜湊涵蓋測試。
  4. **專屬槽位換位（`src/sim/swap.ts`、`src/sim/player.ts`）**：新增純函式 `selectSwapTargetMarkerBySlot(markers, slot)`，只傳送指定槽位（空槽直接無效 no-op，絕不退回另一顆點、不進入 Swap、不耗換位間隔）；兩槽共用 8F `swapIntervalFrames`，既有取消表、4F 受擊框拆分、16px 8 向推擠、6F 緩衝與 Hitstop 互動規則完全維持。
  5. **渲染視覺與 HUD（`src/render/scene.ts`）**：場上紀錄點以高對比區分色繪製（`#1` 亮青 `#22d3ee`/`#67e8f9`、`#2` 亮紫羅蘭 `#c084fc`/`#e879f9`）並直接標註 `#1 ×N`／`#2 ×N`；角落 HUD 顯示兩槽狀態（`#1 [I]`、`#2 [O]` 剩餘次數或 `空`）與操作圖例（`U 放點｜I/1 傳#1｜O/2 傳#2`）；嚴格唯讀、零 `Math.random`、零回寫 `SimState`。
  6. **文件、測試與黃金重播**：更新 `docs/gdd.md` 至 v0.12、更新並補齊所有相關測試、執行 `npm run golden:update` 同步黃金基準並驗證雙次重播 100% 確定性、撰寫 `logs/T-11F.md`。
- 驗收方式：`npm run typecheck && npm run test && npm run build` 100% 通過；`src/sim/` 禁用 API 與浮點字面值掃描為 0；`src/render/` 零 `Math.random`；黃金重播兩次完全一致。
- 依賴：T-11E
- 狀態：- [x] 完成

---

## M2｜五招木樁 Boss、除錯工具、H1–H3 遙測

### T-12　資料驅動的五招原型木樁 Boss
- 指派：agy（Antigravity 主力）
- 輸入檔案：`src/sim/boss/boss.ts`、`src/sim/boss/moves.ts`、`src/sim/boss/scheduler.ts`、`src/sim/step.ts`、`src/sim/state.ts`、`src/sim/damage.ts`、`src/sim/marker.ts`、`src/render/scene.ts`、`config/tunables.json`、`tests/boss.test.ts`、`tests/golden/`、`src/sim/hash.ts`、`tests/replay.test.ts`、`logs/T-12.md`
- 總指揮追加（2026-12-18）：若新增 `SimState`／`PlayerState` 欄位，必須同步加入 `src/sim/hash.ts` 的 `hashSimState` 與 `tests/replay.test.ts` 的全欄位雜湊涵蓋測試；若刻意的結構變更影響黃金重播，必要時才執行 `npm run golden:update`，並在 `logs/<id>.md` 寫明原因與差異。
- 做什麼：依第 5、10.7 節實作 BossMove 資料（前搖、判定、後搖、判定框、傷害、markerEffect），5 招：全場地板掃擊、連三段突進、抹點震波、落點陷阱、大招收招硬直；排程：開場 60F、權重 3:3:2:2、不連出同招、掃擊後固定接收招硬直，隨機只用狀態內種子 RNG；Boss 血量 40、被平 A 不硬直；Boss 判定接入 T-05 的受擊入口；重置時 Boss 回初始狀態；渲染補上 Boss、預兆與判定框色塊。
- 驗收方式：`npx vitest run` 通過，涵蓋：每招前搖／判定／後搖幀數、掃擊只打地板 48px 內、突進三段各自獨立 AttackInstanceID、抹點震波判定第 1 幀清除半徑內紀錄點、落點陷阱鎖定最新點且無點時鎖玩家位置、排程不連出同招且掃擊後接收招硬直、同種子排程相同、平 A 對 Boss 扣血；黃金測試全綠或附重新產生理由。
- 依賴：T-11
- 狀態：- [x] 完成

### T-13　除錯疊層、逐幀前進／慢動作、瀏覽器即時調參
- 指派：pi（雜工）
- 輸入檔案：`src/debug/overlay.ts`、`src/debug/frame-control.ts`、`src/debug/tuner.ts`、`src/sim/loop.ts`、`src/main.ts`、`src/render/canvas.ts`、`tests/tuner.test.ts`、`logs/T-13.md`
- 做什麼：除錯疊層顯示目前狀態、狀態幀計數、無敵幀計數、換位間隔計數、每個紀錄點 usesLeft、輸入緩衝內容、幀號，以及最近狀態轉換日誌；除錯鍵暫停、逐幀前進、慢動作，透過 T-02 的每畫面步數控制，不改步長；瀏覽器內調參面板直接修改參數並立即生效，可匯出目前參數 JSON，並把調參事件交給錄製器格式。對應第 9.4 節。
- 驗收方式：`npm run build` 通過；手動檢查疊層資訊皆顯示、逐幀前進可看到 4F 傳送受擊框位置、改冷卻不重啟即生效；`tests/tuner.test.ts` 驗證調參後設定雜湊改變且模擬使用新值；黃金測試全綠。
- 依賴：T-07、T-06
- 狀態：- [x] 完成

### T-14　錄製與重播的操作介面
- 指派：pi（雜工）
- 輸入檔案：`src/debug/recorder.ts`、`src/debug/overlay.ts`、`src/render/input-keyboard.ts`、`src/main.ts`、`logs/T-14.md`
- 做什麼：在瀏覽器中提供開始／停止錄製、匯出錄製 JSON、載入錄製 JSON 並重播、顯示重播逐幀雜湊是否與紀錄一致。只接線，不改模擬規則。
- 驗收方式：`npm run build` 通過；手動錄一段含換位與調參的操作、匯出、重播，畫面一致且雜湊比對通過；黃金測試全綠。
- 依賴：T-13
- 狀態：- [x] 完成

### T-15　H1–H3 遙測與匯出
- 指派：agy（Antigravity 主力）
- 輸入檔案：`src/sim/telemetry-events.ts`、`src/sim/step.ts`、`src/debug/telemetry.ts`、`src/debug/overlay.ts`、`tests/telemetry.test.ts`、`logs/T-15.md`
- 做什麼：依第 7.3、10.8 節記錄換位總次數與各來源狀態換位次數、無敵／一般衝刺次數、每招吃招次數、連鎖吃招（180F 內實際扣血 ≥ 2 次）、每招成功迴避與方式歸類、H2 換位占比、H3 換位輸入到傳送完成幀數、血量與傷害結算；遙測消費 `step` 的 events，不屬於模擬狀態、不納入雜湊；提供 JSON／CSV 匯出；重置時該輪遙測歸零並保留已結束輪次。
- 驗收方式：`npx vitest run` 通過，涵蓋：開啟遙測前後同一輸入逐幀狀態雜湊相同、各來源換位計數、成功迴避定義與歸類優先序、連鎖吃招、H2 占比、H3 幀數；黃金測試全綠。
- 依賴：T-12
- 狀態：- [x] 完成

### T-16　H1 批次驗證工具
- 指派：agy（Antigravity 主力）
- 輸入檔案：`tools/h1-runner.ts`、`tests/fixtures/h1-layouts.json`、`tests/fixtures/h1-script.ts`、`tests/h1-runner.test.ts`、`package.json`、`README.md`、`logs/T-16.md`
- 做什麼：依第 7.2、10.8 節：候選佈局（雙地面點、一地一高台、雙高台、點靠近牆）寫入 `tests/fixtures/h1-layouts.json`；玩家操作由固定反應腳本驅動；每套佈局對 5 個原型以 seed = baseSeed + i（i = 0..9）跑 10 輪；輸出每套佈局、每原型的受傷結果表與 H1 通過判定。批次強制 Boss 只出指定原型的方式若需要修改模擬層，停下回報。
- 驗收方式：`npx vitest run tests/h1-runner.test.ts` 通過，涵蓋：同種子同佈局結果相同、不同種子可產生不同出招順序；執行批次工具可輸出結果表。
- 依賴：T-15
- 狀態：- [x] 完成

---

## 依賴關係

- T-01 → T-02 → T-03 → T-04 → T-05
- T-05 → T-06
- T-05 → T-07
- T-06、T-07 → T-08 → T-09 → T-10 → T-11 → T-12 → T-15 → T-16
- T-06、T-07 → T-13 → T-14

無循環依賴。

## 白盒之後（不在本批工作卡）

- 使用者實玩與調參，判定 H1–H3。
- 引擎決策點。
- M3 正式 Boss、M4 多房間與能力門。
