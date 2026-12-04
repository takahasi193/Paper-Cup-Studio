# Paper Cup Studio

<p align="center">
  <a href="./README.md">简体中文</a> · <a href="./README.en.md">English</a> · <strong>日本語</strong>
</p>

**ビジュアルノベル（Visual Novel）のローカライズ工程に特化したマルチ Agent 協調ワークベンチ。**

<p align="center">
  <img src="./assets/paper-cup-showcase.gif" alt="Paper Cup Studio 機能デモ" width="100%" />
</p>
<p align="center">
  <sub>マルチワークスペース展開・Oracle 1 静的検証・キャラクター訳名ロック・デュアルモード一括翻訳＆ストーリー人物像 QA・リアルタイムゲームビューポート実機スモーク・紙／夜テーマ切替 · <a href="./assets/paper-cup-showcase.mp4">1080p フルデモ動画をダウンロード (MP4)</a></sub>
</p>

Paper Cup Studio は、**Node.js / TypeScript Agent コアサーバー (`server/`) + React 19 Studio Web ワークベンチ (`web/`) + 純 TypeScript 決定論的 VN ドメインエンジン (`server/src/vn/`)** の階層型アーキテクチャを採用しています。「決定論的な計算と厳格な安全ゲート」と「エージェントによるリバースエンジニアリング推論・文脈翻訳・UI 画像ローカライズ・視覚レビュー」を融合し、**エンジン判定・アーカイブ展開・リバース適応・キャラクター訳名固定・クラウド／ローカル両対応の一括翻訳・ストーリーツリー人物像 QA 強化・オプションの UI 画像ローカライズ・フォント補完および文字コードプロキシ・内蔵リアルタイムゲームビューポート実機スモークテスト**から**差分パッチおよびリリース ZIP 生成**までを一気通貫で完結します。

---

## Paper Cup Studio が選ばれる理由

| 機能領域 | コア特性 |
| --- | --- |
| **マルチワークスペース並列作業** | 単一ウィンドウ内で複数のゲームワークスペースをバックグラウンド実行を止めずに切替可能。ブラウザ複数タブでの独立バインドに対応し、モデルと思考深度はワークスペース単位で独立、API Key とツールボックスは全体共有 |
| **決定論的エンジン + コミュニティ v2 アダプター** | 純 Node で **Ren'Py RPA**・**吉里吉里 XP3**・**PE+ZIP**・**NScripter NSA**・**RPG Maker MV/MZ ＆ XP/VX/VX Ace (RGSS1–3)**・**Unity（Naninovel / Utage / Ink）** の診断およびテキストスクリプト往復に対応。SHA-256 ＆ Python AST 監査済みの `adapters/` コミュニティ `schema: 2` アダプター（`artemis-pfs` 同梱）をサポート |
| **OSS ツール内製化 + リバース閉ループ** | **GARbro**・**FreeMote**・**VNTextPatch**・**unrpyc**・**rvpacker-txt-rs**・**AssetRipper**・**Il2CppDumper**・**alice-tools**・**sc3tools** のマネージド導入および安全なローカル紐付けに加え、隔離 **UnityPy** ブリッジを統合。未知の暗号化エンジンは `reverser` サブエージェントが静的／動的解析し再利用可能な `v2` アダプター・スキルへ昇格 |
| **クラウド／ローカル両対応 + 人物像 QA** | 12 以上のクラウドモデル提供元と Ollama / LM Studio / llama.cpp によるローカル翻訳に対応。「ローカルモデル一次翻訳 + クラウドでのストーリーツリー＆人物像強化 QA（`qa_enhance`）」の低コスト・高一貫性パイプラインや、オプションの **UI 画像ローカライズ（`vn-ui-localize`）** を搭載 |
| **オリジナル完全保護 + リアルタイム視口スモーク** | オリジナルのゲームディレクトリを完全読み取り専用＆自動ロールバックで保護し、軽量な差分パッチ（`<workspace>/patch/`）とワンクリック導入／解除スクリプトを出力。開閉式**リアルタイムゲームビューポート（Live Smoke Viewport）**と観察フレーム自動安定プロトコルにより、マルチモーダル視覚検証まで完結 |

