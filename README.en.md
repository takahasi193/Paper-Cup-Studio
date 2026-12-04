# Paper Cup Studio

<p align="center">
  <a href="./README.md">简体中文</a> · <strong>English</strong> · <a href="./README.ja.md">日本語</a>
</p>

**A multi-agent collaborative workbench purpose-built for Visual Novel localization engineering.**

<p align="center">
  <img src="./assets/paper-cup-showcase.gif" alt="Paper Cup Studio End-to-End Feature Showcase" width="100%" />
</p>
<p align="center">
  <sub>Multi-workspace unpacking, Oracle 1 static verification, interactive character roster lock, dual-mode batch translation &amp; story-persona QA, live smoke viewport, and Paper / Night themes · <a href="./assets/paper-cup-showcase.mp4">Download 1080p Full Demo Video (MP4)</a></sub>
</p>

Paper Cup Studio follows a layered architecture combining a **Node.js / TypeScript Agent Core Server (`server/`)**, a **React 19 Studio Web Workbench (`web/`)**, and a **pure TypeScript deterministic Visual Novel domain engine (`server/src/vn/`)**. It pairs deterministic engineering computation and hard safety gates with agentic reverse engineering, context-aware translation, UI asset localization, and visual inspection — delivering an end-to-end localization pipeline from **engine detection, archive unpacking, reverse-engineering adaptation, character name locking, dual-mode cloud/local batch translation, story-tree persona QA, optional UI image localization, font patching & charset proxying, and built-in live game viewport smoke testing** to **incremental patch and release ZIP packaging**.

---

## Why Paper Cup Studio

| Capability | Highlights |
| --- | --- |
| **Parallel Multi-Workspace Studio** | Switch between multiple game workspaces inside one window without interrupting background runs; bind separate workspaces per browser tab; isolate model & thinking depth per workspace while sharing API keys and toolboxes globally |
| **Deterministic Engine + Community v2 Adapters** | Pure Node built-in support for **Ren'Py RPA**, **Kirikiri XP3**, **PE+ZIP**, **NScripter NSA**, **RPG Maker MV/MZ & XP/VX/VX Ace (RGSS1–3)**, and **Unity (Naninovel / Utage / Ink)** triage & plain-script roundtrip; SHA-256 + Python AST audited `adapters/` community `schema: 2` adapters (ships with `artemis-pfs`) |
| **Integrated OSS Toolbox + Reverse-Engineering Loop** | Managed installation and safe local binding for **GARbro**, **FreeMote**, **VNTextPatch**, **unrpyc**, **rvpacker-txt-rs**, **AssetRipper**, **Il2CppDumper**, **alice-tools**, **sc3tools**, plus isolated **UnityPy** bridging; unknown encrypted engines are statically/dynamically analyzed by the `reverser` subagent and distilled into reusable `v2` adapters and skill packs |
| **Cloud / Local Dual-Mode + Story Persona QA** | Connects to 12+ cloud model providers plus Ollama / LM Studio / llama.cpp for local batch translation; combines low-cost local initial translation with cloud story-tree & persona-enhanced QA (`qa_enhance`); includes optional **UI Image Localization (`vn-ui-localize`)** |
| **Zero-Overwrite Protection + Live Smoke Viewport** | Original game directories remain strictly read-only with automatic rollback protection; outputs lightweight incremental patch packages (`<workspace>/patch/`) with one-click install/uninstall scripts; features a built-in collapsible **Live Smoke Viewport** with observation-frame auto-settle protocol, multimodal visual inspection, and anti-cheat verification |

---

## End-to-End Localization Workflow

