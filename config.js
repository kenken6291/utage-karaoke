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

  // 既定のGeminiモデル（画面の「AI」で選ばなかった時に使う）
  // 空文字 '' = 自動モード（汎用の最新モデル）
  GEMINI_MODEL: '',

  // 画面の「AI」選択肢（value がAPIのモデルID）
  // 選んだモデルが使えない（廃止・未公開・名前違い）時は、GAS側で汎用の最新モデルに自動で切り替わる
  GEMINI_MODEL_OPTIONS: [
    { value: '',                  label: '自動モード（汎用の最新）' },
    { value: 'gemini-4-hydrogen', label: '4 Hydrogen（日々の暮らしをサポート）' },
    { value: 'gemini-4-neon',     label: '4 Neon（Deeper analysis）' },
    { value: 'gemini-4-carbon',   label: '4 Carbon（Code & complex work）' },
    { value: 'gemini-4-argon',    label: '4 Argon' },
    { value: 'gemini-3.8-flash',  label: '3.8 Flash' },
    { value: 'gemini-3.5-flash',  label: '3.5 Flash' },
  ],
};
