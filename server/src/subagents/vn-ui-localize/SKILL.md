---
name: vn-ui-localize
description: Generic, engine-agnostic visual novel UI image localization workflow (Title/Config/Save-Load/Menu buttons and panels) using deterministic Set-of-Mark numbered scanning, multimodal LLM translation planning, 4x supersampled CJK rendering, and visual before/after QA without guessing coordinates or colors. Trigger whenever the user asks to localize UI images, title/config/menu textures, buttons, or Japanese art/UI assets (UI图片汉化、标题/设置界面美术资源汉化、按钮图片汉化).
metadata:
  version: "1"
---

# VN UI Image Localization Playbook (`vn-ui-localize`)

Use this skill whenever the user asks to localize rasterized UI art assets (PNG/BMP/WebP buttons, tabs, title menus, config/save/load panels) from an **already-unpacked** visual novel workspace.

> **Core division of labor**: The bundled Python CLI (`scripts/ui_localize.py`) handles **100% of pixel work** deterministically (multi-state button slicing with per-row smooth plate recovery, shared-canvas & single-card notice panel background recovery, full-channel RGB+Alpha soft-halo erasure that protects adjacent kept labels, foreground/outline/glow sampling, Set-of-Mark red-box numbering, 4× supersampled CJK rendering, and side-by-side preview generation). **Your job as the multimodal model** is strictly: (1) inspect the numbered `som_sheets/*.png`, (2) write the JSON translation plan, and (3) visually QA the rendered `preview/compare_*.png`.

---

## Hard Guardrails (Never Violate)

1. **Never overwrite original game files**: Read unpacked images read-only; write intermediate working files inside `.papercup/tmp/ui_localize/` and stage final localized PNGs + manifest into `.papercup/data/vn/ui-localize/` (or `.papercup/tmp/ui_patched/` for standalone dry runs).
2. **Never hand-write custom PIL/OpenCV coordinate scripts** and **never guess pixel `(x, y)` coordinates or RGB colors**: Always drive `scripts/ui_localize.py` via its `scan` → `render` → `stage` subcommands.
3. **Require multimodal vision**: To read `som_sheets/*.png` and `preview/compare_*.png`, call the `read` tool on those image paths. If the active model does not support image input (`read` refuses images), stop immediately and tell the user to switch to a vision-capable model.
4. **Never flatten stylized title logos**: Mark hand-drawn/artistic logo graphics (e.g. `logo*.png`) as `"action": "skip_artistic_logo"` instead of replacing them with plain system fonts.
5. **Never inspect raw transparent RGBA PNGs directly or write custom preview scripts**: White or bright text on a transparent background (common in title menu buttons such as `Command_*.png` / `bt_*.png`) becomes completely invisible when multimodal encoders composite transparent PNGs onto a white background, causing false "blank plate" skips. ALWAYS run `ui_localize.py scan` first and inspect the dark-checkerboard numbered `som_sheets/*.png` outputs instead.

---

## Locating the Script

Derive `<SKILL_DIR>` from the directory containing this `SKILL.md` (shown in `<available_skills>` `<location>`), then invoke:

```bash
python "<SKILL_DIR>/scripts/ui_localize.py" <subcommand> ...
```

---

## 4-Step Workflow

### Step 1 — Locate Decrypted Unpacked UI Images & Run `scan`

1. Check `.papercup/tmp/unpacked/` (or the directory specified by the user) to find the **decrypted** UI image root (e.g. subdirectories like `title/`, `conf/`, `config/`, `save/`, `load/`, `sys/`, `ui/`, `menu/`).
   - Some archives unpack both encrypted raw blobs and decrypted folders side-by-side (e.g. `*.pfs/` vs `pfs/`). `ui_localize.py scan` automatically skips unreadable/encrypted files (`skipped_unreadable`), so if `asset_count` is 0 or `skipped_unreadable` is high, inspect sibling subdirectories under `.papercup/tmp/unpacked/` and re-run `scan` on the decrypted subfolder.
2. Run `scan`:

