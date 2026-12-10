---
name: tyranoscript-asar
description: TyranoScript / TyranoBuilder（Electron resources/app.asar 与散落 data/scenario/*.ks）流式 UTF-8 提取器与零膨胀 ASAR 原地差量补丁构建器。
---

# TyranoScript（`tyranoscript-asar`）v2 GameAdapter

## 支持格式

- **容器**：
  - **Electron `resources/app.asar`**（Chromium Pickle 头 + UTF-8 JSON 文件树）：经由 `asar_codec.py` 直接流式读取，无需解包数 GB 音频/视频/CG 资产。
  - **已解包的散落 TyranoScript 目录**（`tyrano/` + `data/scenario/*.ks` + `data/system/config.tjs`）。
  - *（注：旧版 NW.js PE+ZIP `.exe` 封装的 TyranoBuilder 游戏由 Paper Cup 内置 `pe-zip` 提供商处理。）*
- **脚本与配置**：
  - `data/scenario/*.ks`（UTF-8 KAG/TyranoScript：提取含内联 `[r]`/`[l]`/`[p]`/`[ruby]`/`[font]`/`[emb]` 标签的对白、`#Speaker` / `[chara_ptext name="..."]`、`[glink text="..."]`、`[link ...]...[endlink]`，跳过 `[iscript]..[endscript]` 与 `[html]..[endhtml]`）。
  - `data/system/config.tjs`（`title` 与 `userFace` 字体配置）。

## 提取与补丁策略

1. **流式提取（`extract.py`）**：
   - 仅读取 ASAR JSON 索引头，按需流式提取 `data/scenario/*.ks` + `data/system/config.tjs`。
   - 校验真实的 TyranoScript 目录结构（`tyrano/` 或 `data/scenario/*.ks`），明确拒绝非 Tyrano 的 Electron 应用。
2. **零膨胀原地 ASAR 修补（`build_patch.py`）**：
   - 绝不将数 GB 的 `app.asar` 重打入 `patch/files/`，也绝不生成整包 `app.asar.bak` 备份。
   - 仅在 `files/asar/...` 输出 KB 级变更条目，并在清单声明 `container_patches[]`（`format: "asar"`、`target_rel: "resources/app.asar"`），由 Paper Cup 自动生成的零依赖 `patch_containers.ps1` 原地修补 `app.asar`，且仅备份原始 ASAR 头 + 被替换的原始条目（KB 级）以实现逐字节无损卸载。
   - 原 ASAR 头中标记为 `"unpacked": true` 的条目会自动路由到 `artifacts[]`，目标为 `<asar>.unpacked/<entry>`。
3. **编码与字体指南**：
   - TyranoScript 原生为 UTF-8 HTML/CSS/JS——无需 Shift-JIS 字节壳重映射或 Win32 代码页 Hook。
   - 务必通过 `asar_codec.py` 直接从 `app.asar` 检查 `tyrano/css/font.css`（或 `tyrano/font.css`）及 `data/others/*.ttf|otf|woff*`：许多独立 Tyrano 游戏在 `app.asar` 中内置了仅含日文的风格化像素/艺术字体，中文字形槽位为空白。
   - 运行 `vn_patch_font`（对提取出的副本做 `merge_inplace` 指向 `data/others/<Font>.ttf`，或用 `mode="subset", familyName="PaperCupZh"`）：`build_patch.py` 会自动把 `.papercup/data/vn/fonts/manifest.json` 中的暂存字体打入 `container_patches[]`（`fonts_handled=true`），为新子集字体自动向 `font.css` 注入 `@font-face`，并将 `PAPERCUP_FONT_FAMILY` 前置写入 `data/system/config.tjs` 的 `userFace`。
4. **直达正片冒烟跳转模式（`.papercup/tmp/scene-jump/`）**：
   - 通过 `asar_codec.py` 直接从 `app.asar` 查看 `data/scenario/first.ks`（切勿整包解包）。
   - 在 `.papercup/tmp/scene-jump/` 下暂存最小 `data/scenario/first.ks`，立即执行 `[jump storage="<target_scene>.ks" target="*<label>"]`，零点击绕过 Logo 与标题画面。
   - `build_patch.py` 会自动将 `PAPERCUP_SCENE_JUMP_OVERLAY_DIR` 打入仅限冒烟的 `container_patches[]`（`scene_jump_overlay_handled=true`）——严禁将直跳触发文件打入正式 `patch/` 构建产物。
   - **Electron WGC 首帧提示**：若 Electron 窗口在 Chromium 完成首次合成绘制前捕获到 `uniform_black`，发送 1 次安全前台点击/输入唤醒渲染即可。

## 验证

```bash
npm run adapter:hash -- tyranoscript-asar
npm run adapter:test -- tyranoscript-asar
```
