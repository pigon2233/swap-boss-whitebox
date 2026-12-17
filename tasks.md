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

### T-07　白盒房間、Canvas 2D 渲染與鍵盤輸入鎖存
- 指派：pi（雜工）
- 輸入檔案：`src/sim/world.ts`、`src/render/canvas.ts`、`src/render/scene.ts`、`src/render/input-keyboard.ts`、`src/main.ts`、`index.html`、`config/tunables.json`、`src/sim/config.ts`、`tests/fixtures/golden-tunables.json`、`tests/golden/`、`tests/world-layout.test.ts`、`tests/input-latch.test.ts`、`logs/T-07.md`
- 總指揮追加（2026-12-18）：房間尺寸寫入 `config/tunables.json` 會讓 `tests/tunables.test.ts`（凍結設定一致檢查）與黃金設定雜湊失效，因此本卡可修改 `src/sim/config.ts`（新增房間設定型別與驗證），在 `tests/fixtures/golden-tunables.json` 同步加入完全相同的房間區段，並執行 `npm run golden:update` 重新產生 `tests/golden/`。只准新增房間相關欄位，不得改動既有數值；`logs/T-07.md` 須寫明黃金檔差異（預期只有設定雜湊變動）。
- 做什麼：建立白盒房間：平地＋2 座不同高度平台（平台頂面高於地板 48px）＋1 面牆，房間尺寸寫入參數檔；鍵盤對應到輸入位元遮罩，並依第 10.6 節鎖存兩次模擬步之間曾按下的按鍵；Canvas 2D 以純色塊繪製地形與玩家；把 60Hz 累加器接入畫面更新。渲染只讀狀態，不回寫。按鍵對應：左右 A/D 或方向鍵、上 W、下 S、跳 Space/K、衝刺 Shift/L、平 A J、放點 U、換位 I、重置 R。對應第 7.1、9.1、10.6 節。
- 驗收方式：`npm run build` 通過；`npm run dev` 開啟後可用鍵盤移動、跳躍、貼牆滑落與蹬牆跳；`tests/world-layout.test.ts` 驗證房間含 2 座平台與 1 面牆；`tests/input-latch.test.ts` 驗證兩步之間按下又放開的按鍵不會遺失；`rg` 檢查 `src/render/` 不寫入模擬狀態。
- 依賴：T-05
- 狀態：[ ] 待做

### T-08　三段平 A 與同鍵雙模衝刺
- 指派：agy（Antigravity 主力）
- 輸入檔案：`src/sim/melee.ts`、`src/sim/dash.ts`、`src/sim/player.ts`、`src/sim/step.ts`、`src/sim/hitbox.ts`、`src/sim/state.ts`、`src/render/scene.ts`、`config/tunables.json`、`tests/helpers/fake-target.ts`、`tests/melee.test.ts`、`tests/dash.test.ts`、`tests/golden/`、`src/sim/hash.ts`、`tests/replay.test.ts`、`logs/T-08.md`
- 總指揮追加（2026-12-18）：若新增 `SimState`／`PlayerState` 欄位，必須同步加入 `src/sim/hash.ts` 的 `hashSimState` 與 `tests/replay.test.ts` 的全欄位雜湊涵蓋測試；若刻意的結構變更影響黃金重播，必要時才執行 `npm run golden:update`，並在 `logs/<id>.md` 寫明原因與差異。
- 做什麼：三段平 A，起手／判定中／後搖分開記錄；橫劈、上劈、下劈輸入方式、空中平 A、連段接續與重置、判定框、傷害 1/1/2；下劈命中回彈並重置空中一般衝刺次數；Hitbox 與 AttackInstanceID；同鍵雙模衝刺依第 2.1、8、10.3 節：戰鬥中無敵衝刺就緒則發動並進冷卻，否則一般衝刺；脫戰永遠無敵衝刺且不進冷卻；衝刺速度模型、結束截斷、冷卻從衝刺結束當幀起算、空中次數；無敵幀獨立計數器；平 A 後搖可被衝刺取消；渲染補上平 A 判定框與兩種衝刺的顏色區分、無敵衝刺就緒顏色。測試以 `tests/helpers/fake-target.ts` 注入假目標。
- 驗收方式：`npx vitest run` 通過，涵蓋：各階段幀數、三段傷害、連段接續窗口、下劈回彈、雙模選擇條件、冷卻只在戰鬥中倒數且從結束當幀起算、衝刺位移 180px／160px、結束時速度截斷、空中一般衝刺 1 次、無敵幀獨立；黃金測試全綠或附重新產生理由。
- 依賴：T-06、T-07
- 狀態：[ ] 待做

