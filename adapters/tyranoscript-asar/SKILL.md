---
name: tyranoscript-asar
description: TyranoScript / TyranoBuilder（Electron resources/app.asar 与散落 data/scenario/*.ks）流式 UTF-8 提取器与零膨胀 ASAR 原地差量补丁构建器。
---

# TyranoScript（`tyranoscript-asar`）v2 GameAdapter

## 支持格式

- **容器（双分支自动识别）**：
  - **Electron `resources/app.asar`**（Chromium Pickle 头 + UTF-8 JSON 文件树）：经由 `asar_codec.py` 直接流式读取，无需解包数 GB 音频/视频/CG 资产。
  - **已解包的散落 TyranoScript 目录**（`tyrano/tyrano.js` + `data/system/Config.tjs` + `data/scenario/*.ks`，支持根目录及 `resources/app/` 嵌套）。
  - *（注：旧版 NW.js PE+ZIP `.exe` 封装的 TyranoBuilder 游戏由 Paper Cup 内置 `pe-zip` 提供商处理。）*
- **脚本与配置**：
  - `data/scenario/*.ks`（自动跳过 TyranoBuilder 编辑器临时预览文件 `_preview.ks`；UTF-8 KAG/TyranoScript：提取含内联 `[r]`/`[l]`/`[p]`/`[ruby]`/`[font]`/`[emb]` 标签的对白、`#Speaker` / `[chara_ptext name="..."]`（跨文件联动 `[chara_new name="..." jname="..."]`：已注册内部角色键仅改 `jname` 保留 `#<name>` 不破坏立绘高亮/气泡/表情及 JS 动态 `charas[key].jname` 赋值）、`[glink text="..."]`、`[link ...]...[endlink][r]`、`[chat_talk text="..."]`、`[tb_ptext_show/ptext/mtext text="..."]`、`[title name="..."]`，跳过 `[iscript]..[endscript]`、`[html]..[endhtml]` 与 `[macro]..[endmacro]`；支持纯标签 `[r]` 续行对称往返）。
  - `data/system/config.tjs`（`title` / `System.title` 与 `userFace` 字体配置）。

## 提取与补丁策略

1. **选择性检查与编解码器复用（零整包解包）**：
   - **严禁**整包解包数 GB 的 `resources/app.asar`，也不要手写 ASAR 索引解析。
   - 需查看启动路由（`data/scenario/first.ks`）、角色表（`data/scenario/system/chara_define.ks`）、字体 CSS（`tyrano/css/font.css`）或引擎 JS（`tyrano/plugins/kag/kag.tag_ext.js`）时，直接用 `vn_run_script(runtime="python", ...)` 复用本目录内的 `asar_codec.py`：
     - `sys.path.insert(0, r"<adapter_dir>")` -> `from asar_codec import resolve_tyrano_source`
     - `src = resolve_tyrano_source(Path("."))`（自动兼容 `asar` 与 `loose` 双模式；`src.mode == "asar"` 时用 `src.asar_archive.read_entry(src.asar_archive.get_entry("data/scenario/first.ks"))`，`loose` 模式直接读 `src.loose_root / "data/scenario/first.ks"`）。
2. **流式提取（`extract.py`）**：
   - 仅读取 ASAR JSON 索引头，按需流式提取 `data/scenario/*.ks` + `data/system/config.tjs`（`vn_adapter_verify` 与 `vn_adapter_run(action="extract")` 会透传 `extractMeta`，包含 `mode`/`assets`/`total`/`scenario`/`ui`）。
   - 校验真实的 TyranoScript 目录结构（`tyrano/` 或 `data/scenario/*.ks`），明确拒绝非 Tyrano 的 Electron 应用。
3. **零膨胀原地 ASAR 修补（`build_patch.py`）**：
   - 绝不将数 GB 的 `app.asar` 重打入 `patch/files/`，也绝不生成整包 `app.asar.bak` 备份。
   - 仅在 `files/asar/...` 输出 KB 级变更条目，并在清单声明 `container_patches[]`（`format: "asar"`、`target_rel: "resources/app.asar"`），由 Paper Cup 自动生成的零依赖 `patch_containers.ps1` 原地修补 `app.asar`，且仅备份原始 ASAR 头 + 被替换的原始条目（KB 级）以实现逐字节无损卸载。
   - 原 ASAR 头中标记为 `"unpacked": true` 的条目会自动路由到 `artifacts[]`，目标为 `<asar>.unpacked/<entry>`。
4. **编码与字体指南**：
   - TyranoScript 原生为 UTF-8 HTML/CSS/JS——无需 Shift-JIS 字节壳重映射或 Win32 代码页 Hook。
   - 务必通过 `vn_run_script` + `asar_codec.py` 直接检查 `tyrano/css/font.css`（或 `tyrano/font.css`）及 `data/others/*.ttf|otf|woff*`：许多独立 Tyrano 游戏在 `app.asar` 中内置了仅含日文的风格化像素/艺术字体，中文字形槽位为空白。
   - **优先使用轻量 CSS 复合回退**：直接调用 `vn_patch_font(mode="subset", familyName="PaperCupZh")` 生成 ~1–2 MB 静态简体子集字体，**无需解包或原地改写十几 MB 的游戏原字体文件**。`build_patch.py` 会自动读取 `.papercup/data/vn/fonts/manifest.json`（含 `css_family`）将其打入 `container_patches[]`（`fonts_handled=true`），对 `font.css` 中未被原地替换的自定义 `@font-face`（如 `Myfont`、`BestTen-CRT`、`うずらフォント`）**前置同族回退规则**（按 CSS 逆序匹配：原字库已有的日/汉字保持原风格，仅缺字无缝回退至 `PaperCupZh`，即使脚本硬编码 `[deffont face="..."]` / `[font face="..."]` 也能直接生效），并在 `data/system/config.tjs` 的 `userFace` 中保留前置自定义字体后再挂接 `PaperCupZh`。仅当确需单文件原地覆盖时，才对提取出的副本使用 `merge_inplace` 指向 `data/others/<Font>.ttf|otf`。
5. **双轨冒烟与直达正片跳转模式（`.papercup/tmp/scene-jump/`，开机零点击直达对白）**：
   - **轨 1（`boot`）**：调用 `vn_smoke_live(action="start", smokeMode="boot", preTranslateProbe=true)` 核验干净启动、标题画面及（开启 UI 汉化时）设置画面——交互上限 6 步、禁调 `advance`、严禁点击“开始游戏”硬闯正片。
   - **轨 2（`direct_scene`，开机零点击直达对白）**：
     - 通过 `vn_run_script` + `asar_codec.py` 读取 `data/scenario/first.ks`（切勿整包解包），并在 `data/scenario/` 下挑选一个立即可见背景 + 对白的中段 `.ks` 场景（避开黑屏淡入、标题页或纯设置脚本）。
     - 在 `.papercup/tmp/scene-jump/data/scenario/first.ks`（散文件嵌套于 `resources/app/` 时同样按 app 根相对路径即可）暂存最小直跳脚本：保留必要的系统初始化（或直接 `[cm][clearfix]` + 显对话框），立即执行 `[jump storage="<target_scene>.ks" target="*<label>"]`，实现**开机零点击**绕过 Logo 与标题画面。
     - 启动轨 2：`vn_smoke_live(action="start", smokeMode="direct_scene", preTranslateProbe=true, probeFile="data/scenario/<target_scene>.ks", sceneJumpOverlay=".papercup/tmp/scene-jump")`（`build_patch.py` 自动将 `PAPERCUP_SCENE_JUMP_OVERLAY_DIR` 打入仅限冒烟的 `container_patches[]` 或散文件覆写并上报 `scene_jump_overlay_handled=true`）。
     - **止损与 Electron WGC 首帧提示**：若 Electron 窗口在 Chromium 完成首次合成绘制前捕获到 `uniform_black`，发送 1 次安全前台点击/输入唤醒渲染即可；若唤醒后仍停在标题/声明页，立即 `stop` 修正 `first.ks` 直跳逻辑，切勿盲点标题按钮。严禁将直跳触发文件打入正式 `patch/` 构建产物。

## 维护者验证（仅限 Paper Cup 仓库开发）

```bash
npm run adapter:hash -- tyranoscript-asar
npm run adapter:test -- tyranoscript-asar
```
