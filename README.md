# Paper Cup Studio

<p align="center">
  <strong>简体中文</strong> · <a href="./README.en.md">English</a> · <a href="./README.ja.md">日本語</a>
</p>

**面向视觉小说（Visual Novel）本地化工程的多 Agent 协作工作台。**

<p align="center">
  <img src="./assets/paper-cup-showcase.gif" alt="Paper Cup Studio 全流程功能演示" width="100%" />
</p>
<p align="center">
  <sub>从多工作区解包、Oracle 1 静态验证、角色译名锁定、双模批译与剧情画像 QA 到实时游戏视口冒烟与「纸 / 夜」双主题切换 · <a href="./assets/paper-cup-showcase.mp4">下载 1080p 完整演示视频 (MP4)</a></sub>
</p>

Paper Cup Studio 采用 **Node.js / TypeScript Agent 核心服务端 (`server/`) + React 19 Studio Web 工作台 (`web/`) + 纯 TypeScript 确定性 VN 领域引擎 (`server/src/vn/`)** 的分层架构，将“确定性的工程计算与安全门禁”与“智能体的逆向推理、上下文翻译、UI 图片汉化和视觉审查”深度结合，一站式覆盖从**引擎识别、封包解包、逆向适配、角色锁定、云端/本地双模批译、剧情树人物画像 QA 增强、可选 UI 美术资源汉化、字库补字与字符集代理、内置实时游戏视口真机冒烟测试**到**增量汉化补丁与 ZIP 发布包生成**的完整本地化闭环。

---

## 为什么选择 Paper Cup Studio

| 能力维度 | 核心特性 |
| --- | --- |
| **多工作区并行工作** | 单窗口内随时切换多个游戏工作区且后台不中断运行；支持浏览器多标签页各自独立绑定工作区；模型与思考深度按工作区独立，API Key 与工具箱全局共享 |
| **确定性引擎 + 社区 v2 适配器** | 纯 Node 原生内置 **Ren'Py RPA**、**Kirikiri XP3**、**PE+ZIP**、**NScripter NSA**、**RPG Maker MV/MZ & XP/VX/VX Ace (RGSS1–3)** 及 **Unity（Naninovel / Utage / Ink）** 分诊与明文剧本往返；支持 SHA-256 + Python AST 审计的 `adapters/` 社区 `schema: 2` 适配器（内置 `artemis-pfs`） |
| **开源工具内化 + 逆向闭环** | 内化托管与本机安全绑定 **GARbro**、**FreeMote**、**VNTextPatch**、**unrpyc**、**rvpacker-txt-rs**、**AssetRipper**、**Il2CppDumper**、**alice-tools**、**sc3tools** 与隔离 **UnityPy** 桥接；未知加密引擎由 `reverser` 子代理静态/动态逆向并沉淀为可复用 `v2` 适配器与技能包 |
| **云端 / 本地双模 + 剧情画像 QA** | 支持 12+ 云端模型厂商与 Ollama / LM Studio / llama.cpp 本地翻译；支持“本地模型初翻 + 云端剧情树与人物画像增强 QA（`qa_enhance`）”低成本高一致组合；提供可选的 **UI 图片资源汉化（`vn-ui-localize`）** 闭环 |
| **零侵入原件保护 + 实时游戏视口冒烟** | 原始游戏目录全程只读保护与自动回滚；默认输出轻量增量补丁包（`<workspace>/patch/`）与一键装卸脚本；内置可折叠**实时冒烟游戏视口（Live Smoke Viewport）**与观察帧自动稳态协议，支持多模态 AI 看帧操作、防作弊验收落盘与视觉缺陷审查 |

---

## 端到端本地化工作流

