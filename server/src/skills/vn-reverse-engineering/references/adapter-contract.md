# GameAdapter v2 契约与 Shift-JIS 编码规范

Paper Cup v2 `GameAdapter` 适配器包的权威编写参考规范。

## 1. 目录与配置规则

- **工作区适配器目录**：`.papercup/adapters/<name>/adapter.json`
  - `<name>` 必须满足正则 `^[a-z0-9]+(?:-[a-z0-9]+)*$`（小写字母、数字与连字符）。
  - **严禁**创建顶层 `<workspace>/adapters/` 目录（三层扫描器仅读取 `<workspace>/.papercup/adapters/`、`<homeDir>/adapters/` 与 `<repo>/adapters/`）。
  - **严禁**在 `papercup.toml` 中杜撰 `[vn.adapter]` 配置节。
- 开发期间，`.papercup/adapters/<name>/` 下的工作区适配器可自由编辑（无 SHA-256 写锁）。通过 `vn_adapter_promote` 晋升至全局/仓库层级时，系统会生成并在全局/仓库层校验 `sha256_files`。

## 2. 最小合法 `adapter.json` 模板（`schema: 2`）

- **必须**使用 `"schema": 2`（**不是** `"schema_version"`）。
- **必须**同时定义 `"extract": { "command": [...] }` 与 `"build_patch": { "command": [...] }`，且二者均为包含非空字符串数组 `command` 的对象（**不是**纯字符串）。

```json
{
  "schema": 2,
  "name": "my-engine",
  "engine": "my-engine",
  "description": "Extract and build localization patch for MyEngine",
  "match": {
    "extensions": [".arc", ".dat"],
    "magic_hex": "4D59454E",
    "magic_offset": 0
  },
  "extract": {
    "command": ["{python}", "{adapter_dir}/adapter.py", "extract", "{game_dir}", "{out_corpus}"]
  },
  "build_patch": {
    "command": ["{python}", "{adapter_dir}/adapter.py", "build_patch", "{game_dir}", "{translated_jsonl}", "{out_patch_dir}"]
  },
  "control_pattern": "\\\\n|\\[[^\\]]+\\]",
  "default_exe": "Game.exe",
  "script_overlay_mode": "loose_files",
  "ui_asset_mode": "platform_loose"
}
```

`adapter.json` 可选声明式匹配与交付能力字段：
- `match`：支持单个规则对象，或由多个备选规则对象组成的非空数组（OR 匹配，适用于同时支持封包态与散文件态的引擎；单条规则内部字段为 AND 关系，支持 `extensions`、`filenames`、`magic_hex`、`magic_hex_any`、`magic_offset`、`companion_files`、`priority`）。
- `script_overlay_mode`：`"loose_files"`（默认，引擎读取散文件脚本覆盖）| `"archive_overlay"`（增量覆盖封包，如 `root.pfs.NNN` / `dataN.pack` / `patch.xp3`）| `"replace_archive"`（重建修改后的原始封包，如 `scene.int` / `.pac`）。冒烟工具链据此判断散文件 `sceneJumpOverlay` 是否直接生效，或应走 `preTranslateProbe` / 封包覆盖路径。
- `ui_asset_mode`：`"platform_loose"`（默认，Paper Cup 将暂存的 UI 美术资产按散文件合并）| `"adapter_packed"`（由适配器自行将暂存 UI 美术打包进引擎封包/专用编码格式，并在清单中上报 `ui_localize_handled: true`）。

## 3. 命令占位符（`execFile`，`shell: false`）

命令一律通过 `execFile` 直接执行（不经过 Shell）。`command` 数组元素支持以下占位符：

