---
name: vn-ui-localize
description: 通用、引擎无关的视觉小说 UI 图片美术汉化工作流（Title/Config/Save-Load/Menu 按钮与面板）：采用确定性 Set-of-Mark 红框编号扫描、多模态 LLM 翻译规划、4 倍超采样 CJK 渲染与可视化前后对比 QA，无需猜测坐标或颜色。当用户要求汉化 UI 图片、标题/设置/菜单贴图、按钮或日文美术/UI 资产（UI图片汉化、标题/设置界面美术资源汉化、按钮图片汉化）时触发。
metadata:
  version: "1"
---

# 视觉小说 UI 图片汉化操作手册（`vn-ui-localize`）

当用户要求对**已解包**视觉小说工作区中的栅格化 UI 美术资产（PNG/BMP/WebP 按钮、标签页、标题菜单、设置/存取档面板）进行汉化时，使用本技能。

> **核心分工**：随附的 Python CLI（`scripts/ui_localize.py`）以确定性方式包揽 **100% 的像素级处理**（多状态按钮切片与逐行平滑底板修复、共享画布及单卡提示面板背景还原、全通道 RGB+Alpha 柔边光晕擦除并保护相邻保留标签、前景色/描边/发光自动采样、Set-of-Mark 红框编号、4× 超采样 CJK 渲染以及并排对比预览图生成）。**你作为多模态模型的职责**严格限定为：（1）查看带编号的 `som_sheets/*.png`，（2）编写 JSON 翻译计划，以及（3）对渲染结果 `preview/compare_*.png` 进行视觉 QA。

---

## 硬护栏（严禁违反）

1. **严禁覆盖原始游戏文件**：以只读方式读取已解包图片；中间工作文件写入 `.papercup/tmp/ui_localize/`，最终汉化 PNG 与清单暂存至 `.papercup/data/vn/ui-localize/`（独立干跑调试时可暂存至 `.papercup/tmp/ui_patched/`）。
2. **严禁手写自定义 PIL/OpenCV 坐标脚本**，也**严禁猜测像素 `(x, y)` 坐标或 RGB 颜色**：始终通过 `scripts/ui_localize.py` 的 `scan` → `render` → `stage` 子命令驱动流程。
3. **必须具备多模态视觉能力**：查看 `som_sheets/*.png` 和 `preview/compare_*.png` 时，必须对图片路径调用 `read` 工具。如果当前活跃模型不支持图像输入（`read` 拒绝读取图片），立即停止并告知用户切换至支持视觉的模型。
4. **严禁压平艺术化标题 Logo**：手绘/艺术字 Logo 图形（如 `logo*.png`）应标记为 `"action": "skip_artistic_logo"`，绝不用普通系统字体覆盖替换。
5. **严禁直接查看原始透明 RGBA PNG 或自写预览脚本**：透明背景上的白色或浅色文字（标题菜单按钮如 `Command_*.png` / `bt_*.png` 中极常见）在多模态编码器将透明 PNG 合成到白底上时会完全“隐身”，导致误判为“空白底板”而误跳过。**务必**先运行 `ui_localize.py scan`，再查看深色棋盘格底纹、带编号的 `som_sheets/*.png` 输出。
6. **引擎专有 UI 图片格式——先求证再跳过**：若游戏 UI 贴图采用引擎专有图片格式（如 CatSystem2 `.hg3`、Kirikiri `.tlg`、BGI `.cbp`、Artemis `.ipt`）且通用转换器（如 GARbro）仅支持只读转换，**绝不可仅凭粗略十六进制查看就直接跳过 UI 汉化**。须先用 `vn_re_lookup` / `web_search` 调研公开格式规范或开源编解码器（如 GARbro `ArcFormats` 源码或社区回包工具），并验证引擎是否接受散文件或增量封包覆盖。仅在确证存在不可逆加密或闭源压缩阻塞后，才在 `.papercup/data/vn/ui-localize/NOTES.md` 中记录不可行结论。
7. **批译前置止损预算（严禁陷入 UI 打磨死循环）**：优先覆盖核心主界面（**Title + Config**；仅当检测干净时一并覆盖 Save/Load 或次级菜单）。批译前的 UI 精修 + `vn_smoke_live` 复验每轮严格封顶 **最多 2 次“精修并重测”迭代**。对于零星次要小标签、装饰性角标或需要手工 PIL 抠图的元素，**直接延后并在 `.papercup/data/vn/ui-localize/NOTES.md`（及总结中）简短备注**，切勿死循环打磨。一旦核心 Title + Config UI 通过或达到 2 次迭代上限，立即优先推进 **`direct_scene` 中文对白验证（`vn_smoke_live` + `commit_report`）**，再进入角色确认表单。