```text
选择游戏目录（支持多工作区并行）
  ├─ 1. 引擎识别 & 解包解码 ──► 内置引擎 (RPA/XP3/NSA/RPG Maker/Unity) / 社区 v2 适配器 (adapters/) / 托管 OSS 工具 / reverser 逆向子代理
  ├─ 2. 语料提取 & Oracle 1  ──► Schema v2 适配器全量抽取 + 零乱码/变长探针/语料结构体检门禁
  ├─ 3. 角色译名锁定         ──► 对话内交互式角色确认表单（译名 / 别名 / 性别 / 术语表自动同步）
  ├─ 4. 双模高并发批译       ──► 云端并发子代理 或 本地 local_mt（自动保控制符 / TM 去重 / 失败自动升舱）
  ├─ 5. 剧情树人物画像 QA    ──► vn_build_persona 源码只读建树与画像 ──► 分支隔离增强审校 + 防退化自动修复 + 双语精修弹窗
  ├─ 6. 可选 UI 图片汉化     ──► vn-ui-localize（Set-of-Mark 红框编号 + 多模态规划 + 4× 超采样 CJK 重绘 + 并排视觉自检）
  ├─ 7. 字库 / 字符集适配    ──► 缺字审计 + fontTools 原位补字（含竖排 vmtx 校验）+ 零 CRT Win32 Proxy DLL (CP932 → GBK)
  └─ 8. 实时冒烟 & 一键发布  ──► 内置 Live Smoke 视口 / 隔离沙箱多帧推进 + 观察帧视觉验收 ──► 增量补丁包 + 装卸脚本 + 发布 ZIP
```

---

## 核心功能亮点

### 1. 多工作区并行会话与极简阅读流工作室 (`web/` + `server/src/agent/`)
- **后台并行与随时切换**：每个工作区拥有完全独立的会话上下文、执行锁、待投递队列、子代理与批译任务；在游戏 A 运行逆向或批译期间，可随时切至游戏 B 开启新任务，游戏 A 继续在后台无缝执行。
- **实时状态与完成提醒**：侧边栏与工作区弹窗实时显示 `后台 N` 运行计数、各工作区当前阶段脉冲徽标（`思考中` / `工具` / `子代理` / `批译中` / `压缩中`），后台任务完成或出错时自动标记未读并推送 Toast 提醒。
- **多标签页独立绑定与模型隔离**：通过 URL `?workspace=` 与标签页级会话状态实现浏览器多开互不顶掉；API Key、提供商与工具箱全局共享，**当前模型与思考深度按工作区各自独立**。
- **「纸 / 夜」双主题与无边框对话阅读流**：基于 React 19 + Vite + Tailwind CSS + GSAP，采用去卡片化无边框垂直阅读流与折叠态实时思考呼吸摘要；支持主会话与子代理多模态图片附件（粘贴/拖拽/Lightbox）、运行中实时插话（Steer）与排队（Follow-up）、子代理思维/工具实时观测、右侧「工程状态」面板（进度遥测、双语对照语料精修、冒烟截图画廊、一键打包 ZIP 与打开目录）以及右侧可折叠**实时冒烟游戏视口**。

### 2. 确定性视觉小说引擎、社区 v2 适配器与开源工具链内化 (`server/src/vn/` + `adapters/`)
- **内置零依赖引擎与封包支持**：
  - **经典 VN 容器**：原生支持 **Ren'Py RPA**（`2.0`/`3.0`/`3.2`）、**Kirikiri XP3**（含哑保护位容忍与诱饵条目过滤）、**PE+ZIP** 与 **NScripter NSA**。
  - **RPG Maker 全系列**：纯 Node 原生支持 **RPG Maker MV / MZ**（递归嵌套根目录自动发现、`data/*.json` 与 `MPP_ChoiceEX` 条件选项语义提取、增量 JSON 补丁组装及 `.rpgmvp`/`.png_` 加密 UI 图片内存透明解/再加密）以及 **RPG Maker XP / VX / VX Ace（RGSS1 / RGSS2 / RGSS3）** `.rgssad`/`.rgss2a`/`.rgss3a` 封包加解密解包与重打包。
  - **Unity 视觉小说**：纯 Node 深度指纹分诊（Mono vs IL2CPP、Unity 版本、`global-metadata.dat` 加密检测、Utage / Naninovel / Fungus / Ink / Yarn 框架指纹与 TextMeshPro SDF / Legacy 字体分级诊断），内置 **Naninovel `.nani`**、**Utage / 通用 CSV·TSV** 与 **Ink `.ink.json`** 外置明文剧本无损往返，并配套隔离 Python `UnityPy` 无头资产桥接（`unity_assets.py`）。
