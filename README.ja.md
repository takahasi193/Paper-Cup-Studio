# Paper Cup Studio

<p align="center">
  <a href="./README.md">简体中文</a> · <a href="./README.en.md">English</a> · <strong>日本語</strong>
</p>

**ビジュアルノベル（Visual Novel）のローカライズに特化したオールインワン AI ワークベンチ。**

<p align="center">
  <img src="./assets/paper-cup-showcase.gif" alt="Paper Cup Studio 機能デモ" width="100%" />
</p>
<p align="center">
  <sub>エンジン自動判定・キャラクター訳名ロック・クラウド／ローカル一括翻訳＆ストーリー整合チェック・UI 画像翻訳・内蔵リアルタイムゲーム視口スモーク・紙／夜テーマ切替 · <a href="./assets/paper-cup-showcase.mp4">1080p フルデモ動画をダウンロード (MP4)</a></sub>
</p>

ゲームフォルダを選んで翻訳したい内容を伝えるだけで、**エンジン判定・展開 → テキスト抽出＆検証 → キャラクター訳名ロック → 一括翻訳＆ストーリー人物像チェック → タイトル／設定画面の UI 画像翻訳 → フォント補完＆文字化け対策 → 隔離サンドボックスでの実機画面テスト → 導入・解除スクリプト付き差分パッチ作成**までをオリジナルファイルを一切書き換えずに自動完結します。

---

## 実測ベンチマークと優位性（Benchmarks）

軽量・高コストパフォーマンスモデル（`DeepSeek v4.1 Flash`）を用い、Windows 実機上で複数の商用体験版をエンドツーエンド検証した実測結果です（判定・抽出から UI 画像翻訳・実機画面での中国語表示確認・キャラクター確認フォーム出力まで自動完結）：

| エンジンと対象規模 | 事前アダプター | 所要時間 | 実測ハイライト |
| --- | --- | ---: | --- |
| **RPG Maker MV**<br>独自プラグインデータ + 1,500 枚以上の暗号化画像 | 内蔵 + 自動拡張 | **11.7 分** | 暗号化済みタイトル／設定ボタン画像を自動復号・再描画・再暗号化（枠線・角丸カード保持）し、冒頭会話も実機で鮮明に表示 |
| **Artemis Engine**<br>5.6 GB 分割暗号化アーカイブ + 30 枚以上の UI 画像 | コミュニティ (`artemis-pfs`) | **22.4 分** | 6,858 行を一括抽出、タイトル／設定 UI 画像 34 枚をローカライズ。GB 級本体の再パック不要な軽量差分構成で実機本編表示までエラー 0 |
| **CatSystem2**<br>暗号化アーカイブ + 多フレーム専用画像 + Shift-JIS | コミュニティ (`catsystem2-kif`) | **24.1 分**<br>*(完全コールドスタート)* | 7,027 行抽出、多フレームメニュー画像を自動再描画・統合（478 MB アーカイブの差分再パックわずか **0.69 秒**）、文字コードプロキシ＆本編表示を一発通過 |
| **QLIE（未知エンジン・ゼロ知識ブラインド検証）**<br>独自アーカイブ＆圧縮 + UTF-16 スクリプト | **なし（ゼロから自律解析）** | **56.8 分** | フォーマットを自律解析しわずか **22 KB** の差分パックとフォント切替を構築。初回検証で 2,768 行抽出＆実機本編の中国語描画に成功 |

### 汎用 AI コーディングツールとの違い

| 比較ポイント | Paper Cup Studio | 汎用 AI コーディングツール |
| --- | --- | --- |
| **導入の手軽さと再利用性** | 内蔵エンジン＆プラグイン型アダプターで同系エンジンを即再利用可能 | 作品ごとに展開・書き戻し・導入スクリプトを毎回手組みしがち |
| **UI 画像のローカライズ** | タイトル・設定・メニュー画像を枠線や状態差分を保ったまま自動再描画 | テキストのみ対応が多く、ボタンや設定画面が原文のまま残りやすい |
| **フォント・文字化け対策** | 欠字監査・フォント補完／軽量サブセット生成・Shift-JIS 代理 DLL まで一括対応 | 漢字欠落（豆腐化）や文字化け・重なりが発生しやすい |
| **実機画面での動作検証** | 内蔵**リアルタイムゲームビューポート**と隔離サンドボックスで自動起動・操作・視覚検収 | 画面ビューポートがなく、手動起動と目視確認に頼りがち |
| **翻訳一貫性とコスト最適化** | キャラクター名ロック＋ストーリー人物像チェック＋ローカル／クラウド併用＋サブ Agent 別モデル設定 | 長編で口調・訳名がぶれやすく、単一高価モデルではコストが膨らみやすい |
| **オリジナル保護** | 元ゲームフォルダを完全読み取り専用で保護し、安全な差分パッチと復元スクリプトを出力 | 元ファイルの上書きリスクがあり、復元管理も手動になりがち |

