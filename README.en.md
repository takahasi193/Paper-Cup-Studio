# Paper Cup Studio

<p align="center">
  <a href="./README.md">简体中文</a> · <strong>English</strong> · <a href="./README.ja.md">日本語</a>
</p>

**An all-in-one AI localization studio purpose-built for Visual Novels.**

<p align="center">
  <img src="./assets/paper-cup-showcase.gif" alt="Paper Cup Studio End-to-End Feature Showcase" width="100%" />
</p>
<p align="center">
  <sub>Engine detection, character name locking, cloud/local batch translation &amp; story-aware QA, UI image localization, built-in live game viewport testing, and Paper / Night themes · <a href="./assets/paper-cup-showcase.mp4">Download 1080p Full Demo Video (MP4)</a></sub>
</p>

Pick a game folder and tell Paper Cup Studio what you want to localize. It guides the entire workflow automatically — **engine detection & unpacking → text extraction & integrity checks → interactive character name locking → batch translation & story-aware QA → optional title/config UI image localization → font & encoding fixes → live sandbox game verification → lightweight incremental patch packaging** — while keeping your original game files untouched.

---

## Real-World Benchmarks & Advantages

Evaluated end-to-end on real commercial visual novel trial builds using a lightweight, cost-effective model (`DeepSeek v4.1 Flash`) on Windows — from zero-intervention detection/extraction through in-game localized rendering verification and character roster confirmation:

| Engine & Complexity | Prebuilt Adapter | End-to-End Time | Verified Highlights |
| --- | --- | ---: | --- |
| **RPG Maker MV**<br>Custom plugin data + 1,500+ encrypted images | Built-in + auto-extend | **11.7 min** | Auto-decrypted, re-rendered, and re-encrypted title/config UI buttons (preserving rounded cards & borders) plus crisp in-game dialogue |
| **Artemis Engine**<br>5.6 GB multi-volume encrypted archives + 30+ UI textures | Community (`artemis-pfs`) | **22.4 min** | Extracted 6,858 lines, localized 34 title/config UI textures, built lightweight overlay patch without repacking GB-sized archives, passed direct-scene live smoke with 0 tool errors |
| **CatSystem2**<br>Encrypted archives + multi-frame proprietary UI + Shift-JIS | Community (`catsystem2-kif`) | **24.1 min**<br>*(100% cold start)* | Extracted 7,027 lines, auto-merged multi-frame localized menu images (478 MB archive delta-repacked in **0.69s**), runtime charset proxy & crisp in-game Chinese rendering |
| **QLIE (Unseen Engine Blind Test)**<br>Proprietary archive & compression + UTF-16 scripts | **None (reverse-engineered from scratch)** | **56.8 min** | Autonomously analyzed format, built a **22 KB** incremental overlay pack, switched fonts cleanly, extracted 2,768 lines, and passed dual-stage live smoke on the first run |

### Why Paper Cup Studio vs. General Coding Agents

| Dimension | Paper Cup Studio | General Coding Agents |
| --- | --- | --- |
| **Out-of-the-Box Reusability** | Built-in engines + pluggable community adapters work immediately across titles on the same engine | Usually requires writing custom unpack/repack/install scripts from scratch per game |
| **Text + UI Image Localization** | Optional automated localization of title, config, and menu images while preserving button borders & multi-state layouts | Typically text-only, leaving menus and config panels untranslated |
| **Fonts & Mojibake Prevention** | Automated missing-glyph checks, font patching/subsetting, and runtime charset proxy for legacy Shift-JIS engines | Frequent tofu boxes, garbled legacy encodings, or overlapping glyphs |
| **Built-In Live Game Verification** | Built-in **Live Smoke Viewport** launches games in an isolated sandbox, interacts visually, and checks rendered screenshots | No integrated game viewport; relies heavily on manual launching and inspection |
| **Consistency & Cost Control** | Character roster lock + story-tree persona QA + cloud/local hybrid translation + per-subagent model & thinking selection | Long scripts easily suffer name/tone drift; single flagship model runs are expensive |
| **Original File Safety** | Original game directories stay strictly read-only; delivers lightweight delta patches with backup-verified install/uninstall scripts | Easy to accidentally mutate original game files |