```text
Select Game Directory (supports parallel multi-workspace sessions)
  ├─ 1. Engine Detection & Unpacking  ──► Built-in engines (RPA/XP3/NSA/RPG Maker/Unity) / Community v2 adapters (adapters/) / Managed OSS tools / reverser subagent
  ├─ 2. Extraction & Oracle 1 Gate    ──► Schema v2 full extraction + zero-mojibake / variable-length probe / corpus structure quality gates
  ├─ 3. Character Roster Lock         ──► Interactive in-chat character confirmation form (names / aliases / gender / auto-synced glossary)
  ├─ 4. Dual-Mode Batch Translation   ──► Cloud concurrent subagents or local_mt (control-code preservation / TM dedup / auto cloud escalation on QA failures)
  ├─ 5. Story-Tree Persona QA         ──► Read-only vn_build_persona story tree & character profiles ──► branch-isolated QA + anti-regression auto-fix + bilingual editor
  ├─ 6. Optional UI Image Localize    ──► vn-ui-localize (Set-of-Mark numbered scanning + multimodal planning + 4× supersampled CJK rendering + side-by-side visual QA)
  ├─ 7. Font & Charset Adaptation     ──► Missing-glyph audit + fontTools in-place patching (with vertical vmtx checks) + zero-CRT Win32 Proxy DLL (CP932 → GBK)
  └─ 8. Live Smoke & One-Click Ship   ──► Built-in Live Smoke Viewport / isolated sandbox stepping + observation-frame visual verification ──► delta patch + scripts + release ZIP
```

---

## Key Features

### 1. Parallel Multi-Workspace Sessions & Minimalist Studio UX (`web/` + `server/src/agent/`)
- **Seamless Background Parallelism**: Every workspace maintains its own conversation history, execution lock, pending queue, subagents, and batch jobs. Switch to Game B at any time while Game A continues reverse engineering or batch translating uninterrupted in the background.
- **Live Telemetry & Completion Alerts**: The sidebar and workspace switcher display live `Background N` badges and per-workspace pulsing phase indicators (`Thinking` / `Tool` / `Subagent` / `Translating` / `Compacting`), automatically flagging unread completions or errors with toast notifications.
- **Per-Tab Isolation & Independent Model Settings**: URL `?workspace=` parameters and tab-level session state allow multiple browser tabs to operate on different games simultaneously. API keys, providers, and toolboxes are shared globally while **active model and thinking level are scoped per workspace**.
- **Paper / Night Dual Theme & Borderless Reading Stream**: Built with React 19 + Vite + Tailwind CSS + GSAP, featuring a clean borderless reading stream, collapsible real-time thinking preview, multimodal image attachments (paste/drag-and-drop/lightbox), mid-run steering & follow-up queuing, real-time subagent observability, a right-hand Engineering Panel (telemetry, bilingual corpus editor, smoke screenshot gallery, one-click ZIP export), and a collapsible **Live Smoke Viewport**.

### 2. Deterministic VN Engines, Community v2 Adapters & OSS Toolbox (`server/src/vn/` + `adapters/`)
- **Zero-Dependency Built-In Engines & Archive Parsers**:
  - **Classic VN Archives**: Native support for **Ren'Py RPA** (`2.0`/`3.0`/`3.2`), **Kirikiri XP3** (with dummy-flag tolerance and decoy filtering), **PE+ZIP**, and **NScripter NSA**.
  - **Full RPG Maker Family**: Pure Node support for **RPG Maker MV / MZ** (nested game root discovery, `data/*.json` & `MPP_ChoiceEX` conditional choice extraction, incremental JSON patch generation, and in-memory `.rpgmvp`/`.png_` encrypted UI image bridging) as well as **RPG Maker XP / VX / VX Ace (RGSS1 / RGSS2 / RGSS3)** `.rgssad`/`.rgss2a`/`.rgss3a` decryption, unpacking, and repacking.
  - **Unity Visual Novels**: Pure Node deep fingerprint triage (Mono vs. IL2CPP, Unity version extraction, `global-metadata.dat` encryption checks, Utage / Naninovel / Fungus / Ink / Yarn framework detection, and TextMeshPro SDF vs. Legacy font diagnostics), built-in lossless roundtrip for **Naninovel `.nani`**, **Utage / generic CSV·TSV**, and **Ink `.ink.json`**, plus an isolated Python `UnityPy` headless bridge (`unity_assets.py`).
- **Community `schema: 2` Engine Adapter Ecosystem (`adapters/`)**:
  - Standardized `adapters/<name>/` contract (`adapter.json` `schema: 2` + `extract` / `build_patch` + `sha256_files` integrity + static Python AST security audit + zero-copyright synthetic roundtrip tests). Ships with **[`adapters/artemis-pfs/`](./adapters/artemis-pfs/)** for Artemis Engine `.pfs` (`pf2`/`pf6`/`pf8`) + UTF-8 Lua `.ast` streaming extraction and incremental `root.pfs.00N` overlay packaging (zero multi-GB repacking).