---

## エンドツーエンド・ローカライズワークフロー

```text
ゲームディレクトリ選択（マルチワークスペース並列実行対応）
  ├─ 1. エンジン判定・展開解凍   ──► 内蔵エンジン (RPA/XP3/NSA/RPG Maker/Unity) / コミュニティ v2 アダプター (adapters/) / 統合 OSS ツール / reverser
  ├─ 2. コーパス抽出・Oracle 1   ──► Schema v2 全量抽出 + 文字化けゼロ／可変長プローブ／構造品質ゲート
  ├─ 3. キャラクター訳名ロック   ──► チャット内対話フォーム（訳名・別名・性別・用語集 glossary.json 自動同期）
  ├─ 4. デュアルモード並列翻訳   ──► クラウド並列サブエージェント または local_mt（制御文字保護・TM 重複排除・QA 失敗行の自動クラウド昇格）
  ├─ 5. ストーリー人物像 QA      ──► ソース読み取り専用 vn_build_persona で分岐ツリー＆人物像構築 ──► 分岐隔離審校・退行防止自動修正・対訳エディタ
  ├─ 6. オプション UI 画像翻訳   ──► vn-ui-localize（Set-of-Mark 番号スキャン + マルチモーダル設計 + 4× 超解像 CJK 描画 + 並列視覚 QA）
  ├─ 7. フォント・文字コード適応 ──► 欠字監査 + fontTools 原位置補字（縦書き vmtx 検証含む）+ ゼロ CRT Win32 Proxy DLL (CP932 → GBK)
  └─ 8. 実機スモーク・リリース   ──► 内蔵 Live Smoke ビューポート／隔離サンドボックス多フレーム検証 ──► 差分パッチ・導入スクリプト・ZIP 出力
```

---

## 主な機能ハイライト

### 1. マルチワークスペース並列セッションと洗練されたスタジオ UI (`web/` + `server/src/agent/`)
- **バックグラウンド並列実行と即時切替**：各ワークスペースは独立した会話履歴・実行ロック・待機キュー・サブエージェント・バッチジョブを保持。ゲーム A のリバースや一括翻訳を走らせたままゲーム B へ切り替えても処理は途切れません。
- **リアルタイム状態表示と完了通知**：サイドバーとワークスペース切替モーダルに `バックグラウンド N` カウンタと各フェーズのパルスバッジ（思考中／ツール／サブエージェント／翻訳中／圧縮中）を表示し、完了・エラー時には未読マークと Toast で通知します。
- **複数タブ独立バインドとモデル分離**：URL `?workspace=` とタブ単位の状態管理により複数タブでの同時並行作業に対応。API Key とツールボックスを全体共有しつつ、**使用モデルと思考深度はワークスペースごとに独立設定**できます。
- **「紙 / 夜」デュアルテーマとボーダーレス会話ストリーム**：React 19 + Vite + Tailwind CSS + GSAP ベースで、折りたたみ式リアルタイム思考プレビュー、画像添付（貼付／ドラッグ＆ドロップ／Lightbox）、実行中の割り込み指示（Steer）＆キュー投入（Follow-up）、右側の「エンジニアリングパネル」（進捗テレメトリ・対訳コーパス精修・スモークギャラリー・ZIP 出力）および開閉式**リアルタイムゲームビューポート**を備えます。