- **社区 `schema: 2` 商业引擎适配器生态 (`adapters/`)**：
  - 统一 `adapters/<name>/` 社区适配器契约（`adapter.json` `schema: 2` + `extract` / `build_patch` + `sha256_files` 完整性校验 + Python AST 静态安全审计 + 零版权合成往返测试），仓库内置首个商业引擎适配器 **[`adapters/artemis-pfs/`](./adapters/artemis-pfs/)**（Artemis Engine `.pfs` `pf2`/`pf6`/`pf8` + UTF-8 Lua `.ast` 流式提取与增量 `root.pfs.00N` 覆盖构包，零 GB 级全量重打包）。
- **开源工具全内化 (`vn_oss_tool` + `vn-oss-toolbox`)**：内置托管与本机目录安全绑定 **GARbro**（便携版 `garbro-mod` / `garbro-cli`，按脚本优先自动跳过媒体包）、**FreeMote PSB**、**VNTextPatch**、**unrpyc**、**rvpacker-txt-rs**（RGSS `.rxdata`/`.rvdata`/`.rvdata2` 双向 `.txt` 提取与安全回写）、**AssetRipper**、**Il2CppDumper**、**alice-tools**（AliceSoft System 4）、**sc3tools**（MAGES./5pb.）与可选宿主探针 **UnityPy**；纯 Node 结构化提取直通 Artemis `.ast`、FreeMote PSB JSON、VNTextPatch JSON/JSONL 与 `rvpacker_txt`，支持 Ruby / 富文本内联标签整句合并。
- **Oracle 1 静态门禁与原子增量补丁 (`vn_adapter_verify` / `vn_writeback`)**：进入角色锁定与全量批译前强制通过全量抽取、零乱码、变长中文探针写回/回读、邻行完好及语料结构体检（引号碎片率与人名膨胀门禁，带防首轮抢跑绕过守卫）；写回前执行全检与 QA 门禁，输出 `<workspace>/patch/` 增量补丁、`patch_manifest.json`、使用说明及 `install_patch.bat` / `uninstall_patch.bat`，对异常缩水的整包覆盖直接硬拦截。

### 3. 逆向工程子代理与社区技能生态 (`reverser` + `skills/`)
- **Stage 0 知识优先 + 四阶段逆向漏斗**：内置免配置多源 `web_search`（DuckDuckGo / Bing / GitHub，支持可选配置 Tavily / Brave / Serper）与 SSRF 安全 `vn_re_lookup`，先检索公开格式规范与开源工具，再进入静态/动态分析。
- **静态分析与无头动态调试 (`vn-reverser`)**：
  - `vn_re_inspect`：封包内层魔数画像、PE IAT（字体/编码 Win32 API）、RTTI、交叉引用、MSVC STL 噪点标注与邻域反汇编。
  - `vn_re_trace`：在只读硬链接沙箱中基于 Win32 Debug API 执行 `io_trace`（含覆盖文件打开/读取回执）、`DR0` 硬件读观察点及无头多视角 `va_snapshot`（ASLR 自动重基址 + 寄存器/栈/多编码内存同步转储）。
- **三层社区技能发现与安全审计 (`skills/README.md`)**：支持 `workspace > global > repo` 三层优先级发现；内置 `scripts/validate-skills.mjs` 对技能包与 `adapters/` 社区适配器的目录结构、Schema、LF 规范化 SHA-256 完整性及 Python AST 安全约束进行统一静态审计（仓库内置示例 [`skills/engine-nexas-pacf`](./skills/engine-nexas-pacf/)）。