| 占位符 | 含义 | 可用阶段 |
|---|---|---|
| `{python}` | 已配置的 Python 可执行文件路径 | `extract`, `build_patch` |
| `{adapter_dir}` | 包含 `adapter.json` 的绝对目录路径 | `extract`, `build_patch` |
| `{tools_dir}` | 全局开源工具缓存目录（`~/.papercup/tools`） | `extract`, `build_patch` |
| `{game_dir}` | 目标游戏目录（或在 Oracle 1 中为纯净沙箱视图） | `extract`, `build_patch` |
| `{out_corpus}` | 提取输出 JSONL 语料文件路径 | `extract` |
| `{translated_jsonl}` | 包含已翻译行的输入 JSONL 路径 | `build_patch` |
| `{out_patch_dir}` | 生成补丁包的输出目录（`patch/`） | `build_patch` |

## 4. 环境变量协议

| 环境变量 | 取值 / 格式 | 语义说明 |
|---|---|---|
| `PAPERCUP_EXTRACT_MODE` | `source` \| `verify_readback` | 工作区提取与 Oracle 1 Pass 1 为 `source`；Oracle 1 Pass 2 应用探针补丁后回读时为 `verify_readback`。 |
| `PAPERCUP_VERIFY_PATCHED_FILES` | `install_rel` 字符串组成的 JSON 数组 | 仅在 `verify_readback` 模式下提供；列出本次探针补丁修改的文件，使 `extract` 仅对这些已修补目标按目标编码解码。 |
| `PAPERCUP_TARGET_ENCODING` | 如 `gbk`、`utf-8`、`utf-16le-bom`、`cp932` | `[vn.patch]` 中配置的目标补丁编码（非 `auto` 时提供）。 |
| `PAPERCUP_CHAR_REMAP_PATH` | `char_remap.json` 文件路径 | 当调用 `vn_patch_font(remapMode="sjis_fullwidth_slots")` 生成映射表后，在 `build_patch`（及 `verify_readback`）阶段自动设置；读取方式为 `json.load(f).get("char_map", {})`。 |
| `PAPERCUP_FONT_FAMILY` | 字体族名称字符串（如 `PCupFont`） | 在 `build_patch` 阶段自动从 `.papercup/data/vn/fonts/manifest.json`（`private_family` / `family_name`）读取并设置，供适配器更新引擎字体配置（如 `startup.xml`），避免硬编码 `Microsoft YaHei`。 |
| `PAPERCUP_UI_LOCALIZE_MANIFEST` | `.papercup/data/vn/ui-localize/manifest.json` 路径 | 始终提供；供 `ui_asset_mode="adapter_packed"` 的适配器读取暂存的汉化 UI 美术清单并打入引擎封包（消费后在 `patch_manifest.json` 上报 `ui_localize_handled` / `ui_localize_consumed`）。 |
| `PAPERCUP_GAME_ROOT_REL` | 相对工作区根目录的游戏子目录 POSIX 路径 | 当游戏位于嵌套子目录时提供（工作区根目录时为空/未设置），供 `build_patch` 正确对齐 `install_rel` 前缀。 |
| `PAPERCUP_WORKSPACE` | 工作区根目录路径 | 始终提供（只读上下文；Oracle 1 `extract` 期间指向隔离的临时工作区）。 |
| `PAPERCUP_ADAPTER_DIR` | 适配器目录路径 | 始终提供。 |
| `PAPERCUP_TOOLS_DIR` | 全局 `~/.papercup/tools` 路径 | 始终提供。 |
| `PAPERCUP_PYTHON` | Python 可执行文件路径 | 始终提供。 |
| `PAPERCUP_WIN32_PROXY_DIR` | Win32 Proxy DLL `bin/` 目录（如已构建） | 可用时提供。 |
| `PAPERCUP_FONT_PATCH_SCRIPT` | `patch_font.py` 脚本路径 | 可用时提供。 |
| `PAPERCUP_SCENE_JUMP_OVERLAY_DIR` | 工作区本地场景直跳覆盖目录（如 `.papercup/tmp/scene-jump`） | **仅限冒烟阶段**（仅在冒烟探针构建显式传入 `sceneJumpOverlayDir` 的 `build_patch` 阶段设置；正式 `vn_adapter_run(action="build_patch")` / `vn_writeback` / `vn_release` 期间**绝不**设置）。封包型适配器（`archive_overlay` / `replace_archive`）应将该目录下匹配的文件打入冒烟覆盖封包，并在 `patch_manifest.json` 中输出 `scene_jump_overlay_handled` / `scene_jump_overlay_consumed`。 |

