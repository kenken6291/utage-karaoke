/* =========================================================
 * UTAGE 設定ファイル
 *  GASのウェブアプリURLなど、環境ごとに変わる値はここだけで管理します。
 *  画面のバージョンは index.html の <meta name="app-version"> で管理します。
 * ========================================================= */
window.APP_CONFIG = {
  // GAS「デプロイ → ウェブアプリ」のURL（…/exec）
  GAS_URL: 'https://script.google.com/macros/s/AKfycbwy8-ITYcLQwuVMZ21TiujniwlaQvNiZRSjwjZ-p8TgloTVea-3kR_WlFBrjPxzHouH/exec',

  // 共有リンク（LINEなどで送るURL）の元になるページ。空なら今開いているページ
  SHARE_BASE_URL: 'https://kenken6291.github.io/utage-karaoke/',

  // 以下は必要なときだけ変更
  AI_TIMEOUT_MS: 25000,       // AIセリフ待ちの上限（ミリ秒）。超えたら定型セリフで続行
  VOICE_THRESHOLD: 0.02,      // この音量(RMS)を超えたら「歌っている」と判定
  DICTATE_SILENCE_MS: 3000,   // 音声入力：話し終わってからこの時間だまったら確定して選曲
  DICTATE_MAX_MS: 60000,      // 音声入力：最長の聞き取り時間
};