### 4. 角色译名锁定、双模批译、剧情画像 QA 与可选 UI 图片汉化
- **交互式角色确认表单**：自动抽取并聚类说话人，在对话中渲染可视化表单供用户核定译名、别名、性别与备注，锁定后自动同步术语表并注入后续翻译与 QA。
- **云端高并发 / 本地 `local_mt` 双模翻译**：
  - 云端模式支持多角色高并发 Subagent 批译与断点续跑。
  - 本地模式支持 Ollama（可自动检测、托管拉起与同步并发配置）、LM Studio、llama.cpp、vLLM 等兼容端点，自动剥离/还原控制符与启用 TM 翻译记忆去重，仅将 QA 未通过行按需升舱云端精准修复。
- **剧情树与人物画像增强 QA（`qa_enhance`，可与本地模型无缝组合）**：
  - `vn_build_persona` 严格只读原语料构建剧情树（`story_tree.json`，支持 Stage 2 树缓存与断点续跑）及分层人物画像（`persona.json`，涵盖第一人称、语体风格、角色间称呼映射 `addressMap` 与分支属性，内置 Stage 3 截断恢复与防空画像硬门禁）。
  - `vn_post_qa_parallel` 按场景边界切块，将 `<story_context>` 与**分支隔离**的 `<persona>` 注入 `role-checker` 审校译文；开启 `autoApplyFixes` 后，经确定性控制符、字面换行规范化及跨行角色名防退化门禁校验通过的高危修复会自动原子更新批次并重跑合并。
- **可选 UI 美术资源图片汉化 (`vn-ui-localize`)**：
  - 用户可在设置中按需启用（默认关闭，位于逆向后、冒烟前），对已解包的标题/设置/存取档/菜单按钮与面板图片执行通用引擎无关汉化。
  - 由确定性 Python 管线完成多态按钮切分、共享面板去重共识底图恢复、Set-of-Mark 红框编号与 4× 超采样 CJK 重绘；多模态模型仅负责审图规划译文与并排对比 QA（自动跳过艺术字 Logo），开启后联动冒烟自动核验 Title 与 Config 界面汉化效果。

### 5. 字库原位补字、Win32 代理 DLL 与实时游戏视口真机冒烟
- **字库缺字审计与原位补字 (`vn_patch_font`)**：自动审计游戏随附字库（`.ttf`/`.otf`/`.ttc`）、单字重与预渲染点阵/图集覆盖率，经隔离 `fontTools` 管线原位补齐缺失中文字形，自动补齐竖排 `vmtx` 度量并执行写前自检（防止被 Chromium OTS / NW.js 拒载），并支持无 DLL 时的码位重映射兜底。
- **零 CRT 依赖通用 Win32 Proxy DLL (`server/native/win32-proxy/`)**：同时支持 `x86`（PE32）与 `x64`（PE32+）的 `version.dll` / `winmm.dll`，由 `papercup_patch.ini` 驱动实现运行时 `CP932 → CP936 (GBK)` 与 `SHIFTJIS_CHARSET → GB2312_CHARSET` 转换，根治日文引擎的中文乱码与半字重叠。
- **内置实时冒烟游戏视口（Live Smoke Viewport）与观察帧协议 (`vn_smoke_live` + `vn_smoke_test`)**：
  - **实时视口交互**：在 Web 工作台右侧直接通过 MJPEG 实时流观看隔离硬链接沙箱内的游戏画面，支持鼠标点按、VN 常用按键（`Enter`/`Space`/`Esc`/`Ctrl`/方向键）与一键截屏附入对话诊断；折叠面板自动暂停预览流零资源占用。
  - **观察帧状态机与防作弊验收**：多模态模型优先通过 `vn_smoke_live` 结合 Auto-Settle 自动等稳态与像素变化率看帧操作，并通过 `commit_report` 绑定真实沙箱帧账本 `seq` 与补丁清单 SHA-256 写入正式验收报告；纯文本模型自动走 `vn_smoke_test` 批处理管线（含慢启动黑屏冷启动宽限期、对话框带像素差比推进、Windows 防息屏保护及多模态视觉 6 帧均匀采样审查）。

