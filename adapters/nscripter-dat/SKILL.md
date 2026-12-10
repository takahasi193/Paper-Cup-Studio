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

1. **零媒体解包**：
   - 仅读取 `nscript.dat` 或散落 `*.txt` 脚本——绝不解包 `arc.nsa` / `arc*.nsa` 媒体封包。
2. **编码与字体指南（Dir-A `#3.1` Shift-JIS 范围校验说明）**：
   - 许多经典 `nscr.exe` 二进制硬编码了 Shift-JIS 首字节范围检查（`0x81–0x9F` / `0xE0–0xFC`），会导致 GBK 的 `0xA1–0xDF` 字节被错拆为半角片假名。
   - **路径 B（严格 `nscr.exe` 推荐）**：运行 `vn_patch_font(baseFont="system:msgothic.ttc", remapMode="sjis_fullwidth_slots")` 生成 `char_remap.json` + 私有 `PCupFont`；`build_patch.py` 自动经 `PAPERCUP_CHAR_REMAP_PATH` 编码，保持合法 CP932 字节壳，零修改 EXE 二进制。
   - **路径 A（ONScripter / 兼容 GBK 的版本）**：编码为 GBK（`cp936`），并输出 Win32 Proxy Hook 元数据（`codepage=936, charset=134`）。
3. **直达正片冒烟跳转模式（`.papercup/tmp/scene-jump/`）**：
   - 用 `nscr_codec.py` 检查 `nscript.dat` / `0.txt` 中的 `*start`，并暂存仅限冒烟的最小覆盖脚本，从 `*start` 直接跳转（`goto *<target_label>`）至立即可见背景 + 文本的对白场景（严禁将直跳修改打入正式 `patch/`）。

## 验证

```bash
npm run adapter:hash -- nscripter-dat
npm run adapter:test -- nscripter-dat
```