### 2. 決定論的 VN エンジン・コミュニティ v2 アダプター・OSS ツール統合 (`server/src/vn/` + `adapters/`)
- **ゼロ依存の内蔵エンジンおよびコンテナ対応**：
  - **定番 VN コンテナ**：**Ren'Py RPA**（`2.0`/`3.0`/`3.2`）、**吉里吉里 XP3**（ダミー保護ビット耐性・デコイ除外）、**PE+ZIP**、**NScripter NSA** をネイティブ実装。
  - **RPG Maker 全シリーズ**：**RPG Maker MV / MZ**（入れ子ルート自動検出、`data/*.json` および `MPP_ChoiceEX` 条件付き選択肢の抽出、差分 JSON パッチ生成、`.rpgmvp`/`.png_` 暗号化 UI 画像のメモリ上透過復号／再暗号化）および **RPG Maker XP / VX / VX Ace（RGSS1 / RGSS2 / RGSS3）** の `.rgssad`/`.rgss2a`/`.rgss3a` 復号展開・再パックを純 Node で内蔵。
  - **Unity ビジュアルノベル**：純 Node 深層フィンガープリント診断（Mono vs IL2CPP、Unity バージョン、`global-metadata.dat` 暗号化検出、Utage / Naninovel / Fungus / Ink / Yarn フレームワーク判定、TextMeshPro SDF vs Legacy フォント診断）に加え、**Naninovel `.nani`**・**Utage / 汎用 CSV·TSV**・**Ink `.ink.json`** の無損失抽出／書き戻しと隔離 Python `UnityPy` ブリッジ（`unity_assets.py`）を搭載。
- **コミュニティ `schema: 2` 商用エンジンアダプター (`adapters/`)**：
  - `adapters/<name>/` 共通規約（`adapter.json` `schema: 2` + `extract` / `build_patch` + `sha256_files` 改ざん検証 + Python AST 静的セキュリティ監査 + 著作権フリー合成テスト）を標準化。第 1 弾として **[`adapters/artemis-pfs/`](./adapters/artemis-pfs/)**（Artemis Engine `.pfs` `pf2`/`pf6`/`pf8` + UTF-8 Lua `.ast` ストリーミング抽出と差分 `root.pfs.00N` オーバーレイ生成、GB 級再パック不要）を収録。
- **オープンソースツール統合 (`vn_oss_tool` + `vn-oss-toolbox`)**：**GARbro**（メディアアーカイブを自動スキップするスクリプト優先展開）、**FreeMote PSB**、**VNTextPatch**、**unrpyc**、**rvpacker-txt-rs**（RGSS `.rxdata`/`.rvdata`/`.rvdata2` 双方向 `.txt` 連携）、**AssetRipper**、**Il2CppDumper**、**alice-tools**（AliceSoft System 4）、**sc3tools**（MAGES./5pb.）、およびオプションのホスト **UnityPy** 検出を統一インターフェースで提供。
- **Oracle 1 静的ゲートとアトミック差分パッチ (`vn_adapter_verify` / `vn_writeback`)**：全量抽出・文字化けゼロ・可変長プローブ書き戻し／再読込一致・隣接行保全・コーパス構造品質（括弧分断率と話者重複膨張）を検証した上で翻訳へ進行。書き戻し時は `<workspace>/patch/` 差分パッチ・`patch_manifest.json`・`install_patch.bat` / `uninstall_patch.bat` を出力し、異常な容量縮小によるメディア欠損をハードブロックします。

### 3. リバースエンジニアリング・サブエージェントとコミュニティスキル (`reverser` + `skills/`)
- **Stage 0 知識優先 + 4 段階リバースファネル**：設定不要のマルチソース `web_search`（DuckDuckGo / Bing / GitHub、任意で Tavily / Brave / Serper）と SSRF 安全な `vn_re_lookup` で公開仕様・既存 OSS ツールを先行調査した上で静的／動的解析へ移行します。
- **静的解析とヘッドレス動的トレース (`vn-reverser`)**：
  - `vn_re_inspect`：内層マジック判定、PE IAT（フォント／エンコーディング Win32 API）、RTTI、クロスリファレンス、MSVC STL ノイズ注釈、近傍逆アセンブル。
  - `vn_re_trace`：読み取り専用ハードリンクサンドボックス上で Win32 Debug API による `io_trace`、`DR0` ハードウェア読み取りウォッチポイント、ASLR 再配置対応のヘッドレス `va_snapshot` を実行。
- **3 層スキル探索とセキュリティ監査 (`skills/README.md`)**：`workspace > global > repo` の優先順位で自動探索し、`scripts/validate-skills.mjs` がスキルと `adapters/` のスキーマ・LF 正規化 SHA-256・Python AST 安全制約を一括検証します（サンプル [`skills/engine-nexas-pacf`](./skills/engine-nexas-pacf/) 同梱）。

