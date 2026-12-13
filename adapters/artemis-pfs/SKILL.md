---
name: artemis-pfs
description: Artemis Engine（.pfs pf2/pf6/pf8 + UTF-8 Lua .ast）流式提取器与增量覆盖补丁构建器。
---

# Artemis Engine（`artemis-pfs`）v2 GameAdapter

## 支持格式

- **封包**：Artemis `.pfs`（`pf2`、`pf6`、`pf8` 以及多卷增量覆盖包 `root.pfs.000`、`root.pfs.001`……）。
  - `pf6` / `pf2`：无加密载荷流。
  - `pf8`：由 `SHA-1(index_bytes)`（`file[7 : 7 + index_size]`）派生的 20 字节 XOR 密钥。
- **脚本**：
  - UTF-8 Lua 表 `.ast` 脚本（支持 `astver = 2.0` 块布局、旧版 v1 `ast.text` 布局，以及带顶层位置 `savetitle` 块的多语言外置 `ast.text[N].ja` / `name.ja` / `select.ja` 布局）；
  - 当封包内无 `.ast` 时，自动回退支持旧版/定制 **`scenario/**/*.lua`** 表方言（`scenario["<name>"] = { [N] = { ["text"] = {[[...]]}, ["tag"] = { ... } } }`，提取对白 `text`、选项 `sel_text`、标题 `title`；其中 `name["0"]` 仅作只读说话人上下文，绝不改写，以免破坏该运行时基于名称拼路径加载名牌图片与头像的逻辑）。
- **加载优先级**：`other *.pfs` < `root.pfs` < `root.pfs.000` < `root.pfs.001` < ... < 磁盘散落 `.ast` / `scenario/*.lua` 文件。

## 提取与补丁策略

1. **选择性检查与编解码器复用（零整包解包）**：
   - **严禁**整包解包数 GB 的语音/CG `.pfs` 封包，也不要对无关 `.tbl` 表挂推测性 `io_trace`。
   - 需检查启动路由、字体配置或剧本样本时，直接用 `vn_run_script(runtime="python", ...)` 复用本目录内的 `pfs_codec.py`：
     - `sys.path.insert(0, r"<adapter_dir>")` -> `from pfs_codec import collect_virtual_ast_files`
     - `assets, archives = collect_virtual_ast_files(Path("."))`（`archives` 已按加载优先级从低到高排序，倒序查 `arc.entries` 并 `arc.read_entry(e)` 即可按真实覆盖优先级读取 `system/init.lua`、`system/table/list_windows.tbl`、`system/csv.lua` 或 `system/foundation/*.lua`）。
2. **流式提取（`extract.py`）**：
   - 仅读取 `.pfs` 索引表并按需流式读取 `.ast` / `scenario/*.lua` 脚本条目——绝不解包数 GB 的语音/CG 媒体资产。
   - 提取对白（`say`）、选项（`choice`）、去重后的唯一显示说话人名（`name`，`scenario/*.lua` 仅保留只读 `speaker`）与存档标题（`savetitle` / `title`，归类为 `system`）。
   - 说话人仅提取实际显示名（v2 `name = {"内部ID", "显示名"}` 仅取 `name[2]`、单元素取 `name[1]`；v1 按 `name.ja` > `name.text` > `name.name` 取显示名），`say.speaker` 与显示名严格对齐，避免内部角色 ID 泄漏进语料或名箱不匹配。
   - 仅将句中 `{"rt2"}` 换行序列化为 `\\n`（句尾结构性结束符 `{"rt2"}` 不提取进 `source`，写回时自动按原表尾数补回），并将内联 Lua 命令表（`{"ruby", text="..."}`、`{"/ruby"}`、`{"txruby", ...}`、`{"exfont", ...}`）序列化为 `[cmd attr="val"]`；中文批译与 `vn_qa` 会将成对省略 `[ruby]`/`[txruby]` 归为非阻塞告警，功能标签（如 `[exfont]`）与半闭合标签仍严格校验。
   - `vn_adapter_verify` 与 `vn_adapter_run(action="extract")` 会自动透传 `extractMeta`（含 `script_dialect`、`archive_fonts` 与 `archive_bitmap_fonts`）。
3. **增量差量补丁（`build_patch.py`）**：
   - 仅将修改后的文本片段无损拼接回原始 UTF-8 `.ast` / `scenario/*.lua` 源码，完整保留注释、缩进、句尾 `{"rt2"}` 与非文本 Lua 命令；写回说话人时保留内部角色 ID 不变（v2 单元素 `name = {"ID"}` 写回为 `{"ID", "译名"}`、双元素 `{"ID", "原显示名"}` 仅替换 `name[2]`；多语言 v1 `{name="ID"}` 追加/更新 `ja="译名"`），避免破坏立绘/语音/配色绑定。
   - 将修改后的封包内脚本打入下一个空闲增量覆盖包（`root.pfs.000` / `root.pfs.001`，版本与基础封包的 `pf6`/`pf8` 一致），无需重打包数 GB 原始封包。
   - 对磁盘上已被散文件覆盖的脚本输出散文件替换，并自动合并 `.papercup/data/vn/fonts/manifest.json` 中暂存的修补字体。