---

## 定位脚本路径

从 `<available_skills>` 的 `<location>` 中本 `SKILL.md` 所在目录推导出 `<SKILL_DIR>`，随后按如下方式调用：

```bash
python "<SKILL_DIR>/scripts/ui_localize.py" <subcommand> ...
```

---

## 四步工作流

### Step 1 — 定位已解密解包的 UI 图片目录并运行 `scan`

1. 检查 `.papercup/tmp/unpacked/`（或用户指定目录），找到**已解密**的 UI 图片根目录（常见子目录如 `title/`、`conf/`、`config/`、`save/`、`load/`、`sys/`、`ui/`、`menu/`）。
   - 部分封包解包后会并排生成未解密原始块目录与已解密目录（例如 `*.pfs/` 与 `pfs/`）。`ui_localize.py scan` 会自动跳过不可读/加密文件（`skipped_unreadable`），因此若 `asset_count` 为 0 或 `skipped_unreadable` 偏高，请检查 `.papercup/tmp/unpacked/` 下的兄弟子目录并对已解密子目录重跑 `scan`。
2. 运行 `scan`：

```bash
python "<SKILL_DIR>/scripts/ui_localize.py" scan \
  --input "<unpacked_ui_dir>" \
  --out ".papercup/tmp/ui_localize" \
  --include "title,conf"
```

- 根据用户范围调整 `--include`（如 `"title,conf"`、`"title,conf,save,load"`，或省略 `--include` 以扫描全部 UI 子目录，默认上限 `--max-images 60`）。
- `scan` 产物：
  - `.papercup/tmp/ui_localize/manifest.json`（锁定的边界框 bbox、多状态布局、各状态采样颜色/描边/发光参数）
  - `.papercup/tmp/ui_localize/regions_index.json`（所有有效区域 ID 的紧凑索引，如 `"conf/bg01.png#2"`）
  - `.papercup/tmp/ui_localize/som_sheets/*.png`（红框编号 Set-of-Mark 总览图与放大条）

### Step 2 — 查看 `som_sheets/*.png` 并编写 `translations.json`

1. 若工作区已存在 `.papercup/data/vn/characters.json` 或 `.papercup/data/vn/glossary.json`，先读取它们，确保 UI 资产中出现的角色名与锁定术语与正文剧本翻译 100% 一致。
2. 对 Step 1 输出的 `som_sheets` 中的**每一张**图片调用 `read` 工具（包括用于全屏面板的 2.5× 放大区域条 `som_zoom_*.png`——务必在 `som_zoom_*.png` 上交叉核对 `左`/`右`、`上`/`下` 等微小字形，避免误读！）。可配合阅读 `regions_index.json` 核对精确区域 ID 与 `max_w_px`。
3. 使用 `write` 工具写入 `.papercup/tmp/ui_localize/translations.json`：

```json
{
  "schema": 1,
  "font_style": "sans",
  "items": [
    { "id": "title/bt_start.png#1", "action": "keep", "src": "START" },
    { "id": "title/bt_start.png#2", "action": "translate", "src": "スタート", "zh": "开始游戏" },
    { "id": "title/logo_trial.png#1", "action": "skip_artistic_logo", "src": "Game Title Logo", "note": "Artistic title logo kept intact" },
    { "id": "conf/bt_window.png#1", "action": "translate", "src": "ウィンドウ", "zh": "窗口" },
    { "id": "conf/bg01.png#2", "action": "translate", "src": "画面モード", "zh": "画面模式" }
  ]
}
```

#### 各编号区域（`<file>#<n>`）决策规则

