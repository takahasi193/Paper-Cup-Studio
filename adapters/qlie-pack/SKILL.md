---
name: qlie-pack
description: QLIE / IMOSURUME（.pack FilePackVer3.1 / HashVer1.4 + UTF-16LE .s 脚本）流式提取器与增量覆盖封包补丁构建器。
---

# QLIE / IMOSURUME（`qlie-pack`）v2 GameAdapter

## 支持格式

- **封包（`qlie_pack.py`）**：QLIE `FilePackVer3.1` `.pack` 封包，带 `HashVer1.4` 桶索引尾部（`GameData/data0.pack` .. `dataN.pack` 或根目录 `*.pack`）。
  - 支持条目混淆模式 `0`（明文）、`1`（条目密钥流）与 `2`（条目密钥流 + `pack_keyfile` 公共表）。
  - 支持 `1PC\xff` 字节对编码（BPE）解压，以及重建 `HashVer1.4` 索引表所需的纯字面量 1PC 编码。
- **脚本与配置（`qlie_text.py`）**：UTF-16LE（BOM）`.s` 剧情/UI 脚本（`scenario/`、`script/`、`avg/`、`misc/`、`include/`、根目录 `.s`）与键值型 UI 配置（`System/etc/message.u.txt`、`System/etc/gui.u.txt`、`System/etc/game.txt`），带安全的 UTF-8 BOM / CP932 回退。
- **加载优先级**：高编号 `.pack` 覆盖低编号封包（`data8.pack` > `data0..data7.pack`）。QLIE v3.1 运行时会忽略 `GameData/` 下的散文件，**唯独** `System/etc/Game.txt` 会在查封包前先经 `CreateFileW` 读取。

## 提取与补丁策略

1. **选择性解包与检查（零整包解包）**：
   - **严禁**整包解包数百 MB 的 CG/语音 `data*.pack` 封包，也不要对无关资产跑推测性 `io_trace`。
   - 直接通过 `vn_run_script(runtime="python", ...)`（先 `sys.path.insert(0, r"<adapter_dir>")`）调用 `qlie_pack.py` + `qlie_text.py` 读取 TOC 索引，按运行时优先级仅抽取目标条目：
     - 定位根目录与封包目录：`engine_root, pack_dir = qlie_pack.resolve_qlie_game_root(Path(game_dir))`
     - 按编号从高到低遍历封包：`sorted(pack_dir.glob("*.pack"), key=lambda p: qlie_pack.pack_order_key(p.name), reverse=True)` -> `_meta, entries = qlie_pack.load_entries(p)` -> `raw = entries[name]()`（首次命中生效）。
     - 使用 `text, enc, bom = qlie_text.decode_text(raw)` 解码 `.s` 脚本或 KV 配置。
   - Title/Config UI 图片汉化：通过 `qlie_pack.py` 仅抽出目标 UI 图片条目（`script/title/`、`System/`、`ui/` 等目录下的 `.png`/`.bmp`/`.b`），用 `vn-ui-localize` 汉化并登记至 `.papercup/data/vn/ui-localize/manifest.json`；`build_patch.py` 会自动将其打入增量覆盖包 `GameData/data{max+1}.pack`（`ui_localize_handled=true`）。
2. **流式提取（`extract.py`）**：
   - 仅读取每个 `.pack` 封包的 EOF 尾部与条目索引表，按需解密/解压脚本与 KV 条目——绝不解包数百 MB 媒体封包。
   - 提取对白（`say`，干净剥离 `[rb,base,ruby]` 注音）、全局去重说话人名（`name`）、`^select,...` 选项（`choice`）、带引号菜单/弹窗字符串（精准缩窄至 `[pc,payload]` 内层显示文本）与本地化 KV UI 文本（`system`），并以零额外 I/O 在 `archive_fonts` 中报告封包内置 `.ttf`/`.otf`/`.ttc` 字体。
