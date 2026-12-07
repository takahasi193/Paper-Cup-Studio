# Paper Cup Studio

<p align="center">
  <strong>简体中文</strong> · <a href="./README.en.md">English</a> · <a href="./README.ja.md">日本語</a>
</p>

**开箱即用的视觉小说（Visual Novel / Galgame）AI 本地化工作台。**

<p align="center">
  <img src="./assets/paper-cup-showcase.gif" alt="Paper Cup Studio 全流程功能演示" width="100%" />
</p>
<p align="center">
  <sub>从游戏识别、角色译名锁定、双模批译与剧情校对，到界面图片汉化、内置实时游戏视口真机测试与「纸 / 夜」双主题切换 · <a href="./assets/paper-cup-showcase.mp4">下载 1080p 完整演示视频 (MP4)</a></sub>
</p>

只需选择游戏目录并用自然语言下达目标，Paper Cup Studio 就能帮你自动串联 **引擎识别与解包 → 文本提取与自检 → 角色译名锁定 → 批量翻译与剧情人设校对 → 标题/设置界面图片汉化 → 中文字体与防乱码适配 → 沙箱真机实测截图 → 一键装卸增量补丁打包** 的完整汉化流程，全程保护原始游戏文件不被改写。

---

## 实测表现与核心优势（Benchmarks）

我们在真实商业视觉小说体验版上进行了多引擎端到端实测（统一使用轻量高性价比模型 `DeepSeek v4.1 Flash`，Windows 真机全自动执行到中文实机画面验收与角色确认表单）：

| 测试引擎与场景复杂度 | 预置适配器 | 端到端耗时 | 实测成果亮点 |
| --- | --- | ---: | --- |
| **RPG Maker MV**<br>含插件自定义数据 + 1,500+ 加密图片 | 内置 + 自动扩展 | **11.7 分钟** | 自动解/再加密重绘标题与设置按钮图片（保留圆角底板与像素边框），开场对话与界面真机中文清晰渲染 |
| **Artemis Engine**<br>5.6 GB 多分卷加密封包 + 30+ 界面图 | 社区适配器 (`artemis-pfs`) | **22.4 分钟** | 6,858 行全量提取、34 张标题/设置界面图汉化、免重打包 GB 级原包的轻量增量覆盖，正片直跳真机中文零报错通过 |
| **CatSystem2**<br>加密封包 + 多帧专有图片 + 日文编码 | 社区适配器 (`catsystem2-kif`) | **24.1 分钟**<br>*(100% 冷启动)* | 7,027 行提取、多帧主菜单图片自动重绘合包（478 MB 封包增量重封仅 **0.69 秒**）、防乱码代理与正片中文一次跑通 |
| **QLIE（未知引擎零预置盲测）**<br>专有封包与压缩 + UTF-16 剧本 | **无（从零自主逆向）** | **56.8 分钟** | AI 自主分析格式并构建仅 **22 KB** 的增量叠加包、自动切换中文字体，首次盲测即提取 2,768 行并完成双轨真机中文渲染 |

### 相比通用 AI 编程工具（手动写脚本汉化）的优势

| 体验维度 | Paper Cup Studio | 通用 AI 编程工具 |
| --- | --- | --- |
| **上手门槛与复用性** | 内置多引擎支持与社区插件适配器，一次沉淀、同引擎开箱复用 | 每款游戏通常需从头手写解包、写回与打包脚本 |
| **界面图片汉化** | 可一键开启标题/设置/菜单图片自动重绘，保留按钮边框与多态样式 | 通常只处理纯文本，界面按钮与设置页仍保留日文图片 |
| **字体与防乱码** | 自动查缺字、原位补字或生成轻量中文字库，老引擎自动配防乱码代理 | 容易出现简体字缺字“豆腐块”、日文码页乱码或文字重叠 |
| **真机启动验收** | 内置**实时游戏视口**与隔离沙箱，AI 自动启动、点按截图并视觉排查缺陷 | 缺少内置视口与自动化视觉核验，往往需人工反复手动测试 |
| **翻译质量与成本控制** | 角色锁定 + 剧情树人物画像校对 + 本地/云端混译 + 子 Agent 按角色自选模型 | 长篇文本易出现人称/译名漂移，单一高价模型全程跑完成本高 |
| **原件安全** | 原始游戏目录全程只读保护，交付轻量增量补丁与带备份校验的一键装卸脚本 | 易误改原游戏文件，卸载还原需手工管理 |

---

## 核心功能特点