```bash
python "<SKILL_DIR>/scripts/ui_localize.py" scan \
  --input "<unpacked_ui_dir>" \
  --out ".papercup/tmp/ui_localize" \
  --include "title,conf"
```

- Adjust `--include` to match the user's scope (e.g. `"title,conf"`, `"title,conf,save,load"`, or omit `--include` to scan all UI subfolders up to `--max-images 60`).
- `scan` outputs:
  - `.papercup/tmp/ui_localize/manifest.json` (locked bboxes, multi-state layout, sampled per-state colors/strokes/glows)
  - `.papercup/tmp/ui_localize/regions_index.json` (compact list of all valid region IDs like `"conf/bg01.png#2"`)
  - `.papercup/tmp/ui_localize/som_sheets/*.png` (red-box numbered Set-of-Mark sheets)

### Step 2 — Inspect `som_sheets/*.png` & Write `translations.json`

1. If `.papercup/data/vn/characters.json` or `.papercup/data/vn/glossary.json` exists in the workspace, read them first so any character names or locked terms appearing in UI assets stay 100% consistent with the script translation.
2. Call the `read` tool on **every** image listed in `som_sheets` from Step 1 (including `som_zoom_*.png` 2.5× magnified region strips for fullscreen panels — always cross-check tiny characters like `左`/`右` or `上`/`下` on `som_zoom_*.png` so you never misread small glyphs!). Read `regions_index.json` if you want to double-check exact region IDs and `max_w_px`.
3. Write `.papercup/tmp/ui_localize/translations.json` using the `write` tool:

```json
{
  "schema": 1,
  "font_style": "sans",
  "items": [
    { "id": "title/bt_start.png#1", "action": "keep", "src": "START" },
    { "id": "title/bt_start.png#2", "action": "translate", "src": "スタート", "zh": "开始游戏" },
    { "id": "title/logo_trial.png#1", "action": "skip_artistic_logo", "src": "Game Title Logo", "note": "Artistic title logo kept intact" },
    { "id": "conf/bt_window.png#1", "action": "translate", "src": "ウィンドウ", "zh": "窗口" },
    { "id": "conf/bg01.png#2", "action": "translate", "src": "画面モード", "zh": "画面模式" }
  ]
}
```

#### Decision Rules for Each Numbered Region (`<file>#<n>`)

- **`action: "translate"`**: All Japanese UI text (kanji/kana labels, button captions, tooltips, shortcuts, option descriptions).
  - Keep translations **concise and idiomatic** for visual novel UI (typically 2–6 Chinese characters for buttons/tabs, matching the original length so text never squeezes).
  - If the boxed Japanese label starts with a bullet/prefix symbol (such as `• ` or `※`), preserve that exact prefix in `"zh"` (e.g. `• 左クリック` → `• 左键单击`) so visual style stays consistent with neighboring kept items.
  - Common VN UI conventions:
    - `スタート` / `はじめから` → `开始游戏`
    - `コンティニュー` / `つづきから` → `继续游戏`
    - `ロード` → `读取存档` (`セーブ` → `保存进度`)
    - `環境設定` / `コンフィグ` → `环境设置` (`基本設定` → `基本设置`, `サウンド` → `声音设置`, `ガイド` → `操作指南`)
    - `エクストラ` / `おまけ` → `特典鉴赏`
    - `ゲーム終了` → `结束游戏`
    - `タイトル画面に戻る` / `タイトルに戻る` → `返回标题画面` / `返回标题`
    - `前の画面に戻る` → `返回上一画面`
    - `環境設定の初期化` → `恢复默认设置`
    - `ウィンドウ` → `窗口` / `全画面` → `全屏`
    - `画面モード` → `画面模式` / `テキスト速度` → `文字速度` / `オートモード速度` → `自动播放速度` / `ウィンドウ濃度` → `对话框透明度`
    - `既読文章の色変え` → `已读文本变色` / `未読でもスキップ` → `允许跳过未读`
    - `効果音` → `音效` / `ボイス` → `语音` / `マスター` → `主音量`