### T-09　放置紀錄點與紀錄點管理
- 指派：agy（Antigravity 主力）
- 輸入檔案：`src/sim/marker.ts`、`src/sim/player.ts`、`src/sim/step.ts`、`src/sim/state.ts`、`src/render/scene.ts`、`tests/marker.test.ts`、`tests/golden/`、`src/sim/hash.ts`、`tests/replay.test.ts`、`logs/T-09.md`
- 總指揮追加（2026-12-18）：若新增 `SimState`／`PlayerState` 欄位，必須同步加入 `src/sim/hash.ts` 的 `hashSimState` 與 `tests/replay.test.ts` 的全欄位雜湊涵蓋測試；若刻意的結構變更影響黃金重播，必要時才執行 `npm run golden:update`，並在 `logs/<id>.md` 寫明原因與差異。
- 總指揮追加（2026-12-18）：`resetWhiteboxState` 位於 `src/sim/state.ts`（本卡清單內），重置清除紀錄點接在該函式；Dead 進入點在 `src/sim/damage.ts`（不在清單內，不准改），Dead 清除紀錄點改在 `src/sim/step.ts` 依受擊結算結果（致命傷）處理。
- 做什麼：獨立按鍵在腳下放置紀錄點，按下當幀生成，之後 15F 後搖；場上最多 2 個，放第 3 個移除最舊的（FIFO，不論剩餘次數）；每點 `usesLeft = 2`；放置冷卻 180F，只在戰鬥中計算，脫戰立即就緒；後搖可被衝刺取消（換位取消由 T-11 接上）；Hazard 區禁止放點；空中放點無效；Dead 與重置時清除全部紀錄點；渲染顯示紀錄點與剩餘次數。對應第 3、6 節漏洞 05、第 8、10.6 節。
- 驗收方式：`npx vitest run` 通過，涵蓋：第 3 個點移除最舊點、放置冷卻、脫戰冷卻重置、後搖可被衝刺取消、注入的 Hazard 禁止放點、空中放點無效、Dead 與重置清除紀錄點；黃金測試全綠或附重新產生理由。
- 依賴：T-08
- 狀態：[ ] 待做

### T-10　4F 換位核心：選點、交換、推擠與取消
- 指派：agy（Antigravity 主力）
- 輸入檔案：`src/sim/swap.ts`、`src/sim/marker.ts`、`src/sim/player.ts`、`src/sim/step.ts`、`src/sim/state.ts`、`src/render/scene.ts`、`tests/swap-core.test.ts`、`tests/golden/`、`src/sim/hash.ts`、`tests/replay.test.ts`、`logs/T-10.md`
- 總指揮追加（2026-12-18）：若新增 `SimState`／`PlayerState` 欄位，必須同步加入 `src/sim/hash.ts` 的 `hashSimState` 與 `tests/replay.test.ts` 的全欄位雜湊涵蓋測試；若刻意的結構變更影響黃金重播，必要時才執行 `npm run golden:update`，並在 `logs/<id>.md` 寫明原因與差異。
- 做什麼：從 Idle、Run、Air 發動換位的核心流程，依第 2.2、10.5 節：方向選點（夾角 ≤ 45° 的整數判定、取最近、同距取較新、無方向或無候選取最新）；玩家移到目標點；紀錄點在第 3 幀移到玩家原位；4F 傳送第 1–2 幀受擊框在原位、第 3–4 幀在目標點；第 3 幀依固定順序 N → S → E → W → NE → NW → SE → SW、d = 1..16 推擠；推擠失敗取消的結果；期間暫停重力、凍結速度，第 5 幀還原並依著地進入 Air 或 Idle/Run；保留完整速度、朝向不變；成功換位 usesLeft − 1，歸零銷毀；兩次成功換位間隔至少 8F；傳送中受擊與 Hazard 落點依傳送中受擊規則，第 5 幀起套用硬直與擊退；傳送中 HP 歸零跑完 4F 後進 Dead。本卡不做從其他狀態取消進入換位，留 T-11。
- 驗收方式：`npx vitest run` 通過，涵蓋：方向選點各情況、第 3 幀紀錄點才移動、推擠順序與 16px 上限、取消後位置／狀態／速度／不消耗次數／不計 8F、usesLeft 歸零銷毀、8F 間隔、注入 Hazard 落點於第 3 幀後受傷並延後硬直、傳送中致命傷第 5 幀進 Dead；黃金測試全綠或附重新產生理由。
- 依賴：T-09
- 狀態：[ ] 待做