## 5. `extract` JSONL 输出契约与 `build_patch` `patch_manifest.json` 契约

### `extract` -> `{out_corpus}`（UTF-8 JSONL，每行一个 JSON 对象）

- **副作用隔离**：`extract` 必须**只**写入 `{out_corpus}`，**绝不可**写入或修改 `$PAPERCUP_WORKSPACE/.papercup/data/build/`（尤其是在 `PAPERCUP_EXTRACT_MODE=verify_readback` 期间）。由 Paper Cup 平台自身负责把 `{out_corpus}` 导入 `.papercup/data/build/`。

每行必填字段：
- `id`：唯一非空字符串
- `file`：相对工作区/游戏目录的 POSIX 路径（如 `a/b.txt`）
- `line`：正整数 `>= 1`（不能填字节偏移）
- `kind`：`say` | `system` | `choice` | `name` | `button` | `menu`（或 `scenario` / `ui`）
- `source`：非空单行字符串（内部换行须转义为 `\n`；不得含原始 NUL/控制字符垃圾）
- 可选字段：`speaker`（字符串）、`track`（`"scenario"` | `"ui"`，默认 `kind === "say"` 归为 `"scenario"`，其余归为 `"ui"`）。
- **可选 `stdout` 结构化摘要（`extractMeta`）**：`extract` 可向 `stdout` 输出单行 JSON 摘要对象（例如 `{"script_dialect": "...", "archive_fonts": [...], "archive_bitmap_fonts": [...]}`），Paper Cup 会在 `vn_adapter_verify` 与 `vn_adapter_run(action="extract")` 中自动透传为 `extractMeta`，并在存在 `archive_fonts` / `archive_bitmap_fonts` 时主动提醒字体核查。

### `build_patch` -> `{out_patch_dir}`

- 将变更后的交付产物写入 `{out_patch_dir}/files/<install_rel>`（或散文件/Hook 产物；**绝不**直接修改 `{game_dir}`）。
- 写出 `{out_patch_dir}/patch_manifest.json`：
  ```json
  {
    "schema": 1,
    "format": "papercup-delta-patch",
    "engine": "my-engine",
    "artifacts": [
      {
        "kind": "replace_file",
        "patch_rel": "files/script/01.bin",
        "install_rel": "script/01.bin",
        "action": "replace",
        "sha256": "<lowercase-64-hex>",
        "bytes": 12345
      }
    ]
  }
  ```
