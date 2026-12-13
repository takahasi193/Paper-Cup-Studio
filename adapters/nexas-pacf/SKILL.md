---
name: nexas-pacf
description: NeXAS PACF（.pac zstd/zlib/raw + XOR 0xFF Huffman TOC + .binu8/.bin 0x1C 文本池 + .lngt 语言表）流式脚本/UI 提取器与最小差量封包补丁构建器。
---

# NeXAS PACF（`nexas-pacf`）v2 GameAdapter

## 支持格式

- **封包（`nexas_codec.py`）**：NeXAS PACF `.pac` 容器：
  - 12 字节头：`PACF`（`50414346`）或 `PAC\x00`（`50414300`）、`uint32 LE count`、`uint32 LE pack_type`（`7` = zstd、`3`/`4` = zlib、`0` = raw）。
  - 尾部 TOC：末尾 `uint32 LE toc_packed_size`，其前为经 XOR `0xFF` 混淆的 MSB-first 静态 Huffman 比特流，解压后为 `count * 76` 字节（`64` 字节 NUL 填充文件名 + `offset`、`unpacked_size`、`packed_size`）。
  - 说明：`pack_type=0`（raw）与 `3`/`4`（zlib）纯标准库支持；`pack_type=7`（zstd）在解压/重打包已修改条目时使用 Python `zstandard` 包（未改条目逐字节原样直拷，不解压）。
- **脚本（`.binu8` / `.bin`）**：
  - 完整支持全部 4 种二进制文本池布局：`header_0x1c`（`0x1C` 带头文本池）、`chunk_0x1c`（块标签 `0x1C`）、`ver_code_pool`（`VER\x00` + 代码流 + 文本池）及 `direct_code_pool`。
  - 针对变长译文干净更新文本池/块长度头而不改动字节码索引；原样保留 `@n`、`@k`、`@p`、`@r<base>@<reading>@` 与 `<...>` 内联标签。
- **语言表（`.lngt`）**：
  - 支持解码 UTF-8 BOM、UTF-16LE BOM、UTF-8 与 CP932；完整保留原始 BOM、换行符风格（`\r\n` vs `\n`）、空行及必需的末尾空行。
- **加载优先级**：`*.pac` 封包条目（`<pac_prefix>/<entry>`）< 同相对路径磁盘散文件。

## 提取与补丁策略

1. **选择性解包与检查（零整包解包）**：
   - **严禁**整包解包数 GB 的语音/CG `.pac` 封包，也不要对无关封包挂推测性 `io_trace`。
   - 直接通过 `vn_run_script(runtime="python", ...)`（先 `sys.path.insert(0, r"<adapter_dir>")`）调用 `nexas_codec.py` 经 `seek()` 流式读取 TOC 并仅读取目标条目：
     - 发现封包：`pacs = nexas_codec.discover_pac_archives(Path(game_dir))`
     - 按需读取 TOC：`arc = nexas_codec.PacArchive(arc_abs)` -> 查看 `arc.entries` 并 `raw = arc.read_entry(arc.by_lower["start.binu8"])`。
     - 用 `nexas_codec.parse_nexas_bin_script(raw, is_utf8=...)` 检查 `.binu8`/`.bin` 字符串池与跳转目标名，用 `nexas_codec.decode_lngt_file(raw)` 检查 `.lngt` UI 表。
   - Title/Config UI 美术资产：用 `nexas_codec.py` 检查 UI `.pac` TOC（如 `Visual.pac`、`System.pac`、`UI.pac`）仅抽出所需 UI 图片；将汉化后资产暂存到 `.papercup/data/vn/ui-localize/manifest.json` 后，`build_patch.py` 会自动通过直拷方式把匹配既有 `.pac` 路径的条目打回封包（`ui_localize_consumed` / `ui_localize_handled`），其余纯散文件资产留给平台按散文件合并。
2. **流式提取（`extract.py`）**：
   - 仅通过 `seek()` 读取 12 字节头与尾部 Huffman TOC，跳过数 GB 媒体 `.pac` 封包不予解压，并以零额外 I/O 在 `archive_fonts` 中报告封包内置 `.ttf`/`.otf`/`.ttc` 字体。
   - **TOC 跳转目标护栏**：收集所有 `.pac` 封包与散文件的文件名及去扩展名词干（stem），过滤掉跳转目标（含日文场景词干），确保场景切换永不被破坏。
   - 严格遵守 `PAPERCUP_EXTRACT_MODE=source|verify_readback`、`PAPERCUP_VERIFY_PATCHED_FILES`、`PAPERCUP_TARGET_ENCODING`，以及非 UTF-8 `.bin`/`.lngt` 回读时的反向 `PAPERCUP_CHAR_REMAP_PATH`。