### 6. 多厂商模型生态与精准上下文工程
- **12+ 模型提供商与实况发现**：原生接入 Google AI Studio (Gemini)、Anthropic (Claude)、OpenAI、DeepSeek、OpenRouter、xAI (Grok)、ModelScope、火山方舟（Volcengine Ark）、SiliconFlow、Groq、Moonshot、MiniMax 及任意本地 OpenAI 兼容网关，支持 API Key 自动探测、实况 `/models` 拉取与思考深度分档控制。
- **精准 CJK Token 估算与三层上下文压缩**：全链路采用模型家族感知的 CJK Token 估算（区分推理 Token 与有效输入上下文）与会话级台账隔离；内置 `/compact`（工具输出折叠 + 领域摘要 + 检查点落盘）与工作区交接日志，长流程中断后可零丢失续跑。

---

## 快速开始

### 环境要求

- **Node.js**：`>= 22.19.0`
- **Python 3**（推荐）：用于运行社区/自定义引擎适配器与技能脚本、`vn-reverser` 静态/动态分析、`vn-ui-localize` UI 图片汉化、`UnityPy` 资产桥接及 `fontTools` 字库补字。
- **Git**（推荐）：用于工作区文本检查点快照。
- **MSVC 或 MinGW-w64**（可选）：仅在需要自行本地编译 `server/native/win32-proxy/` 下的 `x86` / `x64` 代理 DLL 时需要。

### 一键启动

```powershell
# Windows（或直接双击根目录 Start-PaperCup.bat）
.\Start-PaperCup.bat
```

```bash
# macOS / Linux
chmod +x ./start-papercup.sh
./start-papercup.sh
```

```bash
# 或通过根目录 npm 命令启动
npm run setup      # 首次运行：安装 server 与 web 依赖
npm start          # 自动检查构建新鲜度并启动服务（默认 http://127.0.0.1:3100）
npm run dev        # 开发热更新模式，同时启动 server (3100) 与 web (5173)
```

> 常用启动参数：`--dev`（热更新开发）、`--rebuild`（强制重新编译）、`--no-open`（不自动打开浏览器）、`--port=3100`、`--workspace=E:\VisualNovels\MyGame`。

### 首次使用指引

1. 启动后在浏览器打开 `http://127.0.0.1:3100`，点击左下角 **API Key** 配置任意云端提供商密钥（支持粘贴自动识别提供商；也可在 `.env` 中通过环境变量配置，模板见 [.env.example](.env.example)）。
2. 点击左上角工作区选择器添加游戏目录（可同时登记多个游戏目录并随时切换并行作业）。
3. 按需在 **设置** 中配置：
   - **本地翻译模型（`local_mt`）**：接入本机 Ollama / LM Studio 等实现大批量低成本初翻；
   - **翻译质量增强（`qa_enhance`）**：开启剧情树与人物画像后置 QA（可与本地模型初翻组合使用）；
   - **UI 图片汉化（`vn-ui-localize`）**：按需开启标题/设置/菜单光栅 UI 图片自动化汉化与冒烟核验；
   - **开源解包工具箱**：一键托管安装或绑定本机已有的 GARbro / FreeMote / VNTextPatch / unrpyc / rvpacker-txt-rs / AssetRipper / Il2CppDumper / alice-tools / sc3tools 目录；
   - **冒烟测试**：配置 Textractor / Locale Emulator 与视觉审查模型，或直接通过右上角「实时视口」按钮在工作台内观察并操作隔离沙箱中的游戏窗口。