- **`action: "translate"`**：所有日文 UI 文本（汉字/假名标签、按钮文字、提示说明、快捷键注释、选项描述）。
  - 译文须符合视觉小说 UI 习惯、**简洁地道**（按钮/标签页通常 2–6 个汉字，贴合原文长度以防文字被挤压）。
  - 若红框内的日文标签带有项目符号/前缀（如 `• ` 或 `※`），在 `"zh"` 中保留完全一致的前缀（例如 `• 左クリック` → `• 左键单击`），确保与相邻保留项视觉统一。
  - 常见 VN UI 译法参考：
    - `スタート` / `はじめから` → `开始游戏`
    - `コンティニュー` / `つづきから` → `继续游戏`
    - `ロード` → `读取存档`（`セーブ` → `保存进度`）
    - `環境設定` / `コンフィグ` → `环境设置`（`基本設定` → `基本设置`，`サウンド` → `声音设置`，`ガイド` → `操作指南`）
    - `エクストラ` / `おまけ` → `特典鉴赏`
    - `ゲーム終了` → `结束游戏`
    - `タイトル画面に戻る` / `タイトルに戻る` → `返回标题画面` / `返回标题`
    - `前の画面に戻る` → `返回上一画面`
    - `環境設定の初期化` → `恢复默认设置`
    - `ウィンドウ` → `窗口` / `全画面` → `全屏`
    - `画面モード` → `画面模式` / `テキスト速度` → `文字速度` / `オートモード速度` → `自动播放速度` / `ウィンドウ濃度` → `对话框透明度`
    - `既読文章の色変え` → `已读文本变色` / `未読でもスキップ` → `允许跳过未读`
    - `効果音` → `音效` / `ボイス` → `语音` / `マスター` → `主音量`
- **`action: "keep"`**：纯英文标题/缩写（`START`、`CONFIG`、`LOAD`、`SAVE`、`EXIT`、`BGM`、`MUTE`、`ON`、`OFF`、`Space`、`Ctrl`、`Esc`、`F1..F12`）、纯数字（`0%`、`100%`）或纯图标/滑块/空白装饰框。（仅当用户明确要求连英文 UI 一并翻译时才翻译英文标题。）
- **`action: "skip_artistic_logo"`**：艺术化游戏标题 Logo、横幅或装饰性书法图形。
- **可选单区域微调字段**（仅在 QA 精修需要时添加）：
  - `"font_scale"`：浮点数（默认 `1.0`，例如偏大时设为 `0.85`，偏小时设为 `1.1`）
  - `"dx"`、`"dy"`：整数像素偏移（默认 `0`）
  - `"align"`：`"left" | "center" | "right"`
  - `"vertical"`：竖排日文按钮文字设为 `true`
  - `"weight"`：整数字重（如 `500` / `650` / `700`，适用于 NotoSansSC-VF 等可变字体）
  - `"stroke_width"`：描边宽度浮点覆盖值（默认自动采样；设为 `0` 可关闭硬描边）
  - `"max_w"`：整数像素宽度覆盖值，用于译文需要略微放宽水平留白的场景
- **单行 `"zh"` 契约**：每个编号区域（`<file>#<n>`）均按**单行**渲染——绝不在 `"zh"` 中插入 `\n`（`scan` 已自动将多行日文拆分为独立的编号区域 ID）。无需去查 `ui_localize.py` 源码确认渲染参数，所有受支持选项已全部列于上方。
- **`font_style`**（顶层字段）：`"sans"`（默认，现代干净黑体 UI）、`"serif"`（古典/传统宋体 UI）或 `"round"`（可爱/柔和圆体 UI）；可选顶层 `"font_path"` 直接指定覆盖字体文件路径。

### Step 3 — 运行确定性 `render`

```bash
python "<SKILL_DIR>/scripts/ui_localize.py" render \
  --work ".papercup/tmp/ui_localize" \
  --plan ".papercup/tmp/ui_localize/translations.json" \
  [--font-style sans|serif|round] \
  [--font <style_or_font_path>] \
  [--out <rendered_output_dir>] \
  [--preview <preview_boards_dir>]
```