- `"format"` 必须为 `"papercup-delta-patch"`（省略 `format` 时会在内存中兼容归一化；传入其他任意非空字符串都会被拒绝）。
- `"bytes"` 是标准的产物体积字节数字段（兼容旧字段 `"size_bytes"`）。
- `action` 取值为 `"replace"`（覆盖既有游戏文件，安装时自动备份至 `.papercup_backup/`）或 `"add"`（新增文件，如 `patch.xp3`、`version.dll`、`papercup_patch.ini`、`papercup_font.ttf`）。
- 若省略 `install_patch.bat` / `uninstall_patch.bat`，Paper Cup 会根据 `patch_manifest.json` 自动生成。
- **容器原地增量修补（`container_patches[]`，杜绝整包膨胀与 `.bak` 磁盘翻倍）**：
  - 对于不支持原生散文件/增量覆盖的巨型单体封包（如 Electron `resources/app.asar` 或大型专有容器），仅在 `{out_patch_dir}/files/...` 输出 KB 级变更载荷，并在 `patch_manifest.json` 中声明 `container_patches[]`（当 `container_patches` 非空时，`artifacts` 可以为 `[]`）：
    ```json
    {
      "schema": 1,
      "format": "papercup-delta-patch",
      "engine": "electron-asar",
      "artifacts": [],
      "container_patches": [
        {
          "target_rel": "resources/app.asar",
          "format": "asar",
          "entries": [
            {
              "patch_rel": "files/asar/data/scenario/01.ks",
              "entry_path": "data/scenario/01.ks",
              "action": "replace",
              "sha256": "<lowercase-64-hex>",
              "bytes": 12345
            }
          ]
        }
      ]
    }
    ```
  - 支持的 `format` 取值：
    - `"asar"`：内置流式 Chromium-Pickle + UTF-8 JSON ASAR 编解码器（Oracle 1 / 冒烟沙箱使用纯 TS 执行，面向终端用户的 Windows PowerShell 5.1+ 自动生成零依赖纯 ASCII `patch_containers.ps1`）。若原头存在 4 MiB SHA-256 `integrity` 块会自动重算，仅将原始头与首次改动的被替换条目字节备份至 `.papercup_backup/container_entries/<id>/`，检查磁盘剩余空间后通过 `.tmp` 原子替换，卸载时逐字节无损还原。对于原 ASAR 头中标记为 `"unpacked": true` 的条目，须按普通 `artifacts[]`（`<target>.unpacked/<entry_path>`）方式修补。
    - `"custom"`：需提供 `patcher_rel`（相对补丁目录的 `.ps1` 脚本）以及可选/受校验的 `patcher_sha256`。调用约定为：`& <patcher.ps1> -Action apply|restore -GameDir <abs> -PatchDir <abs> -TargetRel <rel> -BackupDir <abs> -SpecPath <abs_json>`。
  - **Oracle 1 防膨胀硬门禁**：对 `container_patches[]`，Oracle 1 会完整执行“安装 → 幂等重复安装 → 逐字节无损卸载还原”，并**拒绝**在 `.papercup_backup/` 内产生任何整包 `.bak` 或完整容器副本。
- **可选能力接管与运行时 Hook 字段**：
  - `hook`：可选对象（如 `{ "needed": true, "mode": "win32_proxy", "codepage": 936, "charset": 134, ... }`），由 `RuntimeAssembler` 自动补齐 Win32 Proxy DLL 与 `papercup_patch.ini`。
  - `ui_localize_handled` / `ui_localize_consumed`：由 `ui_asset_mode="adapter_packed"` 的适配器声明已打包消费的 UI 美术资产，避免平台重复按散文件复制。
  - `fonts_handled` / `fonts_consumed`：由自行打包封包内置/子集字体的适配器声明已消费的 `.papercup/data/vn/fonts/manifest.json` 条目。
- **仅限冒烟的封包场景直跳字段**（仅在冒烟探针构建显式设置了 `PAPERCUP_SCENE_JUMP_OVERLAY_DIR` 时输出）：
  - `scene_jump_overlay_handled`：当 `PAPERCUP_SCENE_JUMP_OVERLAY_DIR` 内的**全部**文件均已打入冒烟覆盖封包时置为 `true`（冒烟沙箱将跳过冗余的散文件复制）。
  - `scene_jump_overlay_consumed`：已打入封包的相对 `PAPERCUP_SCENE_JUMP_OVERLAY_DIR` POSIX 路径排序数组；其余未被消费的文件（如存档文件）仍会由冒烟沙箱按散文件叠加。

### 打包 `vn_patch_font` 暂存字体（`.papercup/data/vn/fonts/manifest.json`）

当 `vn_patch_font` 暂存了修补字体后，会在工作区（`PAPERCUP_WORKSPACE` 或 `{game_dir}`）写入 `.papercup/data/vn/fonts/manifest.json`：

```json
{
  "schema": 1,
  "entries": [
    {
      "install_rel": "font/NotoSansJP-Medium.ttf",
      "patched_rel": "files/font/NotoSansJP-Medium.ttf",
      "sha256": "<lowercase-64-hex>",
      "bytes": 6466560
    }
  ]
}
```

