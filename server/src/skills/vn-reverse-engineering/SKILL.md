---
name: vn-reverse-engineering
description: Paper Cup v2 视觉小说逆向工程与 GameAdapter 编写方法论：涵盖 Stage 0 知识优先调研（vn_oss_tool、web_search、vn_re_lookup、web_fetch、tool_cache）、可选内置参考加速器（vn_detect、vn_unpack、vn_classify、vn_re_inspect、vn_re_trace）、Dir-A 最小侵入补丁策略（免封包散文件覆盖、VFS Hook、字节码尾部追加、半动态 Buffer 替换）、双动词 GameAdapter 契约（extract + build_patch）、快速四阶段二进制漏斗，以及按数据层失效的认知纪律。
metadata:
  version: "4"
---

# 视觉小说逆向工程与适配器编写方法论（v2）

本技能直接挂载于**主 Agent**（具备完整通用编码与逆向工具：`read`、`write`、`edit`、`ls`、`find`、`bash`、`vn_run_script`、`vn_oss_tool`、`web_search`、`web_fetch`、`tool_cache`、`vn_re_lookup`、`vn_re_inspect`、`vn_re_trace`、`vn_patch_font`、`vn_adapter_verify`、`vn_adapter_run`、`vn_adapter_promote`），也可在通过 `create_subagent` 创建动态逆向子 Agent 隔离高噪声二进制探索时挂载使用。

## 0. Stage 0 知识优先、可选内置加速器与双动词 `GameAdapter`

> **内置工具仅为可选参考加速器（并非唯一真相）**：
> `vn_detect`、`vn_unpack`、`vn_classify`、`vn_re_inspect` 和 `vn_re_trace` 仅覆盖少量标准布局与启发式规则。当它们干净命中时可当作快捷入口，但**绝不可**视为权威真相。只要任一内置工具失败、返回 0 行、分类有误或与厂商魔改变体不匹配，**立即绕过内置工具**，自由改用内化开源工具（`vn_oss_tool` / `tool_cache`）或自写 Python/C 脚本 + `schema: 2` `GameAdapter`。

1. **强制 Stage 0 知识优先思维（先调研，再写逆向脚本）**：
   - **表层盘点与开源工具箱优先**：先检查目录结构、`.exe`/`.dll`/插件名、扩展名与文件头魔数。先调用 `vn_oss_tool(action="list")`（并按需查阅 `vn-oss-toolbox` 的 `SKILL.md`）优先复用内化开源工具（`garbro-cli`、`vntextpatch`、`freemote-psb`、`unrpyc`、`import_dir`），避免重复造轮子；即便基于开源工具封装 `schema: 2` `GameAdapter`，在进入角色确认和全量批译**之前**，仍必须通过 Oracle 1 + 双轨真机冒烟（`vn_smoke_live` / `vn_smoke_test`）门禁。
   - **先搜知识再写脚本**：先调用 `web_search`、`vn_re_lookup`、`web_fetch` 和 `tool_cache`（支持 `catalog`/`probe`/`list`/`locate`/`install`：如 `garbro-mod` 便携版——注意上游 `garbro-cli` 的 `setup.exe` 安装包会被 422 拦截——以及 `vntextpatch`、`freemote`、`unrpyc`、`dir-a-revn`、`galgame-reverse`、`rpatool`、`python`、`fonttools`、`mingw-x86`/`x64`），充分调研格式规范、挂载顺序与字体/编码特性。
   - **本地字节验证**：在编写完整 `GameAdapter` 前，先用 `vn_run_script(runtime="python"|"node", script=...)`（一步式受守卫执行，`shell: false`、原生 Unicode `cwd`、零 heredoc/引号转义摩擦）在本地真实文件字节上验证调研到的规范或开源工具。