- **Integrated Open-Source Toolbox (`vn_oss_tool` + `vn-oss-toolbox`)**: Managed installation and local directory binding for **GARbro** (portable `garbro-mod` / `garbro-cli`, automatically skipping media packs when extracting scripts), **FreeMote PSB**, **VNTextPatch**, **unrpyc**, **rvpacker-txt-rs** (RGSS `.rxdata`/`.rvdata`/`.rvdata2` bidirectional `.txt` bridge), **AssetRipper**, **Il2CppDumper**, **alice-tools** (AliceSoft System 4), **sc3tools** (MAGES./5pb.), and optional host **UnityPy** probing; pure Node structured extraction directly ingests Artemis `.ast`, FreeMote PSB JSON, VNTextPatch JSON/JSONL, and `rvpacker_txt` with inline Ruby/rich-text merging.
- **Oracle 1 Static Gate & Atomic Delta Patching (`vn_adapter_verify` / `vn_writeback`)**: Enforces full extraction, zero-mojibake checks, variable-length target-language probe writeback/readback, neighbor-line integrity, and corpus structure audits (fragmented quotes & speaker inflation guards) before entering roster confirmation or batch translation. Writeback outputs `<workspace>/patch/`, `patch_manifest.json`, and `install_patch.bat` / `uninstall_patch.bat` with hard anti-shrinkage protection against accidental media loss.

### 3. Reverse-Engineering Subagent & Community Skills (`reverser` + `skills/`)
- **Stage 0 Knowledge-First Funnel**: Built-in zero-config multi-source `web_search` (DuckDuckGo / Bing / GitHub, with optional Tavily / Brave / Serper) and SSRF-safe `vn_re_lookup` check public specs and OSS tooling before falling back to static/dynamic analysis.
- **Static Inspection & Headless Dynamic Tracing (`vn-reverser`)**:
  - `vn_re_inspect`: Inner archive magic profiling, PE IAT inspection (font/encoding Win32 APIs), RTTI, xrefs, MSVC STL noise annotations, and neighborhood disassembly.
  - `vn_re_trace`: Runs inside a read-only hard-linked sandbox via Win32 Debug API for `io_trace`, `DR0` hardware read watchpoints, and headless multi-view `va_snapshot` (ASLR rebasing + synchronized register/stack/multi-encoding memory dumps).
- **Three-Tier Skill Discovery & Security Auditing (`skills/README.md`)**: Supports `workspace > global > repo` discovery priority; `scripts/validate-skills.mjs` audits both skill packages and `adapters/` for schema compliance, LF-normalized SHA-256 integrity, and Python AST security constraints (includes example [`skills/engine-nexas-pacf`](./skills/engine-nexas-pacf/)).

### 4. Character Roster Lock, Dual-Mode Translation, Persona QA & Optional UI Image Localization
- **Interactive Character Confirmation Form**: Automatically clusters speakers and renders an interactive in-chat confirmation form for canonical names, aliases, gender, and notes — locking immediately syncs `glossary.json` across all translation and QA stages.
- **Cloud Concurrency / Local `local_mt` Dual-Mode Translation**:
  - Cloud mode orchestrates concurrent subagent batch workers with resumable checkpoints.
  - Local mode connects to Ollama (auto-detection, managed startup, concurrency sync), LM Studio, llama.cpp, or vLLM with automatic control-code stripping/restoration, translation-memory deduplication, and on-demand cloud escalation exclusively for QA-failed lines.
- **Story-Tree & Persona-Enhanced QA (`qa_enhance`)**:
  - `vn_build_persona` builds a strictly source-only story tree (`story_tree.json` with Stage 2 tree caching and resume) and layered character profiles (`persona.json` covering first-person pronouns, speech registers, pairwise `addressMap`, and route attributes, with Stage 3 truncation recovery and non-empty gates).
  - `vn_post_qa_parallel` chunks along scene boundaries and injects `<story_context>` + **route-isolated** `<persona>` into `role-checker`; with `autoApplyFixes`, high-severity fixes pass deterministic control-code, literal-newline, and cross-line character-name anti-regression gates before atomic merge.