- **严格 Schema 规则**：`build_patch` **必须**读取 `data["entries"]`（**不是** `files` 或 `artifacts`），从 `<workspace>/.papercup/data/vn/fonts/<entry["patched_rel"]>` 解析每个源字体文件，复制到 `{out_patch_dir}/files/<entry["install_rel"]>`，并在 `patch_manifest.json` 中登记（`kind: "file"`、`patch_rel: "files/<install_rel>"`、`install_rel`、`action: "add"` 或 `"replace"`、`origin: "font"`）。
- **多字重完备性规则**：务必枚举游戏封包/配置中引用的全部字重与字形变体（如 Regular、Medium、Bold），并通过 `vn_patch_font` 逐一修补，避免加粗/强调 UI 或对白回退为豆腐块。

## 6. 最小 Python 适配器骨架（严格 `PAPERCUP_EXTRACT_MODE` 铁律）

**铁律**：当 `PAPERCUP_EXTRACT_MODE == "source"`（日文/原版游戏的默认模式）时，**必须**只用游戏真实的原始编码解码（如 `cp932` 或 `utf-8`）。**严禁对日文原版尝试 `gbk` 双解码来猜编码**（用 GBK 去解合法 Shift-JIS 会把假名/日文汉字毁成看似合理的中文乱码！）。仅在 `verify_readback` 模式下，对已修补文件使用 `PAPERCUP_TARGET_ENCODING` 对称解码。

```python
import hashlib, json, os, sys
from pathlib import Path

def sha256_file(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()

def extract(game_dir: Path, out_corpus: Path) -> None:
    mode = os.environ.get("PAPERCUP_EXTRACT_MODE", "source")
    target_enc = os.environ.get("PAPERCUP_TARGET_ENCODING", "gbk")
    patched_files = set(json.loads(os.environ.get("PAPERCUP_VERIFY_PATCHED_FILES", "[]")))
    rows = []
    for p in sorted(game_dir.rglob("*.txt")):
        rel = p.relative_to(game_dir).as_posix()
        # 严格规则：source 模式始终使用游戏原始编码；verify_readback 仅对已修补文件使用 target_enc。
        enc = target_enc if (mode == "verify_readback" and rel in patched_files and target_enc != "cp932") else "cp932"
        text = p.read_bytes().decode(enc)
        for idx, line in enumerate(text.splitlines(), 1):
            if line.strip():
                rows.append({"id": f"{rel}:{idx}", "file": rel, "line": idx, "kind": "say", "source": line})
    out_corpus.parent.mkdir(parents=True, exist_ok=True)
    out_corpus.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n", encoding="utf-8")

def build_patch(game_dir: Path, translated_jsonl: Path, out_patch_dir: Path) -> None:
    remap_path = os.environ.get("PAPERCUP_CHAR_REMAP_PATH")
    char_map = json.loads(Path(remap_path).read_text("utf-8")).get("char_map", {}) if remap_path and Path(remap_path).exists() else {}
    target_enc = os.environ.get("PAPERCUP_TARGET_ENCODING", "gbk")
    by_file = {}
    for raw in translated_jsonl.read_text("utf-8").splitlines():
        if not raw.strip():
            continue
        row = json.loads(raw)
        txt = "".join(char_map.get(c, c) for c in (row.get("target") or row["source"]))
        by_file.setdefault(row["file"], {})[int(row["line"])] = txt
    artifacts = []
    for rel, edits in sorted(by_file.items()):
        orig_lines = (game_dir / rel).read_bytes().decode("cp932").splitlines()
        for ln, txt in edits.items():
            orig_lines[ln - 1] = txt
        dst = out_patch_dir / "files" / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_bytes(("\r\n".join(orig_lines) + "\r\n").encode(target_enc))
        artifacts.append({
            "kind": "replace_file",
            "patch_rel": f"files/{rel}",
            "install_rel": rel,
            "action": "replace",
            "sha256": sha256_file(dst),
            "bytes": dst.stat().st_size,
        })
    (out_patch_dir / "patch_manifest.json").write_text(
        json.dumps(
            {"schema": 1, "format": "papercup-delta-patch", "engine": "my-engine", "artifacts": artifacts},
            ensure_ascii=False,
            indent=2,
        ) + "\n",
        encoding="utf-8",
    )

if __name__ == "__main__":
    cmd = sys.argv[1]
    if cmd == "extract":
        extract(Path(sys.argv[2]), Path(sys.argv[3]))
    elif cmd == "build_patch":
        build_patch(Path(sys.argv[2]), Path(sys.argv[3]), Path(sys.argv[4]))
```

