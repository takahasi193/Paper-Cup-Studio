# Paper Cup Studio

<p align="center">
  <a href="./README.md">简体中文</a> · <a href="./README.en.md">English</a> · <strong>日本語</strong>
</p>

**ビジュアルノベル（Visual Novel）向けの AI 支援ローカライズワークベンチ。**

<p align="center">
  <img src="./assets/paper-cup-showcase.gif" alt="Paper Cup Studio 画面・ワークフローデモ" width="100%" />
</p>
<p align="center">
  <sub>UI と基本フローのプレビュー · <a href="./assets/paper-cup-showcase.mp4">1080p デモ動画をダウンロード (MP4)</a></sub>
</p>

ゲームフォルダを選んでチャットで目的を伝えると、展開・テキスト抽出・キャラクター訳名確認・翻訳・フォント／表示確認・パッチ出力までをオリジナルファイルを書き換えずに補助します。

---

## 現在の状況と対応エンジン（最初にお読みください）

> [!NOTE]
> 本プロジェクトは現在も**初期開発段階**です。現在はソースコードから直接起動して試用することを推奨しており、安定次第あらためてリリース版を公開予定です。

- **現在実用可能なエンジン：Artemis Engine（[`adapters/artemis-pfs`](./adapters/artemis-pfs)）（順次追加中…）**
  - Artemis アダプターは標準的な `.pfs` アーカイブ、`.ast` スクリプトの抽出／書き戻し、軽量パッチ構成に比較的汎用対応しています。
  - ただし作品ごとの独自改変アーカイブ・スクリプト・レイアウト・フォント差により、**すべての Artemis 作品で成功することを保証するものではありません**。
- **その他のエンジン**：リポジトリ内には他エンジン向けのアダプターや基礎解析コード（および定番オープンソース解析ツール連携）も含まれていますが、いずれも実験段階または十分な検証が未完了です。経験ある開発者のテスト・改善への参加を歓迎します。

---

## できること

- **チャット操作での展開とパッチ出力**：ゲームフォルダを指定し、対話からアダプター経由の抽出・書き戻し・パッチ生成を行えます（元ゲームフォルダは読み取り専用で保護）。
- **翻訳前のキャラクター訳名確認**：抽出された登場人物をチャット内フォームで編集・確定してから一括翻訳へ進めます。必要に応じてストーリー整合チェックや UI 画像翻訳も有効化できます。
- **クラウド／ローカルモデルの自由な組み合わせ**：主要なクラウド LLM API や Ollama・LM Studio 等のローカルモデルに対応し、サブタスク別にモデルや思考強度を指定できます。
- **フォント調整とサンドボックス表示確認**：基本的なフォント補完／置換や文字コード対策に加え、隔離サンドボックス内のゲーム画面ビューポートで表示確認を行えます。

---

## クイックスタート

### 動作要件
- `Start-PaperCup.bat` または `./start-papercup.sh` での初回起動時、**Node.js `>= 22.19.0`** や **Python 3 と必須パッケージ（`Pillow`、`fontTools`、`numpy`）** が未導入の場合、プロジェクト配下の `.runtime/` に自動ダウンロードします（`--skip-python` で Python 準備をスキップ可能）。
- `npm start` で直接起動する場合は **Node.js `>= 22.19.0`** が必要です。

### 起動方法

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

### 使い方
1. `http://127.0.0.1:3100` を開き、左下の **API Key** から利用するプロバイダーのキーを登録します（[.env.example](.env.example) からも設定可能）。
2. 左上からゲームディレクトリを選択します。ローカルモデル、人物像チェック、UI 画像翻訳、サブタスク別モデル設定は **設定** から必要に応じて有効化できます。
3. チャット欄で「このゲームを解析して翻訳して」などと指示し、キャラクター訳名確認や画面確認の節目で確認します。

---

## アダプターとよく使うコマンド

エンジンアダプターは [`adapters/`](./adapters/README.md) に追加・改善できます（詳しくは [コントリビュートガイド](./adapters/CONTRIBUTING.md)）：

```powershell
npm run adapter:list                  # 同梱アダプター一覧を表示
npm run adapter:new -- my-engine      # 新規エンジンアダプターのひな形を生成
npm run adapter:test                  # 全アダプターの整合性・安全性・テストを検証
npm test                              # オフライン自動テスト一式を実行（API 消費ゼロ）
```

---

## 安全性と利用上の注意

1. **認証情報のローカル隔離**：API Key はローカルの `~/.papercup/auth.json` にのみ保存され、`.env` や機密ファイルへのアクセス遮断とログの自動マスキングを行います。
2. **オリジナルファイルの非破壊保護**：元のゲームファイルとアーカイブは書き換えません。実機テストは隔離サンドボックスで実行され、ワークスペース一覧から外してもディスク上のファイルは削除されません。
3. **個人学習用途限定**：本リポジトリには著作権で保護されたゲームファイル、商用フォント、クラックツールは一切含まれません。すべての翻訳フローおよびパッチ出力は個人学習・技術研究目的でのみご利用ください。

---

## 謝辞（Acknowledgements）

Paper Cup Studio は以下のオープンソースプロジェクトとコミュニティの知見に支えられています：

- **コア Agent ランタイム**：[Pi (`earendil-works/pi`)](https://github.com/earendil-works/pi)（Mario Zechner、MIT License）
- **ビジュアルノベル解析・ローカライズエコシステム**：[Dir-A](https://github.com/Dir-A)（[`Dir-A_Essays_MD`](https://github.com/Dir-A/Dir-A_Essays_MD) / [`ReVN`](https://github.com/Dir-A/ReVN)）、[`morkt/GARbro`](https://github.com/morkt/GARbro) & [`crskycode/GARbro`](https://github.com/crskycode/GARbro)、[`arcusmaximus/VNTranslationTools`](https://github.com/arcusmaximus/VNTranslationTools)、[`UlyssesWu/FreeMote`](https://github.com/UlyssesWu/FreeMote)、[`CensoredUsername/unrpyc`](https://github.com/CensoredUsername/unrpyc)、[`RPG-Maker-Translation-Tools/rvpacker-txt-rs`](https://github.com/RPG-Maker-Translation-Tools/rvpacker-txt-rs)、[`AssetRipper`](https://github.com/AssetRipper/AssetRipper)、[`Il2CppDumper`](https://github.com/Perfare/Il2CppDumper)、[`UnityPy`](https://github.com/K0lb3/UnityPy)、[`alice-tools`](https://github.com/nunuhara/alice-tools)、[`sc3tools`](https://github.com/CommitteeOfZero/sc3tools)、[`regomne/chinesize`](https://github.com/regomne/chinesize)、[`YuriSizuku/GalgameReverse`](https://github.com/YuriSizuku/GalgameReverse)
- **フレームワーク・補助ツール**：[Hono](https://github.com/honojs/hono)、[React](https://github.com/facebook/react)、[Vite](https://github.com/vitejs/vite)、[Tailwind CSS](https://github.com/tailwindlabs/tailwindcss)、[GSAP](https://github.com/greensock/GSAP)、[Ollama](https://github.com/ollama/ollama)、[fontTools](https://github.com/fonttools/fonttools)、[Textractor](https://github.com/Artikash/Textractor)、[Locale Emulator](https://github.com/xupefei/Locale-Emulator)

## ライセンス

本プロジェクトは [LICENSE](LICENSE) の下で公開されています。