2. **双动词 `GameAdapter` 生命周期（`.papercup/adapters/<name>/`）**：
   - **先查 Schema 契约**：先调用 `vn_adapter_run(action="schema")` 或阅读 `references/adapter-contract.md`（必须使用 `"schema": 2` 与 `extract` + `build_patch`；严禁在游戏根目录创建 `adapters/`，严禁在 `papercup.toml` 中杜撰 `[vn.adapter]` 配置节）。开发期间，工作区适配器可自由编辑修改。
   - **统一验证契约（Oracle 1 + 双轨 Oracle 2 冒烟）**：
     - **Oracle 1**：`vn_adapter_verify(adapterName=...)` 验证全量语料提取、变长中文探针写回/回读闭环以及字体字形覆盖率。
     - **Oracle 2 轨 1（`boot`）**：验证干净启动与标题画面（仅当启用 `ui_localize` 时一并核验 Config 设置页）——严禁从 Title 画面点击“开始游戏 / New Game”。多模态模型使用 `vn_smoke_live(action="start", smokeMode="boot", preTranslateProbe=true)` -> `commit_report(..., autoStop=true)`；纯文本模型使用 `vn_adapter_verify(..., runSmoke=true)`。
     - **Oracle 2 轨 2（`direct_scene`）**：选取一个立即可见背景 + 带说话人名的中段剧情脚本，探针文本须包含纯简体独有字（`这/为/们/说/么/个`），仅将最小**开机直跳正片**触发文件放入 `.papercup/tmp/scene-jump/`（**严禁**打入 `build_patch` 正式补丁；必须实现**零点击**绕过 Logo/警告声明/标题画面——严禁仅 Hook“开始游戏”再手动点击标题按钮；若首帧仍落在标题/声明页，立即 `stop` 并修正开机直跳入口）。运行 `vn_smoke_live(action="start", smokeMode="direct_scene", preTranslateProbe=true, sceneJumpOverlay=".papercup/tmp/scene-jump", probeFile=...)` -> `advance(steps=4)` -> `commit_report(..., autoStop=true)`（纯文本模型走 `vn_smoke_test`）。双轨均通过后，立即执行 `extract` -> `vn_extract_roster` -> `vn_request_character_confirmation`，严禁擅自编写未被要求的 UI 扩展适配器。
   - **交付闭环**：`vn_plan` -> `vn_translate_batches` -> `vn_post_qa_parallel` -> `vn_adapter_run(action="build_patch")` -> 终验冒烟 -> `vn_accept` -> `vn_release` -> 按需 `vn_adapter_promote`。

## 1. 快速四阶段漏斗（先定性路由，再深挖细节）

> **编写自定义二进制解包/回包序列化器之前的强制前置检查**：
> - **交付链快速核验**：在投入精力编写完整封包回包器或消耗多次完整 `vn_smoke_test(overlayPath=...)` 之前，先用 `vn_re_trace(mode="io_trace", overlayPath=...)` 或启动/存储配置脚本核实引擎运行时的真实挂载与加载顺序（例如：是否支持散文件覆盖、`patch.xp3` 需要扁平根目录还是子目录、编号增量包如何挂载）。`vn_re_trace` 会在隔离沙箱中投放 overlay 并精确报告 `overlay_access`（`opened` / `read_bytes` / `dll_loaded`）。切勿将未传 `overlayPath` 时的基线 `loose_file_probes(0)` 当作不支持散文件覆盖的证据——务必先通过 `overlayPath`/`overlayTarget` 投放 1 个无害的已提取文件核实 `overlay_access`，再决定是否必须整包回包。
> - **先查运行时代码再做语义判断**：修改或设计剧本提取器（如说话人键 vs 显示名、标签过滤、字体/路由加载）前，先用 `vn_run_script(runtime="python")` 读取游戏封包内的真实运行时脚本/配置（如 `system/*.lua`、`kag.tag_ext.js`、`Config.tjs`、`startup.xml`）和原始剧本样本，核实消费端到底把字段当作显示文字、内部查找键还是图片文件名，绝不凭记忆猜测。
> - **全量字体与预渲染位图/图集审计**：构建补丁前，先查看 `vn_adapter_verify` / `vn_adapter_run(action="extract")` 返回的 `extractMeta`（`archive_fonts`、`archive_bitmap_fonts`、`script_dialect`），并枚举游戏捆绑的**全部** `.ttf`/`.otf`/`.ttc` 字重与变体，以及任何预渲染位图/图集资产（`.rft`、`.tft`、`_font_cache`、`*font_atlas*`、`*bitmap_font*`、`*glyph_atlas*`、`.fnt` 或字体列表/映射配置），防止松散 TTF 补丁被预渲染字形缓存或未修补字重静默绕过。