4. **编码与字体指南**：
   - Artemis `.ast` / `scenario/*.lua` 脚本原生为 UTF-8——文本编码无需 Shift-JIS 字节壳重映射或 Win32 代码页 Hook。
   - 先核查 `extractMeta.archive_fonts`（`.ttf`/`.otf`/`.ttc`）与 `extractMeta.archive_bitmap_fonts`（`.rft` / `rft3` 预渲染点阵字库）：
     - 若游戏捆绑了仅含日文字形的矢量字体，运行 `vn_patch_font` 移植缺失的 CJK 字形；`build_patch.py` 会自动把修补后的字体打入 `.pfs.NNN` 增量覆盖包（`fonts_handled=true`）。
     - 若 `extractMeta.archive_bitmap_fonts` 非空，务必先用 `pfs_codec.py` 读取 `system/csv.lua` 或字体配置确认正文字体是否走 `.rft` 点阵渲染，避免仅修补 `.ttf`/`.otf` 后仍被 `.rft` 预渲染字库截胡缺字。
5. **双轨冒烟与直达正片跳转模式（`.papercup/tmp/scene-jump/`，开机零点击直达对白）**：
   - **轨 1（`boot`）**：调用 `vn_smoke_live(action="start", smokeMode="boot", preTranslateProbe=true)` 核验干净启动、标题画面及（开启 UI 汉化时）设置画面——交互上限 6 步、禁调 `advance`、严禁点击“开始游戏”硬闯正片。
   - **轨 2（`direct_scene`，开机零点击直达对白）**：
     - **严禁**仅覆盖 `script/gamestart.ast`（它只在标题画面点击“开始游戏 / New Game”后才执行，会导致轨 2 卡在 Logo/警告声明/标题按钮上）。直跳覆盖文件必须拦截**开机启动路由**，让游戏**零点击**直达目标对白场景。
     - 先用 `vn_run_script` + `pfs_codec.py` 读取 `system/init.lua`、`system/table/list_windows.tbl`（或 `scenario_lua` 项目的 `system/foundation/adv.lua` / `scenario/label.lua`），并挑选一个立即可见背景 + 说话人对白的中段脚本（避开黑屏淡入/开场视频/纯独白序章）。
     - 仅在 `.papercup/tmp/scene-jump/` 下暂存最小直跳文件：
       - **现代 Artemis（`system/init.lua` 调用 `getScriptStartup()` -> `title_start2(fl)`）**：
         1. `system/table/list_windows.tbl`：保留原有 `init = { ... }` 字段，设置 `startup_script="gamestart",`，若存在 `startup_flag` 和 `startui_flag` 则清除/删除；当 `trial="on"` 时同时设置 `trial_script="gamestart",`（因为 `title_start2` 会优先检查 `init.trial and init.trial_script or nm`）。
         2. `script/gamestart.ast`：最小 `astver = 2.0` 脚本块，调用 `{"excall", file="<target_stem>"}`（如需跳至文件中间标签，加 `label="<label>"`）。
       - **旧版 Artemis（`system/init.lua` 中无 `getScriptStartup()`）**：
         1. 暂存 `script/gamestart.ast`（必要时在 `list_windows.tbl` 设置 `start_script`/`trial_script`），并附带最小 `system/init.lua` 覆盖：在 `system_starting()` 中将 `eqtag{"jump", file="system/first.iet", label="game_start"}` 改为 `eqtag{"jump", file="system/ui.asb", label="game_start"}`，使开机完全跳过 Logo 与标题画面。
       - **`scenario/**/*.lua` 方言（`extractMeta.script_dialect == "scenario_lua"`）**：
         1. 先用 `pfs_codec.py` 核实 `system/foundation/*.lua` 中的启动与标题跳转逻辑，再暂存最小开机重定向 Lua 文件（按原封包内相对路径放入 `.papercup/tmp/scene-jump/`），`build_patch.py` 会同样将其打入冒烟专用 `.pfs.NNN`。
     - 启动轨 2：`vn_smoke_live(action="start", smokeMode="direct_scene", preTranslateProbe=true, probeFile="<target_script_rel>", sceneJumpOverlay=".papercup/tmp/scene-jump")`（`build_patch.py` 自动将 `PAPERCUP_SCENE_JUMP_OVERLAY_DIR` 打入仅限冒烟的 `.pfs.NNN` 并上报 `scene_jump_overlay_handled=true`）。
     - **止损**：若首帧仍落在 Logo/警告声明/标题页，立即 `stop` 并修正 `.papercup/tmp/scene-jump/` 的开机直跳入口，绝不盲点标题按钮。严禁将直跳触发文件打入正式 `patch/` 构建产物。

## 维护者验证（仅限 Paper Cup 仓库开发）

```bash
npm run adapter:hash -- artemis-pfs
npm run adapter:test -- artemis-pfs
```