4. 在主对话区直接下达目标（例如“识别并汉化这个游戏”），Paper Cup 将按流程自动推进并在关键节点（角色译名确认、冒烟验收）与你协同确认。

---

## 开发构建与测试验证

```powershell
# 1. 安装依赖
npm run setup

# 2. 类型检查、构建与全量离线测试（零 API Token 消耗）
npm run typecheck
npm run build
npm test

# 3. 校验仓库内置社区技能包与 adapters/ v2 适配器的 Schema、SHA-256 与 Python AST 安全规范
node scripts/validate-skills.mjs

# 4. （可选，Windows）编译 Win32 Proxy DLL（需 MSVC 或 MinGW-w64）
node server/native/win32-proxy/build.mjs --arch=all
```

---

## 目录结构

```text
paper-cup/
├── Start-PaperCup.bat          # Windows 一键启动入口
├── start-papercup.sh           # macOS / Linux 一键启动入口
├── package.json                # 根目录统一安装、构建、测试与启动脚本
├── adapters/                   # 社区 schema: 2 商业引擎适配器（如 artemis-pfs）
├── assets/                     # README 功能演示动图与 1080p 展示视频
├── scripts/
│   ├── start.mjs               # 跨平台统一启动器与构建新鲜度检查
│   └── validate-skills.mjs     # 社区技能包与 v2 适配器 Schema、SHA-256 与 Python AST 安全校验器
├── skills/                     # 仓库内置自包含引擎技能包（含规范说明与示例技能）
├── server/
│   ├── native/win32-proxy/     # 零 CRT 依赖的通用 Win32 代理 DLL 源码与构建脚本
│   ├── bench/reverser/         # Reverser 子代理合成基准评测套件
│   ├── src/
│   │   ├── agent/              # 多工作区 AgentService、批次编排、精准 Token 压缩与工具定义
│   │   ├── api/                # Hono REST / SSE（按工作区隔离路由、Live Smoke 流）与静态托管
│   │   ├── security/           # 凭据隔离、工作区与封包写前保护、脚本扫描与自动回滚
│   │   ├── subagents/          # 子代理管理器、角色定义及内置技能（vn-reverser / vn-oss-toolbox / vn-ui-localize）
│   │   └── vn/                 # 纯 TypeScript 确定性 VN 引擎（RPA/XP3/NSA/RPG Maker/RGSS/Unity）、Oracle、画像 QA、补字与实时冒烟核心
│   └── tests/                  # 服务端端到端、多工作区并发、契约与安全不变量测试套件
└── web/                        # React 19 + Vite + Tailwind CSS + GSAP Web 工作台（含实时游戏视口组件）
```

---

## 安全边界与使用声明

1. **凭据隔离与全程脱敏**：API Key 仅保存在本机 `~/.papercup/auth.json`，所有内置工具严禁读取 `.env` 与凭据文件；接口响应、聊天记录与落盘日志均执行秘钥脱敏与大容量转存。
2. **工具级纵深沙箱守卫**：文件读写与目录枚举受活跃工作区（及显式授权只读技能/适配器目录）边界约束；命令执行前对内联及本地脚本进行静态安全扫描，阻断越界删写与宿主机敏感探测。
3. **原始游戏资产只读保护**：游戏原始归档、可执行文件与原字库均受写前拦截、快照校验与自动回滚防线保护；移除工作区仅取消列表登记，绝不删除磁盘目录。
4. **个人学习用途声明**：本仓库不包含任何受版权保护的游戏文件、商用字库或破解工具。所有本地化流程、补丁输出与逆向技术研究仅限于个人学习与技术交流用途。

---

## 致谢与开源参考（Acknowledgements）

Paper Cup Studio 的构建离不开以下优秀的开源项目与视觉小说逆向工程社区贡献：