3. **增量覆盖补丁（`build_patch.py`）**：
   - 将修改后的文本片段拼回原脚本，并将翻译后的说话人名（`【name】`）广播同步至全部脚本文件，不修改原始 `.pack` 或可执行文件。
   - 生成紧凑且不冲突的新编号覆盖包（`GameData/data{max+1}.pack`，或通过 `PAPERCUP_QLIE_PATCH_PACK` 指定文件名），以明文条目 + 重建 `HashVer1.4` 索引封装所有修改脚本、`avg/imoscripter_fontlist.txt` 更新、封包内置修补字体与暂存汉化 UI 资产。
   - 输出散落 `System/etc/Game.txt`，同时保留已翻译的 KV 值（如窗口标题）与 CJK 字体覆盖项。
   - 支持嵌套游戏子目录（`PAPERCUP_GAME_ROOT_REL`）、暂存 UI 汉化清单（`ui_localize_handled`）及修补字体清单（`fonts_handled`）。
4. **编码与字体指南**：
   - QLIE v3.1 `.s` 脚本原生为 UTF-16LE——中文文本无需 Shift-JIS 字节壳重映射或 Win32 代码页 Hook。
   - `build_patch.py` 按优先级 `PAPERCUP_QLIE_FONT` -> `PAPERCUP_FONT_FAMILY` -> `Microsoft YaHei` 更新 `System/etc/Game.txt` 与 `avg/imoscripter_fontlist.txt` 中的 `DefaultFont=` 与 `Font[N].Name=`。
   - 若 `vn_adapter_verify` / `extract` 返回的 `extractMeta.archive_fonts` 或磁盘存在捆绑的仅日文字体，运行 `vn_patch_font`；`build_patch.py` 会自动把封包内置字体打入 `data{max+1}.pack`，并将 `requires_proxy_load=true` 或原属磁盘的字体保持为散文件（`fonts_handled=true`）。
5. **双轨冒烟与直达正片跳转模式（`.papercup/tmp/scene-jump/`，开机零点击直达对白）**：
   - **轨 1（`boot`）**：使用 `vn_smoke_live(action="start", smokeMode="boot", ...)` 验证干净启动、标题画面及（启用 UI 汉化时）设置画面——交互上限 6 步、禁调 `advance`、严禁点击“开始游戏”硬闯正片。
   - **轨 2（`direct_scene`，开机零点击直达对白）**：
     - **严禁**仅 Hook“开始游戏”分支（会导致轨 2 卡在 Logo/声明/标题画面）。直跳覆盖必须拦截**开机启动路由**，让游戏**零点击**直达目标对白场景。
     - **切勿**整包解包 `.pack`。使用 `qlie_pack.py` + `qlie_text.py` 读取 `System/etc/Game.txt` 并检查开机入口 `.s` 脚本（常见 `scenario/boot.s`、`scenario/start.s`、`scenario/init.s`、`avg/boot.s` 或 `scenario/title.s`），确认精确开机脚本路径与引擎跳转指令（如 `^jump,<target>.s`、`^call,<target>.s`、`^sc,<target>` 或 `^goto,<label>`）。
     - 在 `scenario/`（或 `script/`）下挑选一个立即可见背景 + `【speaker】` + 对白行的中段 `.s` 脚本——避开 OP 视频、黑屏淡入或标题菜单。
     - 仅在 `.papercup/tmp/scene-jump/` 下按精确内部 `.pack` 路径镜像暂存最小 UTF-16LE BOM 直跳文件（例如 `.papercup/tmp/scene-jump/scenario/<boot>.s` 直跳目标场景；若开机脚本由配置驱动，则放 `.papercup/tmp/scene-jump/System/etc/Game.txt`——`build_patch.py` 会自动将 `System/etc/Game.txt` 路由为散落配置产物防止被遮蔽，同时把 `.s` 脚本打入仅限冒烟的 `GameData/data{max+1}.pack` 并上报 `scene_jump_overlay_handled=true`）。
     - 直接通过 `vn_smoke_live(action="start", smokeMode="direct_scene", preTranslateProbe=true, probeFile="scenario/<target>.s", sceneJumpOverlay=".papercup/tmp/scene-jump")` 启动轨 2。
     - **止损**：若首帧仍落在 Logo/警告声明/标题页，立即 `stop` 并修正 `.papercup/tmp/scene-jump/` 中的开机直跳入口，绝不盲点标题按钮。严禁把直跳触发文件打入正式 `patch/` 构建产物。

## 维护者验证（仅限 Paper Cup 仓库开发）

```bash
npm run adapter:hash -- qlie-pack
npm run adapter:test -- qlie-pack
```
