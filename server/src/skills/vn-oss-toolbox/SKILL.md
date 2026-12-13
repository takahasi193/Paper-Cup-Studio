---
name: vn-oss-toolbox
description: Paper Cup 内化开源解包与脚本编解码工具箱操作手册：在从零手写自定义二进制解包器前，优先通过 `vn_oss_tool` 与 `vn_unpack` 使用 GARbro CLI（脚本优先解包）、VNTextPatch（双向 JSON extractlocal/insertlocal）、FreeMote PsbDecompile、unrpyc 及安全的外部目录导入。
metadata:
  version: "1"
---

# 视觉小说开源解包与脚本工具箱手册

当视觉小说采用商业/打包容器或编译型二进制脚本时，在从零编写自定义二进制解包器之前，先配合 `vn_oss_tool` 与 `vn_unpack` 使用本技能。

## 1. 决策矩阵（Stage 1 -> Stage 2 -> 语料提取 / 适配器）

1. **先盘点再动手**：先运行 `vn_oss_tool(action="list")`（以及 `vn_detect`），检查容器引擎、已匹配的仓库/全局 v2 适配器（如 `artemis-pfs`）、主 `.exe`、Stage 2 载荷计数、候选封包大小与分类，以及已安装/已绑定的开源工具（`garbro-cli`、`freemote-psb`、`vntextpatch`、`unrpyc`、`rvpacker-txt-rs`、`alice-tools`、`sc3tools`）。
   - 若 `vn_detect` 已报告存在经验证的仓库/全局 v2 `GameAdapter`（例如对应 Artemis `.pfs` + `.ast` 的 `artemis-pfs`），**必须先用 `read` 读取其 `SKILL.md`**，再直接走 `vn_adapter_verify` -> 冒烟 -> `vn_adapter_run(action="extract")` -> `vn_adapter_run(action="build_patch")`，不要通过 GARbro 解包数 GB 的整包。
   - 若缺少所需工具，先检查 `installWarning` / `customBoundDir`：编解码/解包工具通过 `vn_oss_tool(action="install", tool=...)` 安装（`garbro-mod`、`vntextpatch`、`freemote`、`unrpyc`、`rvpacker-txt-rs`）；精选逆向/引擎工具通过 `tool_cache(action="install", toolId=...)` 安装（`alice-tools`、`sc3tools`、`assetripper`、`il2cppdumper`、`rpatool`、`chinesize`、`dir-a-revn`、`galgame-reverse`、`mingw-x86`/`mingw-x64`；注意参数名为 `toolId`）；若上游发布包为 `setup.exe` 安装程序（被 422 拦截），引导用户在“设置”中绑定本地便携版目录。对于 Unity `UnityFS` AssetBundle / `resources.assets`，先通过 `tool_cache(action="probe")` 检查可选 `unitypy`（`pip install UnityPy`），再通过 `vn_run_script(runtime="python", ...)` 直接调用 `UnityPy` 检查/读写 `TextAsset` 与字体资产（严禁访问宿主源码路径）。
   - 若用户已在外部提前解包出脚本（例如使用 KrkrExtract / AssetRipper），调用 `vn_oss_tool(action="import_dir", sourceDir=...)` 将其安全暂存到 `.papercup/tmp/unpacked/imported/`。
2. **Stage 1 — 容器解包**：
   - **标准 RPA / XP3 / NSA / PE+ZIP / RGSS（`.rgssad` / `.rgss2a` / `.rgss3a`）**：使用 `vn_unpack`（默认 `provider="auto"`）。注意：RPG Maker XP/VX/VX Ace 运行时打包的 `.rgss*a` 优先级高于散落 `Data/` 文件，因此补丁交付必须重打包 `.rgss*a`（由 `vn_writeback` 内置完成；旧版 `vn_repack` 仅在 `PAPERCUP_LEGACY_TOOLS=1` 下启用）。
   - **商业容器（CatSystem2 `.int`、Artemis `.pfs`、Siglus `.pck`、BGI `.arc`、Majiro `.arc`、YU-RIS `.ypf`、QLIE `.pack` 等）**：调用 `vn_oss_tool(action="unpack", tool="garbro-cli", archives=[...])`（或 `vn_unpack(provider="garbro")`）。
3. **Stage 2 — 二次脚本解码**：
   - **PSB / `.scn` / `.mdf`**：`vn_oss_tool(action="decode", tool="freemote-psb")` -> 输出至 `.papercup/tmp/unpacked/psb_json/`。
   - **二进制脚本（`.cst`、`.asb`、`.ast`、`.mjo`、`.ybn`、`.ws2`、`.ss`）**：`vn_oss_tool(action="decode", tool="vntextpatch")` -> 输出至 `.papercup/tmp/unpacked/vntextpatch_json/`。
   - **RPG Maker XP/VX/VX Ace Ruby Marshal（`.rxdata`、`.rvdata`、`.rvdata2`）**：`vn_oss_tool(action="decode", tool="rvpacker-txt-rs")` -> 输出至 `.papercup/tmp/unpacked/rvpacker_txt/`（默认跳过 `Scripts.*`；仅在需要时传 `includeScripts=true`）。写回使用 `vn_oss_tool(action="insert", tool="rvpacker-txt-rs", sourceDir=..., jsonDir=..., outDir=".papercup/tmp/rvpacker_rebuilt")`，严格限定在 `.papercup/tmp/` 内。
   - **Ren'Py `.rpyc`**：`vn_oss_tool(action="decode", tool="unrpyc")` -> 在 `.papercup/tmp/unpacked/` 内原地反编译为 `.rpy`。