## 7. Shift-JIS 老引擎三路编码决策树

当脚本为 Shift-JIS（`cp932`）或可执行文件在运行时强制执行 `SHIFTJIS_CHARSET`（`0x80`）/ CP932 字节步进时，根据 PE 审计结果（`vn_re_inspect` / `vn_re_trace`）选择匹配路径：

- **路径 A — 纯 GBK（`cp936`）+ Win32 Proxy Hook（`codepage=936, charset=134`）**：
  - 适用条件：引擎将 DBCS/字体处理委托给 Win32 API（`CreateFont*`、`EnumFontFamiliesEx*`、`MultiByteToWideChar`、`WideCharToMultiByte`、`IsDBCSLeadByte*`），且不存在会截断 GBK `0xA1–0xFE` 的自定义硬编码 Shift-JIS 字节范围判断分支。
  - 产物：输出 GBK 文本 + `papercup_patch.ini`（`codepage=936`、`charset=134`）+ Win32 Proxy DLL（`version.dll` / `winmm.dll`）。
- **路径 B — 纯 Shift-JIS 字节壳 + `vn_patch_font(remapMode="sjis_fullwidth_slots")`**：
  - 适用条件：专用于引擎**硬编码 `IsSJISLeadByte`（`0x81–0x9F` / `0xE0–0xFC`）**按双字节步进、同时将 **`0xA1–0xDF` 当作单字节半角片假名**处理（会导致 GBK 字节被拦腰截断或乱码）的场景，或明确要求零 DLL 交付的场景。
  - 实现：通过 `PAPERCUP_CHAR_REMAP_PATH`（`data["char_map"]`）保持脚本字节始终是合法 CP932。适配器仅负责静态内容写回（并在设置了 `PAPERCUP_FONT_FAMILY` 时更新引擎字体配置）。
  - **统一构建后 `RuntimeAssembler`**：当 `.papercup/data/vn/fonts/manifest.json` 暂存了带 `requires_proxy_load=true` 的私有字体时，Paper Cup 在 `build_patch` 后会自动运行 `RuntimeAssembler`：
    - **路径 B**（`hook.needed !== true`）：自动装配匹配架构的 Proxy DLL（`version.dll` / `winmm.dll`）+ 纯字体加载模式的 `papercup_patch.ini`（`codepage=0`、`charset=128`、`font_name=<private_family>`、`font_file=<rel_font>`、`force_font_name=1`、`enable_width_compat=0`），并记录 `hook.mode = "win32_proxy_font_only"`，保持原样 CP932 解码（`hookCp=FALSE`、`hookWidth=FALSE`、`hookGdi=TRUE`）。
    - **路径 A**（`hook.needed === true`）：干净地把 `font_file`、`font_name=<private_family>` 与 `force_font_name=1` 合并写入 `papercup_patch.ini`，不覆盖适配器自身的 `codepage`/`charset`，若缺少 Proxy DLL 则自动补齐打包。
