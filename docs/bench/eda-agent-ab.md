# EDA agent A/B:qwen4-gguf vs Muse Glimmer 1.5 30B(2026-12-27)

> 問題:**同樣跑 eda-cad-builder 的 agent 題目,Muse Glimmer 1.5 30B 是否比我們的 qwen4-gguf 更好?**
> 「更好」= 隱藏測試判定更常 PASS、失敗模式更有用、而且在我們的機器上跑得動(速度是硬約束)。

## 1. 為什麼要用 repo 自己的題目量

合成指標(tg256 / pp32k / reuse)只量「機器多快」,不量「agent 會不會把 RTL 寫對」。
eda-cad-builder 的 agent benchmark(SDL5 harness)有 268 題 cvdp_copilot taskpack:公開面 spec + 隱藏 cocotb / lint 測試,
`ab.py verify` 機判 PASS / FAIL,與模型自報無關。 GLM 系模型已把 268 題跑完一輪:
181 題首輪即 PASS(「easy」)、27 題要回饋修正才 PASS(「medium」)、60 題仍 FAIL(「hard」)。
這給了現成的難度梯子,本地模型只要在固定子集上跑同一套 BRIEF,就能與雲端模型的結果對照。

## 2. 怎麼跑(與 SDL5 sweep 隔離)

- 同一套 runner 腳本(`tools/agentbench/agent-prep.sh` 產 BRIEF 與 `public/`;`sdl5-dispatch-log.sh` 記派工;`agent-collect.sh` = `ab.py verify` + 洩漏稽核 + 帳本),
  但帳本 / 波次 / 工作目錄全部放在 **`_builds/llm-ab/`**(`LEDGER` / `WAVES` / `TASKS` 環境變數),不碰另一個 session 進行中的 `_builds/sdl5/` sweep。
- 子代理走 `sdl_dispatch`,preset = `sdl-worker`(只有 bash / 檔案工具,無網路、無電腦操作),provider `llamacpp`,
  model 分別為 `qwen4-gguf`(標籤 **q1**)與 `glimmer-15-30b`(標籤 **g1**);並發 2;同一份 BRIEF、同一預算(≤ 25 分、自檢 ≤ 20 次)。
- 題目(8 題;easy = GLM 首輪 PASS,medium = GLM 需回饋才 PASS):

| # | 題目 | 梯度 |
|---|---|---|
| 1 | cvdp_copilot_gray_to_binary_0001 | easy(暖身)|
| 2 | cvdp_copilot_fsm_seq_detector_0023 | easy(FSM)|
| 3 | cvdp_copilot_lfsr_0007 | easy |
| 4 | cvdp_copilot_axi_register_0001 | easy(匯流排協定)|
| 5 | cvdp_copilot_barrel_shifter_0064 | medium |
| 6 | cvdp_copilot_cdc_pulse_synchronizer_0013 | medium(CDC)|
| 7 | cvdp_copilot_ping_pong_buffer_0001 | medium |
| 8 | cvdp_copilot_bus_arbiter_0001 | medium(仲裁) |

## 3. 兩個模型的組態(都是「上線會用的樣子」)

| | qwen4-gguf | glimmer-15-30b |
|---|---|---|
| 權重 | Qwen4-35B-A3B **Q4_K_M**(MoE,3B 啟用;36 GB 含 mmproj)| Muse Glimmer 1.5 30B **SB-Q6_K_XL**(dense 28B;24.8 GiB)|
| runtime | Homebrew llama.cpp 1.2.0(b13368)| 同(b13368 可跑 **純文字**;視覺需 ≥ b13468 的 pinned build)|
| flags | `--jinja -fa on`,`-np 2` | `--jinja -fa on -ngl 999 -ngld 999`,`-np 2` |
| 思考 | DSH `reasoning: off` → `reasoning_effort: none` → **不思考**(3 token 答 7+5)| 模板只接受 `low / medium / high / xhigh`;**一定思考**,最低 `low`(36 token 答 7+5)| 
| 解碼速度(穩態)| **85.9 tok/s**(冷態 ~100;持續負載 ~2 分鐘後降頻 ~15 %,K0102)| **15.6 tok/s**(冷態 ~21;同一個降頻)|
| 工具呼叫 | `--jinja` 解析正常 | `--jinja` 解析正常(`bash {"command":"ls -la"}`)|

