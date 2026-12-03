# GLB Reducer

ブラウザ内で完結する glTF/GLB ビュワー & ポリゴンリダクションツール。
ファイルはサーバーにアップロードされません。

**▶ https://tomosud.github.io/glb-reducer/**

## 機能

- **GLB / glTF ビュワー** — ドラッグ&ドロップで読み込み (.gltf は .bin / テクスチャも一緒にドロップ)
- **IBL 照明** — 内蔵スタジオ環境 + Poly Haven の HDRI プリセット。露出・環境回転・背景表示の調整。自分の `.hdr` をドロップしてカスタム環境にも
- **ポリゴンリダクション** — [meshoptimizer](https://github.com/zeux/meshoptimizer) の簡略化アルゴリズム (WASM) を [glTF-Transform](https://gltf-transform.dev) 経由で実行
  - 目標比率 / 許容誤差 / 境界固定 (lockBorder)
  - 頂点マージ: 完全一致マージ (weld) + オプションで位置ベースの距離指定マージ
  - スキニングされたモデル (JOINTS / WEIGHTS) に対応
- **ポーズテスト** — スキンメッシュの全ボーンに一定回転を加えるスライダーで、削減後のスキニング破綻を確認。アニメーションクリップの再生にも対応
- **部品ごとの選択** — 1 メッシュに複数のプリミティブ (マテリアル) が入ったモデルを、読み込み時に部品ごとのノードへ分割。アウトライナーとビューのクリックで個別に選択・非表示・削除できます。出力時は元の 1 メッシュに戻します (分けたまま出力も可)
- **Maya 風の操作** — Alt+左 回転 / Alt+中 パン / Alt+右 ズーム、F 選択にフィット / A 全体 / W 移動 / E 回転 / 4・5・6 表示 / H 表示切替 / Delete 削除
- **Undo / Redo** — 削除・表示切替・移動/回転・モーフターゲット削除を Ctrl+Z / Ctrl+Y (Z / Shift+Z) で戻す・やり直す
- **GLB ダウンロード** — 削減結果をそのまま `.glb` で保存

## 技術構成

| 役割 | ライブラリ |
|---|---|
| レンダリング / IBL | [three.js](https://threejs.org) (GLTFLoader, RGBELoader, RoomEnvironment) |
| glTF 編集・入出力 | [glTF-Transform](https://gltf-transform.dev) (weld / simplify / prune) |
| メッシュ簡略化 | [meshoptimizer](https://github.com/zeux/meshoptimizer) `MeshoptSimplifier` (WASM) |
| ビルド | Vite + TypeScript |
| ホスティング | GitHub Pages (GitHub Actions で自動デプロイ) |

リダクションは glTF-Transform の `Document` に対して行い、`WebIO.writeBinary()` で GLB を再生成します。表示用 (three.js) と出力用のデータが乖離しません。

## 制限

- Draco 圧縮された glTF は未対応 (エラー表示)。圧縮なしで書き出したファイルを使ってください
- `EXT_meshopt_compression` / KTX2 (BasisU) テクスチャは対応

## 開発

```bash
npm install
npm run dev      # 開発サーバー
npm run build    # 型チェック + ビルド (dist/)
```

`main` ブランチへの push で GitHub Pages に自動デプロイされます。

## ライセンス / クレジット

- このリポジトリ: MIT
- [three.js](https://github.com/mrdoob/three.js) (MIT) / [glTF-Transform](https://github.com/donmccurdy/glTF-Transform) (MIT) / [meshoptimizer](https://github.com/zeux/meshoptimizer) (MIT)
- `public/basis/` の Basis Universal トランスコーダー: Apache-2.0 (three.js 同梱物)
- `public/hdri/` の HDRI: [Poly Haven](https://polyhaven.com) (CC0)