---

## 主な機能特徴

### 1. 主要エンジンにすぐ対応、未知エンジンも自律解析
- **標準内蔵エンジン**：**Ren'Py**、**吉里吉里 (XP3)**、**NScripter**、**PE+ZIP**、**RPG Maker 全シリーズ（MV / MZ / XP / VX / VX Ace）**、および **Unity** の代表的なノベルスクリプト形式に対応。
- **拡張しやすいコミュニティプラグイン**：**Artemis Engine**（`artemis-pfs`）と **CatSystem2**（`catsystem2-kif`）を同梱。本体コードを変更せずに新エンジンを追加でき、プラグイン改造作品向けの差分拡張にも対応します。
- **オープンソースツール統合**：GARbro、FreeMote、VNTextPatch、unrpyc、rvpacker-txt-rs、AssetRipper、Il2CppDumper、alice-tools、sc3tools を安全に連携。未対応の商用エンジンも AI が自律解析して再利用可能なアダプターへまとめます。

### 2. テキスト＋UI 画像のまるごとローカライズ
- オプションを有効にすると、タイトル・設定・セーブ／ロード画面などのメニュー画像を自動スキャンして翻訳・再描画。
- 透過フローティング文字・多状態ボタン・枠付きカードを自動判別し、元のデザインや反転タブを維持したまま高解像度で再描画します（ロゴ画像は自動スキップ）。

### 3. 物語とキャラ性を守る訳名ロック＆人物像チェック
- **対話式キャラクター確認フォーム**：一括翻訳の前に登場人物を自動抽出し、チャット内のフォームで訳名・別名・性別をまとめて確定できます。
- **ストーリーツリー＆人物像 QA（オプション）**：原文から共通ルート・分岐ルートと各キャラの口調・一人称・呼称関係を整理したうえで訳文を自動検品。対訳エディタでの細かな仕上げにも対応します。

### 4. クラウド／ローカル併用＆サブ Agent ごとの自由なモデル選択
- **12 以上のクラウド提供元＋ローカル LLM**：Gemini、Claude、OpenAI、DeepSeek、OpenRouter、Grok などに加え、Ollama / LM Studio / llama.cpp / vLLM に対応。
- **低コスト高品質ワークフロー**：ローカルモデルで高速一次翻訳し、QA で指摘された箇所だけをクラウドで精密修正できます。
- **サブ Agent 別のモデル＆思考強度設定**：設定画面から**翻訳**・**人物チェック**・**シーン要約**・**ストーリー分析**・**カスタムサブ Agent** ごとにモデルと思考強度を自由に指定可能（未設定時はそのまま最適なデフォルトで動作します）。

### 5. フォント補完・文字化け対策・リアルタイムゲームビューポート
- **文字化け・欠字ゼロ設計**：同梱フォントの欠字を自動検出し、原位置補字または軽量サブセット化を実行。古い Shift-JIS エンジンには実行時文字コードプロキシを自動構成します。
- **内蔵リアルタイムゲームビューポート**：ワークベンチ右側のビューポートで隔離サンドボックス内のゲーム画面を直接確認・操作可能。タイトル・設定・本編会話の実機スクリーンショットを AI が自動検収します。

### 6. マルチゲーム並列ワークベンチと完全非破壊パッケージ
- **複数タイトルの並列実行**：ゲーム A をバックグラウンドで処理しながらゲーム B へ瞬時に切替可能。ブラウザの複数タブ独立バインドや「紙／夜」デュアルテーマに対応。
- **安全な配布・復元**：元フォルダを一切変更せず、軽量な差分パッチ、バックアップ検証付きの導入／解除スクリプト、配布用 ZIP を出力します。

---

## クイックスタート

### 動作要件
- **環境自動セットアップ対応**：`Start-PaperCup.bat` または `./start-papercup.sh` での初回起動時、**Node.js `>= 22.19.0`** や **Python 3 と必須パッケージ（`Pillow`、`fontTools`、`numpy`）** が未導入の場合、プロジェクト配下の `.runtime/` に隔離ランタイムを自動ダウンロードします（システムのグローバル環境を汚しません。`--skip-python` で Python 自動準備をスキップ可能）。
- `npm start` で直接起動する場合は **Node.js `>= 22.19.0`** が必要です。

### ワンクリック起動