- **Optional UI Image Asset Localization (`vn-ui-localize`)**:
  - Opt-in workflow stage (disabled by default; runs after adaptation and before smoke testing) for rasterized Title/Config/Save-Load/Menu buttons and panels.
  - A deterministic Python pipeline handles multi-state button slicing, deduplicated consensus background plate recovery, Set-of-Mark red-box numbering, and 4× supersampled CJK rendering, while the multimodal model handles translation planning and side-by-side visual QA (automatically preserving stylized artistic title logos) and integrates with smoke testing to verify Title & Config screens.

### 5. Font Patching, Win32 Proxy DLL & Live Smoke Viewport
- **Missing-Glyph Audit & In-Place Font Patching (`vn_patch_font`)**: Audits bundled fonts (`.ttf`/`.otf`/`.ttc`), single-weight coverage, and pre-rendered glyph atlases; patches missing CJK glyphs in-place via isolated `fontTools`, fills vertical `vmtx` metrics with pre-write validation (preventing Chromium OTS / NW.js rejection), and supports codepoint remapping fallback when DLL injection is unavailable.
- **Zero-CRT Universal Win32 Proxy DLL (`server/native/win32-proxy/`)**: Supports both `x86` (PE32) and `x64` (PE32+) `version.dll` / `winmm.dll`, driven by `papercup_patch.ini` to perform runtime `CP932 → CP936 (GBK)` and `SHIFTJIS_CHARSET → GB2312_CHARSET` translation, eliminating mojibake and half-character overlap in legacy Japanese engines.
- **Built-In Live Smoke Viewport & Observation-Frame Protocol (`vn_smoke_live` + `vn_smoke_test`)**:
  - **Interactive Live Viewport**: Watch the isolated hard-linked sandbox game window directly inside the Studio Web UI via MJPEG streaming, click the canvas, send VN hotkeys (`Enter`/`Space`/`Esc`/`Ctrl`/Arrows), and attach lossless PNG screenshots to chat in one click; collapsing the panel pauses preview streaming with zero idle overhead.
  - **Auto-Settle State Machine & Anti-Cheat Acceptance**: Multimodal models drive `vn_smoke_live` with automatic frame settling, pixel-diff diagnostics, and tamper-evident `commit_report` tied to real sandbox frame ledgers (`seq`) and `patchManifestSha256`; text-only models automatically fall back to `vn_smoke_test` (with slow-start black-screen grace periods, dialogue-band pixel-diff stepping, Windows anti-sleep protection, and 6-frame multimodal visual review).

### 6. Multi-Provider Ecosystem & Precision Context Engineering
- **12+ Cloud & Local Providers**: Native support for Google AI Studio (Gemini), Anthropic (Claude), OpenAI, DeepSeek, OpenRouter, xAI (Grok), ModelScope, Volcengine Ark, SiliconFlow, Groq, Moonshot, MiniMax, and any OpenAI-compatible local gateway, with API key auto-detection, live `/models` discovery, and thinking-depth controls.
- **Model-Aware CJK Token Accounting & Three-Layer Compaction**: Uses model-family-aware CJK token estimation separating reasoning tokens from effective context usage, session-isolated token ledgers, `/compact` tool-output folding + domain summaries + workspace handoff logs for lossless long-horizon resumption.

---

## Quick Start

### Requirements

- **Node.js**: `>= 22.19.0`
- **Python 3** (recommended): Required for community/custom engine adapters & skills, `vn-reverser` analysis tools, `vn-ui-localize` image rendering, `UnityPy` bridging, and `fontTools` font patching.
- **Git** (recommended): Used for local workspace text checkpoint snapshots.
- **MSVC or MinGW-w64** (optional): Only needed if compiling the `x86` / `x64` Win32 Proxy DLL under `server/native/win32-proxy/` locally.

### One-Click Launch

```powershell
# Windows (or double-click Start-PaperCup.bat in the repository root)
.\Start-PaperCup.bat
```

```bash
# macOS / Linux
chmod +x ./start-papercup.sh
./start-papercup.sh
```

```bash
# Or via root npm scripts
npm run setup      # First run: install server & web dependencies
npm start          # Auto-checks build freshness and starts the server (default http://127.0.0.1:3100)
npm run dev        # Hot-reload development mode: server (3100) + web (5173)
```

> Useful flags: `--dev`, `--rebuild`, `--no-open`, `--port=3100`, `--workspace=E:\VisualNovels\MyGame`.

### First-Time Setup