3. **最小差量补丁（`build_patch.py`）**：
   - 仅重建包含已修改脚本、`.lngt` 表、封包内置 UI 资产、封包内置修补字体或冒烟场景直跳条目的 `.pac` 封包，所有未改条目逐字节原样直拷，不解压也不重压缩。
   - 绝不修改 `<game_dir>`，且零输出 `.papercup-*.json` 伴生文件。
4. **编码与字体指南**：
   - 现代 `.binu8` 脚本原生为 UTF-8——中文文本无需 Shift-JIS 字节壳重映射或 Win32 代码页 Hook。
   - 老版 CP932 `.bin` / `.lngt` 游戏支持 `PAPERCUP_TARGET_ENCODING`（路径 A GBK/GB18030 + Win32 Proxy）或 `PAPERCUP_CHAR_REMAP_PATH`（路径 B CP932 `sjis_fullwidth_slots` 字符重映射 + `RuntimeAssembler` 纯字体加载 Proxy）。
   - 若 `vn_adapter_verify` / `extract` 返回的 `extractMeta.archive_fonts` 或磁盘存在捆绑的仅日文字体，经 `vn_patch_font` 修补；`build_patch.py` 会自动把封包内置字体打回所属 `.pac`，并将 `requires_proxy_load=true` 或原属磁盘的字体保持为散文件（`fonts_handled=true`）。
5. **双轨冒烟与直达正片跳转模式（`.papercup/tmp/scene-jump/`，开机零点击直达对白）**：
   - **轨 1（`boot`）**：使用 `vn_smoke_live(action="start", smokeMode="boot", ...)` 验证干净启动、标题画面及（启用 UI 汉化时）设置画面——交互上限 6 步、禁调 `advance`、严禁点击“开始游戏”硬闯正片。
   - **轨 2（`direct_scene`，开机零点击直达对白）**：
     - **严禁**仅 Hook“开始游戏”目标（会导致轨 2 卡在 Logo/声明/标题画面）。直跳覆盖必须拦截**开机启动路由**，让游戏**零点击**直达目标对白场景。
     - **切勿**整包解包 `.pac`。用 `nexas_codec.py` 列出脚本 `.pac` TOC（通常为 `Script.pac` / `Update.pac`），调用 `parse_nexas_bin_script()` 检查启动/入口脚本（如 `start.binu8`、`init.binu8`、`title.binu8` 或 `00_*.binu8`）在 `0x1C` 字符串池中的初始跳转场景词干，并挑选一个立即可见背景 + 说话人/对白的中段 `.binu8`/`.bin`（避开 OP 视频、黑屏淡入或标题菜单）。
     - 使用 `nexas_codec.rebuild_bin_file(orig_boot_bytes, {jump_slot_idx: (orig_stem, target_stem)}, is_binu8=...)` 构建二进制安全的开机重定向脚本，确保字节码字符串池索引与长度头 100% 完好。
     - 仅在 `.papercup/tmp/scene-jump/<pac_prefix>/<boot_script>.binu8`（例如 `.papercup/tmp/scene-jump/Script/start.binu8`，无歧义时也可用裸 `<boot_script>.binu8`）暂存最小直跳文件：`build_patch.py` 会自动通过直拷把匹配的 `.pac` 条目打入仅限冒烟的重建 `.pac`（当全部暂存文件均匹配 `.pac` 条目时上报 `scene_jump_overlay_handled=true`；非封包散落存档仍留给沙箱按散文件叠加）。
     - 直接通过 `vn_smoke_live(action="start", smokeMode="direct_scene", preTranslateProbe=true, probeFile="<pac_prefix>/<target_script>.binu8", sceneJumpOverlay=".papercup/tmp/scene-jump")` 启动轨 2。
     - **止损**：若首帧仍落在 Logo/警告声明/标题页，立即 `stop` 并修正 `.papercup/tmp/scene-jump/` 中的开机直跳入口，绝不盲点标题按钮。严禁把直跳触发文件打入正式 `patch/` 构建产物。

## 维护者验证（仅限 Paper Cup 仓库开发）

```bash
npm run adapter:hash -- nexas-pacf
npm run adapter:test -- nexas-pacf
```