### T-11　換位與其他狀態的取消、緩衝互動
- 指派：agy（Antigravity 主力）
- 輸入檔案：`src/sim/swap.ts`、`src/sim/player.ts`、`src/sim/melee.ts`、`src/sim/dash.ts`、`src/sim/marker.ts`、`src/sim/step.ts`、`tests/swap-cancel.test.ts`、`tests/golden/`、`logs/T-11.md`
- 做什麼：依第 2.1、2.2 節：平 A 後搖可被換位取消；平 A 起手／判定中不能取消，期間換位只進緩衝，後搖第一幀仍有效才發動；HurtStun 中不能換位，結束幀緩衝仍有效才發動；Dead、Swap 中不可換位；無敵衝刺、一般衝刺、放置後搖可被換位取消；無敵衝刺中換位結束衝刺但保留剩餘無敵幀；衝刺中換位後的速度依第 10.3 節衰減規則；衝刺被換位取消時冷卻從取消當幀起算。
- 驗收方式：`npx vitest run` 通過，涵蓋第 2.2 節每一列與上述各情況，包含平 A 起手前段按換位因緩衝過期不觸發、判定中後段按下可在後搖第一幀發動、硬直結束緩衝發動、無敵幀保留；黃金測試全綠或附重新產生理由。
- 依賴：T-10
- 狀態：[ ] 待做

---

## M2｜五招木樁 Boss、除錯工具、H1–H3 遙測

### T-12　資料驅動的五招原型木樁 Boss
- 指派：agy（Antigravity 主力）
- 輸入檔案：`src/sim/boss/boss.ts`、`src/sim/boss/moves.ts`、`src/sim/boss/scheduler.ts`、`src/sim/step.ts`、`src/sim/state.ts`、`src/sim/damage.ts`、`src/sim/marker.ts`、`src/render/scene.ts`、`config/tunables.json`、`tests/boss.test.ts`、`tests/golden/`、`src/sim/hash.ts`、`tests/replay.test.ts`、`logs/T-12.md`
- 總指揮追加（2026-12-18）：若新增 `SimState`／`PlayerState` 欄位，必須同步加入 `src/sim/hash.ts` 的 `hashSimState` 與 `tests/replay.test.ts` 的全欄位雜湊涵蓋測試；若刻意的結構變更影響黃金重播，必要時才執行 `npm run golden:update`，並在 `logs/<id>.md` 寫明原因與差異。
- 做什麼：依第 5、10.7 節實作 BossMove 資料（前搖、判定、後搖、判定框、傷害、markerEffect），5 招：全場地板掃擊、連三段突進、抹點震波、落點陷阱、大招收招硬直；排程：開場 60F、權重 3:3:2:2、不連出同招、掃擊後固定接收招硬直，隨機只用狀態內種子 RNG；Boss 血量 40、被平 A 不硬直；Boss 判定接入 T-05 的受擊入口；重置時 Boss 回初始狀態；渲染補上 Boss、預兆與判定框色塊。
- 驗收方式：`npx vitest run` 通過，涵蓋：每招前搖／判定／後搖幀數、掃擊只打地板 48px 內、突進三段各自獨立 AttackInstanceID、抹點震波判定第 1 幀清除半徑內紀錄點、落點陷阱鎖定最新點且無點時鎖玩家位置、排程不連出同招且掃擊後接收招硬直、同種子排程相同、平 A 對 Boss 扣血；黃金測試全綠或附重新產生理由。
- 依賴：T-11
- 狀態：[ ] 待做