### 4. キャラクター訳名ロック・両モード一括翻訳・人物像 QA・UI 画像ローカライズ
- **対話型キャラクター確認フォーム**：話者を自動抽出しクラスタリングしたフォームをチャット内に表示。訳名・別名・性別・備考を確定すると `glossary.json` が自動同期され、以降の翻訳と QA に強制適用されます。
- **クラウド高並列 / ローカル `local_mt` デュアルモード翻訳**：
  - クラウドモードでは複数サブエージェントによる高並列バッチ翻訳とチェックポイント再開に対応。
  - ローカルモードでは Ollama（自動検出・マネージド起動・並列数同期）・LM Studio・llama.cpp・vLLM 等と連携し、制御文字保護・翻訳メモリ重複排除を行い、QA 失敗行のみオンデマンドでクラウドへ昇格修復します。
- **ストーリーツリー＆人物像強化 QA (`qa_enhance`)**：
  - `vn_build_persona` は原文コーパスのみを読み取り、分岐ストーリーツリー（`story_tree.json`、Stage 2 キャッシュ＆再開対応）と階層的キャラクター人物像（`persona.json`：一人称・口調・キャラ間呼称マッピング `addressMap`・ルート属性、Stage 3 途中切断リカバリ＆空ファイル防止ゲート付き）を生成。
  - `vn_post_qa_parallel` がシーン境界ごとに `<story_context>` と**分岐隔離された** `<persona>` を `role-checker` へ注入して審校し、決定論的な制御文字・改行・跨行キャラ名退行防止ゲートを通過した高重要度修正のみ自動反映します。
- **オプションの UI 画像アセット翻訳 (`vn-ui-localize`)**：
  - 設定で任意に有効化可能（既定オフ、アダプテーション後〜スモークテスト前に実行）。タイトル・設定・セーブ／ロード・メニューのボタンやパネル画像をエンジン非依存でローカライズします。
  - 決定論的 Python パイプラインが多状態ボタン分割・近重複除去付きコンセンサス背景復元・Set-of-Mark 赤枠番号付け・4× 超解像 CJK 描画を担い、マルチモーダルモデルが訳文設計と前後比較視覚 QA を担当（装飾ロゴは自動スキップ）。有効時はスモークテストと連動し Title / Config 画面も自動検証します。

### 5. フォント原位置補字・Win32 Proxy DLL・リアルタイムゲーム視口スモーク
- **欠字監査と原位置フォント補字 (`vn_patch_font`)**：同梱フォント（`.ttf`/`.otf`/`.ttc`）とプリレンダリンググリフのカバー率を監査し、隔離 `fontTools` で欠損グリフを原位置補完。縦書き `vmtx` テーブル補完と書き込み前セルフチェックにより Chromium OTS / NW.js でのロード拒否を防止し、DLL 未使用環境ではコードポイント再マップにも対応します。
- **ゼロ CRT 汎用 Win32 Proxy DLL (`server/native/win32-proxy/`)**：`x86`（PE32）および `x64`（PE32+）の `version.dll` / `winmm.dll` を提供。`papercup_patch.ini` 駆動で実行時に `CP932 → CP936 (GBK)`・`SHIFTJIS_CHARSET → GB2312_CHARSET` を透過変換し、日本語エンジン特有の文字化けや半角重なりを根治します。
- **内蔵リアルタイムゲームビューポート（Live Smoke Viewport）と観察フレームプロトコル (`vn_smoke_live` + `vn_smoke_test`)**：
  - **リアルタイム視口操作**：Web ワークベンチ右側から MJPEG ストリームで隔離サンドボックス内の実機画面を直接閲覧し、クリックや VN 操作キー（`Enter`/`Space`/`Esc`/`Ctrl`/矢印）の送信、ワンクリックの無損失 PNG 添付診断が可能。パネル折りたたみ時はプレビュー配信を自動停止し負荷ゼロを維持します。
  - **Auto-Settle 状態機械と改ざん防止検収**：マルチモーダルモデルは `vn_smoke_live` の自動フレーム安定待機・ピクセル変化率診断を用いて操作し、実セッションのフレーム台帳（`seq`）と `patchManifestSha256` に紐付けた `commit_report` で正式検収を記録。テキスト専用モデルは `vn_smoke_test` バッチ経路（低速起動黒画面猶予、台詞帯ピクセル差分送り、Windows スリープ抑止、6 フレーム均等サンプリング視覚審査）を自動選択します。

