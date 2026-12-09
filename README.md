# Paper Cup Studio

<p align="center">
  <strong>简体中文</strong> · <a href="./README.en.md">English</a> · <a href="./README.ja.md">日本語</a>
</p>

**面向视觉小说（Visual Novel / Galgame）的 AI 辅助本地化工作台。**

<p align="center">
  <img src="./assets/paper-cup-showcase.gif" alt="Paper Cup Studio 界面与流程演示" width="100%" />
</p>
<p align="center">
  <sub>演示界面与基本工作流 · <a href="./assets/paper-cup-showcase.mp4">下载 1080p 演示视频 (MP4)</a></sub>
</p>

选择游戏目录并在对话中给出目标，Paper Cup Studio 会协助完成解包、文本提取、角色译名确认、翻译、字体/画面检查与补丁打包，整个过程不改写原始游戏文件。

---

## 当前状态与引擎支持（请先阅读）

> [!NOTE]
> 本项目仍处于**早期开发阶段**。当前建议直接从源码运行试用，待整体稳定后再重新发布发行版。

- **目前可用的引擎： Artemis Engine（[`adapters/artemis-pfs`](./adapters/artemis-pfs)）（持续添加中...）**
  - 当前 Artemis 适配器已相对通用，能够覆盖常见 `.pfs` 封包、`.ast` 脚本提取写回与轻量补丁覆盖；
  - 但不同游戏仍可能存在魔改封包、自定义脚本、特殊排版或字体差异，**不保证所有 Artemis 引擎游戏都一定能成功**。
- **其他引擎**：仓库中包含若干其他引擎的适配器或基础解析代码（以及对常见开源逆向工具的调用），但均处于实验或未充分验证状态。欢迎有经验的开发者一起测试与完善。

---

## 能做什么

- **对话驱动解包与补丁输出**：在界面中选择游戏目录，通过自然语言让 Agent 调用适配器完成提取、写回与补丁打包，原始游戏目录保持只读。
- **翻译前确认角色译名**：提取文本中的出场角色并在对话内弹出可编辑表单，先核定人名与别名再开始批量翻译；按需可开启剧情校对或界面图片汉化。
- **自由搭配云端与本地模型**：支持主流云端大模型 API 以及 Ollama、LM Studio 等本地服务，也支持为不同子任务分别指定模型与思考强度。
- **字体处理与沙箱画面预览**：支持基础的字体补全/替换和常见编码问题处理，可在右侧隔离沙箱视口中启动游戏查看实际中文显示效果。

---

## 快速开始

### 环境准备
- 使用 `Start-PaperCup.bat` 或 `./start-papercup.sh` 首次启动时，若本机缺少 **Node.js `>= 22.19.0`** 或 **Python 3 及必需包（`Pillow`、`fontTools`、`numpy`）**，脚本会自动下载到项目目录 `.runtime/` 下（不污染系统全局环境；可用 `--skip-python` 跳过 Python 准备）。
- 直接使用 `npm start` 启动时，需本机已安装 **Node.js `>= 22.19.0`**。

### 启动工作台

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

### 使用方式
1. 打开 `http://127.0.0.1:3100`，点击左下角 **API Key** 填写模型密钥（也支持通过 [.env.example](.env.example) 配置）。
2. 在左上角选择你的游戏目录；如需本地模型、剧情校对、界面图汉化或按子任务分模型，可在 **设置** 中按需开启。
3. 在对话框说明目标（例如“识别并汉化这个游戏”），在角色译名确认和画面预览节点配合确认即可。

---

## 适配器与常用命令

欢迎通过 [`adapters/`](./adapters/README.md) 贡献或改进游戏引擎适配器（详见 [贡献指南](./adapters/CONTRIBUTING.md)）：

```powershell
npm run adapter:list                  # 查看当前内置适配器
npm run adapter:new -- my-engine      # 生成新引擎适配器脚手架
npm run adapter:test                  # 校验适配器的完整性、安全规则与自检测试
npm test                              # 运行离线自动化测试（零 API 消耗）
```

---

## 安全与使用声明

1. **凭据本地隔离**：API Key 仅保存在本机 `~/.papercup/auth.json`，内置守卫禁止读取 `.env` 与凭据文件，并对输出日志自动脱敏。
2. **原始游戏只读保护**：原始游戏文件与封包全程不改写，画面测试在隔离沙箱内进行；移除工作区不会删除你的任何磁盘文件。
3. **个人学习用途**：本项目不包含任何受版权保护的游戏文件、商业字体或破解工具。所有本地化流程、补丁输出与技术研究仅限个人学习与交流使用。

---

## 致谢（Acknowledgements）

Paper Cup Studio 受益于以下优秀的开源项目与视觉小说本地化社区贡献：

- **核心 Agent 运行时**：[Pi (`earendil-works/pi`)](https://github.com/earendil-works/pi)（Mario Zechner，MIT License）
- **视觉小说逆向与本地化生态**：[Dir-A](https://github.com/Dir-A)（[`Dir-A_Essays_MD`](https://github.com/Dir-A/Dir-A_Essays_MD) / [`ReVN`](https://github.com/Dir-A/ReVN)）、[`morkt/GARbro`](https://github.com/morkt/GARbro) & [`crskycode/GARbro`](https://github.com/crskycode/GARbro)、[`arcusmaximus/VNTranslationTools`](https://github.com/arcusmaximus/VNTranslationTools)、[`UlyssesWu/FreeMote`](https://github.com/UlyssesWu/FreeMote)、[`CensoredUsername/unrpyc`](https://github.com/CensoredUsername/unrpyc)、[`RPG-Maker-Translation-Tools/rvpacker-txt-rs`](https://github.com/RPG-Maker-Translation-Tools/rvpacker-txt-rs)、[`AssetRipper`](https://github.com/AssetRipper/AssetRipper)、[`Il2CppDumper`](https://github.com/Perfare/Il2CppDumper)、[`UnityPy`](https://github.com/K0lb3/UnityPy)、[`alice-tools`](https://github.com/nunuhara/alice-tools)、[`sc3tools`](https://github.com/CommitteeOfZero/sc3tools)、[`regomne/chinesize`](https://github.com/regomne/chinesize)、[`YuriSizuku/GalgameReverse`](https://github.com/YuriSizuku/GalgameReverse)
- **框架与辅助工具**：[Hono](https://github.com/honojs/hono)、[React](https://github.com/facebook/react)、[Vite](https://github.com/vitejs/vite)、[Tailwind CSS](https://github.com/tailwindlabs/tailwindcss)、[GSAP](https://github.com/greensock/GSAP)、[Ollama](https://github.com/ollama/ollama)、[fontTools](https://github.com/fonttools/fonttools)、[Textractor](https://github.com/Artikash/Textractor)、[Locale Emulator](https://github.com/xupefei/Locale-Emulator)

## 开源协议

本项目基于 [LICENSE](LICENSE) 协议开源。