### T-13　除錯疊層、逐幀前進／慢動作、瀏覽器即時調參
- 指派：pi（雜工）
- 輸入檔案：`src/debug/overlay.ts`、`src/debug/frame-control.ts`、`src/debug/tuner.ts`、`src/sim/loop.ts`、`src/main.ts`、`src/render/canvas.ts`、`tests/tuner.test.ts`、`logs/T-13.md`
- 做什麼：除錯疊層顯示目前狀態、狀態幀計數、無敵幀計數、換位間隔計數、每個紀錄點 usesLeft、輸入緩衝內容、幀號，以及最近狀態轉換日誌；除錯鍵暫停、逐幀前進、慢動作，透過 T-02 的每畫面步數控制，不改步長；瀏覽器內調參面板直接修改參數並立即生效，可匯出目前參數 JSON，並把調參事件交給錄製器格式。對應第 9.4 節。
- 驗收方式：`npm run build` 通過；手動檢查疊層資訊皆顯示、逐幀前進可看到 4F 傳送受擊框位置、改冷卻不重啟即生效；`tests/tuner.test.ts` 驗證調參後設定雜湊改變且模擬使用新值；黃金測試全綠。
- 依賴：T-07、T-06
- 狀態：[ ] 待做

### T-14　錄製與重播的操作介面
- 指派：pi（雜工）
- 輸入檔案：`src/debug/recorder.ts`、`src/debug/overlay.ts`、`src/render/input-keyboard.ts`、`src/main.ts`、`logs/T-14.md`
- 做什麼：在瀏覽器中提供開始／停止錄製、匯出錄製 JSON、載入錄製 JSON 並重播、顯示重播逐幀雜湊是否與紀錄一致。只接線，不改模擬規則。
- 驗收方式：`npm run build` 通過；手動錄一段含換位與調參的操作、匯出、重播，畫面一致且雜湊比對通過；黃金測試全綠。
- 依賴：T-13
- 狀態：[ ] 待做

### T-15　H1–H3 遙測與匯出
- 指派：agy（Antigravity 主力）
- 輸入檔案：`src/sim/telemetry-events.ts`、`src/sim/step.ts`、`src/debug/telemetry.ts`、`src/debug/overlay.ts`、`tests/telemetry.test.ts`、`logs/T-15.md`
- 做什麼：依第 7.3、10.8 節記錄換位總次數與各來源狀態換位次數、無敵／一般衝刺次數、每招吃招次數、連鎖吃招（180F 內實際扣血 ≥ 2 次）、每招成功迴避與方式歸類、H2 換位占比、H3 換位輸入到傳送完成幀數、血量與傷害結算；遙測消費 `step` 的 events，不屬於模擬狀態、不納入雜湊；提供 JSON／CSV 匯出；重置時該輪遙測歸零並保留已結束輪次。
- 驗收方式：`npx vitest run` 通過，涵蓋：開啟遙測前後同一輸入逐幀狀態雜湊相同、各來源換位計數、成功迴避定義與歸類優先序、連鎖吃招、H2 占比、H3 幀數；黃金測試全綠。
- 依賴：T-12
- 狀態：[ ] 待做

### T-16　H1 批次驗證工具
- 指派：agy（Antigravity 主力）
- 輸入檔案：`tools/h1-runner.ts`、`tests/fixtures/h1-layouts.json`、`tests/fixtures/h1-script.ts`、`tests/h1-runner.test.ts`、`package.json`、`README.md`、`logs/T-16.md`
- 做什麼：依第 7.2、10.8 節：候選佈局（雙地面點、一地一高台、雙高台、點靠近牆）寫入 `tests/fixtures/h1-layouts.json`；玩家操作由固定反應腳本驅動；每套佈局對 5 個原型以 seed = baseSeed + i（i = 0..9）跑 10 輪；輸出每套佈局、每原型的受傷結果表與 H1 通過判定。批次強制 Boss 只出指定原型的方式若需要修改模擬層，停下回報。
- 驗收方式：`npx vitest run tests/h1-runner.test.ts` 通過，涵蓋：同種子同佈局結果相同、不同種子可產生不同出招順序；執行批次工具可輸出結果表。
- 依賴：T-15
- 狀態：[ ] 待做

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