註:registry 原本的 `--reasoning-effort high` 在 b13368 **不是合法旗標**(伺服器會拒絕啟動),已移除;思考深度改由請求的 `reasoning_effort` 控制。

## 4. 判定與量測

- 每題每模型一次(首輪,無回饋):`agent-collect.sh` → `ab.py verify` 的 overall(`PASS` / `FAIL`,class:`pass` / `tb-fail` / `validity` / `compile-error`)+ 洩漏稽核。
- 牆鐘時間 = 子代理完成通知的年齡;死亡 = max-tokens / 迴圈 / 傳輸(由 session log 判)。
- 「更好」的操作定義:8 題 PASS 數 ≥ qwen4,且沒有新的系統性失敗模式(迴圈、超時);速度差距另列,由人決定取捨。

## 5. 結果(2026-12-27,16:27–17:58;全部 16 次皆正常結束,零死亡、零洩漏)

### 5.0 合成指標(持續穩態;兩個基線都由獨立的 pre-heat 重測驗證為 CONSISTENT)

| 指標(`bench compare qwen4-gguf@brew glimmer-15-30b@brew`)| qwen4-gguf | Glimmer 1.5 | B vs A |
|---|---|---|---|
| tg256 / tg32k tok/s | **85.9 / 80.2** | 15.6 / 14.5 | −82 % |
| pp8k / pp32k tok/s | **1357 / 1370** | 447 / 428 | −67 % / −69 % |
| par2 tok/s | **117** | 23.1 | −80 % |
| reuse ms(prefix 重用)| 437 | **222** | **−49 %** |
| RSS MB | 34,601 | **29,148** | **−16 %** |
| 載入秒數 | 2.0 | 2.1 | ≈ |
| 品質探針(30 題精答)| 28/30 | **30/30** | |
| 重複探針(50 行)| 0 重複 | 0 重複(22 行)| |
| pre-heat 曲線(冷 → 穩態)| 100.7 → 82.0(175 s)| 21.5 → 16.4(286 s)| 兩者都降頻;Glimmer −24 % |

量測方法:pre-heat 到 plateau(≥150 s、末三次 ±3 %)後量;負載取樣器逐 rep 排除髒 rep;verify 重測:qwen4 各項 0.2–2.6 %、Glimmer 各項 < 6 %——都在 ±8 % 內,CONSISTENT。

| 題目 | 梯度 | qwen4-gguf(q1)| Glimmer(g1)| 分歧點 |
|---|---|---|---|---|
| gray_to_binary_0001 | easy | **PASS** | **PASS** | |
| fsm_seq_detector_0023 | easy | **PASS** | **PASS** | |
| lfsr_0007 | easy | **PASS** | **PASS** | |
| axi_register_0001 | easy | FAIL compile-error | FAIL compile-error | **兩者都**只在預設參數下能編譯(隱藏 TB 用別的 ADDR/DATA_WIDTH → 負數重複拼接);GLM 首輪即 PASS |
| barrel_shifter_0064 | medium | **PASS** | FAIL tb-fail | mode `110`:qwen4 照 starter 保留為有效(隱藏 TB 認這個);Glimmer 照 spec 的「Reserved」做成 invalid |
| cdc_pulse_synchronizer_0013 | medium | FAIL tb-fail | **PASS** | 輸出定義:qwen4 改成 `syncb`(2 拍);Glimmer 照 starter 的 `syncc^syncb`(3 拍)|
| ping_pong_buffer_0001 | medium | FAIL tb-fail | FAIL tb-fail | 兩者都自寫 TB 綠、隱藏 TB 紅 |
| bus_arbiter_0001 | medium | FAIL tb-fail | FAIL tb-fail | 同上 |
 | **PASS** | **4 / 8** | **4 / 8** | |