1. **Stage 0 — 表层分诊 + 知识检索 + 聚合字节 Oracle**：
   - 先盘点目录结构、`.exe`/`.dll` 名称、扩展名与文件头魔数；优先调用 `vn_oss_tool`、`web_search`、`vn_re_lookup`、`web_fetch` 与 `tool_cache`。
   - 可选使用 `vn_re_inspect(action="archive")` 作为加速器，快速查看首尾 64 B 十六进制、4 KB 分块熵值、周期滞后自相关及常见资源签名（`PNG`、`BMP`、`JPG`、`OGG`、`WAV`、`ZLIB`、`ZIP`、`ZSTD`、`LZMA`）。
   - 通过 `vn_run_script(runtime="python"|"node", script=...)` 运行**一份整合脚本**和**一个决定性字节 Oracle**，在本地真实字节上验证调研到的规范（偏移/长度闭合严密；`len(decompressed) == declared_usize`；解码字符串能稳定产出通顺对话/人名）。在字节 Oracle 通过前，绝不把记忆或搜索到的规范标为“已确认”。
2. **Stage 1 — 动态 + 静态消费端锚定**：
   - 按需使用完整 `<location>` 相对路径阅读 [PE 布局与反汇编指南](references/pe-and-disassembly.md) 与 [封包结构与分层编解码分诊](references/archive-and-codec-triage.md)。
   - 面对 Windows PE 目标时，**优先调用 `vn_re_trace`，不要一上来盲扫汇编**：
     - `vn_re_trace(mode="io_trace")`：捕获 `CreateFile`（含 `opened=true/false`）/ `GetFileAttributes` / `FindFirstFile` 散文件探测行为以及 `ReadFile` 偏移与主 `.exe` 调用方 VA；可传 `overlayPath`/`overlayTarget` 将覆盖文件投入追踪沙箱，直接观测 `overlay_access`（`probed` / `create` / `opened` / `read_bytes` / `dll_loaded`），再决定是否跑完整 `vn_smoke_test(overlayPath=...)`。
     - `vn_re_trace(mode="read_watch")`：在 `ReadFile` 目标缓冲区上设置 `DR0` 硬件读写观察点，直接捕获解密/解压指令的精确 VA 与调用栈。
     - `vn_re_trace(mode="va_snapshot", vas=[...], memExprs=[...], dumpBytes=64)`：在任意静态 VA/RVA（如解密循环出口或脚本解析器入口）采集类 x64dbg 同步快照（全量寄存器、栈顶与调用链、解引用内存 hex 及 UTF-8/CP932/UTF-16LE 预览）。
   - 配合 `vn_re_inspect(action="pe_overview")` + `vn_re_inspect(action="xrefs")` 解析 Win32 文件/文本 API 的 IAT 槽位、`.rdata` 报错/封包名字符串交叉引用，以及 C++ RTTI `.?AV...@@` 类继承体系。
3. **Stage 2 — 算法提取与邻近函数发现**：
   - 对已锚定 VA 调用 `vn_re_inspect(action="disasm", va=..., neighbors=true)`，查看带自动注释的反汇编指令及 `+/-0x600` 范围内的兄弟函数。聚焦函数输入/输出，避免陷入无关的 C++ 模板胶水代码。
   - **两步式算法转写**：从反汇编移植自定义解密/解压循环时，先将汇编指令 **1:1 按寄存器/字节字面转写为 Python**，通过字节 Oracle 验证后，再做简化与重构。