4. **Stage 3 — 语料入库 vs `schema: 2` `GameAdapter`**：
   - **`vn_classify` 直接入库**：`vn_classify`（通过结构化抽取器）可直接将 `vntextpatch_json/`、`psb_json/`、`rvpacker_txt/`、Artemis `.ast`、`.ks`、`.rpy` 和 `.txt` 摄取到 `.papercup/data/build/{scenario,ui}.jsonl`。
   - **可交付 `GameAdapter`（`schema: 2`）**：当写回需要自定义二进制修补、VNTextPatch `insertlocal` 或 Dir-A 散文件/增量覆盖/Hook 交付时，在 `.papercup/adapters/<name>/` 编写 `schema: 2` 适配器，封装已验证的开源解码/插回流程（先调用 `vn_adapter_run(action="schema")` 核对契约）。

## 2. GARbro 脚本优先纪律

- **先看体积与分类**：`vn_oss_tool(action="list")` 会按 `script_priority` -> `general` -> `media` 对候选封包排序。
- **优先锁定脚本包**：显式传入 `archives: [...]`（如 `["scene.int", "script.pfs"]`），几秒内即可抽出脚本，避免浪费时间解包数 GB 的 `voice` / `bgm` / `cg` / `movie` 媒体包。
- **避免盲目解包媒体**：保持 `includeMedia` 未设置（`false`），除非脚本/UI 资产确实藏在媒体命名封包内，或全部封包均为媒体命名。
- **遇加密/自定义密钥立即转向**：如果 `garbro-cli` 报密钥错误/未知加密错误，或产出空文件/损坏数据，**切勿盲目重试**——立即切换至 `vn-reverse-engineering`（`vn_re_trace` / `vn_re_inspect`）排查自定义密钥或 Dir-A 散文件/VFS Hook。

## 3. VNTextPatch 双向操作手册（`extractlocal` + `insertlocal`）

- **支持扩展名**：`.cst`（CatSystem2）、`.asb` / `.ast`（Artemis）、`.mjo`（Majiro）、`.ybn`（YU-RIS）、`.ws2`（AdvHD）、`.ss`（Siglus），以及 VNTextPatch 支持的 `.txt`/`.scn`/`.dat` 变体。
- **双向适配器工作流**：
  1. `decode`（`extractlocal`）：`vn_oss_tool(action="decode", tool="vntextpatch")` 将脚本抽取为 `.papercup/tmp/unpacked/vntextpatch_json/`。
  2. `insert`（`insertlocal`）：`vn_oss_tool(action="insert", tool="vntextpatch", sourceDir=..., jsonDir=..., outDir=".papercup/tmp/vntextpatch_rebuilt/...")` 根据更新后的 JSON 将修改后的二进制脚本重建到 `.papercup/tmp/vntextpatch_rebuilt/`（严格隔离在 `.papercup/tmp/` 下）。
  3. 在 `schema: 2` `GameAdapter` 中，`extract` 产出规范化语料行；`build_patch` 将译文写入 VNTextPatch JSON 副本，调用 `VNTextPatch.exe insertlocal` 输出到临时目录，再生成 `patch/files/...` + `patch_manifest.json`（以及引擎所需的任何 Dir-A 散文件/增量包封装或 Shift-JIS/GBK 代理配置）。
- **强制批译前置门禁**：
  - 在调用 `vn_request_character_confirmation` 或启动全量 `vn_translate_batches` **之前**，**务必**先让适配器通过 **Oracle 1（`vn_adapter_verify`）** 和 **双轨中文探针冒烟**（`boot` + 带 `sceneJumpOverlay` 的 `direct_scene`；多模态模型走 `vn_smoke_live`，纯文本模型走 `vn_smoke_test`，探针句须包含纯简体独有字 `这/为/们/说/么/个`）。
  - 核实消费端加载方式（散文件是否直接覆盖封包，还是需要增量覆盖包/Hook）及字体/编码兼容性（Unicode vs Shift-JIS 三路决策树）。

## 4. FreeMote 与 `unrpyc` 注意事项

- **FreeMote（`freemote-psb`）**：针对 `.scn` / `.psb` / `.mdf`（或具 `PSB\0` / `mdf\0` 魔数的 `.bin`/`.dat`），向 `.papercup/tmp/unpacked/psb_json/` 输出 `.json` + `.resx.json`（单次运行有数量上限；`vn_classify` 会自动忽略 `*.resx.json`）。设计 `build_patch` 前，先核实引擎是读取原始 `.scn` 还是接受散落 `.psb` 覆盖。
- **`unrpyc`**：依赖宿主机 Python 3（可用 `tool_cache(action="probe")` 检查 `python`）。在 `.papercup/tmp/unpacked/` 下将 `.rpyc` 反编译为 `.rpy`，供 `vn_classify` 拆分 `say` 与 `ui`。Ren'Py 汉化补丁应在 `patch/` 中输出标准 `game/tl/<lang>/*.rpy` 或经验证的脚本替换文件——绝不原地覆盖原始 `.rpa`/`.rpyc`。

## 5. 硬安全规则

- **严禁**修改、覆盖或删除游戏目录中的原始封包、`.exe`、`.dll` 或原始脚本；中间重建产物严格写入 `.papercup/tmp/`，最终补丁输出至 `patch/`。
- **严禁**运行 `setup.exe` / 安装程序二进制；仅使用 `~/.papercup/tools/` 或用户手动绑定的本地工具目录中的受验便携可执行文件。
- **严禁**启动 GUI 窗口（`garbro-gui` 已被排除在 Agent 工具外——请使用 `garbro-cli` 或引导用户通过“设置”手动解包/绑定）。
