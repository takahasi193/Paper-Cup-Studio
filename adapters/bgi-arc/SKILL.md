---
name: bgi-arc
description: BGI / Ethornell（PackFile v1 与 BURIKO ARC20 v2 + BurikoCompiledScriptVer1.00 字节码）流式提取器与 Dir-A 尾部追加散文件覆盖补丁构建器。
---

# BGI / Ethornell（`bgi-arc`）v2 GameAdapter

## 支持格式

- **封包**：
  - `PackFile    `（BGI v1 `.arc`，16 字节头 + 32 字节条目）。
  - `BURIKO ARC20`（BGI v2 `.arc`，16 字节头 + 128 字节条目）。
  - 游戏根目录下的散落脚本文件可直接覆盖封包内条目。
- **脚本**：
  - `BurikoCompiledScriptVer1.00\0` 编译型字节码脚本（`code_start = 0x1C + u32_le(0x1C)`），提取 `0x00000140`（`TEXT_FCN`）对白与去重说话人名以及 `0x00000141–0x00000143` 选项，同时跳过 `0x0000007F` 调试文件名与资源标识符。
  - *（注：若作品对脚本外层施加了 `DSC FORMAT 1.00` 压缩或 `BSE` 加密头，须先剥离外层再做脚本解析。）*

## 提取与补丁策略

1. **流式提取（`extract.py`）**：
   - 仅读取 `.arc` 索引并按需检查脚本头——绝不解包数 GB 的语音/CG `.arc` 封包。
   - 严格遵守 `PAPERCUP_EXTRACT_MODE=source`（仅用 CP932）与 `verify_readback` 区分。
2. **Dir-A 无损尾部追加与散文件覆盖（`build_patch.py`）**：
   - 将重新编码且以 `\0` 结尾的新字符串追加到每个修改脚本二进制尾部，并仅修补 `0x00000003`（`PUSH_STRING`）后的 4 字节 `uint32 LE` 相对偏移——零跳转目标破坏风险。
   - 利用 BGI 原生“散文件优先于 `.arc`”的加载机制，输出 KB 级散文件覆盖产物（封包内脚本 `action: "add"`，原散文件脚本 `"replace"`）。
3. **编码与字体指南**：
   - **路径 A（默认）**：将译文编码为 GBK（`cp936`）并声明 Win32 Proxy Hook 元数据（`codepage=936, charset=134`），由 Paper Cup `RuntimeAssembler` 自动打包对应架构的 Proxy DLL + `papercup_patch.ini`。
   - **路径 B（零 DLL / 硬编码 SJIS 范围检查）**：当 `vn_patch_font(remapMode="sjis_fullwidth_slots")` 暂存 `char_remap.json` 后，`build_patch.py` 自动经 `PAPERCUP_CHAR_REMAP_PATH` 编码，保持纯 CP932 字节壳。
4. **直达正片冒烟跳转模式（`.papercup/tmp/scene-jump/`）**：
   - 通过 `arc_codec.py` 从 `.arc` 索引检查 `BGI.gdb` / 启动脚本名（切勿整包解包 `.arc`）。
   - 仅在 `.papercup/tmp/scene-jump/` 下暂存最小散文件启动/入口覆盖，并启动 `vn_smoke_live(action="start", smokeMode="direct_scene", preTranslateProbe=true, sceneJumpOverlay=".papercup/tmp/scene-jump")`（严禁把直跳文件打入正式 `patch/`）。

## 验证

```bash
npm run adapter:hash -- bgi-arc
npm run adapter:test -- bgi-arc
```