### 1. 主流引擎开箱即用，未知引擎也能自主适配
- **常见引擎内置支持**：原生支持 **Ren'Py**、**Kirikiri (XP3)**、**NScripter**、**PE+ZIP**、**RPG Maker 全系列（MV / MZ / XP / VX / VX Ace）** 以及 **Unity** 常见视觉小说外置剧本与资产分析。
- **可扩展社区适配器插件**：自带 **Artemis Engine**（`artemis-pfs`）与 **CatSystem2**（`catsystem2-kif`）商业引擎插件，支持免改主程序一键扩展新引擎，也支持在内置引擎基础上按游戏增量扩展魔改插件数据。
- **开源工具箱整合 + 未知引擎逆向**：内置一键托管与本机绑定 GARbro、FreeMote、VNTextPatch、unrpyc、rvpacker-txt-rs、AssetRipper、Il2CppDumper、alice-tools、sc3tools 等工具；遇到未内置的新引擎时，AI 可自动完成分析、提取与写回自检。

### 2. 图文一体：剧本翻译 + 标题/设置界面图片汉化
- 按需开启界面图片汉化后，自动扫描标题、设置、存取档等按钮与面板图片。
- 智能区分悬浮文字、多态按钮与带底板圆角卡片，在保留原有按钮边框、底纹与反白页签风格的前提下高清重绘中文字体，并自动并排对比检查排版效果（自动跳过艺术字 Logo）。

### 3. 懂剧情、守人设：交互式角色锁定与剧情画像校对
- **角色译名一键确认**：批译前自动汇总出场角色，在对话中弹出可视化表格，让你一次核定译名、别名与性别，自动同步到后续全部翻译与校对环节。
- **剧情树与人物画像增强校对（可选）**：先通读原文梳理公共线与各角色分支剧情，建立每个角色的说话风格、第一人称与称呼关系表，再分场景自动审查译文、修正跳戏或译名漂移，并内置**双语对照精修弹窗**方便人工微调。

### 4. 云端 / 本地双模翻译 + 子 Agent 自由搭配模型
- **12+ 云端模型与本地模型全兼容**：支持 Gemini、Claude、OpenAI、DeepSeek、OpenRouter、Grok、火山方舟、SiliconFlow、Moonshot、MiniMax 等云端服务，也支持 Ollama、LM Studio、llama.cpp、vLLM 等本机模型。
- **低成本高质组合**：可用本地模型批量初翻（自动去重并保护游戏控制符），仅将复杂或未通过质检的句子交给云端精修。
- **子 Agent 自由选择模型与思考强度**：在设置中可为**翻译**、**人设质检**、**剧情摘要**、**剧情分析与人设构建**及**自定义子 Agent** 分别指定不同的模型和思考强度（默认零配置即用，也支持把强推理模型留给逆向与剧情分析、把高速高性价比模型留给批量翻译）。

### 5. 字体补全、防乱码与内置实时游戏视口真机测试
- **中文字体与编码无忧**：自动扫描游戏自带字体缺字情况，支持原位补字或生成轻量简体子集字库；针对老式日文引擎自动装配运行时字符集代理，解决乱码与半字重叠。
- **内置实时游戏视口**：直接在工作台右侧观看隔离沙箱中的游戏实时画面，支持鼠标点击、快捷键操作与一键截屏诊断；AI 可自动进入游戏检查标题页、设置页与正片中文对话渲染，确认无乱码、无缺字、无遮挡后再交付。

### 6. 多游戏并行工作台与原件零侵入安全交付
- **多游戏后台并行与极速切换**：单窗口可同时管理多个游戏目录，在游戏 A 跑逆向或批译时随时切去处理游戏 B，后台进度徽标与完成通知一目了然；支持浏览器多标签页各自独立绑定不同游戏。
- **简洁顺手的阅读流界面**：提供「纸 / 夜」双主题、折叠式实时思考摘要、支持粘贴/拖拽截图对话、运行中随时插话纠偏与排队任务。
- **安全交付**：原始游戏目录全程只读保护，最终输出轻量的增量补丁包、自动带备份校验的一键安装/卸载脚本与可分享 ZIP 压缩包。

---

## 快速开始

### 环境准备
- **零门槛自动准备**：使用 `Start-PaperCup.bat` 或 `./start-papercup.sh` 首次启动时，若本机缺少 **Node.js `>= 22.19.0`** 或 **Python 3 及必需包（`Pillow`、`fontTools`、`numpy`）**，启动器会自动下载隔离运行时到项目目录 `.runtime/` 下（零全局系统环境污染；可用 `--skip-python` 跳过 Python 自动准备）。
- 若直接通过 `npm start` 启动，请确保本机已安装 **Node.js `>= 22.19.0`**。