---

## Key Features

### 1. Built-In Engines, Community Plugins & Unknown Engine Reverse Engineering
- **Ready-to-Use Built-In Support**: Covers **Ren'Py**, **Kirikiri (XP3)**, **NScripter**, **PE+ZIP**, **RPG Maker (MV / MZ / XP / VX / VX Ace)**, and common **Unity** visual novel script formats.
- **Extensible Community Adapters**: Ships with commercial engine plugins for **Artemis Engine** (`artemis-pfs`) and **CatSystem2** (`catsystem2-kif`), supports adding new engine plugins without modifying core code, and lets you extend built-in engines for heavily modded games.
- **Integrated Open-Source Toolbox**: Managed setup and safe local binding for GARbro, FreeMote, VNTextPatch, unrpyc, rvpacker-txt-rs, AssetRipper, Il2CppDumper, alice-tools, and sc3tools — plus autonomous static/dynamic analysis when tackling an unseen engine.

### 2. Text & UI Art Together
- Optionally localize raster UI images (title menus, config screens, save/load panels) alongside script text.
- Distinguishes floating text, multi-state buttons, and bordered cards, rendering crisp CJK typography while preserving original borders, backgrounds, and inverted tabs — with side-by-side visual review (automatically skipping artistic logos).

### 3. Story-Aware Consistency & Character Locking
- **Interactive Character Roster Form**: Automatically collects speakers and lets you confirm Chinese names, aliases, and gender in chat before batch translation begins, syncing everything into the glossary automatically.
- **Story-Tree & Persona QA (Optional)**: Reads the source script first to build route-aware story trees and character profiles (speech style, first-person pronouns, who-calls-whom relationships), then checks translations scene by scene with an integrated bilingual editor for quick manual polish.

### 4. Hybrid Cloud / Local Translation & Per-Subagent Model Control
- **12+ Cloud Providers & Local LLMs**: Works with Gemini, Claude, OpenAI, DeepSeek, OpenRouter, Grok, Volcengine Ark, SiliconFlow, Moonshot, MiniMax, plus Ollama, LM Studio, llama.cpp, and vLLM.
- **Cost-Effective Hybrid Flow**: Run bulk first-pass translation on a local model (with automatic control-code protection and deduplication) and escalate only flagged lines or QA to cloud models.
- **Per-Subagent Model & Thinking Level Selection**: Freely configure the model and thinking effort independently for **Translator**, **Role Checker**, **Scene Summarizer**, **Story Analyst**, and **Custom Subagents** in Settings — defaulting to sensible out-of-the-box settings so zero setup is required.

### 5. Font Patching, Charset Proxy & Built-In Live Game Viewport
- **Zero-Tofu Rendering**: Detects missing glyphs automatically and patches bundled fonts in place or generates compact CJK subset fonts; legacy Shift-JIS engines automatically receive a runtime charset proxy to eliminate garbled text.
- **Live Smoke Viewport**: Watch and interact with the patched game running inside an isolated sandbox right inside the studio sidebar. AI inspects real title, config, and dialogue screenshots for garbled text, missing glyphs, or layout clipping before shipping.

### 6. Parallel Multi-Workspace Studio & Non-Destructive Packaging
- **Run Multiple Games in Parallel**: Switch between games in one window without interrupting background reverse engineering or batch translation; bind separate games to different browser tabs.
- **Clean Studio UX**: Paper / Night themes, collapsible live thinking summary, image drag-and-drop/paste in chat, mid-run steering, and follow-up queuing.
- **Safe Delivery**: Original game folders remain untouched; outputs lightweight delta patches, safe install/uninstall scripts with backup verification, and ready-to-share ZIP archives.

---

## Quick Start

### Requirements
- **Zero-Setup Auto-Bootstrap**: On first launch via `Start-PaperCup.bat` or `./start-papercup.sh`, if **Node.js `>= 22.19.0`** or **Python 3 + required packages (`Pillow`, `fontTools`, `numpy`)** are missing, the launcher automatically downloads an isolated runtime into `.runtime/` (zero global system pollution; pass `--skip-python` to skip Python setup).
- If launching directly with `npm start`, **Node.js `>= 22.19.0`** is required.