```powershell
# Windows（ルートの Start-PaperCup.bat をダブルクリックでも可）
.\Start-PaperCup.bat
```

```bash
# macOS / Linux
chmod +x ./start-papercup.sh
./start-papercup.sh
```

```bash
# npm コマンドでの起動
npm run setup      # 初回のみ：依存パッケージをインストール
npm start          # ワークベンチを起動（既定 http://127.0.0.1:3100）
```

### 3 ステップで利用開始
1. `http://127.0.0.1:3100` を開き、左下の **API Key** から利用するクラウドプロバイダーのキーを登録します（[.env.example](.env.example) からの設定にも対応）。
2. 左上からゲームディレクトリを選択します。必要に応じて **設定** でローカル翻訳・人物像 QA・UI 画像翻訳・サブ Agent 別のモデルや思考強度を調整できます。
3. チャット欄で「このゲームを解析して翻訳して」と指示し、キャラクター確認や実機プレビューの節目で確認するだけで進みます。

---

## コミュニティプラグインとよく使うコマンド

新しいゲームエンジンのアダプターは [`adapters/`](./adapters/README.md) にプラグインとして追加できます（詳しくは [コントリビュートガイド](./adapters/CONTRIBUTING.md)）：

```powershell
npm run adapter:list                  # 同梱コミュニティプラグイン一覧を表示
npm run adapter:new -- my-engine      # 新規エンジンプラグインのひな形を生成
npm run adapter:test                  # 全プラグインの整合性・安全性・テストを検証
npm test                              # オフライン自動テスト一式を実行（API 消費ゼロ）
```

---

## 安全性と利用上の注意

1. **認証情報のローカル隔離**：API Key はローカルの `~/.papercup/auth.json` にのみ保存され、`.env` や機密ファイルへのアクセス遮断とログの自動マスキングを行います。
2. **オリジナルファイルの非破壊保護**：元のゲームファイルとアーカイブは読み取り専用で保護され、実機テストは隔離サンドボックスで実行されます。ワークスペースを一覧から外してもディスク上のファイルは削除されません。
3. **個人学習用途限定**：本リポジトリには著作権で保護されたゲームファイル、商用フォント、クラックツールは一切含まれません。すべての翻訳フローおよびパッチ出力は個人学習・技術研究目的でのみご利用ください。

---

## 謝辞（Acknowledgements）

Paper Cup Studio は以下のオープンソースプロジェクトとコミュニティの知見に支えられています：

- **コア Agent ランタイム**：[Pi (`earendil-works/pi`)](https://github.com/earendil-works/pi)（Mario Zechner、MIT License）
- **ビジュアルノベル解析・ローカライズエコシステム**：[Dir-A](https://github.com/Dir-A)（[`Dir-A_Essays_MD`](https://github.com/Dir-A/Dir-A_Essays_MD) / [`ReVN`](https://github.com/Dir-A/ReVN)）、[`morkt/GARbro`](https://github.com/morkt/GARbro) & [`crskycode/GARbro`](https://github.com/crskycode/GARbro)、[`arcusmaximus/VNTranslationTools`](https://github.com/arcusmaximus/VNTranslationTools)、[`UlyssesWu/FreeMote`](https://github.com/UlyssesWu/FreeMote)、[`CensoredUsername/unrpyc`](https://github.com/CensoredUsername/unrpyc)、[`RPG-Maker-Translation-Tools/rvpacker-txt-rs`](https://github.com/RPG-Maker-Translation-Tools/rvpacker-txt-rs)、[`AssetRipper`](https://github.com/AssetRipper/AssetRipper)、[`Il2CppDumper`](https://github.com/Perfare/Il2CppDumper)、[`UnityPy`](https://github.com/K0lb3/UnityPy)、[`alice-tools`](https://github.com/nunuhara/alice-tools)、[`sc3tools`](https://github.com/CommitteeOfZero/sc3tools)、[`regomne/chinesize`](https://github.com/regomne/chinesize)、[`YuriSizuku/GalgameReverse`](https://github.com/YuriSizuku/GalgameReverse)
- **フレームワーク・補助ツール**：[Hono](https://github.com/honojs/hono)、[React](https://github.com/facebook/react)、[Vite](https://github.com/vitejs/vite)、[Tailwind CSS](https://github.com/tailwindlabs/tailwindcss)、[GSAP](https://github.com/greensock/GSAP)、[Ollama](https://github.com/ollama/ollama)、[fontTools](https://github.com/fonttools/fonttools)、[Textractor](https://github.com/Artikash/Textractor)、[Locale Emulator](https://github.com/xupefei/Locale-Emulator)

## ライセンス

本プロジェクトは [LICENSE](LICENSE) の下で公開されています。