4. **Stage 3 — 四级务实回包阶梯（Dir-A 最小侵入方法论）**：
   Dir-A 最小侵入策略是**一等公民级 `build_patch` 实现**——始终优先选择最简单且安全的闭环，而非暴力整包重压：
   1) **免封包 / 原生散文件覆盖或 VFS Hook**：经 `vn_re_trace(io_trace)` 实证有效（或采用 `patch.xp3` 等增量覆盖包）；
   2) **字节码尾部追加写回 / 无压缩或纯字面量伪压缩封装**：例如将变长后的译文追加到脚本/字节码缓冲区尾部并仅修补偏移，或采用精确解压器接受的 LZSS `0xFF` 纯字面量标志帧；
   3) **完整重压缩与重混淆**：对未修改的非脚本媒体/美术资产必须逐字节原样保留；
   4) **半动态 Buffer 替换（文件级半动态缓冲区替换 Hook）**：优先于文本显示级 Hook（避免回看记录 Backlog 失步与存档状态损坏；仅作最后手段，绝不修改磁盘上的原始游戏 `.exe`，仅向 `patch/` 输出 Hook DLL 与 `papercup_patch.ini`）。
   - **非原生打包型 VN 运行时专项路由**：
     - **Electron / ASAR / JS**：直接检查 ASAR 头/索引与 `package.json`/渲染层 JS。`build_patch` **严禁**把数 GB 的完整 `resources/app.asar` 复制/重打进 `patch/files/`，也**严禁**生成整包 `app.asar.bak` 备份脚本——仅在 `patch/files/` 输出 KB 级变更脚本载荷，并在 `patch_manifest.json` 中声明 `container_patches[]`（`format: "asar"`、`target_rel: "resources/app.asar"`、`entries[]`；Paper Cup 会自动生成零依赖 `patch_containers.ps1` 及仅备份变更条目的安全备份/还原机制；对于 ASAR 头中标记为 `"unpacked": true` 的条目，将其对应的 `<target>.unpacked/<entry>` 按普通 `artifacts[]` `replace_file` 修补）。对于不支持原生增量覆盖的其他非 ASAR 巨型单体封包，使用 `container_patches[]` 的 `format: "custom"` 搭配遵循“仅备份变更条目”契约的自包含 `.ps1` 处理脚本。
     - **Unity VN（Mono / IL2CPP / Utage / Naninovel / Fungus / Ink）**：遵循 `vn_detect` 给出的 Unity 分诊阶梯（`unity_meta` / `unity_framework` / `unity_font_triage` / `unity_tier`）——**严禁盲目反汇编 `GameAssembly.dll`**：
       1. `direct_loose`：`StreamingAssets/` 内含明文 `.nani`、Utage CSV/TSV 或 `.ink.json` -> 直接提取并增量修补，无需触碰 AssetBundle 或原生二进制。
       2. `assetbundle_unitypy`：未加密的 `UnityFS` AssetBundle / `resources.assets` -> 先通过 `tool_cache(action="probe")` 确认宿主 `unitypy`，再用 `vn_run_script(runtime="python", ...)` 直接调用 `UnityPy` 定位并读写 `TextAsset` / `MonoBehaviour` / `Font` / `TMP_FontAsset`（严禁访问 Paper Cup 宿主源码路径）；`AssetRipper`（`tool_cache(action="install", toolId="assetripper")`）仅作为只读结构参考。
       3. `il2cpp_needs_triage`：先校验 `global-metadata.dat` 魔数 `0xFAB11BAF`（小端 `AF 1B B1 FA`）；若为明文，运行 `Il2CppDumper`（`tool_cache(action="install", toolId="il2cppdumper")`）恢复 `MonoBehaviour` 类布局，不要直接硬看汇编。
       4. `encrypted_manual_triage`：非 `0xFAB11BAF` 的 `global-metadata.dat` 或非 `UnityFS` 加密包 -> 停止裸反汇编，改用 `vn_re_trace(io_trace)` 定位加载器边界，或向用户明确汇报加密阻碍。
       5. **字体分诊（TMP SDF vs 传统 Font）**：传统 `Font`（`.ttf`/`.otf`）可通过 `vn_patch_font` 补字或经 `UnityPy` 替换；静态 `TMP_FontAsset`（TextMeshPro SDF 图集）**无法**仅靠修补普通 `.ttf` 解决——须准确报告 Unity 主版本号（`2018`/`2019`/`2022`/`6000`），并推荐同版本的 Dynamic Fallback 或 BepInEx TMP Fallback 资源包。
     - **Godot PCK**：检查独立 `.pck` 或嵌入式 EOF 尾部结构。
     - **SQLite / 结构化配置库**：先对静态副本（若存在 `-wal` 一并复制）读取表结构（schema）。

