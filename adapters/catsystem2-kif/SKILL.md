---
name: catsystem2-kif
description: CatSystem2（.int KIF 明文与 Blowfish+MT 加密封包、.cst CatScene 字节码、.fes UI 布局脚本以及多帧 HG-3 图片编解码）流式提取器与差量补丁构建器。
---

# CatSystem2（`catsystem2-kif`）v2 GameAdapter

## 支持格式

- **封包（`kif_codec.py`）**：CatSystem2 KIF `.int` 封包：
  - 未加密 KIF（`0x20` 字节与 `0x40` 字节文件名表）。
  - Blowfish + Mersenne Twister 加密 KIF（`__key__.dat` 头）。
  - 自动从 PE 资源发现口令（`V_CODE2/DATA` + `KEY_CODE/KEY` XOR `0xCD`，默认 `"windmill"`），并支持回退解析 `config/startup.xml` 中的 `<v_code>` 以及可选 `PAPERCUP_CS2_VCODE` 环境变量覆盖——零硬编码密钥。
- **剧情脚本（`cst_codec.py`）**：CatScene `.cst` zlib 压缩字节码（`0x20` 对白、`0x21` 全局去重说话人名并保留 `＠voice_alias` 后缀、`0x30` 选项/跳转命令）。
- **UI 布局脚本（`fes_codec.py`）**：`.fes` zlib 压缩布局脚本（仅提取用户可见显示指令，如 `str[...]`、`messagebox`、`mes`；跳过 `dbgstr`/`dbtstr` 调试字符串）。
- **多帧图片（`hg3_codec.py`）**：纯 Python 实现的 `HG-3` 多帧解码器与无损 `img0000` 编码器（支持 `unpack` / `repack` CLI 及库调用），可将栅格化 UI 图集（`sys_title*.hg3`、`sys_config*.hg3`）解出为标准 PNG 并无损重编码回合法 `HG-3`。
- **加载优先级**：`*.int` 封包（`scene.int`、`fes.int`、`image*.int`、`config.int`……）< 磁盘散文件（`scene/*.cst`、`fes/*.fes`、`config/startup.xml`）。自动同时支持扁平根目录与嵌套 `setup/` 目录布局。

## 提取与补丁策略

1. **选择性解包与检查（零整包解包）**：
   - **严禁**整包解包数百 MB 的 `pcm*.int`/`voice*.int`/`image*.int` 封包，也不要对无关媒体包挂推测性 `io_trace`。
   - 直接通过 `vn_run_script(runtime="python", ...)`（先 `sys.path.insert(0, r"<adapter_dir>")`）调用 `kif_codec.py` 列出 TOC 并按需读取目标文件：
     - 定位引擎根目录与口令：`engine_root, vcode, exe_rel = kif_codec.find_game_engine_root_and_vcode(game_dir)`
     - 按需打开封包索引：`arc = kif_codec.KifArchive(os.path.join(engine_root, "scene.int"), vcode=vcode)` -> 检查 `arc.entries` 并 `raw = arc.read_entry("start.cst")`。
     - 用 `cst_codec.parse_cst_entries(cst_codec.decompress_cst(raw))` 检查 `.cst` 条目，用 `fes_codec.decompress_fes(raw)` 检查 `.fes` 文本。
   - Title/Config `.hg3` UI 美术汉化：
     - 通过 `kif_codec.py` 仅从 `image*.int` 抽出目标 `.hg3` 条目，再解帧为 PNG：`python "<adapter_dir>/hg3_codec.py" unpack "<in.hg3>" "<png_dir>"`。
     - 通过 `vn-ui-localize` 汉化 PNG 帧并按 `<stem>#<idx>.png`（或 `<stem>.png`）暂存到 `.papercup/data/vn/ui-localize/`（`manifest.json` 或 `staged/`）；`build_patch.py` 会自动将其无损重编码回 `.hg3`，并仅对所属 `.int` 封包执行快速原始字节直拷回包（`ui_localize_handled=true`）。
2. **流式提取（`extract.py`）**：
   - 仅扫描含脚本的 `.int` 封包（跳过 `pcm`/`bgm`/`se`/`voice`/`image`/`img`/`psz`/`movie`/`mot`/`ptcl`/`tag` 媒体包）及磁盘散落 `scene/*.cst` / `fes/*.fes` 覆盖文件，并以零额外 I/O 在 `archive_fonts` 中报告封包内置 `.ttf`/`.otf`/`.ttc` 字体。
   - 在 `PAPERCUP_EXTRACT_MODE=source` 下严格用 `cp932` 解码原版语料；在 `verify_readback` 下按目标编码（`gb18030` 或 `cp932` + 反向 `PAPERCUP_CHAR_REMAP_PATH`）解码已修补封包。