1. Open `http://127.0.0.1:3100` in your browser and click **API Key** in the bottom-left sidebar to configure any cloud provider key (paste auto-detects the provider; environment variables via `.env` are also supported — see [.env.example](.env.example)).
2. Click the workspace selector in the top-left corner to add one or more game directories (switch freely between parallel workspaces).
3. Optionally configure in **Settings**:
   - **Local Translation (`local_mt`)**: Connect Ollama / LM Studio for high-throughput, low-cost initial translation;
   - **QA Enhancement (`qa_enhance`)**: Enable story-tree & persona post-translation QA (pairs seamlessly with local initial translation);
   - **UI Image Localization (`vn-ui-localize`)**: Enable automated rasterized Title/Config/Menu image localization and smoke verification;
   - **OSS Unpacking Toolbox**: One-click managed install or local binding for GARbro / FreeMote / VNTextPatch / unrpyc / rvpacker-txt-rs / AssetRipper / Il2CppDumper / alice-tools / sc3tools;
   - **Smoke Testing**: Configure Textractor / Locale Emulator and a vision review model, or toggle the top-right **Live Viewport** panel to watch and drive the sandboxed game directly.
4. Enter your goal in the main chat (e.g., *"Detect the engine and localize this game"*). Paper Cup will advance the pipeline automatically and pause for collaboration at key checkpoints such as character roster lock and visual smoke acceptance.

---

## Development, Build & Offline Verification

```powershell
# 1. Install dependencies
npm run setup

# 2. Typecheck, build, and run full offline test suites (zero API token usage)
npm run typecheck
npm run build
npm test

# 3. Validate community skill packs & adapters/ v2 packages (schema, SHA-256, Python AST)
node scripts/validate-skills.mjs

# 4. (Optional, Windows) Build Win32 Proxy DLLs (requires MSVC or MinGW-w64)
node server/native/win32-proxy/build.mjs --arch=all
```

---

## Project Structure

```text
paper-cup/
├── Start-PaperCup.bat          # Windows one-click launcher
├── start-papercup.sh           # macOS / Linux one-click launcher
├── package.json                # Root setup, build, test, and start scripts
├── adapters/                   # Community schema: 2 commercial engine adapters (e.g. artemis-pfs)
├── assets/                     # README showcase GIF and 1080p demo video
├── scripts/
│   ├── start.mjs               # Cross-platform launcher & build freshness checker
│   └── validate-skills.mjs     # Schema, SHA-256, and Python AST security validator for skills & adapters
├── skills/                     # Built-in self-contained engine skill packs & authoring spec
├── server/
│   ├── native/win32-proxy/     # Zero-CRT universal Win32 Proxy DLL source & build script
│   ├── bench/reverser/         # Reverser subagent synthetic benchmark suite
│   ├── src/
│   │   ├── agent/              # Multi-workspace AgentService, batch orchestration, compaction & tools
│   │   ├── api/                # Hono REST / SSE (workspace-isolated routes & Live Smoke stream)
│   │   ├── security/           # Credential isolation, archive/workspace write guards, script scanning & rollback
│   │   ├── subagents/          # SubagentManager, role definitions & built-in skills (vn-reverser / vn-oss-toolbox / vn-ui-localize)
│   │   └── vn/                 # Pure TypeScript deterministic VN core (RPA/XP3/NSA/RPG Maker/RGSS/Unity), Oracles, Persona QA, fonts & smoke
│   └── tests/                  # End-to-end, multi-workspace concurrency, contract & security invariant test suites
└── web/                        # React 19 + Vite + Tailwind CSS + GSAP Studio Web UI (with Live Smoke Viewport)
```

---

## Security Boundaries & Usage Notice

1. **Credential Isolation & Redaction**: API keys are stored strictly locally in `~/.papercup/auth.json`. Built-in tools are forbidden from reading `.env` or credential files; API responses, chat logs, and disk artifacts are scrubbed of secrets.
2. **Defense-in-Depth Tool Sandboxing**: File operations are strictly confined to the active workspace (plus explicitly allowed read-only skill/adapter roots). Inline and local scripts undergo static security scanning prior to execution to block out-of-bounds writes/deletes and host probing.
3. **Read-Only Protection for Original Game Assets**: Original game archives, executables, and fonts are safeguarded by pre-write guards, snapshot validation, and automatic rollback. Removing a workspace only unregisters it from the list and never deletes files on disk.
4. **Personal Study Notice**: This repository contains no copyrighted game assets, commercial fonts, or piracy/cracking utilities. All localization workflows, patch outputs, and reverse-engineering research features are intended solely for personal study and technical research.

