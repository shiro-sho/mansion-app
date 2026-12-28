# マンション管理 iPhone Webアプリ

Googleスプレッドシート ＋ Google Apps Script（GAS）＋ GitHub Pages で動作する、完全無料の賃貸・入居者管理Webアプリです。

## 構成

- `docs/` — GitHub Pages で公開するフロントエンド（iPhone向け Material Design 3 UI）
  - `docs/config.js` に GAS のウェブアプリ URL を設定して公開します。
- `gas/` — Googleスプレッドシートの Apps Script に貼り付けるバックエンドコード

## セキュリティ方針

- このリポジトリにはプログラムソースのみを配置し、入居者の個人情報・口座情報・パスワード類は一切含めません。
- データ本体は Googleスプレッドシート側で管理し、認証済みユーザーのみ GAS API 経由でアクセスできます。