- **路径 C — 结构化 JIS + GBK 混合**：
  - 适用条件：脚本容器内部将 Shift-JIS 语法分隔符/命令/控制标点（`「」`、`『』`、全角括号、命令 Token）与对白文本交错混排。
  - 实现：保持外层语法/命令/控制标点为 CP932 字节，仅对白/显示文本载荷按路径 A（Proxy Hook）或路径 B（`sjis_fullwidth_slots` 字符重映射）编码。

## 8. 适配器常见避坑指南

- **Windows `.bat` 脚本严禁使用 Unix heredoc**：生成的任何 `install_patch.bat` / `uninstall_patch.bat`（或辅助批处理脚本）都**绝不可**使用 Unix Shell heredoc（`<<EOF` / `<<'EOF'`），它们在 Windows `cmd.exe` 下会直接失败。请使用原生 `cmd.exe` 命令（`copy`、`move`、`del`、`if exist`）或单行调用（或直接让 Paper Cup 根据 `patch_manifest.json` 自动生成 `.bat`）。
- **多槽位人名结构必须保留内部索引键**：当引擎在多槽位记录中存储说话人名（例如：内部语音/角色查找键槽位 + 显示名称槽位）时，**绝不可**覆盖内部查找键槽位——只提取并修补显示名称槽位，确保语音播放与脚本绑定完好无损。
- **内联注音/富文本碎片合并为整句单元**：当脚本 AST 或标签数组因内联注音（ruby/furigana）、字体、颜色或等待标签（含带属性标签表如 `{"ruby", text="..."}` 或 `{"font", size=24}`）将同一句台词拆散时，必须将同一句发言的全部碎片合并为一条完整通顺的行——绝不把 ASCII 标签名泄漏进 `source`，也绝不将破碎半句拆成多行输出。

## 9. 实操核对清单（Extends、字体、双轨冒烟与 UI 止损）

### 9.1 扩展内置引擎（`extends` 组合）
- 当 `vn_detect` 在标准引擎（`rpgmaker-mv`、`rpgmaker-mz` 等）基础上明确报告未覆盖的**主剧情/核心脚本文件**（如 `uncovered_custom_json` 或厂商插件数据表），或用户明确要求扩展覆盖时，在 `.papercup/adapters/<name>/adapter.json` 创建声明 `"extends": "<base-engine>"` 的轻量工作区适配器，无需重写基础引擎解析器。
- `extract` 脚本消费 `PAPERCUP_BASE_CORPUS`，仅输出新增行、覆写行或 `{"id": "...", "_exclude": true}` 剔除项。
- `build_patch` 脚本消费 `PAPERCUP_BASE_PATCH_DIR`，仅将自定义文件的增量产物叠加输出到 `{out_patch_dir}`。
- **范围止损**：一旦既有基础适配器已通过 Oracle 1 + 双轨冒烟（`boot` + `direct_scene`），且 UI 美术汉化未开启（或用户未要求），**严禁自发编写推测性的 UI/配置表 `extends` 适配器**——立即推进至 `vn_adapter_run(action="extract")` -> `vn_extract_roster` -> `vn_request_character_confirmation`。

### 9.2 字体回退、子集化与预渲染缓存核对清单
- **像素/风格化字体（RPG Maker MV/MZ / Web 运行时）**：优先使用 `vn_patch_font(mode="subset", familyName="PaperCupZh")` 生成轻量静态中文字体子集并接入引擎 CSS/字体回退链，不要粗暴地把 `simhei` 强行合入像素艺术字体覆盖原字形。
- **带捆绑 TTF/OTF/TTC 的原生引擎**：枚举游戏引用的**全部**字重与样式（Regular、Medium、Bold、Italic），并排查是否存在预渲染位图/图集缓存（`.tft`、`_font_cache`、`*font_atlas*`、`.fnt`）。对全部引用字重一致地执行 `merge_inplace` 或 `remap_sjis`（`remapMode="sjis_fullwidth_slots"`），确认 `build_patch` 正确打包 `.papercup/data/vn/fonts/manifest.json` 中的 `data["entries"][].install_rel`，且绝不手工复制系统字体到游戏根目录。
- **探针文本要求**：每条中文冒烟探针都必须包含**纯简体独有字**（如 `这`、`为`、`们`、`说`、`么`、`个`），避免中日共用汉字掩盖缺字回退问题。