---

## Acknowledgements

Paper Cup Studio builds upon the work of outstanding open-source projects and the visual novel reverse-engineering community:

### Core Agent Runtime
- **[Pi (`earendil-works/pi`)](https://github.com/earendil-works/pi)** (`@earendil-works/pi-agent-core`, `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent` by Mario Zechner, MIT License) — Powers the underlying agent event loop, unified multi-provider interface, session state management, and context compaction extensions.

### Visual Novel Reverse Engineering & Localization Open-Source Projects
- **[Dir-A](https://github.com/Dir-A)** — **[`Dir-A/Dir-A_Essays_MD`](https://github.com/Dir-A/Dir-A_Essays_MD)** & **[`Dir-A/ReVN`](https://github.com/Dir-A/ReVN)** — Systematic open-source methodology on visual novel reverse engineering (Win32 API breakpoints, hardware watchpoints, layered archive triage, instruction/text-separated writeback) and multi-engine VFS hooking, directly inspiring Paper Cup's `vn-reverser` funnel.
- **[`morkt/GARbro`](https://github.com/morkt/GARbro)** & **[`crskycode/GARbro`](https://github.com/crskycode/GARbro)** — Classic open-source visual novel archive and resource parser.
- **[`arcusmaximus/VNTranslationTools`](https://github.com/arcusmaximus/VNTranslationTools)** — Multi-engine visual novel script extraction and text insertion toolset (VNTextPatch).
- **[`UlyssesWu/FreeMote`](https://github.com/UlyssesWu/FreeMote)** — M2/E-mote PSB script and resource analysis & repacking toolkit.
- **[`CensoredUsername/unrpyc`](https://github.com/CensoredUsername/unrpyc)** — Open-source Ren'Py `.rpyc` script decompiler.
- **[`RPG-Maker-Translation-Tools/rvpacker-txt-rs`](https://github.com/RPG-Maker-Translation-Tools/rvpacker-txt-rs)** — High-performance Rust CLI for bidirectional RPG Maker (RGSS1/2/3) script and data extraction/insertion.
- **[`AssetRipper/AssetRipper`](https://github.com/AssetRipper/AssetRipper)**, **[`Perfare/Il2CppDumper`](https://github.com/Perfare/Il2CppDumper)** & **[`K0lb3/UnityPy`](https://github.com/K0lb3/UnityPy)** — Open-source ecosystem for Unity asset extraction, IL2CPP metadata analysis, and headless asset patching.
- **[`nunuhara/alice-tools`](https://github.com/nunuhara/alice-tools)** & **[`CommitteeOfZero/sc3tools`](https://github.com/CommitteeOfZero/sc3tools)** — Open-source research toolchains for AliceSoft System 4 and MAGES./5pb. SC3 engines.
- **[`regomne/chinesize`](https://github.com/regomne/chinesize)** — Classic engineering reference for visual novel localization patching, Win32 hooking, and charset adaptation.
- **[`YuriSizuku/GalgameReverse`](https://github.com/YuriSizuku/GalgameReverse)** — Community open-source collection of visual novel reverse-engineering scripts, font handling, and engine analysis references.

### Frameworks & Optional Tooling Ecosystem
- **Server & Frontend Infrastructure**: [Hono](https://github.com/honojs/hono), [TypeBox](https://github.com/sinclairzx81/typebox), [React](https://github.com/facebook/react), [Vite](https://github.com/vitejs/vite), [Tailwind CSS](https://github.com/tailwindlabs/tailwindcss), [GSAP](https://github.com/greensock/GSAP), [Lucide Icons](https://github.com/lucide-icons/lucide).
- **Optional Local Inference & Runtime Tooling**: [Ollama](https://github.com/ollama/ollama), [fontTools](https://github.com/fonttools/fonttools), [Textractor](https://github.com/Artikash/Textractor), [Locale Emulator](https://github.com/xupefei/Locale-Emulator).

---

## License

Licensed under the terms of [LICENSE](LICENSE).