### 6. マルチプロバイダーエコシステムと精密コンテキスト工学
- **12+ モデルプロバイダーと実況探索**：Google AI Studio (Gemini)、Anthropic (Claude)、OpenAI、DeepSeek、OpenRouter、xAI (Grok)、ModelScope、Volcengine Ark、SiliconFlow、Groq、Moonshot、MiniMax および任意の OpenAI 互換ローカルゲートウェイに標準対応し、API Key 自動判別・`/models` 実況取得・思考深度制御を提供します。
- **精密 CJK Token 計測と 3 層コンテキスト圧縮**：モデル系列別の CJK トークン見積もり（推論トークンと有効入力コンテキストを分離計算）およびセッション隔離台帳を実装。`/compact`（ツール出力折りたたみ＋ドメイン要約＋チェックポイント永続化）により長時間の工程中断後も無損失で再開可能です。

---

## クイックスタート

### 動作要件

- **Node.js**：`>= 22.19.0`
- **Python 3**（推奨）：コミュニティ／カスタムエンジンアダプター＆スキル、`vn-reverser` 静的／動的解析、`vn-ui-localize` UI 画像描画、`UnityPy` ブリッジ、`fontTools` フォント補完に使用。
- **Git**（推奨）：ワークスペースのローカルチェックポイントスナップショットに使用。
- **MSVC または MinGW-w64**（任意）：`server/native/win32-proxy/` 配下の `x86` / `x64` Proxy DLL をローカルで自前ビルドする場合のみ必要。

### ワンクリック起動

```powershell
# Windows（またはルート直下の Start-PaperCup.bat をダブルクリック）
.\Start-PaperCup.bat
```

```bash
# macOS / Linux
chmod +x ./start-papercup.sh
./start-papercup.sh
```

```bash
# またはルート npm コマンドから起動
npm run setup      # 初回のみ：server と web の依存関係をインストール
npm start          # ビルド鮮度を自動確認して起動（既定 http://127.0.0.1:3100）
npm run dev        # ホットリロード開発モード：server (3100) + web (5173)
```

> 主な起動オプション：`--dev`、`--rebuild`、`--no-open`、`--port=3100`、`--workspace=E:\VisualNovels\MyGame`。

### 初回セットアップ手順

1. 起動後にブラウザで `http://127.0.0.1:3100` を開き、左下 **API Key** から任意のクラウドプロバイダーのキーを設定します（貼り付けでプロバイダーを自動判別、`.env` 経由の環境変数設定にも対応 — テンプレートは [.env.example](.env.example) を参照）。
2. 左上のワークスペースセレクターからゲームディレクトリを登録します（複数登録して並列切替可能）。
3. 必要に応じて **設定** から以下を構成します：
   - **ローカル翻訳モデル（`local_mt`）**：Ollama / LM Studio 等を接続して大容量・低コストの一次翻訳を実行；
   - **翻訳品質強化（`qa_enhance`）**：ストーリーツリー＆人物像による後置 QA を有効化（ローカル一次翻訳との併用可）；
   - **UI 画像ローカライズ（`vn-ui-localize`）**：タイトル／設定／メニューの光柵 UI 画像自動翻訳とスモーク検証を有効化；
   - **OSS 展開ツールボックス**：GARbro / FreeMote / VNTextPatch / unrpyc / rvpacker-txt-rs / AssetRipper / Il2CppDumper / alice-tools / sc3tools のワンクリック導入またはローカル紐付け；
   - **スモークテスト**：Textractor / Locale Emulator および視覚審査モデルを設定、または右上「リアルタイム視口」からサンドボックス内のゲームを直接操作。
4. メインチャットから目標を指示（例：「このゲームのエンジンを識別してローカライズして」）すると、キャラクター訳名確認や実機スモーク検収などの重要ポイントで協調しながら全工程を自動推進します。

---

## 開発ビルドとオフライン検証