## 2. 按数据层隔离的认知纪律（Observation vs Inference vs Unknown）

写入 `.papercup/research/<engine>/` 的每一条论断都必须标明其**数据层**（`[layer: raw]`、`[layer: post-xor]`、`[layer: post-decompress]`、`[layer: inner-script]`），并严格区分三类信息：

- **Observation（观测事实）**：精确字节出处——`file offset`、`RVA`/`VA`、`hex` 字节、`size` 或 `SHA-256`，以及工具原始字面输出。
- **Inference（推断假设）**：基于动静态检查推测出的字段语义或候选变换算法。
- **Unknown（未知盲区）**：尚未解析的尾部数据、未命中的间接调用、未初始化的 `.bss`/`.data` 槽位，或未实测的编解码器。

关键认知铁律：

- **按数据层失效（Layer-Scoped Invalidation）**：一旦验证并剥离了新的外层变换（如 XOR 解密或外层容器解包），**此前在旧外层上测得的所有头部大小猜测、熵值结论与压缩算法否决自动全部失效**。严禁把旧层的否决结论带入新层当作 `DO NOT RETRY`；必须立即紧接已验证的固定头字段重新测试解压，并以精确的 `len(out) == declared_usize` 判准（绝不减去猜测的头部字节数）。
- **有界阴性搜索保持有界**：`find() == -1`、`[]` 或低 `0x30`/假名出现频率，仅在**该次探针所假设的编码/偏移/数据层**下证明“未命中”。
- **禁止仅凭文件名定性**：任何格式布局结论都必须由格式感知解析或消费端代码实证支撑。

## 3. 摘要优先与防空转执行纪律

- **先做小切片分诊**：使用 `vn_re_inspect` 并将精炼摘要（`<= ~100` 行）直接输出到 `stdout`，不要把临时转储写入 `.txt`/`.log` 再反手 `read` 回来。
- **单脚本聚合分析**：优先使用 `vn_run_script(runtime="python"|"node", script=..., saveAs="<probe>")`（或在 `.papercup/tmp/<engine>/` 中持续编辑并复跑**同一份**聚合分析脚本），避免跨轮次不断新建 `probe1.py`、`probe2.py`……
- **假设止损**：绝不原样重复已经失败的探针。同一数据层连续 2–3 次探针失败后，将带数据层标签的失败记录写入 `02-hypotheses.md`，并立即切换至 `vn_re_trace` 或 `vn_re_inspect`。

## 4. 阶段收口核对清单（调用 `vn_adapter_verify` 之前）

