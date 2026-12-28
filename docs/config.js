/**
 * アプリ接続設定（GitHub Pages へ公開する前に書き換えてください）
 * ※ここには個人情報やパスワードを書かないでください。
 */
window.APP_CONFIG = {
  // マンション名（画面上部に表示されます）
  APP_TITLE: 'マンション管理',

  // GASを「ウェブアプリ」としてデプロイしたURL（例: https://script.google.com/macros/s/xxxx/exec）
  GAS_WEBAPP_URL: 'https://script.google.com/macros/s/AKfycbyYcOvIIbI7UibFnU-kxdr4pfGpmaoXMH_Iwbe-qTFKP8pIgpq17ZgfcDRDLoQ1FiGS/exec',

  // Googleログインを使う場合のクライアントID（任意・推奨）
  // 空欄のままでも、GAS側に APP_PASSCODE を設定すれば「合言葉ログイン」で使えます
  GOOGLE_CLIENT_ID: '',

  // 起動した瞬間に前回の画面を出すための、端末内の一時保存（ログアウトで完全に消えます）
  // 'local'   … アプリを完全に閉じた後でもすぐ表示（部屋番号・お名前・家賃の状況のみ、3日間）
  // 'session' … アプリを開いている間だけ保存（閉じると消えるため、次の起動は通信を待ちます）
  // 'off'     … 端末に何も保存しない
  CACHE_MODE: 'local'
};