3. **差量补丁（`build_patch.py`）**：
   - 仅对有改动的 `.int` 封包执行快速流式直拷重打包（`repack_kif_archive`，未改动的加密条目逐字节原样复制，不解密也不重加密），完整保留原有 KIF 加密、`seed` 与 `vcode`。
   - 自动合并暂存的汉化 UI PNG 至 `.hg3`（`ui_localize_handled=true`），并按规则路由 `.papercup/data/vn/fonts/manifest.json` 中的修补字体（`fonts_handled=true`）：原属封包内的字体打回所属 `.int`，而 `requires_proxy_load=true` 或原属磁盘的字体保持散文件形式。
4. **编码与字体指南（Shift-JIS 路径 A / 路径 B）**：
   - **路径 A（`zh-CN` 默认）**：将修补后的 `.cst` 封包统一转码为 `gb18030`，更新 `config/startup.xml` 中的 `<FONT>` 字体名（优先 `PAPERCUP_FONT_FAMILY`，默认 `Microsoft YaHei`），并输出 `papercup_patch.ini` + `hook` 元数据（`win32_proxy`、`codepage=54936`、`charset=134`）+ `version.dll`，确保译文中文与未译日文均可正常渲染。
   - **路径 B（当通过 `vn_patch_font(remapMode="sjis_fullwidth_slots")` 设置 `PAPERCUP_CHAR_REMAP_PATH` 时自动启用）**：将修改字符串编码为合法 CP932 字节，若设置了 `PAPERCUP_FONT_FAMILY` 则同步更新 `config/startup.xml`，并交由 Paper Cup `RuntimeAssembler` 自动装配纯字体加载模式 Proxy（`codepage=0`、`charset=128`、`force_font_name=1`），不干扰原有 CP932 解码。
   - 若 `vn_adapter_verify` / `extract` 返回的 `extractMeta.archive_fonts` 或磁盘存在捆绑的仅日文字体，通过 `vn_patch_font` 修补；`build_patch.py` 会自动打包。
5. **双轨冒烟与直达正片跳转模式（`.papercup/tmp/scene-jump/`，开机零点击直达对白）**：
   - **轨 1（`boot`）**：使用 `vn_smoke_live(action="start", smokeMode="boot", ...)` 验证干净启动、标题画面及（启用 UI 汉化时）设置画面——交互上限 6 步、禁调 `advance`、严禁点击“开始游戏”硬闯正片。
   - **轨 2（`direct_scene`，开机零点击直达对白）**：
     - **严禁**仅 Hook“开始游戏”目标（会导致轨 2 卡在 Logo/声明/标题画面）。直跳覆盖必须拦截**开机启动路由**，让游戏**零点击**直达目标对白场景。
     - **切勿**整包解包 `.int`。使用 `kif_codec.py` + `cst_codec.py`（并按需读取 `config/startup.xml` 中的 `<start>`/`<scene>`）检查 `scene.int`（通常为 `start.cst` / `title.cst` / `startup.cst`）与 `fes.int`（`title.fes`），确认真实开机入口脚本与准确跳转指令（`0x30` `jp <target_stem>` 或 `call <target_stem>`）。
     - 在 `scene.int` 中挑选一个立即可见背景 + 说话人（`0x21`）+ 对白（`0x20`）的中段 `.cst`——避开黑屏淡入、OP 视频或纯独白序章。
     - 仅在 `.papercup/tmp/scene-jump/` 下暂存最小直跳文件：
       - 将开机重定向 `.cst` 放到 `.papercup/tmp/scene-jump/scene/<boot_stem>.cst`（通过 `cst_codec.compress_cst(...)` 构造，内含 `0x30` 跳转命令 `jp <target_stem>` 或经验证的开机直跳序列；若游戏先经 `.fes` 启动再进 `.cst`，可一并添加 `fes/<boot_fes>.fes`）。
       - 路径映射规则：`build_patch.py` 将 `<archive_stem>/<entry>.cst`（如 `scene/start.cst` -> `scene.int`、`fes/title.fes` -> `fes.int`）或裸 `<entry>.cst` 直接打入仅限冒烟的重建 `.int` 封包（全部暂存文件均为 `.cst`/`.fes` 时上报 `scene_jump_overlay_handled=true`；非封包文件如散落存档会留给沙箱按散文件叠加）。
     - 直接调用 `vn_smoke_live(action="start", smokeMode="direct_scene", preTranslateProbe=true, probeFile="scene/<target_stem>.cst", sceneJumpOverlay=".papercup/tmp/scene-jump")` 启动轨 2。
     - **止损**：若首帧仍落在 Logo/警告声明/标题页，立即 `stop` 并修正 `.papercup/tmp/scene-jump/` 中的开机直跳入口，绝不盲点标题按钮。严禁把直跳触发文件打入正式 `patch/` 构建产物。

## 维护者验证（仅限 Paper Cup 仓库开发）

```bash
npm run adapter:hash -- catsystem2-kif
npm run adapter:test -- catsystem2-kif
```