```powershell
# 1. 依存関係のインストール
npm run setup

# 2. 型チェック・ビルド・全量オフラインテスト（API トークン消費ゼロ）
npm run typecheck
npm run build
npm test

# 3. コミュニティスキルおよび adapters/ v2 アダプターの Schema・SHA-256・Python AST 安全検証
node scripts/validate-skills.mjs

# 4. （任意・Windows）Win32 Proxy DLL のビルド（MSVC または MinGW-w64 が必要）
node server/native/win32-proxy/build.mjs --arch=all
```

---

## ディレクトリ構成

```text
paper-cup/
├── Start-PaperCup.bat          # Windows ワンクリック起動スクリプト
├── start-papercup.sh           # macOS / Linux ワンクリック起動スクリプト
├── package.json                # ルート統合セットアップ・ビルド・テスト・起動スクリプト
├── adapters/                   # コミュニティ schema: 2 商用エンジンアダプター（例: artemis-pfs）
├── assets/                     # README 機能デモ GIF および 1080p 紹介動画
├── scripts/
│   ├── start.mjs               # クロスプラットフォーム起動ランチャー＆ビルド鮮度検査
│   └── validate-skills.mjs     # スキル＆v2 アダプターの Schema・SHA-256・Python AST 安全検証器
├── skills/                     # 同梱の自己完結エンジン・スキルパックと仕様ドキュメント
├── server/
│   ├── native/win32-proxy/     # ゼロ CRT 汎用 Win32 Proxy DLL ソース＆ビルドスクリプト
│   ├── bench/reverser/         # Reverser サブエージェント合成ベンチマークスイート
│   ├── src/
│   │   ├── agent/              # マルチワークスペース AgentService・バッチ編排・コンテキスト圧縮・ツール定義
│   │   ├── api/                # Hono REST / SSE（ワークスペース隔離ルート＆Live Smoke ストリーム）
│   │   ├── security/           # 認証情報隔離・アーカイブ／ワークスペース保護・スクリプト検査＆自動ロールバック
│   │   ├── subagents/          # SubagentManager・ロール定義・内蔵スキル（vn-reverser / vn-oss-toolbox / vn-ui-localize）
│   │   └── vn/                 # 純 TypeScript 決定論的 VN コア（RPA/XP3/NSA/RPG Maker/RGSS/Unity）・Oracle・人物像 QA・フォント・スモーク
│   └── tests/                  # サーバー E2E・並列ワークスペース・契約・セキュリティ不変項テストスイート
└── web/                        # React 19 + Vite + Tailwind CSS + GSAP Web ワークベンチ（Live Smoke 視口含む）
```

---

## セキュリティ境界と利用上の注意

1. **認証情報の隔離と完全マスキング**：API Key はローカルの `~/.papercup/auth.json` のみに保存され、すべての内蔵ツールから `.env` および認証ファイルへのアクセスを禁止しています。レスポンス・チャット履歴・出力ログも秘匿マスキングされます。
2. **ツールレベルの多層サンドボックス防御**：ファイル読み書きはアクティブなワークスペース（および明示許可された読み取り専用スキル／アダプター領域）内に厳格に制限され、実行前の静的セキュリティスキャンにより境界外の削除・改変やホスト探索を遮断します。
3. **オリジナルゲーム資産の読み取り専用保護**：オリジナルのアーカイブ・実行ファイル・フォントは書き込み前ガード・スナップショット検証・自動ロールバックで保護されます。ワークスペースの削除は一覧からの登録解除のみを行い、ディスク上の実ファイルは一切削除しません。
4. **個人学習・技術研究用途の声明**：本リポジトリには著作権で保護されたゲームファイル、商用フォント、クラックツールは一切含まれていません。すべてのローカライズ工程・パッチ出力・リバース技術研究は個人学習および技術交流目的のみを想定しています。

---

## 謝辞・オープンソース参照（Acknowledgements）

Paper Cup Studio の開発は以下の優れたオープンソースプロジェクトおよびビジュアルノベル・リバースエンジニアリングコミュニティの知見に支えられています：