### 一键启动

```powershell
# Windows（也可直接双击根目录 Start-PaperCup.bat）
.\Start-PaperCup.bat
```

```bash
# macOS / Linux
chmod +x ./start-papercup.sh
./start-papercup.sh
```

```bash
# 或使用 npm 命令
npm run setup      # 首次运行：安装依赖
npm start          # 启动工作台（默认 http://127.0.0.1:3100）
```

### 三步上手
1. 打开 `http://127.0.0.1:3100`，点击左下角 **API Key** 填入任意云端密钥（支持自动识别厂商，也可使用 [.env.example](.env.example) 配置）。
2. 点击左上角选择你的游戏目录（可同时添加多个游戏并行处理）；如需本地翻译、剧情画像校对、UI 图片汉化或自定义各子 Agent 模型与思考强度，可在 **设置** 中按需开启。
3. 在对话框直接说“识别并汉化这个游戏”，在角色译名确认和真机预览节点与 AI 配合确认即可。

---

## 社区适配器与常用命令

欢迎通过独立插件目录 [`adapters/`](./adapters/README.md) 贡献新的游戏引擎适配器（详见 [贡献指南](./adapters/CONTRIBUTING.md)）：

```powershell
npm run adapter:list                  # 查看已内置的社区适配器
npm run adapter:new -- my-engine      # 一键生成新引擎适配器脚手架
npm run adapter:test                  # 校验全部适配器的完整性、安全规则与自检测试
npm test                              # 运行全量离线自动化测试（零 API 消耗）
```

---

## 安全与使用声明

1. **凭据本地隔离**：API Key 仅保存在本机 `~/.papercup/auth.json`，内置安全守卫禁止读取 `.env` 与凭据文件，并对输出日志自动脱敏。
2. **原始游戏零改写**：游戏原文件与封包全程只读保护，冒烟测试均在隔离沙箱内进行；移除工作区不会删除你的任何磁盘文件。
3. **个人学习用途**：本项目不包含任何受版权保护的游戏文件、商业字体或破解工具。所有本地化流程、补丁输出与技术研究仅限个人学习与交流使用。

---

## 致谢（Acknowledgements）

Paper Cup Studio 受益于以下优秀的开源项目与视觉小说本地化社区贡献：

- **核心 Agent 运行时**：[Pi (`earendil-works/pi`)](https://github.com/earendil-works/pi)（Mario Zechner，MIT License）
- **视觉小说逆向与本地化生态**：[Dir-A](https://github.com/Dir-A)（[`Dir-A_Essays_MD`](https://github.com/Dir-A/Dir-A_Essays_MD) / [`ReVN`](https://github.com/Dir-A/ReVN)）、[`morkt/GARbro`](https://github.com/morkt/GARbro) & [`crskycode/GARbro`](https://github.com/crskycode/GARbro)、[`arcusmaximus/VNTranslationTools`](https://github.com/arcusmaximus/VNTranslationTools)、[`UlyssesWu/FreeMote`](https://github.com/UlyssesWu/FreeMote)、[`CensoredUsername/unrpyc`](https://github.com/CensoredUsername/unrpyc)、[`RPG-Maker-Translation-Tools/rvpacker-txt-rs`](https://github.com/RPG-Maker-Translation-Tools/rvpacker-txt-rs)、[`AssetRipper`](https://github.com/AssetRipper/AssetRipper)、[`Il2CppDumper`](https://github.com/Perfare/Il2CppDumper)、[`UnityPy`](https://github.com/K0lb3/UnityPy)、[`alice-tools`](https://github.com/nunuhara/alice-tools)、[`sc3tools`](https://github.com/CommitteeOfZero/sc3tools)、[`regomne/chinesize`](https://github.com/regomne/chinesize)、[`YuriSizuku/GalgameReverse`](https://github.com/YuriSizuku/GalgameReverse)
- **框架与辅助工具**：[Hono](https://github.com/honojs/hono)、[React](https://github.com/facebook/react)、[Vite](https://github.com/vitejs/vite)、[Tailwind CSS](https://github.com/tailwindlabs/tailwindcss)、[GSAP](https://github.com/greensock/GSAP)、[Ollama](https://github.com/ollama/ollama)、[fontTools](https://github.com/fonttools/fonttools)、[Textractor](https://github.com/Artikash/Textractor)、[Locale Emulator](https://github.com/xupefei/Locale-Emulator)

## 开源协议

本项目基于 [LICENSE](LICENSE) 协议开源。
