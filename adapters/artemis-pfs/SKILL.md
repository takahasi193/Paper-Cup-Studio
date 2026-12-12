---
name: artemis-pfs
description: Artemis Engine（.pfs pf2/pf6/pf8 + UTF-8 Lua .ast）流式提取器与增量覆盖补丁构建器。
---

# Artemis Engine（`artemis-pfs`）v2 GameAdapter

## 支持格式

- **封包**：Artemis `.pfs`（`pf2`、`pf6`、`pf8` 以及多卷增量覆盖包 `root.pfs.000`、`root.pfs.001`……）。
  - `pf6` / `pf2`：无加密载荷流。
  - `pf8`：由 `SHA-1(index_bytes)`（`file[7 : 7 + index_size]`）派生的 20 字节 XOR 密钥。
- **脚本**：UTF-8 Lua 表 `.ast` 脚本（支持 `astver = 2.0` 块布局、旧版 v1 `ast.text` 布局，以及带顶层位置 `savetitle` 块的多语言外置 `ast.text[N].ja` / `name.ja` / `select.ja` 布局）。
- **加载优先级**：`other *.pfs` < `root.pfs` < `root.pfs.000` < `root.pfs.001` < ... < 磁盘散落 `.ast` 文件。

## 提取与补丁策略

1. **流式提取（`extract.py`）**：
   - 仅读取 `.pfs` 索引表并按需流式读取 `.ast` 脚本条目——绝不解包数 GB 的语音/CG 媒体资产。
   - 提取对白（`say`）、选项（`choice`）、去重后的唯一显示说话人名（`name`）与存档标题（`savetitle`，归类为 `system`）。
   - 说话人仅提取实际显示名（v2 `name = {"内部ID", "显示名"}` 仅取 `name[2]`、单元素取 `name[1]`；v1 按 `name.ja` > `name.text` > `name.name` 取显示名），`say.speaker` 与显示名严格对齐，避免内部角色 ID 泄漏进语料或名箱不匹配。
   - 仅将句中 `{"rt2"}` 换行序列化为 `\\n`（句尾结构性结束符 `{"rt2"}` 不提取进 `source`，写回时自动按原表尾数补回），并将内联 Lua 命令表（`{"ruby", text="..."}`、`{"/ruby"}`、`{"txruby", ...}`、`{"exfont", ...}`）序列化为 `[cmd attr="val"]`。
2. **增量差量补丁（`build_patch.py`）**：
   - 仅将修改后的文本片段无损拼接回原始 UTF-8 `.ast` 源码，完整保留注释、缩进、句尾 `{"rt2"}` 与非文本 Lua 命令；写回说话人时保留内部角色 ID 不变（v2 单元素 `name = {"ID"}` 写回为 `{"ID", "译名"}`、双元素 `{"ID", "原显示名"}` 仅替换 `name[2]`；多语言 v1 `{name="ID"}` 追加/更新 `ja="译名"`），避免破坏立绘/语音/配色绑定。
   - 将修改后的封包内 `.ast` 脚本打入下一个空闲增量覆盖包（`root.pfs.000` / `root.pfs.001`，版本与基础封包的 `pf6`/`pf8` 一致），无需重打包数 GB 原始封包。
   - 对磁盘上已被散文件覆盖的脚本输出散文件替换，并自动合并 `.papercup/data/vn/fonts/manifest.json` 中暂存的修补字体。
3. **编码与字体指南**：
   - Artemis `.ast` 脚本原生为 UTF-8——文本编码无需 Shift-JIS 字节壳重映射或 Win32 代码页 Hook。
   - 若游戏捆绑了仅含日文字形的字体，运行 `vn_patch_font` 移植缺失的 CJK 字形；`build_patch.py` 会自动把修补后的字体打入 `.pfs.NNN` 增量覆盖包。
4. **直达正片冒烟跳转模式（`.papercup/tmp/scene-jump/`，开机零点击直达对白）**：
   - **严禁**仅覆盖 `script/gamestart.ast`（它只在标题画面点击“开始游戏 / New Game”后才执行，会导致轨 2 卡在 Logo/警告声明/标题按钮上）。直跳覆盖文件必须拦截**开机启动路由**，让游戏**零点击**直达目标对白场景。
   - **切勿**整包解包 `.pfs`，也不要对无关 `.tbl` 表挂 `io_trace`。直接用 `pfs_codec.py` 从封包索引读取 `system/init.lua`、`system/table/list_windows.tbl`，并在 `script/` 下挑选一个立即可见背景 + 说话人对白的中段 `.ast`（避开黑屏淡入/开场视频/纯独白序章）。
   - 仅在 `.papercup/tmp/scene-jump/` 下暂存最小直跳文件：
     - **现代 Artemis（`system/init.lua` 调用 `getScriptStartup()` -> `title_start2(fl)`）**：
       1. `system/table/list_windows.tbl`：保留原有 `init = { ... }` 字段，设置 `startup_script="gamestart",`，若存在 `startup_flag` 和 `startui_flag` 则清除/删除；当 `trial="on"` 时同时设置 `trial_script="gamestart",`（因为 `title_start2` 会优先检查 `init.trial and init.trial_script or nm`）。
       2. `script/gamestart.ast`：最小 `astver = 2.0` 脚本块，调用 `{"excall", file="<target_stem>"}`（如需跳至文件中间标签，加 `label="<label>"`）。
     - **旧版 Artemis（`system/init.lua` 中无 `getScriptStartup()`）**：
       1. 暂存 `script/gamestart.ast`（必要时在 `list_windows.tbl` 设置 `start_script`/`trial_script`），并附带最小 `system/init.lua` 覆盖：在 `system_starting()` 中将 `eqtag{"jump", file="system/first.iet", label="game_start"}` 改为 `eqtag{"jump", file="system/ui.asb", label="game_start"}`，使开机完全跳过 Logo 与标题画面。
   - 直接通过 `vn_smoke_live(action="start", smokeMode="direct_scene", preTranslateProbe=true, probeFile="script/<target_stem>.ast", sceneJumpOverlay=".papercup/tmp/scene-jump")` 启动轨 2：`build_patch.py` 会自动把 `PAPERCUP_SCENE_JUMP_OVERLAY_DIR` 打入仅限冒烟的 `.pfs.NNN` 增量包（`scene_jump_overlay_handled=true`）——绝不可把直跳触发文件打入正式 `patch/` 构建产物。

## 验证

运行零版权合成回环夹具测试：

```bash
python adapters/artemis-pfs/test_fixture.py
```