1. **容器与 TOC 目录表**：明确头部字段、条目偏移/大小表，以及任何尾部字节的真实角色（`unresolved TOC` 还是 `verified non-runtime trailing payload`）。
2. **外层编解码 Oracle**：解密与解压在全部条目上通过 `N/N` 验证（精确满足 `len(out) == declared_usize`），或已通过经实证的 Dir-A VFS/散文件/Buffer Hook 干净绕过。
3. **内层文本与双轨分类**：抽出的样本包含真实面向玩家的 `kind="say"` 对白/旁白以及 `system`/`ui` 行；内部键名、断言日志及匹配 TOC 的跳转目标（即使包含日文）均已过滤。当引擎将说话人名存在多槽位结构中（例如内部语音/索引键槽位 + 显示名槽位）时，必须保持内部索引键原样不动，仅翻译显示槽位。当富文本/AST 脚本因注音（ruby/furigana）或内联样式/控制标签（如带属性标签表 `{"ruby", text=...}`、`{"font", ...}`）把同一句发言拆成多个数组/标签片段时，必须将同一句的碎片合并为一条完整句子翻译单元（干净剥离不可译样式/注音标签，或保留在 `control_pattern` 中声明的可逆内联标记），绝不泄漏标签名或吐出破碎半句。若存在**多语言平行轨**（分语种目录或多语言列），须记录所有发现的语言轨，并严格只提取用户确认的源语言轨，绝不混轨。
4. **字体加载与字符集约束审计**：枚举游戏引用的**全部**捆绑字体字重/变体（Regular/Medium/Bold 等），核查每个字体的 `cmap`、引擎字体配置指令以及 PE IAT（`AddFontResourceExW` / `AddFontMemResourceEx` / `CreateFontIndirectW` / `EnumFontFamiliesExW`）是否存在 `SHIFTJIS_CHARSET`（`0x80`）或等宽过滤（`FIXED_PITCH` / `xAvgCharWidth`）。将发现记入 `01-layout.md` 与适配器说明（若 Unicode 脚本在运行时触发 CP932/0x80 校验，声明 `runtime_charset = "shift_jis"`），并对每一个被引用的字重/变体调用 `vn_patch_font` 原地补全目标汉字（同时保留基础度量与日文字符集）。
5. **消费端变长安全性与全包完整性**：实证脚本/VM 是按**记录索引（record index）**还是按**字节/码元偏移（byte/unit offset）**引用字符串，并确认 `build_patch`（或开启 `PAPERCUP_LEGACY_TOOLS=1` 时的旧版 `repack.py`/`apply.py`）在每种抽样脚本扩展名上都能正确重算全部关联大小、偏移、头/TOC 条目及校验和（或安全采用尾部追加/Hook）。严禁在替换大型封包时丢弃媒体/美术资产导致封包缩水——除非使用增量覆盖包（`action="add"` / VFS），否则必须逐字节保留全部未改条目。
6. **干净写回与 Oracle 验证**：`extract` 输出严格 JSONL（`id`、`file`、`line >= 1`、`kind`、非空单行 `source`，可选 `speaker`/`track`）；`build_patch` 读取 `row["target"]`（遵守 `PAPERCUP_TARGET_ENCODING` 及通过 `PAPERCUP_CHAR_REMAP_PATH` 读取的 `data["char_map"]`），原子化写出 `patch_manifest.json` + `files/`，绝不篡改原始游戏文件或 `.papercup/data/results/`，并通过 `vn_adapter_verify`（基于 `.papercup_backup/` 原始视图执行 Oracle 1 变长回环验证 + 可选 Oracle 2 `runSmoke`）。
7. **工作区适配器 vs 旧版技能保护边界**：`.papercup/adapters/<name>/*` 在开发期间可自由编辑；旧版已采纳的 `.papercup/skills/engine-<name>/*` 文件（仅在旧版技能工作区或 `PAPERCUP_LEGACY_TOOLS=1` 时启用）受原地保护（须在 `.papercup/tmp/<engine>/` 编辑草稿后，经旧版 `vn_learn_skill(..., overwrite=true)` 发布）。