### コア Agent ランタイム
- **[Pi (`earendil-works/pi`)](https://github.com/earendil-works/pi)**（`@earendil-works/pi-agent-core`・`@earendil-works/pi-ai`・`@earendil-works/pi-coding-agent`、作者 Mario Zechner、MIT License）—— 基盤となる Agent イベントループ、マルチプロバイダー統合、セッション状態管理およびコンテキスト圧縮拡張を提供。

### ビジュアルノベル・リバースエンジニアリングおよびローカライズ OSS
- **[Dir-A](https://github.com/Dir-A)** — **[`Dir-A/Dir-A_Essays_MD`](https://github.com/Dir-A/Dir-A_Essays_MD)** ＆ **[`Dir-A/ReVN`](https://github.com/Dir-A/ReVN)** —— Win32 API ブレークポイント・ハードウェアウォッチポイント・階層的封包診断・命令／テキスト分離書き戻しといった体系的リバース方法論およびマルチエンジン VFS フック実践が、Paper Cup の `vn-reverser` 設計に直接的な着想を与えています。
- **[`morkt/GARbro`](https://github.com/morkt/GARbro)** ＆ **[`crskycode/GARbro`](https://github.com/crskycode/GARbro)** —— ビジュアルノベル向けアーカイブ＆リソース解析の定番オープンソースツール。
- **[`arcusmaximus/VNTranslationTools`](https://github.com/arcusmaximus/VNTranslationTools)** —— マルチエンジン対応スクリプト抽出・書き戻しツール（VNTextPatch）。
- **[`UlyssesWu/FreeMote`](https://github.com/UlyssesWu/FreeMote)** —— M2/E-mote PSB スクリプトおよびリソース解析・再パックツール。
- **[`CensoredUsername/unrpyc`](https://github.com/CensoredUsername/unrpyc)** —— Ren'Py `.rpyc` スクリプト逆コンパイラ。
- **[`RPG-Maker-Translation-Tools/rvpacker-txt-rs`](https://github.com/RPG-Maker-Translation-Tools/rvpacker-txt-rs)** —— 高速な Rust 製 RPG Maker（RGSS1/2/3）スクリプト・データ双方向抽出／書き戻し CLI。
- **[`AssetRipper/AssetRipper`](https://github.com/AssetRipper/AssetRipper)**、**[`Perfare/Il2CppDumper`](https://github.com/Perfare/Il2CppDumper)** ＆ **[`K0lb3/UnityPy`](https://github.com/K0lb3/UnityPy)** —— Unity アセット解析・IL2CPP メタデータ復元・ヘッドレスアセット処理エコシステム。
- **[`nunuhara/alice-tools`](https://github.com/nunuhara/alice-tools)** ＆ **[`CommitteeOfZero/sc3tools`](https://github.com/CommitteeOfZero/sc3tools)** —— AliceSoft System 4 および MAGES./5pb. SC3 エンジン向けのオープンソース研究ツールチェーン。
- **[`regomne/chinesize`](https://github.com/regomne/chinesize)** —— ビジュアルノベルローカライズパッチ・Win32 フック・文字コード適応における古典的エンジニアリング参照。
- **[`YuriSizuku/GalgameReverse`](https://github.com/YuriSizuku/GalgameReverse)** —— リバーススクリプト・フォント処理・エンジン解析のコミュニティ公開知見集。

### コアフレームワーク・オプション連携ツール
- **サーバー＆フロントエンド基盤**：[Hono](https://github.com/honojs/hono)、[TypeBox](https://github.com/sinclairzx81/typebox)、[React](https://github.com/facebook/react)、[Vite](https://github.com/vitejs/vite)、[Tailwind CSS](https://github.com/tailwindlabs/tailwindcss)、[GSAP](https://github.com/greensock/GSAP)、[Lucide Icons](https://github.com/lucide-icons/lucide)。
- **オプションのローカル推論・実行支援ツール**：[Ollama](https://github.com/ollama/ollama)、[fontTools](https://github.com/fonttools/fonttools)、[Textractor](https://github.com/Artikash/Textractor)、[Locale Emulator](https://github.com/xupefei/Locale-Emulator)。

---

## ライセンス

本プロジェクトは [LICENSE](LICENSE) の下で公開されています。