- `--plan` 也支持别名 `--translations`。
- `--font-style`（或 `--font`）可选覆盖 `translations.json` 顶层的 `"font_style"`（`sans` | `serif` | `round`，`--font` 还可直接传入明确的 `.ttf`/`.otf`/`.ttc` 路径）。
- `--out` 与 `--preview` 为可选覆盖目录（默认 `<work>/output` 与 `<work>/preview`）。

检查 stdout 输出的 JSON（以及 `.papercup/tmp/ui_localize/render_report.json`）：
- 确认 `rendered_count > 0` 且 `warnings` 为空（若 `warnings` 提示未知区域 ID，修正 `translations.json` 中的拼写错误后重跑 `render`）。
- 若 `compressed_regions` 非空，考虑缩短对应中文译文，让文字排版更舒展自然。

### Step 4 — 视觉 QA 与隔离 `stage`

1. 对 `preview_images` 中的**每一张**对比预览板（`preview/compare_buttons_*.png` 和 `preview/compare_panel_*.png`）调用 `read` 工具。
2. 逐项与日文原图并排比对：
   - 所有日文目标区域是否均已准确翻译（无错译/ID 串行、无残留日文字符）？
   - 多状态按钮各帧（常态 / 悬停 / 选中 / 禁用）的位置、配色与底板背景是否一致？
   - 是否存在文字裁切、与相邻元素重叠或明显偏大/偏小？
3. 如发现问题，编辑 `.papercup/tmp/ui_localize/translations.json`（修正 ID / 精简 `zh` / 微调 `font_scale`、`dx`、`dy`），重跑 `render` 并复查受影响的预览图（**严格止损：每轮最多 2 次精修与重测迭代**）。**切勿**为了零星小标签或需手工 PIL 抠图的边角元素追求 100% 完美——将其延后并在 `.papercup/data/vn/ui-localize/NOTES.md` 中简明记录即可。
4. 视觉 QA 通过后，执行 `stage` 暂存汉化 PNG 并生成 Paper Cup 持久化 UI 汉化清单，以便 `vn_adapter_verify`、`build_patch`、`vn_writeback` 与 `vn_smoke_test` 自动打包与验收（按解包目录相对游戏根目录的前缀设置 `--install-prefix`，例如 UI 文件位于 `<unpacked_root>/pc/ja/title/*.png` 时传 `pc/ja`；若 UI 子目录直接位于封包根部则省略 `--install-prefix`）：

```bash
python "<SKILL_DIR>/scripts/ui_localize.py" stage \
  --work ".papercup/tmp/ui_localize" \
  --dest ".papercup/data/vn/ui-localize/files" \
  [--install-prefix "<game_root_prefix_if_any>"] \
  --manifest-out ".papercup/data/vn/ui-localize/manifest.json" \
  [--workspace "<workspace_root>"] \
  [--append]
```

   - 暂存文件按 1:1 结构写入 `<dest>/<install_rel>`（含 `--install-prefix`），`manifest.json` 记录每个条目的精确 `staged_rel`。若分多批执行 `scan`/`render`（例如采用不同 `font_style` 预设，或不同 `--install-prefix` 目录下存在同名文件），在后续 `stage` 调用中传入 `--append` 即可按 `install_rel` 合并写入现有 `manifest.json`，既避免磁盘路径碰撞，也无需手写合并脚本。

5. 向用户输出简明总结，列出：
   - 已汉化的 UI 图片总数与翻译区域总数
   - 持久化清单与暂存输出路径（`.papercup/data/vn/ui-localize/manifest.json`、`.papercup/data/vn/ui-localize/files/`）及对比预览路径（`.papercup/tmp/ui_localize/preview/`）
   - 跳过的艺术 Logo（`skipped_artistic_logos`）或延后留待人工处理的次要零星/立绘叠字标签（记于 `.papercup/data/vn/ui-localize/NOTES.md`）
   - 明确确认零原始游戏文件被修改，并立即推进至 `direct_scene` 中文对白验证（`vn_smoke_live` + `commit_report`）或 `vn_smoke_test`（启用 `ui_localize.verifyInSmoke` 时会同步校验 Title 与 Config 画面），之后再进入角色确认表单——切勿停留在无休止的 UI 细修循环中。