### Launch in One Command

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
npm start          # Launch workbench (default http://127.0.0.1:3100)
```

### Getting Started in 3 Steps
1. Open `http://127.0.0.1:3100` and click **API Key** in the bottom-left to add any cloud provider key (auto-detects provider; `.env` template in [.env.example](.env.example)).
2. Select your game folder in the top-left workspace selector (add multiple games to work in parallel). Optionally enable local translation, persona QA, UI image localization, or custom per-subagent models in **Settings**.
3. Type your goal in chat (e.g., *"Detect and localize this game"*) and review character names and live preview checkpoints along the way.

---

## Community Adapters & Useful Commands

Contribute new engine adapters under [`adapters/`](./adapters/README.md) (see [Contributing Guide](./adapters/CONTRIBUTING.md)):

```powershell
npm run adapter:list                  # List built-in community adapters
npm run adapter:new -- my-engine      # Scaffold a new engine adapter plugin
npm run adapter:test                  # Validate adapter integrity, safety & fixtures
npm test                              # Run full offline test suite (zero API tokens)
```

---

## Safety & Usage Notice

1. **Local Credential Isolation**: API keys are stored locally in `~/.papercup/auth.json`; built-in guards block `.env` / credential access and redact sensitive values from logs.
2. **Read-Only Original Game Protection**: Original game archives and executables are protected against modification; smoke tests run in isolated sandboxes, and removing a workspace never deletes disk files.
3. **Personal Study Use Only**: This repository contains no copyrighted game files, commercial fonts, or cracking utilities. All localization workflows and patch outputs are strictly for personal study and technical research.

---

## Acknowledgements

Paper Cup Studio builds upon outstanding open-source projects and visual novel localization research:

- **Core Agent Runtime**: [Pi (`earendil-works/pi`)](https://github.com/earendil-works/pi) (Mario Zechner, MIT License)
- **Visual Novel Reverse-Engineering & Localization Ecosystem**: [Dir-A](https://github.com/Dir-A) ([`Dir-A_Essays_MD`](https://github.com/Dir-A/Dir-A_Essays_MD) / [`ReVN`](https://github.com/Dir-A/ReVN)), [`morkt/GARbro`](https://github.com/morkt/GARbro) & [`crskycode/GARbro`](https://github.com/crskycode/GARbro), [`arcusmaximus/VNTranslationTools`](https://github.com/arcusmaximus/VNTranslationTools), [`UlyssesWu/FreeMote`](https://github.com/UlyssesWu/FreeMote), [`CensoredUsername/unrpyc`](https://github.com/CensoredUsername/unrpyc), [`RPG-Maker-Translation-Tools/rvpacker-txt-rs`](https://github.com/RPG-Maker-Translation-Tools/rvpacker-txt-rs), [`AssetRipper`](https://github.com/AssetRipper/AssetRipper), [`Il2CppDumper`](https://github.com/Perfare/Il2CppDumper), [`UnityPy`](https://github.com/K0lb3/UnityPy), [`alice-tools`](https://github.com/nunuhara/alice-tools), [`sc3tools`](https://github.com/CommitteeOfZero/sc3tools), [`regomne/chinesize`](https://github.com/regomne/chinesize), [`YuriSizuku/GalgameReverse`](https://github.com/YuriSizuku/GalgameReverse)
- **Frameworks & Optional Tooling**: [Hono](https://github.com/honojs/hono), [React](https://github.com/facebook/react), [Vite](https://github.com/vitejs/vite), [Tailwind CSS](https://github.com/tailwindlabs/tailwindcss), [GSAP](https://github.com/greensock/GSAP), [Ollama](https://github.com/ollama/ollama), [fontTools](https://github.com/fonttools/fonttools), [Textractor](https://github.com/Artikash/Textractor), [Locale Emulator](https://github.com/xupefei/Locale-Emulator)

## License

Released under the [LICENSE](LICENSE).