### 9.3 双轨冒烟（`boot` vs `direct_scene`）与 2 轮自修上限
- **轨 1（`boot`）**：专用于验证干净启动、标题画面与设置画面（开启 `ui_localize` 且 `verifyInSmoke=true` 时同步捕获 `untranslated_ui_title` / `untranslated_ui_config`）。**代码级硬门禁**：`boot` 禁止调用 `advance`、点击/按键上限 `6` 步，且拒绝提交 `dialogue_*` / `choice` / `backlog` 帧。**严禁**从标题画面点击“开始游戏 / New Game”硬闯开场视频、教程或开场菜单。
- **轨 2（`direct_scene`）**：为验证局内中文对白与字体渲染，选取一个立即可见**背景 + 说话人对白**的中段节点，仅在 `.papercup/tmp/scene-jump/` 放置最小**开机直跳正片**触发文件（**严禁**将直跳触发文件打入正式 `build_patch`；封包型适配器在冒烟构建期经 `PAPERCUP_SCENE_JUMP_OVERLAY_DIR` 打包并上报 `scene_jump_overlay_handled: true`）。该直跳必须拦截**开机启动路由**，以**零点击**跳过 Logo、警告声明与标题画面——严禁仅 Hook“开始游戏”导致游戏依然先落到标题页；若首帧仍停在标题/声明页，立即 `stop` 修正开机直跳，绝不去点标题按钮。**代码级硬门禁**：`direct_scene` 强制要求提供 `sceneJumpOverlay` 或返回 `scene_jump_overlay_handled: true`。
  - 多模态视觉模型：`vn_smoke_live(action="start", smokeMode="direct_scene", preTranslateProbe=true, sceneJumpOverlay=".papercup/tmp/scene-jump", probeFile=...)` -> `vn_smoke_live(action="advance", steps=4)`（拼图总览）-> `vn_smoke_live(action="commit_report", frames=[{seq, label}], autoStop=true)`。
  - 纯文本模型 / 自动化流程：`vn_smoke_test(smokeMode="direct_scene", sceneJumpOverlay=".papercup/tmp/scene-jump", preTranslateProbe=true)`（可配置 `maxScreenshots` `1..12`、`advanceSteps` `3..100`、`muteAudio` 默认 `true`）。
  - 冒烟窗口默认对游戏进程树静音（`muteAudio: true`；实时模式可用 `vn_smoke_live(action="mute", muted=...)` 切换）。已配置视觉模型时严禁传入 `skipVision=true`。不要将重叠/原地回退字形误判为缺字空白。
- **自修上限**：`harness.driver_failed`（`failureKind="harness"`）属于环境/驱动故障，不消耗自修次数。针对补丁自身缺陷，须按根因排查（消费端寻址、控制标签、`vn_re_trace(mode="io_trace", overlayPath=...)`），并严格遵守 **2 轮自修上限**（触发 `repairLimitReached=true` 后立即停止并汇报诊断信息与截图）。

### 9.4 批译前 UI 汉化止损纪律
- 通过 `vn_status` 核查实时 `ui_localize` 开关状态（配置存于 `~/.papercup/ui-localize.json`，而非 `papercup.toml`）。
- 优先覆盖 **Title + Config** 核心界面；批译前的 UI 精修 + `vn_smoke_live` 复验严格封顶 **最多 2 次迭代**。
- 将零星边角徽标或需手工抠图的美术元素延后登记到 `.papercup/data/vn/ui-localize/NOTES.md`，随后立即完成 `direct_scene` 对白验证 + `vn_smoke_live(action="commit_report", ..., autoStop=true)`，再调用 `vn_extract_roster` -> `vn_request_character_confirmation`。