> **交付与字体预检提醒**：
> - `build_patch` 输出的 `patch_manifest.json` 必须包含 `"format": "papercup-delta-patch"`。
> - 完成中文汉化前，务必核查捆绑字体 `cmap` 的简体字覆盖情况，并检查游戏目录/封包内是否存在需要清理或重建的预渲染字体缓存（如 `_font_cache` 或位图字形缓存）。

## 5. 编码与字符集铁律（Shift-JIS -> GBK、Unicode -> Unicode 与三路决策树）

- **`PAPERCUP_EXTRACT_MODE=source` 铁律**：当 `PAPERCUP_EXTRACT_MODE` 为 `"source"`（或未设置）时，`extract` **必须**仅按游戏真实的原始编码解码（如 `cp932` / `utf-8`）。**严禁对日文原版尝试 `gbk` 双解码来猜编码**（这会把合法 Shift-JIS 强解成看似中文的假阳性乱码）。仅在 `verify_readback` 模式下，对 `PAPERCUP_VERIFY_PATCHED_FILES` 列出的已修补文件使用 `PAPERCUP_TARGET_ENCODING` 对称解码。
- **Shift-JIS 三路编码决策树（Shift-JIS -> GBK，Unicode -> Unicode）**：
  仅当引擎端到端支持中文宽字符时才直走 Unicode（并通过 `vn_patch_font` 原地补齐缺字）。一旦遇到 Shift-JIS / CP932（或虽为 UTF-16/UTF-8 脚本但运行时硬编码 `SHIFTJIS_CHARSET (0x80)` / CP932 步进），先用 `vn_re_inspect` 审计 PE，再选择对应路径（详见 `references/adapter-contract.md` 第 7 节）：
  - **路径 A — 纯 GBK（`CP936` / `GB2312_CHARSET = 0x86`）+ Win32 Proxy Hook（Win32 引擎首选）**：当引擎不会误解析 `0xA1–0xDF` 时，在 `papercup.toml [vn.patch]` 或适配器配置中声明 `runtime_charset = "shift_jis"`，由写回流程自动输出 `papercup_patch.ini`（`codepage=936`、`charset=134`）+ Win32 Proxy DLL（`version.dll` / `winmm.dll`）。
  - **路径 B — 纯 Shift-JIS 字节壳 + `vn_patch_font(remapMode="sjis_fullwidth_slots")`**：专用于**硬编码 `IsSJISLeadByte`（`0x81–0x9F` / `0xE0–0xFC`）**并将 `0xA1–0xDF` 当作单字节半角片假名（从而截断破坏 GBK）的老引擎，或明确需要零 DLL 交付的场景。通过 `PAPERCUP_CHAR_REMAP_PATH`（`data["char_map"]`）+ `.papercup/data/vn/fonts/char_remap.json` 保持脚本字节始终为合法 CP932；对于使用系统字体且内联 Shift-JIS 步进的引擎（如 `MS Gothic`），调用 `vn_patch_font(baseFont="system:msgothic.ttc", remapMode="sjis_fullwidth_slots")`（或 `system:auto`）生成私有字体 `papercup_font.ttf`（`PCupFont`，`requires_proxy_load: true`），Paper Cup 的构建后 `RuntimeAssembler` 会自动通过 Proxy DLL 调用 `AddFontResourceExW(..., FR_PRIVATE, ...)` 加载（`font_file`、`font_name=PCupFont`、`force_font_name=1`、`codepage=0`、`charset=128`、`enable_width_compat=0`）。严禁手工把系统字体复制到工作区根目录或游戏目录。
  - **路径 C — 结构化 JIS + GBK 混合**：保持外层脚本语法、操作码与控制标点为 CP932 字节，同时将对白/显示文本按路径 A（Proxy Hook）或路径 B（`sjis_fullwidth_slots`）编码。

## 参考手册

- [GameAdapter v2 契约与编码规范](references/adapter-contract.md)
- [PE 布局、静态内存、动态追踪与消费端反汇编](references/pe-and-disassembly.md)
- [封包结构、熵值、分层编解码与写回安全](references/archive-and-codec-triage.md)