### 5.1 成本(同一份 BRIEF、同一預算;數字來自 DSH session log 的 usage 記錄)

| | qwen4-gguf | Glimmer 1.5 | 比 |
|---|---|---|---|
| agent 步數(8 題合計)| 428(avg 53.5;最多 119)| 107(avg 13.4;最多 21)| **4.0×** |
| 輸出 token(含思考)| 177 K(avg 22 K/題)| 32 K(avg 4 K/題)| **5.5×** |
| 未命中 prefill token | 170 K | 91 K | 1.9× |
| 快取讀取 token | 18.9 M | 2.6 M | 7.4× |
| 牆鐘(派工 → DONE)| 79 分(avg 9.9)| 77 分(avg 9.6)| **1.0×** |
| 單槽解碼 / prefill | ~42 tok/s · ~1,300–1,700 tok/s(np 2)| ~10 tok/s · ~300 tok/s(np 2;單槽 ~20)| 0.25× / 0.2× |
| 自檢次數(每題)| 3–14(多在修自己 TB 的 bug)| 2–3 | |

讀法:Glimmer 每一步想得久、走得少;token 效率是 qwen4 的 4–5 倍,但它的每-token 速度慢 4 倍,
**牆鐘剛好打平**。在本機,牆鐘才是硬幣,所以「效率優勢」在這台機器上換不到時間;
在按 token 計費的雲端,同樣的效率差距就會直接變成錢。
兩輪期間另一個 session 的 docker 建置兩次滿載(OrbStack 100–1600 %),兩個模型暴露程度相同,牆鐘只能當粗略對照;判定由 verifier 决定,不受負載影響。

### 5.2 結論:「Glimmer 比較好嗎?」

**在這 8 題上不是。** PASS 數相同(4/8),牆鐘相同,失敗模式不同但沒有哪一邊系統性更好:

- 兩者都解不了「參數一般化」(axi_register)與「自寫 TB 綠、隱藏 TB 紅」的兩題(bus_arbiter、ping_pong)。
- 各贏一題,而且贏的原因都是**對 spec 歧義的猜測**剛好與隱藏 TB 一致(barrel 的 reserved mode、cdc 的輸出級數),不是能力差距。
- 與雲端 GLM 對照:這 8 題 GLM 全數 PASS(easy 首輪、medium 回饋後);兩個本地模型都在 ~50 %。
- n = 8 不足以分辨 5 % 級的差距;要宣稱誰更好,需 30 題以上、含 hard 梯度,且各跑兩次。

**組態建議(寫進 registry 與 DSH 路由)**:
1. **qwen4-gguf 留為預設後端**:單槽快 4 倍、prefill 快 5 倍、512K ctx、有 mmproj 視覺;長追蹤 agent 工作負載需要這個餘裕。
2. **Glimmer 留為第二意見(`enabled = true`,不是預設)**:它的風格是「少步、一次寫對」——對 qwen4 那種「在自寫 TB 上打轉 100 步」的題目(lfsr 119 步、ping_pong 111 步)是明顯的對照。
   可用的下一步是「雙模型分歧 → 升級」:hard 題同時派兩個本地模型,交付不同就送 GLM;相同就採信。
3. Glimmer 的後續候選(各自過閘,不在本輪結論內):`reasoning_effort medium` 換 PASS 率(牆鐘會變長);pinned runtime build ≥ b13468 開視覺;DFlash-2 drafter(Metal bug #35393 關閉前不開)。
4. 本地模型共通的大洞是「**只在預設參數下測自己的設計**」(axi_register 兩者皆倒)。這不是模型問題,是 BRIEF 可以補的一條自檢規則:自檢至少一組非預設參數。
