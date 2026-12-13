---
name: nscripter-dat
description: NScripter / ONScripter（nscript.dat XOR 0x84 与散落 0.txt/00.txt）脚本提取器与最小差量补丁构建器。
---

# NScripter / ONScripter（`nscripter-dat`）v2 GameAdapter

## 支持格式

- **脚本**（加载顺序与 ONScripter/NScripter 运行时一致）：
  1. 散落编号文本脚本（`0.txt`..`99.txt` / `00.txt`..`99.txt`）。
  2. `nscript.dat`（标准单字节 XOR `0x84`）。
- **语法**：
  - 提取对白/旁白行（完整保留末尾 `@`、`\`、`/`、`_` 点击/翻页标记与内联 `!w`/`!d`/`!s`/`#RRGGBB` 控制符）、`select` / `selgosub` / `selnum` / `csel` 选项及 `caption "..."` 窗口标题，同时跳过 `;` 注释、`*label`、`*define` 定义块与 ASCII 命令。

## 提取与补丁策略

1. **选择性检查与编解码器复用（零媒体解包）**：
   - **严禁**解包 `arc.nsa` / `arc*.nsa` 媒体封包，也不要手写 `nscript.dat` XOR 解码。
   - 需检查 `*start` 入口、跳转标签或脚本样本时，直接用 `vn_run_script(runtime="python", ...)` 复用本目录内的 `nscr_codec.py`：
     - `sys.path.insert(0, r"<adapter_dir>")` -> `from nscr_codec import resolve_nscr_scripts, xor_nscript_dat`
     - `engine_root, files = resolve_nscr_scripts(Path("."))` -> `plain = files[0].read_plain_bytes().decode("cp932", errors="replace")`（自动处理 `nscript.dat` XOR `0x84` 与散落 `0.txt`/`00.txt` 优先级）。
2. **编码与字体指南（Dir-A `#3.1` Shift-JIS 范围校验说明）**：
   - 许多经典 `nscr.exe` 二进制硬编码了 Shift-JIS 首字节范围检查（`0x81–0x9F` / `0xE0–0xFC`），会导致 GBK 的 `0xA1–0xDF` 字节被错拆为半角片假名。
   - **路径 B（严格 `nscr.exe` 推荐）**：运行 `vn_patch_font(baseFont="system:msgothic.ttc", remapMode="sjis_fullwidth_slots")` 生成 `char_remap.json` + 私有 `PCupFont`；`build_patch.py` 自动经 `PAPERCUP_CHAR_REMAP_PATH` 编码，保持合法 CP932 字节壳，零修改 EXE 二进制。
   - **路径 A（ONScripter / 兼容 GBK 的版本）**：编码为 GBK（`cp936`），并输出 Win32 Proxy Hook 元数据（`codepage=936, charset=134`）。
3. **双轨冒烟与直达正片跳转模式（`.papercup/tmp/scene-jump/`，开机零点击直达对白）**：
   - **轨 1（`boot`）**：调用 `vn_smoke_live(action="start", smokeMode="boot", preTranslateProbe=true)` 核验干净启动、标题画面及（开启 UI 汉化时）设置画面——交互上限 6 步、禁调 `advance`、严禁点击“开始游戏”硬闯正片。
   - **轨 2（`direct_scene`，开机零点击直达对白）**：
     - 通过 `vn_run_script` + `nscr_codec.py` 检查 `*start` 与中段带背景+文本的对白标签（避开 Logo/标题循环），仅在 `.papercup/tmp/scene-jump/` 暂存最小开机重定向脚本（在 `*start` 入口直接 `goto *<target_label>`，若原作为 `nscript.dat` 须经 `xor_nscript_dat` 写出或按散落 `0.txt` 优先级覆盖）。
     - 启动轨 2：`vn_smoke_live(action="start", smokeMode="direct_scene", preTranslateProbe=true, probeFile="<script_rel>", sceneJumpOverlay=".papercup/tmp/scene-jump")`。
     - **止损**：若首帧仍落在 Logo/标题页，立即 `stop` 修正 `.papercup/tmp/scene-jump/` 中的 `*start` 跳转逻辑，绝不盲点标题按钮。严禁将直跳修改打入正式 `patch/` 构建产物。

## 维护者验证（仅限 Paper Cup 仓库开发）

```bash
npm run adapter:hash -- nscripter-dat
npm run adapter:test -- nscripter-dat
```
