# Paper Cup Studio

<p align="center">
  <a href="./README.md">简体中文</a> · <strong>English</strong> · <a href="./README.ja.md">日本語</a>
</p>

**An AI-assisted localization workbench for Visual Novels.**

<p align="center">
  <img src="./assets/paper-cup-showcase.gif" alt="Paper Cup Studio Interface & Workflow Preview" width="100%" />
</p>
<p align="center">
  <sub>Interface and basic workflow preview · <a href="./assets/paper-cup-showcase.mp4">Download 1080p Demo Video (MP4)</a></sub>
</p>

Pick a game directory and describe your goal in chat. Paper Cup Studio helps handle unpacking, text extraction, character name confirmation, translation, font/rendering checks, and patch packaging without modifying your original game files.

---

## Current Status & Engine Support (Read First)

> [!NOTE]
> This project is still in **early development**. Running from source is currently recommended; a new release will be published once stability improves.

- **Currently usable engine: Artemis Engine ([`adapters/artemis-pfs`](./adapters/artemis-pfs)) (more being added...)**
  - The Artemis adapter is now fairly general across standard `.pfs` archives, `.ast` scripts, and lightweight overlay patches;
  - However, individual titles may still have customized archives, scripts, layouts, or fonts — **success is not guaranteed for every Artemis game**.
- **Other engines**: The repository also includes adapters, basic parsers, and open-source tool integrations for several other engines, all currently experimental or not yet fully verified. Contributions and testing from experienced developers are welcome.

---

## What It Does

- **Chat-driven unpacking & patch output**: Point the workbench at a game folder and let the agent run extraction, writeback, and patch packaging while keeping original game files strictly read-only.
- **Interactive character name confirmation**: Collects speakers into an editable in-chat form so you can lock character names and aliases before batch translation; story-aware QA and UI image localization can be enabled optionally.
- **Flexible cloud & local models**: Works with major cloud LLM APIs as well as local servers such as Ollama and LM Studio, with per-subagent model and thinking-level settings.
- **Font handling & sandbox preview**: Provides basic font patching/substitution and encoding helpers, plus an isolated sandbox game viewport to inspect rendered text directly.

---

## Quick Start

### Requirements
- On first launch via `Start-PaperCup.bat` or `./start-papercup.sh`, if **Node.js `>= 22.19.0`** or **Python 3 + required packages (`Pillow`, `fontTools`, `numpy`)** are missing, the launcher automatically downloads an isolated runtime into `.runtime/` (pass `--skip-python` to skip Python setup).
- If launching directly with `npm start`, **Node.js `>= 22.19.0`** is required.

### Launch

```powershell
# Windows (or double-click Start-PaperCup.bat)
.\Start-PaperCup.bat
```

```bash
# macOS / Linux
chmod +x ./start-papercup.sh
./start-papercup.sh
```

```bash
# Or via npm
npm run setup      # First run: install dependencies
npm start          # Start workbench (default http://127.0.0.1:3100)
```

### How to Use
1. Open `http://127.0.0.1:3100` and click **API Key** in the bottom-left to enter a provider key (or configure via [.env.example](.env.example)).
2. Select your game folder in the top-left workspace selector; optionally enable local models, story QA, UI image localization, or per-subagent model settings in **Settings**.
3. Tell the agent what you want in chat (e.g., *"Detect and localize this game"*) and confirm character names and preview checks along the way.

---

## Adapters & Common Commands

Engine adapters live under [`adapters/`](./adapters/README.md) (see [Contributing Guide](./adapters/CONTRIBUTING.md)):

```powershell
npm run adapter:list                  # List built-in adapters
npm run adapter:new -- my-engine      # Scaffold a new engine adapter
npm run adapter:test                  # Validate adapter integrity, safety & tests
npm test                              # Run offline test suite (zero API tokens)
```

---

## Safety & Usage Notice

1. **Local Credential Isolation**: API keys are stored locally in `~/.papercup/auth.json`; built-in guards block `.env` / credential access and redact sensitive values from logs.
2. **Read-Only Original Game Protection**: Original game archives and executables are never modified; visual tests run in isolated sandboxes, and removing a workspace never deletes disk files.
3. **Personal Study Use Only**: This repository contains no copyrighted game files, commercial fonts, or cracking utilities. All localization workflows and patch outputs are strictly for personal study and technical research.

---

## Acknowledgements

Paper Cup Studio builds upon outstanding open-source projects and visual novel localization research:

- **Core Agent Runtime**: [Pi (`earendil-works/pi`)](https://github.com/earendil-works/pi) (Mario Zechner, MIT License)
- **Visual Novel Reverse-Engineering & Localization Ecosystem**: [Dir-A](https://github.com/Dir-A) ([`Dir-A_Essays_MD`](https://github.com/Dir-A/Dir-A_Essays_MD) / [`ReVN`](https://github.com/Dir-A/ReVN)), [`morkt/GARbro`](https://github.com/morkt/GARbro) & [`crskycode/GARbro`](https://github.com/crskycode/GARbro), [`arcusmaximus/VNTranslationTools`](https://github.com/arcusmaximus/VNTranslationTools), [`UlyssesWu/FreeMote`](https://github.com/UlyssesWu/FreeMote), [`CensoredUsername/unrpyc`](https://github.com/CensoredUsername/unrpyc), [`RPG-Maker-Translation-Tools/rvpacker-txt-rs`](https://github.com/RPG-Maker-Translation-Tools/rvpacker-txt-rs), [`AssetRipper`](https://github.com/AssetRipper/AssetRipper), [`Il2CppDumper`](https://github.com/Perfare/Il2CppDumper), [`UnityPy`](https://github.com/K0lb3/UnityPy), [`alice-tools`](https://github.com/nunuhara/alice-tools), [`sc3tools`](https://github.com/CommitteeOfZero/sc3tools), [`regomne/chinesize`](https://github.com/regomne/chinesize), [`YuriSizuku/GalgameReverse`](https://github.com/YuriSizuku/GalgameReverse)
- **Frameworks & Optional Tooling**: [Hono](https://github.com/honojs/hono), [React](https://github.com/facebook/react), [Vite](https://github.com/vitejs/vite), [Tailwind CSS](https://github.com/tailwindlabs/tailwindcss), [GSAP](https://github.com/greensock/GSAP), [Ollama](https://github.com/ollama/ollama), [fontTools](https://github.com/fonttools/fonttools), [Textractor](https://github.com/Artikash/Textractor), [Locale Emulator](https://github.com/xupefei/Locale-Emulator)

## License

Released under the [LICENSE](LICENSE).
