---
name: catsystem2-kif
description: CatSystem2 (.int KIF plain/Blowfish+MT archives, .cst CatScene bytecode, .fes UI layout scripts, and multi-frame HG-3 image codec) streaming extractor and delta patch builder.
---

# CatSystem2 (`catsystem2-kif`) v2 GameAdapter

## Supported Formats

- **Archives (`kif_codec.py`)**: CatSystem2 KIF `.int` archives:
  - Unencrypted KIF (`0x20`-byte and `0x40`-byte filename tables).
  - Blowfish + Mersenne Twister encrypted KIF (`__key__.dat` header).
  - Automatic PE resource passphrase discovery (`V_CODE2/DATA` + `KEY_CODE/KEY` XOR `0xCD`, default `"windmill"`) plus fallback `<v_code>` parsing from `config/startup.xml` and optional `PAPERCUP_CS2_VCODE` environment override — zero hardcoded keys.
- **Scenario Scripts (`cst_codec.py`)**: CatScene `.cst` zlib-compressed bytecode (`0x20` dialogue, `0x21` speaker names deduplicated globally while preserving `＠voice_alias` suffixes, `0x30` choice commands).
- **UI Layout Scripts (`fes_codec.py`)**: `.fes` zlib-compressed layout scripts (extracting only user-visible display directives such as `str[...]`, `messagebox`, `mes`; skipping `dbgstr`/`dbtstr` debug strings).
- **Multi-Frame Images (`hg3_codec.py`)**: Pure-Python `HG-3` multi-frame decoder and lossless `img0000` encoder (`unpack` / `repack` CLI + library) for localizing rasterized UI atlases (`sys_title*.hg3`, `sys_config*.hg3`) into standard PNGs and re-encoding back to valid `HG-3`.

## Extraction & Patch Strategy

1. **Streaming Extraction (`extract.py`)**:
   - Auto-locates the `.int` directory (supports both root and nested `setup/` layouts) and scans only script-bearing `.int` archives (never unpacks multi-hundred-MB voice/CG archives).
   - Strictly decodes source corpus in `cp932` during `PAPERCUP_EXTRACT_MODE=source`, and decodes patched archives with target encoding (`gb18030` or `cp932` + inverse `PAPERCUP_CHAR_REMAP_PATH`) during `verify_readback`.
2. **Delta Patching (`build_patch.py`)**:
   - Rebuilds only modified script `.int` archives (typically ~1 MB `scene.int` / `fes.int`), preserving original KIF encryption and `vcode`.
   - **Path A (default for `zh-CN`)**: Transcodes patched `.cst` archives uniformly to `gb18030`, updates `config/startup.xml` font face to `Microsoft YaHei` when present, and emits `papercup_patch.ini` + `hook` metadata (`win32_proxy`, `codepage=54936`, `charset=134`) so both translated Chinese and untouched Japanese render cleanly.
   - **Path B (automatic when `PAPERCUP_CHAR_REMAP_PATH` is set)**: Encodes modified strings via CP932 fullwidth slot remapping without requiring a codepage hook.
3. **Optional HG-3 UI Image Workflow**:
   - Extract all frames of a target `.hg3` to PNG: `python "<adapter_dir>/hg3_codec.py" unpack "<in.hg3>" "<png_dir>"`
   - Localize PNG frames via `vn-ui-localize`, then re-encode losslessly back into `.hg3`: `python "<adapter_dir>/hg3_codec.py" repack "<orig.hg3>" "<png_dir>" "<out.hg3>"`

## Verification

Run the zero-copyright synthetic roundtrip fixture:

```bash
python adapters/catsystem2-kif/test_fixture.py
```