- **`action: "keep"`**: Pure English headers (`START`, `CONFIG`, `LOAD`, `SAVE`, `EXIT`, `BGM`, `MUTE`, `ON`, `OFF`, `Space`, `Ctrl`, `Esc`, `F1..F12`), pure numbers (`0%`, `100%`), or pure icons/sliders/empty decorative boxes. (Only translate English headers if the user explicitly asks to translate English UI too.)
- **`action: "skip_artistic_logo"`**: Stylized game title logos, banners, or ornate calligraphy graphics.
- **Optional per-region fine-tuning fields** (only add during QA refinement if needed):
  - `"font_scale"`: float (default `1.0`, e.g. `0.85` if slightly too large, `1.1` if slightly small)
  - `"dx"`, `"dy"`: integer pixel offset (default `0`)
  - `"align"`: `"left" | "center" | "right"`
  - `"vertical"`: `true` for vertical Japanese button text
- **`font_style`** (top-level): `"sans"` (default, modern/clean VN UI), `"serif"` (classical/traditional VN UI), or `"round"` (cute/soft rounded UI).

### Step 3 — Run Deterministic `render`

```bash
python "<SKILL_DIR>/scripts/ui_localize.py" render \
  --work ".papercup/tmp/ui_localize" \
  --plan ".papercup/tmp/ui_localize/translations.json"
```

Inspect the JSON stdout (and `.papercup/tmp/ui_localize/render_report.json`):
- Verify `rendered_count > 0` and `warnings` is empty (if `warnings` mentions unknown region IDs, fix the typos in `translations.json` and re-run `render`).
- If `compressed_regions` is non-empty, consider shortening those Chinese strings so they breathe cleanly.

### Step 4 — Visual QA & Isolated `stage`

1. Call the `read` tool on **every** preview board in `preview_images` (`preview/compare_buttons_*.png` and `preview/compare_panel_*.png`).
2. Check each rendered asset side-by-side against the Japanese original:
   - Are all Japanese target regions translated accurately (no mistranslated/swapped IDs, no leftover Japanese characters)?
   - Are all multi-state button frames (normal / hover / selected / disabled) consistent in position, color, and plate background?
   - Is any text clipped, overlapping adjacent elements, or visibly oversized/undersized?
3. If you spot any issue, edit `.papercup/tmp/ui_localize/translations.json` (fix ID / shorten `zh` / tune `font_scale`, `dx`, `dy`) and re-run `render` + re-check the affected preview image (**maximum 2 refinement rounds**).
4. Once visual QA passes, stage the localized PNGs and emit Paper Cup's persistent UI localization manifest so `vn_adapter_verify`, `build_patch`, `vn_writeback`, and `vn_smoke_test` automatically bundle and verify them (set `--install-prefix` to the game-root relative path prefix matching the unpacked archive layout, e.g. `pc/ja` when UI files live at `<unpacked_root>/pc/ja/title/*.png`, or omit `--install-prefix` if UI folders live directly at the archive root):

```bash
python "<SKILL_DIR>/scripts/ui_localize.py" stage \
  --work ".papercup/tmp/ui_localize" \
  --dest ".papercup/data/vn/ui-localize/files" \
  --install-prefix "<game_root_prefix_if_any>" \
  --manifest-out ".papercup/data/vn/ui-localize/manifest.json"
```

   - If you run multiple `scan`/`render` batches (e.g. different `font_style` presets for cards vs. nameplates), pass `--append` on subsequent `stage` calls to merge into the existing `manifest.json` by `install_rel` without hand-writing a merge script.

5. Present a concise final summary to the user listing:
   - Total localized UI image files and translated regions
   - Persistent manifest & staged output path (`.papercup/data/vn/ui-localize/manifest.json`, `.papercup/data/vn/ui-localize/files/`) and comparison preview paths (`.papercup/tmp/ui_localize/preview/`)
   - Any skipped artistic logos (`skipped_artistic_logos`) or untouchable portrait-overlaid labels needing manual editing
   - Confirm that zero original game files were modified, and proceed to `vn_smoke_test` / `vn_adapter_verify(runSmoke=true)` (which automatically verifies both Title and Config screens when `ui_localize.verifyInSmoke` is enabled).