### 核心 Agent 运行时
- **[Pi (`earendil-works/pi`)](https://github.com/earendil-works/pi)**（`@earendil-works/pi-agent-core`、`@earendil-works/pi-ai`、`@earendil-works/pi-coding-agent`，作者 Mario Zechner，MIT License）—— 提供了底层 Agent 事件循环、多模型统一接入、会话状态管理及上下文压缩扩展机制。

### 视觉小说逆向工程与本地化开源贡献
- **[Dir-A](https://github.com/Dir-A)** — **[`Dir-A/Dir-A_Essays_MD`](https://github.com/Dir-A/Dir-A_Essays_MD)** 与 **[`Dir-A/ReVN`](https://github.com/Dir-A/ReVN)** —— 在视觉小说逆向工程方法论（Win32 API 断点、硬件观察点追踪、封包分层分诊与指令/文本分离写回架构）以及多引擎解包/回封、VFS Hook 实践上的系统化开源贡献，直接启发了 Paper Cup 的 `vn-reverser` 逆向漏斗与方法论规范。
- **[`morkt/GARbro`](https://github.com/morkt/GARbro)** & **[`crskycode/GARbro`](https://github.com/crskycode/GARbro)** —— 经典的视觉小说归档与资源格式开源解析工具。
- **[`arcusmaximus/VNTranslationTools`](https://github.com/arcusmaximus/VNTranslationTools)** —— 多引擎视觉小说脚本提取与文本写回工具（VNTextPatch）。
- **[`UlyssesWu/FreeMote`](https://github.com/UlyssesWu/FreeMote)** —— M2/E-mote PSB 脚本与资源格式开源解析与回封工具。
- **[`CensoredUsername/unrpyc`](https://github.com/CensoredUsername/unrpyc)** —— Ren'Py `.rpyc` 脚本反编译开源工具。
- **[`RPG-Maker-Translation-Tools/rvpacker-txt-rs`](https://github.com/RPG-Maker-Translation-Tools/rvpacker-txt-rs)** —— 高性能 Rust RPG Maker（RGSS1/2/3）脚本与数据双向提取回写工具。
- **[`AssetRipper/AssetRipper`](https://github.com/AssetRipper/AssetRipper)**、**[`Perfare/Il2CppDumper`](https://github.com/Perfare/Il2CppDumper)** 与 **[`K0lb3/UnityPy`](https://github.com/K0lb3/UnityPy)** —— Unity 游戏资源解析、IL2CPP 元数据分析与无头资产提取/打包生态工具。
- **[`nunuhara/alice-tools`](https://github.com/nunuhara/alice-tools)** & **[`CommitteeOfZero/sc3tools`](https://github.com/CommitteeOfZero/sc3tools)** —— AliceSoft System 4 与 MAGES./5pb. SC3 商业引擎开源研究工具链。
- **[`regomne/chinesize`](https://github.com/regomne/chinesize)** —— 视觉小说中文化补丁、Win32 Hook 与字符集适配领域的经典工程参考。
- **[`YuriSizuku/GalgameReverse`](https://github.com/YuriSizuku/GalgameReverse)** —— 视觉小说逆向脚本、字库处理与引擎分析的社区开源参考集合。

### 核心框架与可选辅助工具生态
- **服务端与前端基础设施**：[Hono](https://github.com/honojs/hono)、[TypeBox](https://github.com/sinclairzx81/typebox)、[React](https://github.com/facebook/react)、[Vite](https://github.com/vitejs/vite)、[Tailwind CSS](https://github.com/tailwindlabs/tailwindcss)、[GSAP](https://github.com/greensock/GSAP)、[Lucide Icons](https://github.com/lucide-icons/lucide)。
- **可选本地推理与运行时工具链**：[Ollama](https://github.com/ollama/ollama)、[fontTools](https://github.com/fonttools/fonttools)、[Textractor](https://github.com/Artikash/Textractor)、[Locale Emulator](https://github.com/xupefei/Locale-Emulator)。

---

## 开源协议

本项目基于 [LICENSE](LICENSE) 协议开源。
