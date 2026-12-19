/* =========================================================
 * UTAGE — YouTubeカラオケ  フロントエンド (app.js)
 *  ※ GAS_URL は config.js、画面バージョンは index.html の meta で管理
 * ========================================================= */
'use strict';

// GAS_URL などの環境設定は config.js（window.APP_CONFIG）で管理
const CONFIG = Object.assign({
  GAS_URL: '',
  STORAGE_KEY: 'utage_session_v1',
  PREF_KEY: 'utage_prefs_v1',
  HOWL_KEY: 'utage_howl_ok',
  HELP_KEY: 'utage_help_seen_v1',
  PENDING_LINK_KEY: 'utage_pending_link',
  AI_TIMEOUT_MS: 25000,
  VOICE_THRESHOLD: 0.02,
  DICTATE_SILENCE_MS: 3000,   // 音声入力：話し終わってからこの時間だまっていたら確定
  DICTATE_MAX_MS: 60000,      // 音声入力：最長の聞き取り時間
  SHARE_BASE_URL: '',         // 共有リンクのURL（空なら今開いているページ）
  GEMINI_MODEL: '',           // 既定のGeminiモデル（'' = 自動モード）
  GEMINI_MODEL_OPTIONS: [],
}, window.APP_CONFIG || {});

// Geminiモデルの選択肢（config.js が古くて空なら自動モードだけ）
const MODEL_OPTIONS = Array.isArray(CONFIG.GEMINI_MODEL_OPTIONS) && CONFIG.GEMINI_MODEL_OPTIONS.length
  ? CONFIG.GEMINI_MODEL_OPTIONS
  : [{ value: '', label: '自動モード（汎用の最新）' }];

// 画面側のバージョンは index.html の <meta name="app-version"> から読む
const VERSION_META = document.querySelector('meta[name="app-version"]');
const APP_VERSION = VERSION_META?.content || '不明';
const APP_UPDATED = VERSION_META?.dataset.updated || '';

const CHARACTERS = {
  mama: { name: 'スナックのママ・百合子', avatar: '💄', pitch: 0.75, rate: 0.92,
    welcome: 'いらっしゃい。今夜は何を歌うの？ゆっくりしていってちょうだいね。' },
  dj:   { name: '熱血ライブDJ・ジョー', avatar: '🎧', pitch: 1.35, rate: 1.3,
    welcome: 'Yeah!! ようこそUTAGEへ！今夜もボルテージ上げていこうぜ！' },
  pro:  { name: '辛口AIプロデューサー・K-01', avatar: '🎛️', pitch: 1.0, rate: 1.08,
    welcome: 'ログインを確認しました。本日の目標は85点以上です。' },
};

// 通信失敗・タイムアウト時に使うセリフ
const FALLBACK = {
  mama: {
    intro: 'あら、いい選曲ねぇ。肩の力を抜いて、気持ちよく歌ってちょうだい。',
    interlude: 'いいわよぉ、その調子！',
    outro: 'お疲れさま。あなたの歌、ちゃんと心に届いたわよ。',
    outroNoMic: '聴かせてもらったわ。次はマイクを入れて歌ってみて？',
    chat: '今夜はゆっくりしていってね。',
  },
  dj: {
    intro: 'Yeah!! 神曲キター！最初から全開でぶっ飛ばしていこうぜ！',
    interlude: 'まだまだイケるぜ！',
    outro: '最高だったぜ！このまま次の曲もアゲていこう！',
    outroNoMic: 'いい曲だったな！次はマイクONで声を聞かせてくれよ！',
    chat: 'テンション上げていこうぜ！',
  },
  pro: {
    intro: '準備はいいですか。リズムのキープを意識してください。',
    interlude: 'テンポ、維持できています。',
    outro: 'お疲れさまでした。次はブレスの位置を意識しましょう。',
    outroNoMic: '採点にはマイクが必要です。次はマイクをONにしてください。',
    chat: '練習を始めましょう。',
  },
};

const PRESETS = {
  bath:    { time: 0.10, feedback: 0.30, echoMix: 0.35, reverbMix: 0.65, reverbSec: 1.3, tone: 5200 },
  room:    { time: 0.20, feedback: 0.38, echoMix: 0.45, reverbMix: 0.30, reverbSec: 1.6, tone: 3800 },
  stadium: { time: 0.38, feedback: 0.52, echoMix: 0.50, reverbMix: 0.55, reverbSec: 3.8, tone: 2600 },
  off:     { time: 0.20, feedback: 0.00, echoMix: 0.00, reverbMix: 0.00, reverbSec: 1.0, tone: 6000 },
  // 運行モードのトンネル演出用（画面のボタンには出さない）
  tunnel:  { time: 0.30, feedback: 0.60, echoMix: 0.55, reverbMix: 0.75, reverbSec: 3.2, tone: 2200 },
};

const TRIGGER_WORDS = /(行こう|いこう|イコウ|いこー|行こー)/;
const YT_STATE = { ENDED: 0, PLAYING: 1, PAUSED: 2, CUED: 5 };

const state = {
  token: null,
  profile: null,
  character: 'mama',
  ttsMode: 'gemini',
  geminiModel: CONFIG.GEMINI_MODEL || '',
  musicVol: 80,
  preset: 'room',
  favorites: [],
  favFilter: 'all',
  favType: 'all',      // マイリストの「曲の種類」絞り込み
  lists: [{ id: 'default', name: 'マイリスト', isDefault: true }],
  maxLists: 30,
  maxPerList: 200,
  curList: 'default',  // 表示中のマイリスト
  targetList: 'default', // 曲さがし・お出かけからの登録先
  favChecked: new Set(), // 「選曲」で流す曲（チェック）
  playMode: 'order',   // 'pick' | 'order' | 'shuffle'
  playTalk: false,
  playLoop: false,
  queue: null,         // 連続再生 {items, idx, mode, talk, loop, listName}
  searchResults: [],
  aiResults: [],
  resultMode: 'none',  // 'youtube' | 'ai'
  songMode: 'karaoke', // 'karaoke'=カラオケ音源だけ | 'any'=原曲・MVなどカラオケ用でない曲もOK | 'original'=カラオケ曲を除く
  aiCondition: '',
  dictating: false,
  naviHidden: false,
  dictRecog: null,
  suggestions: [],
  song: null,          // {videoId,title,artist,keyShift,memo,favId}
  player: null,
  playerReady: false,
  playerState: -1,
  pendingVideo: null,
  session: null,       // 1曲ぶんの歌唱記録
  prefetch: {},
  seeking: false,
  listening: false,
  recog: null,
  recogRunning: false,
  busyOuting: false,
  lastTrigger: 0,
  telopTimer: null,
  keySaveTimer: null,
  // 共有（家族・友人への限定公開）
  members: [],
  shareKey: '',
  membersLoaded: false,
  sharedGroups: [],
  sharedLoaded: false,
  focusGroup: null,     // 共有リンクから開いたリスト
  pubFilter: 'all',
  shareTarget: null,    // 送る対象 {kind:'song'|'list', fav}
};

/* ---------------------------------------------------------
 * ユーティリティ
 * ------------------------------------------------------- */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtTime(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
}
function fmtKey(k) {
  k = Number(k) || 0;
  return k === 0 ? '原曲キー' : (k > 0 ? `+${k}` : `−${Math.abs(k)}`);
}
function withTimeout(p, ms) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('時間切れです')), ms))]);
}
function toast(msg, type = 'info') {
  const t = $('#toast');
  t.textContent = msg;
  t.dataset.type = type;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.hidden = true; }, type === 'error' ? 5200 : 3200);
}
function parseYouTubeId(s) {
  const m = String(s).match(/(?:youtu\.be\/|[?&]v=|\/embed\/|\/shorts\/|\/live\/)([\w-]{11})/);
  return m ? m[1] : null;
}
function setBusy(form, busy, label) {
  const btn = form.querySelector('[type="submit"]');
  if (!btn) return;
  if (busy) { btn.dataset.label = btn.textContent; btn.textContent = label || '処理中…'; btn.disabled = true; }
  else { btn.textContent = btn.dataset.label || btn.textContent; btn.disabled = false; }
}
function b64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/* ---------------------------------------------------------
 * API
 * ------------------------------------------------------- */
async function api(action, payload = {}) {
  if (!isGasConfigured()) throw new Error('config.js の GAS_URL を設定してください');
  let res;
  try {
    res = await fetch(CONFIG.GAS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action, token: state.token, model: state.geminiModel, songMode: state.songMode, ...payload }),
    });
  } catch {
    throw new Error('サーバーに接続できません。通信環境を確認してください');
  }
  let data;
  try { data = await res.json(); } catch { throw new Error('サーバーの応答を読み取れません'); }
  if (!data.ok) {
    if (data.code === 'SESSION_EXPIRED') forceLogout(data.error);
    if (data.code === 'NEED_TERMS' && action !== 'agreeTerms') { stopEverything(); showAuth('view-terms'); }
    const e = new Error(data.error || 'エラーが発生しました');
    e.code = data.code;
    throw e;
  }
  if (data.model) noteUsedModel(data.model, data.fallback ? data.requestedModel : '');
  return data;
}

function isGasConfigured() {
  return !!CONFIG.GAS_URL && !CONFIG.GAS_URL.includes('XXXX') && /^https:\/\/script\.google\.com\//.test(CONFIG.GAS_URL);
}

/* ---------------------------------------------------------
 * バージョン情報
 * ------------------------------------------------------- */
const versionInfo = { server: null, serverUpdated: '', error: '', defaultModel: '', usedModel: '', fallbackFrom: '' };

function modelLabel(value) {
  const o = MODEL_OPTIONS.find(x => x.value === value);
  return o ? o.label : value;
}
/** 実際に使ったモデルを記録して表示（指定モデルが使えず切り替わった時はその旨も） */
function noteUsedModel(model, fallbackFrom) {
  if (versionInfo.usedModel === model && versionInfo.fallbackFrom === (fallbackFrom || '')) return;
  versionInfo.usedModel = model;
  versionInfo.fallbackFrom = fallbackFrom || '';
  renderVersion();
}
function modelText() {
  if (versionInfo.usedModel) {
    return `AI ${versionInfo.usedModel}${versionInfo.fallbackFrom ? `（${versionInfo.fallbackFrom} が使えないため自動で切替）` : ''}`;
  }
  if (state.geminiModel) return `AI ${state.geminiModel}`;
  return `AI 自動${versionInfo.defaultModel ? `（${versionInfo.defaultModel}）` : ''}`;
}

function renderVersion() {
  const front = `画面 v${APP_VERSION}${APP_UPDATED ? `（${APP_UPDATED}）` : ''}`;
  let server;
  if (versionInfo.server) server = `サーバー v${versionInfo.server}${versionInfo.serverUpdated ? `（${versionInfo.serverUpdated}）` : ''}`;
  else if (versionInfo.error) server = `サーバー：${versionInfo.error}`;
  else server = 'サーバー：確認中…';

  let warn = '';
  const minor = v => String(v).split('.').slice(0, 2).join('.');
  if (versionInfo.server && minor(versionInfo.server) !== minor(APP_VERSION)) {
    warn = `<span class="ver-warn">画面とサーバーのバージョンが違います。GASを「新バージョン」で再デプロイしたか、ブラウザの再読み込みで最新の画面になっているか確認してください。</span>`;
  }
  $$('[data-version-badge]').forEach(el => {
    el.textContent = `Ver. ${APP_VERSION}${APP_UPDATED ? `（${APP_UPDATED} 更新）` : ''}`;
  });
  $$('[data-version]').forEach(el => {
    el.innerHTML = `UTAGE　${esc(front)}　／　${esc(server)}　／　${esc(modelText())}${warn}`;
  });
}

async function loadVersion() {
  renderVersion();
  if (!isGasConfigured()) {
    versionInfo.error = 'config.js の GAS_URL が未設定です';
    renderVersion();
    return;
  }
  try {
    const r = await withTimeout(api('version'), 15000);
    versionInfo.server = r.version;
    versionInfo.serverUpdated = r.updated || '';
    versionInfo.defaultModel = r.defaultModel || '';
  } catch (err) {
    versionInfo.error = '接続できません';
    console.warn('version', err);
  }
  renderVersion();
}

/* ---------------------------------------------------------
 * 設定の保存
 * ------------------------------------------------------- */
function loadPrefs() {
  try { return JSON.parse(localStorage.getItem(CONFIG.PREF_KEY)) || {}; } catch { return {}; }
}
let prefsTimer = null;
function savePrefs() {
  clearTimeout(prefsTimer);
  prefsTimer = setTimeout(() => {
    localStorage.setItem(CONFIG.PREF_KEY, JSON.stringify({
      ttsMode: state.ttsMode, geminiModel: state.geminiModel, musicVol: state.musicVol, preset: state.preset, fx: MicFx.p,
      naviHidden: state.naviHidden, songMode: state.songMode,
      curList: state.curList, playMode: state.playMode, playTalk: state.playTalk, playLoop: state.playLoop,
      goEra: $('#sel-go-era')?.value || '', goVocal: $('#sel-go-vocal')?.value || '',
    }));
  }, 300);
}

/* ---------------------------------------------------------
 * 認証
 * ------------------------------------------------------- */
const EYE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3l18 18"/><path d="M10.6 5.1A10.9 10.9 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4.1M6.6 6.6C3.8 8.4 2 12 2 12s3.5 7 10 7a10 10 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>';

function setupPwToggles() {
  $$('.pw-toggle').forEach(btn => {
    btn.innerHTML = EYE;
    btn.addEventListener('click', () => {
      const inp = btn.parentElement.querySelector('input');
      const show = inp.type === 'password';
      inp.type = show ? 'text' : 'password';
      btn.innerHTML = show ? EYE_OFF : EYE;
      btn.setAttribute('aria-label', show ? 'パスワードを隠す' : 'パスワードを表示');
    });
  });
}

function showAuth(viewId) {
  $('#auth').hidden = false;
  $('#app').hidden = true;
  $$('.view').forEach(v => { v.hidden = v.id !== viewId; });
  const first = $(`#${viewId} input`);
  if (first) setTimeout(() => first.focus(), 50);
}

function saveSession() {
  localStorage.setItem(CONFIG.STORAGE_KEY, JSON.stringify({ token: state.token, profile: state.profile }));
}
function clearSession() {
  localStorage.removeItem(CONFIG.STORAGE_KEY);
  state.token = null;
  state.profile = null;
  state.members = [];
  state.shareKey = '';
  state.sharedGroups = [];
  state.focusGroup = null;
  state.membersLoaded = false;
  state.sharedLoaded = false;
}

function forceLogout(msg) {
  $$('dialog[open]').forEach(d => d.close());
  stopEverything();
  clearSession();
  showAuth('view-login');
  if (msg) toast(msg, 'error');
}

function stopEverything() {
  Voice.stop();
  if (MicFx.enabled) MicFx.disable();
  setListening(false);
  if (state.playerReady) { try { state.player.stopVideo(); } catch {} }
  state.session = null;
}

function bindAuth() {
  $$('[data-go]').forEach(b => b.addEventListener('click', () => showAuth(b.dataset.go)));

  $('#form-login').addEventListener('submit', async e => {
    e.preventDefault();
    const f = e.target;
    const email = f.email.value.trim();
    const password = f.password.value;
    if (!email || !password) return toast('メールアドレスとパスワードを入力してください', 'error');
    setBusy(f, true, 'ログイン中…');
    try {
      const r = await api('login', { email, password });
      state.token = r.token;
      state.profile = r.profile;
      saveSession();
      f.password.value = '';
      afterAuth(r);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setBusy(f, false);
    }
  });

  $('#form-register').addEventListener('submit', async e => {
    e.preventDefault();
    const f = e.target;
    const email = f.email.value.trim();
    const nickname = f.nickname.value.trim();
    if (!nickname || !email) return toast('ニックネームとメールアドレスを入力してください', 'error');
    const agree = readAgree(f);
    if (!agree) return toast('注意事項・免責事項・自己責任・当事者間での問題解決のすべてにチェックしてください', 'error');
    setBusy(f, true, '送信中…');
    try {
      const r = await api('register', { email, nickname, agree });
      toast(r.message);
      showAuth('view-login');
      $('#form-login').email.value = email;
      $('#form-login').password.focus();
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setBusy(f, false);
    }
  });

  $('#form-forgot').addEventListener('submit', async e => {
    e.preventDefault();
    const f = e.target;
    const email = f.email.value.trim();
    if (!email) return toast('メールアドレスを入力してください', 'error');
    setBusy(f, true, '送信中…');
    try {
      const r = await api('forgotPassword', { email });
      toast(r.message);
      showAuth('view-login');
      $('#form-login').email.value = email;
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setBusy(f, false);
    }
  });

  $('#form-reset').addEventListener('submit', async e => {
    e.preventDefault();
    const f = e.target;
    const pw1 = f.pw1.value, pw2 = f.pw2.value;
    if (pw1 !== pw2) return toast('2つのパスワードが一致しません', 'error');
    if (pw1.length < 8 || !/[A-Za-z]/.test(pw1) || !/\d/.test(pw1)) {
      return toast('英字と数字を含む8文字以上にしてください', 'error');
    }
    setBusy(f, true, '設定中…');
    try {
      const r = await api('setPassword', { newPassword: pw1 });
      state.profile = r.profile;
      saveSession();
      f.reset();
      toast('パスワードを設定しました');
      afterAuth({ mustReset: false, needTerms: r.needTerms });
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setBusy(f, false);
    }
  });

  $('#btn-reset-cancel').addEventListener('click', logout);

  // ログイン中のパスワード変更
  $('#form-change-pw').addEventListener('submit', async e => {
    e.preventDefault();
    const f = e.target;
    const cur = f.current.value, pw1 = f.pw1.value, pw2 = f.pw2.value;
    if (!cur) return toast('現在のパスワードを入力してください', 'error');
    if (pw1 !== pw2) return toast('新しいパスワードが2つで一致しません', 'error');
    if (pw1.length < 8 || !/[A-Za-z]/.test(pw1) || !/\d/.test(pw1)) {
      return toast('新しいパスワードは英字と数字を含む8文字以上にしてください', 'error');
    }
    if (pw1 === cur) return toast('新しいパスワードは現在のものと違うものにしてください', 'error');
    setBusy(f, true, '変更中…');
    try {
      const r = await api('changePassword', { currentPassword: cur, newPassword: pw1 });
      if (r.profile) { state.profile = r.profile; saveSession(); }
      f.reset();
      $('#dlg-password').close();
      toast(r.message || 'パスワードを変更しました');
    } catch (err) {
      if ($('#dlg-password').open) toast(err.message, 'error');
      f.current.value = '';
    } finally {
      setBusy(f, false);
    }
  });

  // 規約への同意（新規登録フォーム・既存会員の再同意）
  $$('.agree').forEach(box => {
    const form = box.closest('form');
    const sync = () => {
      const ok = !!readAgree(form);
      form.querySelector('[type="submit"]').disabled = !ok;
      const all = box.querySelector('[data-agree-all]');
      if (all) all.checked = ok;
    };
    box.addEventListener('change', e => {
      if (e.target.matches('[data-agree-all]')) {
        box.querySelectorAll('input[data-agree]').forEach(c => { c.checked = e.target.checked; });
      }
      sync();
    });
    form.addEventListener('reset', () => setTimeout(sync, 0));
    sync();
  });

  $('#form-terms').addEventListener('submit', async e => {
    e.preventDefault();
    const f = e.target;
    const agree = readAgree(f);
    if (!agree) return toast('すべての項目にチェックしてください', 'error');
    setBusy(f, true, '送信中…');
    try {
      const r = await api('agreeTerms', { agree });
      state.profile = r.profile;
      saveSession();
      f.reset();
      toast('ありがとうございます。UTAGEへようこそ');
      enterApp();
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setBusy(f, false);
      f.querySelector('[type="submit"]').disabled = !readAgree(f);
    }
  });
  $('#btn-terms-cancel').addEventListener('click', logout);

  $$('[data-open-terms]').forEach(b => b.addEventListener('click', () => openDialog('#dlg-terms')));
  $$('[data-open-help]').forEach(b => b.addEventListener('click', () => openDialog('#dlg-help')));
}

/** 4項目すべてにチェックがあれば同意オブジェクト、なければ null */
function readAgree(form) {
  const v = name => !!form.querySelector(`input[data-agree="${name}"]`)?.checked;
  const a = { notice: v('notice'), disclaimer: v('disclaimer'), selfResponsibility: v('self'), parties: v('parties') };
  return a.notice && a.disclaimer && a.selfResponsibility && a.parties ? a : null;
}

/** ログイン後の行き先（パスワード再設定 → 規約同意 → アプリ） */
function afterAuth(r) {
  if (r.mustReset) { showAuth('view-reset'); toast('新しいパスワードを設定してください'); return; }
  if (r.needTerms) { showAuth('view-terms'); toast('利用規約への同意をお願いします'); return; }
  enterApp();
}

function openDialog(sel) {
  const d = $(sel);
  if (!d || d.open) return;
  d.showModal();
  d.scrollTop = 0;
}

async function logout() {
  try { if (state.token) await api('logout'); } catch {}
  stopEverything();
  clearSession();
  showAuth('view-login');
}

function enterApp() {
  $('#auth').hidden = true;
  $('#app').hidden = false;
  $('#nick').textContent = state.profile?.nickname ? `${state.profile.nickname} さん` : '';
  state.character = state.profile?.character || 'mama';
  $('#sel-character').value = state.character;
  renderCharacter();
  showLine(CHARACTERS[state.character].welcome);
  state.membersLoaded = false;
  state.sharedLoaded = false;
  loadFavorites().then(handlePendingLink);
  if (localStorage.getItem(CONFIG.HELP_KEY) !== '1' && !sessionStorage.getItem(CONFIG.PENDING_LINK_KEY)) {
    localStorage.setItem(CONFIG.HELP_KEY, '1');
    setTimeout(() => openDialog('#dlg-help'), 600);
  }
}

/* ---------------------------------------------------------
 * AudioContext（全体で1つ）
 * ------------------------------------------------------- */
const AC = {
  ctx: null,
  get() {
    if (!this.ctx) {
      const C = window.AudioContext || window.webkitAudioContext;
      this.ctx = new C({ latencyHint: 'interactive' });
    }
    return this.ctx;
  },
  async resume() {
    const c = this.get();
    if (c.state === 'suspended') await c.resume();
    return c;
  },
};

function makeImpulse(ctx, seconds, decay = 2.4) {
  const rate = ctx.sampleRate;
  const len = Math.max(1, Math.floor(rate * seconds));
  const buf = ctx.createBuffer(2, len, rate);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
  }
  return buf;
}

/* ---------------------------------------------------------
 * マイク・エコー（Web Audio API）
 *  mic → HPF → 音量 ┬→ ドライ ───────────────┐
 *                   ├→ Delay ⇄ (LPF→Feedback) → エコー量 ┤→ マスター → リミッター → スピーカー
 *                   ├→ Convolver(残響) → 残響量 ──┘
 *                   └→ Analyser（メーター・採点）
 * ------------------------------------------------------- */
const MicFx = {
  enabled: false,
  stream: null,
  n: null,
  p: { micVol: 1.0, time: 0.20, feedback: 0.38, echoMix: 0.45, reverbMix: 0.30, reverbSec: 1.6, tone: 3800 },
  _tbuf: null,
  _fbuf: null,

  async enable() {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('このブラウザはマイク入力に対応していません');
    const ctx = await AC.resume();
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    const n = {};
    n.src = ctx.createMediaStreamSource(this.stream);
    n.hp = ctx.createBiquadFilter(); n.hp.type = 'highpass'; n.hp.frequency.value = 100;
    n.mic = ctx.createGain();
    n.analyser = ctx.createAnalyser(); n.analyser.fftSize = 1024; n.analyser.smoothingTimeConstant = 0.6;
    n.dry = ctx.createGain(); n.dry.gain.value = 1;
    n.delay = ctx.createDelay(1.0);
    n.fbFilter = ctx.createBiquadFilter(); n.fbFilter.type = 'lowpass';
    n.fb = ctx.createGain();
    n.echoWet = ctx.createGain();
    n.conv = ctx.createConvolver();
    n.revWet = ctx.createGain();
    n.master = ctx.createGain();
    n.limiter = ctx.createDynamicsCompressor();
    n.limiter.threshold.value = -6; n.limiter.knee.value = 0; n.limiter.ratio.value = 20;
    n.limiter.attack.value = 0.003; n.limiter.release.value = 0.1;

    n.src.connect(n.hp).connect(n.mic);
    n.mic.connect(n.analyser);
    n.mic.connect(n.dry).connect(n.master);
    n.mic.connect(n.delay);
    n.delay.connect(n.fbFilter);
    n.fbFilter.connect(n.fb);
    n.fb.connect(n.delay);
    n.fbFilter.connect(n.echoWet).connect(n.master);
    n.mic.connect(n.conv);
    n.conv.connect(n.revWet).connect(n.master);
    n.master.connect(n.limiter).connect(ctx.destination);

    n.conv.buffer = makeImpulse(ctx, this.p.reverbSec);
    this.n = n;
    this.enabled = true;
    this.apply(true);
    this.stream.getAudioTracks()[0].addEventListener('ended', () => { this.disable(); renderMicUI(); });
  },

  disable() {
    if (this.stream) this.stream.getTracks().forEach(t => t.stop());
    if (this.n) Object.values(this.n).forEach(node => { try { node.disconnect(); } catch {} });
    this.stream = null;
    this.n = null;
    this.enabled = false;
  },

  apply(instant = false) {
    if (!this.n) return;
    const t = AC.ctx.currentTime;
    const tc = instant ? 0.001 : 0.05;
    const n = this.n, p = this.p;
    n.mic.gain.setTargetAtTime(p.micVol, t, tc);
    n.delay.delayTime.setTargetAtTime(p.time, t, tc);
    n.fb.gain.setTargetAtTime(Math.min(p.feedback, 0.85), t, tc);
    n.fbFilter.frequency.setTargetAtTime(p.tone, t, tc);
    n.echoWet.gain.setTargetAtTime(p.echoMix, t, tc);
    n.revWet.gain.setTargetAtTime(p.reverbMix, t, tc);
  },

  set(key, value) {
    this.p[key] = value;
    this.apply();
  },

  preset(name) {
    const pr = PRESETS[name];
    if (!pr) return;
    const prevSec = this.p.reverbSec;
    Object.assign(this.p, pr);
    if (this.n && prevSec !== pr.reverbSec) this.n.conv.buffer = makeImpulse(AC.ctx, pr.reverbSec);
    this.apply();
  },

  rms() {
    if (!this.n) return 0;
    const an = this.n.analyser;
    if (!this._tbuf) this._tbuf = new Float32Array(an.fftSize);
    an.getFloatTimeDomainData(this._tbuf);
    let s = 0;
    for (let i = 0; i < this._tbuf.length; i++) s += this._tbuf[i] * this._tbuf[i];
    return Math.sqrt(s / this._tbuf.length);
  },
};

const SLIDERS = [
  { key: 'micVol',    el: '#sl-mic',  out: '#out-mic',  fmt: v => `${Math.round(v * 100)}%` },
  { key: 'feedback',  el: '#sl-fb',   out: '#out-fb',   fmt: v => `${Math.round(v / 0.85 * 100)}%` },
  { key: 'time',      el: '#sl-time', out: '#out-time', fmt: v => `${v.toFixed(2)}秒` },
  { key: 'reverbMix', el: '#sl-rev',  out: '#out-rev',  fmt: v => `${Math.round(v * 100)}%` },
];

function syncSliders() {
  SLIDERS.forEach(s => {
    const v = MicFx.p[s.key];
    $(s.el).value = v;
    $(s.out).textContent = s.fmt(v);
  });
  $$('.preset').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.preset === state.preset)));
}

function renderMicUI() {
  const on = MicFx.enabled;
  $('#btn-mic').setAttribute('aria-pressed', String(on));
  $('#btn-mic').textContent = on ? 'マイクをOFFにする' : 'マイクをONにする';
  $('#mic-state').textContent = on ? 'ON' : 'OFF';
  $('#mic-state').classList.toggle('is-on', on);
  if (!on) drawMeter();
}

function bindMic() {
  $('#btn-mic').addEventListener('click', async () => {
    if (MicFx.enabled) { MicFx.disable(); renderMicUI(); return; }
    if (localStorage.getItem(CONFIG.HOWL_KEY) !== '1') {
      const dlg = $('#dlg-howl');
      dlg.returnValue = '';
      dlg.showModal();
      const result = await new Promise(res => dlg.addEventListener('close', () => res(dlg.returnValue), { once: true }));
      if (result !== 'ok') return;
      if ($('#howl-skip').checked) localStorage.setItem(CONFIG.HOWL_KEY, '1');
    }
    try {
      await MicFx.enable();
      renderMicUI();
      meterLoop();
      toast('マイクをONにしました。音量は小さめから上げてください');
    } catch (err) {
      console.error(err);
      const msg = err.name === 'NotAllowedError'
        ? 'マイクの使用が許可されていません。アドレスバーの鍵マークからマイクを「許可」にしてください'
        : (err.message || 'マイクを開始できませんでした');
      toast(msg, 'error');
      MicFx.disable();
      renderMicUI();
    }
  });

  $$('.preset').forEach(b => b.addEventListener('click', () => {
    state.preset = b.dataset.preset;
    MicFx.preset(state.preset);
    syncSliders();
    savePrefs();
  }));

  SLIDERS.forEach(s => {
    $(s.el).addEventListener('input', e => {
      const v = parseFloat(e.target.value);
      MicFx.set(s.key, v);
      // オフ状態から深さを動かしたらエコーを戻す
      if (s.key === 'feedback' && MicFx.p.echoMix === 0 && v > 0) MicFx.set('echoMix', 0.45);
      $(s.out).textContent = s.fmt(v);
      if (s.key !== 'micVol') {
        state.preset = 'custom';
        $$('.preset').forEach(btn => btn.setAttribute('aria-pressed', 'false'));
      }
      savePrefs();
    });
  });
}

function drawMeter() {
  const cv = $('#meter');
  const g = cv.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth, h = cv.clientHeight;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
  }
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);

  const bars = 28, seg = 10, gap = 3, pad = 8;
  const bw = (w - pad * 2 - gap * (bars - 1)) / bars;
  const sh = (h - pad * 2 - gap * (seg - 1)) / seg;
  let bins = null;
  if (MicFx.enabled && MicFx.n) {
    const an = MicFx.n.analyser;
    if (!MicFx._fbuf) MicFx._fbuf = new Uint8Array(an.frequencyBinCount);
    an.getByteFrequencyData(MicFx._fbuf);
    bins = MicFx._fbuf;
  }
  for (let i = 0; i < bars; i++) {
    let lit = 0;
    if (bins) {
      const idx = Math.min(bins.length - 1, Math.floor(Math.pow(i / bars, 1.6) * bins.length * 0.55) + 1);
      lit = Math.round((bins[idx] / 255) * seg);
    }
    for (let s = 0; s < seg; s++) {
      const on = s < lit;
      g.fillStyle = on ? (s >= seg - 2 ? '#E85D8E' : s >= seg - 4 ? '#F4B942' : '#7BE6EE') : 'rgba(246,234,219,0.06)';
      g.fillRect(pad + i * (bw + gap), h - pad - (s + 1) * sh - s * gap, bw, sh);
    }
  }
}
function meterLoop() {
  drawMeter();
  if (MicFx.enabled) requestAnimationFrame(meterLoop);
}

/* ---------------------------------------------------------
 * ボイス（Gemini TTS / ブラウザ音声）
 * ------------------------------------------------------- */
let jaVoice = null;
function pickJaVoice() {
  if (!('speechSynthesis' in window)) return null;
  const vs = speechSynthesis.getVoices().filter(v => /ja[-_]JP/i.test(v.lang));
  jaVoice = vs.find(v => /Google/.test(v.name)) || vs[0] || null;
  return jaVoice;
}
if ('speechSynthesis' in window) speechSynthesis.onvoiceschanged = pickJaVoice;

const Voice = {
  speaking: false,
  source: null,
  token: 0,

  async say(text, audio) {
    text = speechText(text);
    if (!text) return;
    // 声なし：文字（吹き出し・字幕）だけ出して、待たずに次へ進む
    if (state.ttsMode === 'none') {
      this.stop();
      showLine(text);
      const c = CHARACTERS[state.character];
      telop(text, (text.length * 0.14) / c.rate);
      return;
    }
    const my = ++this.token;
    this.stop(true);
    this.speaking = true;
    showLine(text);
    $('#navi').classList.add('is-speaking');
    $('#btn-navi-show').classList.add('is-speaking');
    duck(true);
    updateListening();
    try {
      if (audio && audio.data) await this.playPcm(text, audio);
      else await this.browser(text);
    } catch (err) {
      console.warn('voice', err);
      if (my === this.token) { try { await this.browser(text); } catch {} }
    } finally {
      if (my === this.token) {
        this.speaking = false;
        $('#navi').classList.remove('is-speaking');
        $('#btn-navi-show').classList.remove('is-speaking');
        duck(false);
        updateListening();
      }
    }
  },

  async playPcm(text, audio) {
    const ctx = await AC.resume();
    const bytes = b64ToBytes(audio.data);
    const mime = String(audio.mimeType || '').toLowerCase();
    let buffer;
    if (mime.includes('l16') || mime.includes('pcm')) {
      const rate = parseInt((mime.match(/rate=(\d+)/) || [])[1] || '24000', 10);
      const samples = bytes.length >> 1;
      buffer = ctx.createBuffer(1, samples, rate);
      const ch = buffer.getChannelData(0);
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let i = 0; i < samples; i++) ch[i] = dv.getInt16(i * 2, true) / 32768;
    } else {
      buffer = await ctx.decodeAudioData(bytes.buffer.slice(0));
    }
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const g = ctx.createGain();
    g.gain.value = 1.0;
    src.connect(g).connect(ctx.destination);
    this.source = src;
    telop(text, buffer.duration);
    await new Promise(res => { src.onended = res; src.start(); });
    this.source = null;
  },

  browser(text) {
    return new Promise(resolve => {
      const c = CHARACTERS[state.character];
      const est = (text.length * 0.14) / c.rate;
      telop(text, est);
      if (!('speechSynthesis' in window)) { setTimeout(resolve, est * 1000); return; }
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'ja-JP';
      u.pitch = c.pitch;
      u.rate = c.rate;
      const v = jaVoice || pickJaVoice();
      if (v) u.voice = v;
      let done = false;
      const fin = () => { if (!done) { done = true; resolve(); } };
      u.onend = fin;
      u.onerror = fin;
      setTimeout(fin, est * 1000 + 5000);
      speechSynthesis.cancel();
      speechSynthesis.speak(u);
    });
  },

  stop(keepFlag = false) {
    if (this.source) { try { this.source.stop(); } catch {} this.source = null; }
    if ('speechSynthesis' in window) speechSynthesis.cancel();
    if (!keepFlag) {
      this.token++;
      this.speaking = false;
      $('#navi')?.classList.remove('is-speaking');
      $('#btn-navi-show')?.classList.remove('is-speaking');
      duck(false);
    }
  },
};

function duck(on) {
  if (!state.playerReady) return;
  try { state.player.setVolume(on ? Math.round(state.musicVol * 0.3) : state.musicVol); } catch {}
}

function showLine(text) { $('#navi-bubble').textContent = text; }

/** 読み上げ前に「〜で読み上げてください」「セリフ：」「（明るく）」などの指示・ト書きを除く（サーバー側と同じ処理） */
function speechText(s) {
  const orig = String(s || '').trim();
  let t = orig;
  for (let i = 0; i < 3; i++) {
    const before = t;
    t = t
      .replace(/^(Say|Read|Speak)\b[^:：]{0,60}[:：]\s*/i, '')
      .replace(/^(セリフ|台詞|ナレーション|アナウンス|本文|読み上げ文|読み上げ用|テキスト|話し手|キャラクター)[^:：]{0,12}[:：]\s*/, '')
      .replace(/^[（(【\[〈][^）)】\]〉]{0,30}[）)】\]〉]\s*/, '')
      .replace(/^[^。！？!?「」]{0,60}?(で|として|風に|らしく|ように|口調で|声で|調子で|トーンで|感じで)[^。！？!?「」]{0,15}?(読み上げ|よみあげ|話し|喋っ|しゃべっ|言っ|語っ|アナウンスし|ナレーションし)て(ください|下さい|ほしい|欲しい)[。．、，,:：!！\s]*/, '')
      .replace(/^[^。！？!?「」]{0,40}?(読み上げ|よみあげ)(ます|てください|て下さい)[。．、，,:：!！\s]*/, '')
      .replace(/^[「『"']+|[」』"']+$/g, '')
      .trim();
    if (t === before) break;
  }
  t = t
    .replace(/[、,]?\s*(と|って)\s*(読み上げ|話し|言っ)て(ください|下さい)[。．!！]?$/, '')
    .replace(/[（(][^）)]{0,20}[）)]/g, '')
    .trim();
  return t || orig;
}

/** Gemini音声を使うモードか（字幕あり・なしの両方） */
function useGeminiVoice() {
  return state.ttsMode === 'gemini' || state.ttsMode === 'gemini-notext';
}

function telop(text, sec) {
  const el = $('#telop');
  // ナビ非表示中・「字幕なし」モードでは動画の上に字幕を出さない（歌詞が隠れるため）
  if (state.naviHidden || state.ttsMode === 'gemini-notext') { el.hidden = true; return; }
  el.innerHTML = '';
  const span = document.createElement('span');
  span.className = 'telop-text is-wipe';
  span.textContent = text;
  span.dataset.text = text;
  span.style.setProperty('--dur', `${Math.max(1, sec).toFixed(2)}s`);
  el.appendChild(span);
  el.hidden = false;
  clearTimeout(state.telopTimer);
  state.telopTimer = setTimeout(() => { el.hidden = true; }, (Math.max(1, sec) + 1.8) * 1000);
}

/** ナビ表示のON/OFF（声はそのまま。声を止めたい時はヘッダーの「声」で） */
function applyNaviVisibility() {
  $('#navi').hidden = state.naviHidden;
  $('#btn-navi-show').hidden = !state.naviHidden;
  if (state.naviHidden) $('#telop').hidden = true;
}
function setNaviHidden(hidden) {
  const wasSilent = state.ttsMode === 'none' && state.naviHidden;
  state.naviHidden = hidden;
  if (wasSilent && !hidden && state.song) state.prefetch = { intro: fetchLine('intro') };
  applyNaviVisibility();
  savePrefs();
  (hidden ? $('#btn-navi-show') : $('#btn-navi-hide')).focus();
}

function setNavi(busy, text = '') {
  $('#navi').classList.toggle('is-busy', busy);
  $('#navi-status').textContent = busy ? text : '';
}

function renderCharacter() {
  const c = CHARACTERS[state.character];
  $('#navi').dataset.character = state.character;
  $('#navi-avatar').textContent = c.avatar;
  $('#navi-name').textContent = c.name;
}

function fallbackLine(scene, extra = {}) {
  const f = FALLBACK[state.character] || FALLBACK.mama;
  if (scene === 'outro' && (extra.score === null || extra.score === undefined)) return f.outroNoMic;
  return f[scene] || f.chat;
}

/** セリフ（＋音声）を取得。失敗時はフォールバックのセリフを返す */
function fetchLine(scene, extra = {}) {
  // 声なし＋ナビ非表示なら、誰にも届かないのでAIを呼ばない（利用回数の節約）
  if (state.ttsMode === 'none' && state.naviHidden) return Promise.resolve({ text: '', audio: null });
  const s = state.song;
  const payload = {
    scene,
    character: state.character,
    withAudio: useGeminiVoice(),
    song: s ? { title: s.title, artist: s.artist, keyShift: s.keyShift, memo: s.memo } : null,
    ...extra,
  };
  return withTimeout(api('aiSpeak', payload), CONFIG.AI_TIMEOUT_MS)
    .then(r => {
      if (r.ttsError) console.warn('TTS:', r.ttsError);
      return { text: r.text, audio: r.audio };
    })
    .catch(err => {
      console.warn('aiSpeak', err);
      return { text: fallbackLine(scene, extra), audio: null };
    });
}

/* ---------------------------------------------------------
 * YouTube プレイヤー
 * ------------------------------------------------------- */
window.onYouTubeIframeAPIReady = function () {
  state.player = new YT.Player('yt-player', {
    width: '100%',
    height: '100%',
    playerVars: { playsinline: 1, rel: 0, modestbranding: 1, fs: 1 },
    events: {
      onReady: () => {
        state.playerReady = true;
        state.player.setVolume(state.musicVol);
        if (state.pendingVideo) { state.player.cueVideoById(state.pendingVideo); state.pendingVideo = null; }
      },
      onStateChange: onPlayerState,
      onError: e => {
        const msg = (e.data === 101 || e.data === 150)
          ? 'この動画は外部サイトでの再生が許可されていません。別の動画を選んでください'
          : 'この動画を再生できませんでした。別の動画を選んでください';
        toast(msg, 'error');
        // 連続再生中なら、再生できない曲は飛ばして次へ
        if (state.queue) setTimeout(() => { if (state.queue) queueAdvance(); }, 1500);
      },
    },
  });
};

function onPlayerState(e) {
  state.playerState = e.data;
  $('#btn-play').classList.toggle('is-playing', e.data === YT_STATE.PLAYING);
  $('#btn-play').setAttribute('aria-label', e.data === YT_STATE.PLAYING ? '一時停止' : '再生');

  if (e.data === YT_STATE.PLAYING) {
    if (!state.session) startSession();
    state.session.playing = true;
    if (state.song && !state.song.title) {
      const d = state.player.getVideoData?.();
      if (d?.title) { state.song.title = d.title; renderNow(); }
    }
  } else if (e.data === YT_STATE.PAUSED) {
    if (state.session) state.session.playing = false;
  } else if (e.data === YT_STATE.ENDED) {
    // 連続再生中なら、採点・講評のあと次の曲へ
    finishSong().catch(() => {}).finally(() => { if (state.queue) queueAdvance(); });
  }
  updateListening();
}

function setSong(song, opts = {}) {
  // 連続再生の外から曲を選んだら、連続再生は終わり
  if (state.queue && !opts.fromQueue) stopQueue(true);
  Voice.stop();
  state.song = {
    videoId: song.videoId,
    title: song.title || '',
    artist: song.artist || '',
    keyShift: Number(song.keyShift) || 0,
    memo: song.memo || '',
    favId: song.favId || song.id || null,
  };
  // マイリストにあれば情報を引き継ぐ（指定のマイリスト曲 → 同じ動画の曲）
  const fav = state.favorites.find(f => f.id === state.song.favId && f.videoId === state.song.videoId)
    || state.favorites.find(f => f.videoId === state.song.videoId);
  if (fav) Object.assign(state.song, { title: fav.title, artist: fav.artist, keyShift: fav.keyShift, memo: fav.memo, favId: fav.id });

  state.session = null;
  state.prefetch = { intro: fetchLine('intro') };
  $('#score-card').hidden = true;
  $('#screen-empty').hidden = true;
  if (state.playerReady) state.player.cueVideoById(state.song.videoId);
  else state.pendingVideo = state.song.videoId;
  renderNow();
}

async function startWithIntro() {
  if (!state.song) return toast('先に曲を選んでください', 'error');
  await AC.resume().catch(() => {});
  if (state.playerState === YT_STATE.PLAYING) state.player.pauseVideo();
  setNavi(true, '曲紹介を準備中');
  $('#btn-intro').disabled = true;
  const line = await (state.prefetch.intro || fetchLine('intro'));
  state.prefetch.intro = null;
  setNavi(false);
  $('#btn-intro').disabled = false;
  await Voice.say(line.text, line.audio);
  if (state.playerReady) state.player.playVideo();
}

function renderNow() {
  const s = state.song;
  const has = !!s;
  $('#now-title').textContent = has ? (s.title || '（曲名を取得中）') : '曲が選ばれていません';
  $('#now-artist').textContent = has ? s.artist : '';
  $('#now-key').textContent = has ? fmtKey(s.keyShift) : '原曲キー';
  $('#now-memo').hidden = !(has && s.memo);
  $('#now-memo').textContent = has && s.memo ? `練習メモ：${s.memo}` : '';
  ['#btn-restart', '#btn-back10', '#btn-play', '#btn-intro', '#seek', '#key-down', '#key-up', '#btn-fav-now']
    .forEach(id => { $(id).disabled = !has; });
  $('#btn-fav-now').textContent = has && s.favId ? 'マイリストを編集' : 'マイリストに保存';
}

function bindPlayer() {
  $('#btn-play').addEventListener('click', () => {
    if (!state.playerReady || !state.song) return;
    AC.resume().catch(() => {});
    if (state.playerState === YT_STATE.PLAYING) state.player.pauseVideo();
    else state.player.playVideo();
  });
  $('#btn-restart').addEventListener('click', () => {
    if (!state.playerReady) return;
    state.session = null;
    $('#score-card').hidden = true;
    state.player.seekTo(0, true);
    state.player.playVideo();
  });
  $('#btn-back10').addEventListener('click', () => {
    if (!state.playerReady) return;
    state.player.seekTo(Math.max(0, state.player.getCurrentTime() - 10), true);
  });
  $('#btn-intro').addEventListener('click', startWithIntro);

  const seek = $('#seek');
  seek.addEventListener('input', () => {
    state.seeking = true;
    const d = state.player?.getDuration?.() || 0;
    $('#t-cur').textContent = fmtTime(d * seek.value / 1000);
  });
  seek.addEventListener('change', () => {
    const d = state.player?.getDuration?.() || 0;
    if (d) state.player.seekTo(d * seek.value / 1000, true);
    state.seeking = false;
  });

  const vol = $('#vol');
  vol.value = state.musicVol;
  vol.addEventListener('input', () => {
    state.musicVol = Number(vol.value);
    if (state.playerReady && !Voice.speaking) state.player.setVolume(state.musicVol);
    savePrefs();
  });

  $('#key-down').addEventListener('click', () => changeKey(-1));
  $('#key-up').addEventListener('click', () => changeKey(1));
  $('#btn-fav-now').addEventListener('click', () => {
    if (!state.song) return;
    const fav = state.favorites.find(f => f.id === state.song.favId);
    openFavDialog(fav || { ...state.song, isOhako: false });
  });

  setInterval(() => {
    if (!state.playerReady || state.seeking || !state.player.getDuration) return;
    const d = state.player.getDuration() || 0;
    const c = state.player.getCurrentTime() || 0;
    $('#seek').value = d ? Math.round(c / d * 1000) : 0;
    $('#t-cur').textContent = fmtTime(c);
    $('#t-dur').textContent = fmtTime(d);
  }, 500);

  setInterval(tick, 100);
}

function changeKey(delta) {
  if (!state.song) return;
  state.song.keyShift = Math.max(-12, Math.min(12, (state.song.keyShift || 0) + delta));
  renderNow();
  if (state.song.favId) {
    clearTimeout(state.keySaveTimer);
    state.keySaveTimer = setTimeout(async () => {
      const fav = state.favorites.find(f => f.id === state.song.favId);
      if (!fav) return;
      try {
        const r = await api('saveFavorite', { fav: { ...fav, keyShift: state.song.keyShift } });
        upsertFav(r.fav);
      } catch (err) { toast(err.message, 'error'); }
    }, 900);
  }
}

/* ---------------------------------------------------------
 * 歌唱セッション（間奏の合いの手・簡易採点）
 * ------------------------------------------------------- */
function startSession() {
  state.session = {
    playing: true, playMs: 0, frames: 0, voiced: 0, sum: 0, sumSq: 0, silentMs: 0,
    interludeDone: false, micUsed: MicFx.enabled,
  };
  $('#score-card').hidden = true;
  state.prefetch.interlude = fetchLine('interlude');
}

function tick() {
  const s = state.session;
  if (!s || !s.playing) return;
  s.playMs += 100;
  if (MicFx.enabled) {
    s.micUsed = true;
    const r = MicFx.rms();
    s.frames++;
    if (r > CONFIG.VOICE_THRESHOLD) {
      s.voiced++; s.sum += r; s.sumSq += r * r; s.silentMs = 0;
    } else {
      s.silentMs += 100;
    }
  }
  if (s.interludeDone || Voice.speaking || !state.playerReady) return;
  const cur = state.player.getCurrentTime(), dur = state.player.getDuration();
  if (!dur) return;
  const inWindow = s.playMs > 40000 && cur < dur - 25;
  const micTrigger = MicFx.enabled && s.voiced > 50 && s.silentMs >= 7000; // しばらく歌ってから7秒の無音＝間奏
  const timeTrigger = cur >= dur * 0.55;                                  // マイクなし・検知できない時の保険
  if (inWindow && (micTrigger || timeTrigger)) {
    s.interludeDone = true;
    doInterlude();
  }
}

async function doInterlude() {
  const line = await (state.prefetch.interlude || fetchLine('interlude'));
  state.prefetch.interlude = null;
  if (state.playerState !== YT_STATE.PLAYING) return;
  Voice.say(line.text, line.audio);
}

function computeScore(s) {
  if (!s || !s.micUsed || s.frames < 100) return null;
  if (s.voiced < 20) return { score: 60, voicedPct: Math.round(s.voiced / s.frames * 100), stability: 'ほぼ無音' };
  const ratio = s.voiced / s.frames;
  const mean = s.sum / s.voiced;
  const variance = Math.max(0, s.sumSq / s.voiced - mean * mean);
  const cv = Math.sqrt(variance) / mean;
  const ratioPt = 15 * (1 - Math.min(1, Math.abs(ratio - 0.55) / 0.55));
  const stabPt = 10 * (1 - Math.min(1, cv / 1.2));
  const lenPt = Math.min(5, (s.voiced / 600) * 5);
  const score = Math.min(100, 70 + ratioPt + stabPt + lenPt);
  return {
    score: Math.round(score * 1000) / 1000,
    voicedPct: Math.round(ratio * 100),
    stability: cv < 0.45 ? 'とても安定' : cv < 0.75 ? '安定' : cv < 1.0 ? 'やや不安定' : '不安定',
  };
}

async function finishSong() {
  const s = state.session;
  state.session = null;
  if (!s) return;
  const songSnap = state.song ? { ...state.song } : null;
  const result = computeScore(s);
  const card = $('#score-card');
  // 連続再生（ナビなし）：講評は省いて、すぐ次の曲へ
  if (state.queue && !state.queue.talk) {
    card.hidden = !result;
    if (result) {
      $('#score-num').textContent = result.score.toFixed(3);
      $('#score-detail').textContent = `歌っていた割合 ${result.voicedPct}%／声量の安定感：${result.stability}`;
    }
    return;
  }
  card.hidden = false;
  $('#score-num').textContent = result ? '…' : '--';
  $('#score-detail').textContent = result ? '採点中' : 'マイクOFFのため採点なし';
  setNavi(true, '講評を考え中');
  const line = await fetchLine('outro', {
    score: result ? result.score : null,
    stats: result ? { voicedPct: result.voicedPct, stability: result.stability } : null,
  });
  setNavi(false);
  if (result) {
    $('#score-num').textContent = result.score.toFixed(3);
    $('#score-detail').textContent = `歌っていた割合 ${result.voicedPct}%／声量の安定感：${result.stability}`;
  }
  await Voice.say(line.text, line.audio);
  // 運行モード：駅ごとの記録・アナウンス・次の曲へのカウントダウン
  if (window.Tabi && !state.queue) Tabi.onSongFinished(songSnap, result);
}

/* ---------------------------------------------------------
 * 曲さがし（AI選曲・YouTube検索・音声入力）
 * ------------------------------------------------------- */
const normKey = (title, artist) => `${title}|${artist}`.replace(/[\s　]/g, '').toLowerCase();

/** 登録先のリスト（state.targetList）にすでにあるか */
function isInMylist(song, listId = state.targetList) {
  const k = normKey(song.title, song.artist);
  return state.favorites.some(f => f.listId === listId
    && (normKey(f.title, f.artist) === k || (song.videoId && f.videoId === song.videoId)));
}

/* 曲の種類：カラオケ音源だけ／原曲・MVなどカラオケ用でない曲もOK
 *  曲さがし・お出かけの両方に同じ切り替えがあり、どちらで変えても連動する。
 *  サーバーには api() が毎回 songMode を送る（AI選曲・動画さがし・お出かけ選曲に反映） */
const SONG_MODES = {
  karaoke: {
    label: 'カラオケ音源',
    hint: 'カラオケ用の動画（歌詞テロップ付き・ボーカルなし）を優先して探します。',
    toast: 'カラオケ音源モードにしました',
  },
  any: {
    label: '原曲・MVもOK',
    hint: '歌手の公式MV・ライブ映像・洋楽・アニメ/ゲーム曲・クラシック・インストなど、カラオケ用でない曲も選べます。原曲は歌声入りなので、一緒に歌ったり聴いて楽しむ時に。',
    toast: '原曲・MVもOKモードにしました（カラオケ用でない曲も選べます）',
  },
  original: {
    label: 'カラオケ以外',
    hint: 'カラオケ動画（歌詞テロップ・オフボーカル・カラオケ配信）を除いて、原曲・公式MV・ライブ映像だけを探します。じっくり聴きたい時に。',
    toast: 'カラオケ以外モードにしました（カラオケ動画は出しません）',
  },
};
/** カラオケ動画らしいタイトル・チャンネル名（画面側の念のための除外に使う） */
const KARAOKE_RE = /カラオケ|からおけ|karaoke|off\s*vocal|オフボーカル|instrumental|インスト|歌詞付き|ガイドメロディ|joysound|dam\s*channel|pianoforte|カバー\s*カラオケ/i;
function renderSongMode() {
  $$('[data-songmode]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.songmode === state.songMode)));
  $$('[data-songmode-hint]').forEach(p => { p.textContent = SONG_MODES[state.songMode]?.hint || ''; });
}
function setSongMode(mode) {
  if (!SONG_MODES[mode]) return;
  if (state.songMode === mode) return;
  state.songMode = mode;
  renderSongMode();
  savePrefs();
  toast(SONG_MODES[mode].toast);
}
function bindSongMode() {
  document.addEventListener('click', e => {
    const b = e.target.closest('[data-songmode]');
    if (!b) return;
    e.preventDefault();
    setSongMode(b.dataset.songmode);
  });
}

function bindSearch() {
  const form = $('#form-search');
  bindSongMode();

  // Enter・「AIで選曲」ボタン：URLならそのままセット、それ以外はAI選曲
  form.addEventListener('submit', e => {
    e.preventDefault();
    const q = form.q.value.trim();
    const id = parseYouTubeId(q);
    if (id) {
      setSong({ videoId: id });
      toast('動画をセットしました');
      return;
    }
    runAiPick();
  });

  $('#btn-yt-search').addEventListener('click', () => runYouTubeSearch(form.q.value.trim()));
  $('#btn-dictate').addEventListener('click', toggleDictation);

  $('#search-results').addEventListener('click', async e => {
    const li = e.target.closest('li[data-idx]');
    if (!li) return;
    const idx = Number(li.dataset.idx);

    if (state.resultMode === 'ai') {
      const cb = e.target.closest('input[type="checkbox"]');
      if (cb) {
        state.aiResults[idx].checked = cb.checked;
        li.classList.toggle('is-checked', cb.checked);
        renderPickBar();
        return;
      }
      const btn = e.target.closest('button[data-act]');
      if (!btn) return;
      const song = state.aiResults[idx];
      if (btn.dataset.act === 'sing' || btn.dataset.act === 'set') {
        const ok = await ensureVideo(song, btn);
        if (!ok) return;
        setSong({ videoId: song.videoId, title: song.title, artist: song.artist });
        if (btn.dataset.act === 'sing') startWithIntro(); else toast('セットしました');
      }
      return;
    }

    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const item = state.searchResults[idx];
    if (!item) return;
    if (btn.dataset.act === 'set') { setSong({ videoId: item.videoId, title: item.title }); toast('セットしました。「曲紹介から歌う」で始めましょう'); }
    if (btn.dataset.act === 'fav') openFavDialog({ videoId: item.videoId, title: item.title, artist: '', keyShift: 0, memo: '', isOhako: false, listId: state.targetList, songMode: state.songMode });
  });

  $('#chk-pick-all').addEventListener('change', e => {
    state.aiResults.forEach(s => { if (!s.registered) s.checked = e.target.checked; });
    renderSearch();
  });
  $('#btn-pick-add').addEventListener('click', registerChecked);
}

async function runAiPick() {
  const form = $('#form-search');
  const keyword = form.q.value.trim();
  const era = $('#sel-era').value;
  const vocal = $('#sel-vocal').value;
  if (!keyword && !era && !vocal) {
    toast('キーワードを入れるか、年代・ボーカルを選んでください', 'error');
    return;
  }
  const list = $('#search-results');
  $('#pick-bar').hidden = true;
  $('#result-head').hidden = true;
  list.innerHTML = '<li class="empty">AIが選曲しています…</li>';
  setBusy(form, true, '選曲中…');
  try {
    const r = await withTimeout(api('aiPickSongs', { keyword, era, vocal, count: 10 }), 45000);
    state.aiCondition = r.condition || '';
    state.aiMode = state.songMode;
    state.aiResults = (r.songs || []).map(s => ({ ...s, checked: false, registered: isInMylist(s), videoId: '' }));
    state.resultMode = 'ai';
    renderSearch();
  } catch (err) {
    list.innerHTML = `<li class="empty">${esc(err.message)}</li>`;
  } finally {
    setBusy(form, false);
  }
}

async function runYouTubeSearch(q) {
  if (!q) { toast('検索ワードを入力してください', 'error'); return; }
  const id = parseYouTubeId(q);
  if (id) { setSong({ videoId: id }); toast('動画をセットしました'); return; }
  const btn = $('#btn-yt-search');
  const list = $('#search-results');
  $('#pick-bar').hidden = true;
  $('#result-head').hidden = true;
  list.innerHTML = '<li class="empty">検索中…</li>';
  btn.disabled = true;
  try {
    const r = await api('searchVideos', { q, karaoke: state.songMode === 'karaoke' });
    // カラオケ以外モード：サーバーでも除外しているが、念のため画面側でも外す
    state.searchResults = state.songMode === 'original'
      ? (r.items || []).filter(it => !KARAOKE_RE.test(`${it.title} ${it.channel}`))
      : r.items;
    state.resultMode = 'youtube';
    renderSearch();
  } catch (err) {
    list.innerHTML = `<li class="empty">${esc(err.message)}</li>`;
  } finally {
    btn.disabled = false;
  }
}

/** AI選曲の曲にYouTube動画IDが無ければ探す */
async function ensureVideo(song, btn) {
  if (song.videoId) return true;
  const label = btn?.textContent;
  if (btn) { btn.disabled = true; btn.textContent = '動画を探し中…'; }
  try {
    const r = await api('resolveVideos', { songs: [{ title: song.title, artist: song.artist }] });
    const v = r.songs?.[0]?.videoId;
    if (!v) {
      const what = state.songMode === 'karaoke' ? 'カラオケ動画' : state.songMode === 'original' ? 'カラオケ以外の動画（原曲・MV）' : '動画';
      toast(`${what}が見つかりませんでした。「YouTubeで検索」も試してください`, 'error');
      return false;
    }
    song.videoId = v;
    return true;
  } catch (err) {
    toast(err.message, 'error');
    return false;
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = label; }
  }
}

function renderSearch() {
  const list = $('#search-results');
  const head = $('#result-head');

  if (state.resultMode === 'ai') {
    head.hidden = false;
    head.innerHTML = `AI選曲 <strong>${state.aiResults.length}曲</strong>${state.aiMode && state.aiMode !== 'karaoke' ? `<span class="mode-chip${state.aiMode === 'original' ? ' is-original' : ''}">${esc(SONG_MODES[state.aiMode].label)}</span>` : ''}${state.aiCondition ? `　条件：${esc(state.aiCondition)}` : ''}`;
    if (!state.aiResults.length) {
      list.innerHTML = '<li class="empty">条件に合う曲が見つかりませんでした。キーワードや条件を変えてみてください。</li>';
      $('#pick-bar').hidden = true;
      return;
    }
    list.innerHTML = state.aiResults.map((s, i) => `
      <li class="song-row ai-row${s.checked ? ' is-checked' : ''}" data-idx="${i}">
        <label class="pick">
          <input type="checkbox" ${s.checked ? 'checked' : ''} ${s.registered ? 'disabled' : ''} aria-label="${esc(s.title)}を選ぶ">
        </label>
        <div class="song-meta">
          <p class="song-title">${esc(s.title)}</p>
          <p class="song-sub">${esc(s.artist)}${s.year ? `<span>${esc(s.year)}年</span>` : ''}${s.vocal ? `<span class="vocal-chip">${esc(s.vocal)}</span>` : ''}${s.registered ? '<span class="done-chip">登録済み</span>' : ''}</p>
          ${s.reason ? `<p class="song-reason">${esc(s.reason)}</p>` : ''}
          <div class="song-actions" style="margin-top:8px">
            <button class="btn btn-sm btn-primary" data-act="sing">曲紹介から歌う</button>
            <button class="btn btn-sm" data-act="set">セットだけ</button>
          </div>
        </div>
      </li>`).join('');
    renderPickBar();
    return;
  }

  $('#pick-bar').hidden = true;
  head.hidden = true;
  if (!state.searchResults.length) {
    list.innerHTML = '<li class="empty">見つかりませんでした。曲名と歌手名を組み合わせて検索してみてください。</li>';
    return;
  }
  list.innerHTML = state.searchResults.map((it, i) => `
    <li class="song-row" data-idx="${i}">
      <img src="https://i.ytimg.com/vi/${esc(it.videoId)}/mqdefault.jpg" alt="" loading="lazy">
      <div class="song-meta">
        <p class="song-title">${esc(it.title)}</p>
        <p class="song-sub">${esc(it.channel)}</p>
      </div>
      <div class="song-actions">
        <button class="btn btn-sm btn-primary" data-act="set">セットする</button>
        <button class="btn btn-sm" data-act="fav">マイリストへ</button>
      </div>
    </li>`).join('');
}

/** 選択バー（AI選曲・お出かけ共通） */
function updatePickBar(list, { bar, btn, all, visible }) {
  const selectable = list.filter(s => !s.registered);
  const n = list.filter(s => s.checked && !s.registered).length;
  $(bar).hidden = !visible || !list.length;
  const b = $(btn);
  if (!b.dataset.busy) {
    b.disabled = n === 0;
    b.textContent = n ? `チェックした${n}曲をマイリストに登録` : 'チェックした曲をマイリストに登録';
  }
  const a = $(all);
  a.disabled = selectable.length === 0;
  a.checked = selectable.length > 0 && n === selectable.length;
}

function renderPickBar() {
  updatePickBar(state.aiResults, { bar: '#pick-bar', btn: '#btn-pick-add', all: '#chk-pick-all', visible: state.resultMode === 'ai' });
}
function renderGoPickBar() {
  updatePickBar(state.suggestions, { bar: '#go-pick-bar', btn: '#btn-go-pick-add', all: '#chk-go-pick-all', visible: true });
}

/** チェックした曲をまとめてマイリストに登録 */
async function registerSongs(list, btnSel, rerender) {
  const targets = list.filter(s => s.checked && !s.registered);
  if (!targets.length) return;
  const btn = $(btnSel);
  btn.dataset.busy = '1';
  btn.disabled = true;
  btn.textContent = `${targets.length}曲を登録中…`;
  try {
    const r = await withTimeout(api('addSongsToMylist', {
      listId: state.targetList,
      items: targets.map(s => ({ title: s.title, artist: s.artist, videoId: s.videoId })),
    }), 60000);
    const byKey = new Map(targets.map(s => [normKey(s.title, s.artist), s]));
    (r.added || []).forEach(fav => {
      upsertFav(fav);
      const s = byKey.get(normKey(fav.title, fav.artist));
      if (s) { s.registered = true; s.checked = false; s.videoId = fav.videoId; }
    });
    const notFound = [];
    (r.skipped || []).forEach(sk => {
      const s = byKey.get(normKey(sk.title, sk.artist));
      if (!s) return;
      if (sk.reason === '登録済み') { s.registered = true; s.checked = false; }
      else notFound.push(`${sk.title}（${sk.reason}）`);
    });
    const msg = `${(r.added || []).length}曲を「${listName(state.targetList)}」に登録しました`
      + (notFound.length ? `。登録できなかった曲：${notFound.join('、')}` : '');
    toast(msg, notFound.length ? 'error' : 'info');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    delete btn.dataset.busy;
    rerender();
  }
}

function registerChecked() {
  return registerSongs(state.aiResults, '#btn-pick-add', renderSearch);
}

/* 音声入力（話し終わったらAI選曲を自動実行）
 *  言葉の間があいても止まらないよう、ブラウザの認識が途中で切れたら自動で再開し、
 *  「最後に聞こえてから DICTATE_SILENCE_MS だまったら」確定する。 */
const IS_ANDROID = /Android/i.test(navigator.userAgent);

function toggleDictation() {
  if (state.dictating) {
    // 2回目のタップ：ここまでの内容で確定
    state.dictRecog?.finish?.();
    return;
  }
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { toast('このブラウザは音声入力に対応していません（Chrome・Safariの最新版をお使いください）', 'error'); return; }

  const input = $('#form-search').q;
  const stateEl = $('#dictate-state');
  const silenceSec = Math.round(CONFIG.DICTATE_SILENCE_MS / 100) / 10;
  const D = {
    committed: '',      // 確定済み（前の認識セッションまで）
    sessionFinal: '',   // いまのセッションの確定分
    heard: false,
    finishing: false,
    done: false,
    startedAt: Date.now(),
    silenceTimer: null,
    idleTimer: null,
    recog: null,
  };

  const text = () => (D.committed + D.sessionFinal).trim();
  const setMsg = m => { stateEl.hidden = false; stateEl.textContent = m; };

  const armSilence = () => {
    clearTimeout(D.silenceTimer);
    D.silenceTimer = setTimeout(() => D.finish(), CONFIG.DICTATE_SILENCE_MS);
  };

  const makeRecog = () => {
    const r = new SR();
    r.lang = 'ja-JP';
    // Android Chrome は continuous だと結果が重複しやすいので、1区切りずつ認識して自動で再開する
    r.continuous = !IS_ANDROID;
    r.interimResults = true;
    r.maxAlternatives = 1;
    r.onresult = ev => {
      let fin = '', interim = '';
      for (let i = 0; i < ev.results.length; i++) {
        const t = ev.results[i][0].transcript;
        if (ev.results[i].isFinal) fin += t; else interim += t;
      }
      D.sessionFinal = fin;
      const all = (D.committed + fin + interim).trim();
      if (all) {
        D.heard = true;
        clearTimeout(D.idleTimer);
        input.value = all;
        setMsg(`聞いています…（話し終わって${silenceSec}秒たつと選曲します。もう一度マイクを押すとすぐ選曲）`);
        armSilence();
      }
    };
    r.onerror = ev => {
      if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') {
        toast('音声入力のためのマイク使用が許可されていません', 'error');
        D.finishing = true;
      }
      // no-speech / aborted / network は onend で再開か終了を判断
    };
    r.onend = () => {
      D.committed += D.sessionFinal;
      D.sessionFinal = '';
      const elapsed = Date.now() - D.startedAt;
      if (!D.finishing && elapsed < CONFIG.DICTATE_MAX_MS) {
        // 言葉の間でブラウザが認識を切っても、続きを聞き取る
        setTimeout(() => {
          if (D.finishing || D.done) return;
          try { D.recog = makeRecog(); D.recog.start(); }
          catch { D.finish(); }
        }, 120);
        return;
      }
      complete();
    };
    return r;
  };

  D.finish = () => {
    if (D.finishing) { if (!D.done) complete(); return; }
    D.finishing = true;
    clearTimeout(D.silenceTimer);
    clearTimeout(D.idleTimer);
    try { D.recog?.stop(); } catch { complete(); }
    // 念のため：onend が来ない端末向け
    setTimeout(() => { if (!D.done) complete(); }, 1500);
  };

  const complete = () => {
    if (D.done) return;
    D.done = true;
    clearTimeout(D.silenceTimer);
    clearTimeout(D.idleTimer);
    state.dictating = false;
    state.dictRecog = null;
    renderDictateUI();
    stateEl.hidden = true;
    updateListening();
    const t = text();
    if (t) {
      input.value = t;
      if (!parseYouTubeId(t)) runAiPick();
    } else if (!D.heard) {
      toast('声が聞き取れませんでした。もう一度どうぞ', 'error');
    }
  };

  state.dictating = true;
  state.dictRecog = D;
  renderDictateUI();
  setMsg('聞いています…ゆっくり、間をあけて話しても大丈夫です');
  // 何も話さないまま10秒たったら終了
  D.idleTimer = setTimeout(() => { if (!D.heard) D.finish(); }, 10000);
  const wasRunning = state.recogRunning;
  updateListening(); // 「行こう！」待ち受けを一時停止
  AC.resume().catch(() => {});
  setTimeout(() => {
    try { D.recog = makeRecog(); D.recog.start(); }
    catch (err) {
      D.done = true;
      clearTimeout(D.idleTimer);
      state.dictating = false;
      state.dictRecog = null;
      renderDictateUI();
      stateEl.hidden = true;
      updateListening();
      toast('音声入力を開始できませんでした', 'error');
    }
  }, wasRunning ? 450 : 0);
}

function renderDictateUI() {
  const b = $('#btn-dictate');
  b.setAttribute('aria-pressed', String(state.dictating));
  b.setAttribute('aria-label', state.dictating ? 'ここまでで確定して選曲' : '声で入力');
}

/* ---------------------------------------------------------
 * マイリスト
 * ------------------------------------------------------- */
/* ----- マイリスト一覧（最大30個） ----- */
const SONG_TYPE_CHIP = {
  karaoke: { ico: '🎤', label: 'カラオケ音源' },
  any: { ico: '🎵', label: '原曲・MVもOK' },
  original: { ico: '🚫', label: 'カラオケ以外' },
};
const PLAY_MODES = {
  pick: { label: '☑ 選曲', hint: '曲の左のチェックを入れた曲だけを、並び順どおりに流します。' },
  order: { label: '⬇ 順番', hint: '表示中のリストの曲を、上から順番に流します。' },
  shuffle: { label: '🔀 ランダム', hint: '表示中のリストの曲を、シャッフルして流します。' },
};

function listName(id) {
  return state.lists.find(l => l.id === id)?.name || 'マイリスト';
}
function listExists(id) {
  return state.lists.some(l => l.id === id);
}
/** リスト内の並び順（サーバーの sortOrder 順） */
function sortFavorites() {
  state.favorites.sort((a, b) => (a.sortOrder - b.sortOrder) || (a.updatedAt - b.updatedAt));
}
function favsInList(listId = state.curList) {
  return state.favorites.filter(f => f.listId === listId);
}
/** 表示中（リスト・十八番・曲の種類で絞り込み後）の曲 */
function visibleFavs() {
  return favsInList().filter(f =>
    (state.favFilter === 'all' || f.isOhako) && (state.favType === 'all' || f.songMode === state.favType));
}

/** リストのプルダウン（マイリスト画面・登録先・編集ダイアログ）を作り直す */
function renderListSelects() {
  const opts = state.lists.map(l => {
    const n = favsInList(l.id).length;
    return `<option value="${esc(l.id)}">${esc(l.name)}（${n}曲）</option>`;
  }).join('');
  const optsPlain = state.lists.map(l => `<option value="${esc(l.id)}">${esc(l.name)}</option>`).join('');
  const sel = $('#sel-mylist');
  sel.innerHTML = opts;
  sel.value = state.curList;
  $$('.sel-target-list').forEach(t => { t.innerHTML = optsPlain; t.value = state.targetList; });
  const dlgSel = $('#form-fav').listId;
  const keep = dlgSel.value;
  dlgSel.innerHTML = optsPlain;
  if (keep && listExists(keep)) dlgSel.value = keep;
  const cur = state.lists.find(l => l.id === state.curList);
  $('#btn-list-rename').disabled = !cur || cur.isDefault;
  $('#btn-list-del').disabled = !cur || cur.isDefault;
  $('#btn-list-new').disabled = state.lists.length >= state.maxLists;
  $('#list-count').textContent = `リスト ${state.lists.length}／${state.maxLists}`;
}

/** 登録先を変えたら、候補の「登録済み」表示を付け直す */
function refreshRegistered() {
  state.aiResults.forEach(s => { s.registered = isInMylist(s); if (s.registered) s.checked = false; });
  state.suggestions.forEach(s => { s.registered = isInMylist(s); if (s.registered) s.checked = false; });
  if (state.resultMode === 'ai') renderSearch();
  if (state.suggestions.length) renderSuggestions();
}

function setCurList(id) {
  if (!listExists(id)) id = 'default';
  state.curList = id;
  state.targetList = id;      // 見ているリストを登録先にも
  state.favChecked.clear();
  renderListSelects();
  renderFavorites();
  refreshRegistered();
  savePrefs();
}

async function loadFavorites() {
  $('#fav-list').innerHTML = '<li class="empty">読み込み中…</li>';
  try {
    const r = await api('listFavorites');
    state.favorites = r.favorites || [];
    if (Array.isArray(r.lists) && r.lists.length) state.lists = r.lists;
    if (r.maxLists) state.maxLists = r.maxLists;
    if (r.maxPerList) state.maxPerList = r.maxPerList;
    if (!listExists(state.curList)) state.curList = 'default';
    if (!listExists(state.targetList)) state.targetList = state.curList;
    sortFavorites();
    renderListSelects();
    renderFavorites();
    renderPubList();
    refreshRegistered();
  } catch (err) {
    $('#fav-list').innerHTML = `<li class="empty">${esc(err.message)}</li>`;
  }
}

function upsertFav(fav) {
  const i = state.favorites.findIndex(f => f.id === fav.id);
  if (i >= 0) state.favorites[i] = fav; else state.favorites.push(fav);
  sortFavorites();
  if (state.song && state.song.videoId === fav.videoId && (!state.song.favId || state.song.favId === fav.id)) {
    Object.assign(state.song, { title: fav.title, artist: fav.artist, keyShift: fav.keyShift, memo: fav.memo, favId: fav.id });
    renderNow();
  }
  renderListSelects();
  renderFavorites();
  renderPubList();
}

function renderPlayBox() {
  $$('[data-playmode]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.playmode === state.playMode)));
  const n = visibleFavs().length;
  const picked = visibleFavs().filter(f => state.favChecked.has(f.id)).length;
  let hint = PLAY_MODES[state.playMode].hint;
  if (state.playMode === 'pick') hint += picked ? `（いま ${picked}曲 チェック中）` : '（まだチェックがありません）';
  else hint += `（${n}曲）`;
  $('#play-hint').textContent = hint;
  $('#chk-play-talk').checked = state.playTalk;
  $('#chk-play-loop').checked = state.playLoop;
  const btn = $('#btn-queue-start');
  btn.disabled = state.playMode === 'pick' ? picked === 0 : n === 0;
  btn.textContent = state.playMode === 'pick' ? `▶ チェックした${picked}曲を流す`
    : state.playMode === 'shuffle' ? `▶ ${n}曲をランダムで流す` : `▶ ${n}曲を順番に流す`;
  // チェックバー
  $('#fav-check-bar').hidden = state.playMode !== 'pick' || n === 0;
  $('#fav-checked-count').textContent = picked ? `${picked}曲を選択中` : '';
  const all = $('#chk-fav-all');
  all.checked = n > 0 && picked === n;
  all.indeterminate = picked > 0 && picked < n;
}

function renderFavorites() {
  const list = $('#fav-list');
  const inList = favsInList();
  const items = visibleFavs();
  const canReorder = state.favFilter === 'all' && state.favType === 'all' && inList.length > 1;
  const showPick = state.playMode === 'pick';
  const playingId = state.queue ? state.queue.items[state.queue.idx]?.id : null;
  $('#fav-count').textContent = `${inList.length}曲／${state.maxPerList}`;
  $$('[data-favtype]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.favtype === state.favType)));
  renderPlayBox();
  if (!items.length) {
    list.innerHTML = !inList.length
      ? `<li class="empty">「${esc(listName(state.curList))}」にはまだ曲がありません。「曲さがし」で「登録先」をこのリストにして登録できます。</li>`
      : state.favFilter === 'ohako'
        ? '<li class="empty">十八番はまだありません。「編集」で「十八番にする」にチェックを入れましょう。</li>'
        : '<li class="empty">この種類の曲はありません。「全種類」に戻すか、「編集」で曲の種類を変えられます。</li>';
    return;
  }
  list.innerHTML = items.map(f => {
    const t = SONG_TYPE_CHIP[f.songMode] || SONG_TYPE_CHIP.karaoke;
    const pos = inList.indexOf(f);
    const checked = state.favChecked.has(f.id);
    return `
    <li class="song-row${checked && showPick ? ' is-checked' : ''}${f.id === playingId ? ' is-playing' : ''}" data-id="${esc(f.id)}">
      ${showPick ? `<label class="fav-pick"><input type="checkbox" data-act="check" ${checked ? 'checked' : ''} aria-label="${esc(f.title)}を流す曲に選ぶ"></label>` : ''}
      <img src="https://i.ytimg.com/vi/${esc(f.videoId)}/mqdefault.jpg" alt="" loading="lazy">
      <div class="song-meta">
        <p class="song-title">${f.id === playingId ? '▶ ' : ''}${f.isOhako ? '<span class="ohako">十八番</span>' : ''}${esc(f.title)}</p>
        <p class="song-sub">${esc(f.artist)}<span class="key-chip">${fmtKey(f.keyShift)}</span><span class="type-chip t-${esc(f.songMode)}" title="曲の種類">${t.ico} ${t.label}</span></p>
        ${f.memo ? `<p class="song-memo">${esc(f.memo)}</p>` : ''}
      </div>
      <div class="song-actions">
        <button class="btn btn-sm btn-primary" data-act="sing">曲紹介から歌う</button>
        <button class="btn btn-sm" data-act="play">ここから流す</button>
        <button class="btn btn-sm" data-act="set">セットだけ</button>
        <button class="btn btn-sm pub-chip" data-act="pub" aria-pressed="${f.isPublic}" title="家族・友人（公開先）への公開を切り替え">${f.isPublic ? '公開中' : '非公開'}</button>
        <button class="btn btn-sm" data-act="send">送る</button>
        <button class="btn btn-sm" data-act="edit">編集</button>
        <button class="btn btn-sm btn-ghost" data-act="del">削除</button>
        ${canReorder ? `<span class="order-btns">
          <button class="btn btn-sm" data-act="up" ${pos <= 0 ? 'disabled' : ''} aria-label="上へ">▲</button>
          <button class="btn btn-sm" data-act="down" ${pos >= inList.length - 1 ? 'disabled' : ''} aria-label="下へ">▼</button>
        </span>` : ''}
      </div>
    </li>`;
  }).join('');
}

/* ----- 並び順の変更（まとめて保存） ----- */
let reorderTimer = null;
function moveFav(fav, dir) {
  const inList = favsInList(fav.listId);
  const i = inList.indexOf(fav);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= inList.length) return;
  [inList[i], inList[j]] = [inList[j], inList[i]];
  inList.forEach((f, k) => { f.sortOrder = k + 1; });
  sortFavorites();
  renderFavorites();
  clearTimeout(reorderTimer);
  const listId = fav.listId;
  reorderTimer = setTimeout(() => {
    api('reorderFavorites', { listId, ids: favsInList(listId).map(f => f.id) })
      .catch(err => toast(`並び順を保存できませんでした：${err.message}`, 'error'));
  }, 800);
}

/* ----- リストの作成・名前変更・削除 ----- */
async function createList() {
  if (state.lists.length >= state.maxLists) return toast(`マイリストは${state.maxLists}個までです`, 'error');
  const name = (prompt('新しいリストの名前（30文字まで）', '') || '').trim();
  if (!name) return;
  try {
    const r = await api('saveMylist', { list: { name } });
    state.lists = r.lists;
    setCurList(r.createdId || state.curList);
    toast(`リスト「${name}」を作りました`);
  } catch (err) { toast(err.message, 'error'); }
}
async function renameList() {
  const cur = state.lists.find(l => l.id === state.curList);
  if (!cur || cur.isDefault) return;
  const name = (prompt('リストの新しい名前（30文字まで）', cur.name) || '').trim();
  if (!name || name === cur.name) return;
  try {
    const r = await api('saveMylist', { list: { id: cur.id, name } });
    state.lists = r.lists;
    renderListSelects();
    toast('名前を変えました');
  } catch (err) { toast(err.message, 'error'); }
}
async function deleteList() {
  const cur = state.lists.find(l => l.id === state.curList);
  if (!cur || cur.isDefault) return;
  const n = favsInList(cur.id).length;
  if (!confirm(`リスト「${cur.name}」を削除しますか？${n ? `\n中の${n}曲も一緒に削除されます（元に戻せません）。` : ''}`)) return;
  try {
    const r = await api('deleteMylist', { id: cur.id });
    state.lists = r.lists;
    state.favorites = state.favorites.filter(f => f.listId !== cur.id);
    if (state.queue && state.queue.listId === cur.id) stopQueue(true);
    setCurList('default');
    renderPubList();
    toast(`リスト「${cur.name}」を削除しました`);
  } catch (err) { toast(err.message, 'error'); }
}

/* ----- 連続再生（選曲・順番・ランダム） ----- */
function shuffled(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function buildQueueItems(startId) {
  const base = visibleFavs();
  let items;
  if (state.playMode === 'pick') items = base.filter(f => state.favChecked.has(f.id));
  else if (state.playMode === 'shuffle') items = shuffled(base);
  else items = base;
  // 「ここから流す」：その曲を先頭に
  if (startId) {
    if (state.playMode === 'shuffle') {
      const hit = base.find(f => f.id === startId);
      items = [hit, ...items.filter(f => f.id !== startId)].filter(Boolean);
    } else {
      const k = items.findIndex(f => f.id === startId);
      if (k > 0) items = items.slice(k);
      else if (k < 0) items = [base.find(f => f.id === startId), ...items].filter(Boolean);
    }
  }
  return items;
}

async function startQueue(startId = null) {
  const items = buildQueueItems(startId);
  if (!items.length) {
    toast(state.playMode === 'pick' ? '流す曲にチェックを入れてください' : 'このリストに流せる曲がありません', 'error');
    return;
  }
  if (!state.playerReady) { toast('プレーヤーの準備中です。少し待ってからもう一度押してください', 'error'); return; }
  await AC.resume().catch(() => {});
  state.queue = {
    items: items.map(f => ({ ...f })), idx: -1, mode: state.playMode,
    talk: state.playTalk, loop: state.playLoop, listId: state.curList, listName: listName(state.curList),
  };
  if (window.matchMedia('(max-width: 900px)').matches) window.scrollTo({ top: 0, behavior: 'smooth' });
  toast(`「${state.queue.listName}」を${PLAY_MODES[state.queue.mode].label.replace(/^\S+\s*/, '')}で流します（${items.length}曲）`);
  queueAdvance();
}

function playQueueAt(i) {
  const q = state.queue;
  if (!q) return;
  q.idx = i;
  const f = q.items[i];
  setSong({ ...f, favId: f.id }, { fromQueue: true });
  renderQueue();
  renderFavorites();
  if (q.talk) startWithIntro();
  else if (state.playerReady) state.player.playVideo();
}

/** 次の曲へ（最後まで行ったら、くり返し設定なら最初から） */
function queueAdvance() {
  const q = state.queue;
  if (!q) return;
  let next = q.idx + 1;
  if (next >= q.items.length) {
    if (!q.loop) {
      stopQueue(true);
      toast(`「${q.listName}」を最後まで流しました`);
      return;
    }
    if (q.mode === 'shuffle') q.items = shuffled(q.items);
    next = 0;
  }
  playQueueAt(next);
}

function stopQueue(silent = false) {
  if (!state.queue) return;
  state.queue = null;
  renderQueue();
  renderFavorites();
  if (!silent) toast('連続再生をやめました');
}

function renderQueue() {
  const q = state.queue;
  const bar = $('#queue-bar');
  bar.hidden = !q;
  if (!q) return;
  $('#queue-mode').textContent = `${PLAY_MODES[q.mode].label}「${q.listName}」`;
  $('#queue-pos').textContent = `${q.idx + 1}／${q.items.length}曲目${q.loop ? '（くり返し）' : ''}`;
  const nx = q.items[q.idx + 1] || (q.loop && q.mode !== 'shuffle' ? q.items[0] : null);
  $('#queue-next').textContent = nx ? `次：${nx.title}` : (q.loop ? '次：シャッフルして最初から' : '次：おわり');
}

function bindMylist() {
  $$('[data-filter]').forEach(b => b.addEventListener('click', () => {
    state.favFilter = b.dataset.filter;
    $$('[data-filter]').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
    renderFavorites();
  }));
  $$('[data-favtype]').forEach(b => b.addEventListener('click', () => {
    state.favType = b.dataset.favtype;
    renderFavorites();
  }));
  $$('[data-playmode]').forEach(b => b.addEventListener('click', () => {
    state.playMode = b.dataset.playmode;
    savePrefs();
    renderFavorites();
  }));
  $('#chk-play-talk').addEventListener('change', e => {
    state.playTalk = e.target.checked;
    if (state.queue) state.queue.talk = state.playTalk;
    savePrefs();
  });
  $('#chk-play-loop').addEventListener('change', e => {
    state.playLoop = e.target.checked;
    if (state.queue) { state.queue.loop = state.playLoop; renderQueue(); }
    savePrefs();
  });
  $('#chk-fav-all').addEventListener('change', e => {
    visibleFavs().forEach(f => { if (e.target.checked) state.favChecked.add(f.id); else state.favChecked.delete(f.id); });
    renderFavorites();
  });
  $('#btn-queue-start').addEventListener('click', () => startQueue());
  $('#btn-queue-next').addEventListener('click', () => { if (state.queue) queueAdvance(); });
  $('#btn-queue-stop').addEventListener('click', () => {
    stopQueue();
    if (state.playerReady && state.playerState === YT_STATE.PLAYING) state.player.pauseVideo();
  });

  $('#sel-mylist').addEventListener('change', e => setCurList(e.target.value));
  $('#btn-list-new').addEventListener('click', createList);
  $('#btn-list-rename').addEventListener('click', renameList);
  $('#btn-list-del').addEventListener('click', deleteList);
  // 曲さがし・お出かけの「登録先」
  document.addEventListener('change', e => {
    if (!e.target.classList?.contains('sel-target-list')) return;
    state.targetList = e.target.value;
    $$('.sel-target-list').forEach(t => { t.value = state.targetList; });
    refreshRegistered();
  });

  $('#fav-list').addEventListener('click', async e => {
    const li = e.target.closest('li[data-id]');
    if (!li) return;
    const fav = state.favorites.find(f => f.id === li.dataset.id);
    if (!fav) return;
    const cb = e.target.closest('input[data-act="check"]');
    if (cb) {
      if (cb.checked) state.favChecked.add(fav.id); else state.favChecked.delete(fav.id);
      li.classList.toggle('is-checked', cb.checked);
      renderPlayBox();
      return;
    }
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === 'sing') { setSong({ ...fav, favId: fav.id }); startWithIntro(); }
    if (act === 'play') startQueue(fav.id);
    if (act === 'set') { setSong({ ...fav, favId: fav.id }); toast('セットしました'); }
    if (act === 'up') moveFav(fav, -1);
    if (act === 'down') moveFav(fav, 1);
    if (act === 'edit') openFavDialog(fav);
    if (act === 'pub') setPublic([fav.id], !fav.isPublic);
    if (act === 'send') openShareDialog({ kind: 'song', fav });
    if (act === 'del') {
      if (!confirm(`「${fav.title}」を「${listName(fav.listId)}」から削除しますか？`)) return;
      try {
        await api('deleteFavorite', { id: fav.id });
        state.favorites = state.favorites.filter(f => f.id !== fav.id);
        state.favChecked.delete(fav.id);
        if (state.song?.favId === fav.id) { state.song.favId = null; renderNow(); }
        renderListSelects();
        renderFavorites();
        renderPubList();
        refreshRegistered();
        toast('削除しました');
      } catch (err) { toast(err.message, 'error'); }
    }
  });

  // キー選択肢
  const sel = $('#form-fav').keyShift;
  for (let k = -12; k <= 12; k++) {
    const o = document.createElement('option');
    o.value = k;
    o.textContent = fmtKey(k);
    sel.appendChild(o);
  }

  $('#form-fav').addEventListener('submit', async e => {
    e.preventDefault();
    const f = e.target;
    const fav = {
      id: f.favId.value || null,
      videoId: f.videoId.value,
      title: f.songTitle.value.trim(),
      artist: f.artist.value.trim(),
      keyShift: Number(f.keyShift.value),
      memo: f.memo.value,
      isOhako: f.isOhako.checked,
      isPublic: f.isPublic.checked,
      listId: f.listId.value || 'default',
      songMode: f.songMode.value || 'karaoke',
    };
    if (!fav.title) return toast('曲名を入力してください', 'error');
    setBusy(f, true, '保存中…');
    try {
      const r = await api('saveFavorite', { fav });
      upsertFav(r.fav);
      refreshRegistered();
      $('#dlg-fav').close();
      toast(`「${listName(r.fav.listId)}」に保存しました`);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setBusy(f, false);
    }
  });
}

function openFavDialog(src) {
  const f = $('#form-fav');
  f.favId.value = src.id || src.favId || '';
  f.videoId.value = src.videoId;
  f.songTitle.value = src.title || '';
  f.artist.value = src.artist || '';
  f.keyShift.value = String(Number(src.keyShift) || 0);
  f.memo.value = src.memo || '';
  f.isOhako.checked = !!src.isOhako;
  f.isPublic.checked = !!src.isPublic;
  renderListSelects();
  const lid = src.listId || state.favorites.find(x => x.id === f.favId.value)?.listId || state.targetList;
  f.listId.value = listExists(lid) ? lid : 'default';
  const mode = src.songMode || state.favorites.find(x => x.id === f.favId.value)?.songMode || state.songMode;
  f.songMode.value = SONG_TYPE_CHIP[mode] ? mode : 'karaoke';
  $('#dlg-fav .dlg-title').textContent = f.favId.value ? 'マイリストを編集' : 'マイリストに保存';
  $('#dlg-fav').showModal();
}

/* ---------------------------------------------------------
 * お出かけ選曲（GPS）＆「行こう！」音声トリガー
 * ------------------------------------------------------- */
function getPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('この端末は位置情報に対応していません'));
    navigator.geolocation.getCurrentPosition(resolve, err => {
      const msg = err.code === 1 ? '位置情報の利用が許可されていません。ブラウザの設定で許可してください'
        : err.code === 3 ? '時間内に現在地を取得できませんでした。屋外や窓の近くで試してください'
        : '現在地を取得できませんでした';
      reject(new Error(msg));
    }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
  });
}

function setOutingStatus(t) { $('#outing-status').textContent = t; }

const STEP_ORDER = ['locate', 'guess', 'pick', 'go'];
const STEP_SCREEN = {
  locate: { ico: '📍', text: '現在地をキャッチ中…', moving: false },
  guess:  { ico: '🗺️', text: 'この辺りの雰囲気を推理中…', moving: true },
  pick:   { ico: '🎵', text: 'ぴったりの曲を選曲中…', moving: true },
  go:     { ico: '🎤', text: '出発進行！', moving: true },
};

/** スクリーン上の出発演出 */
function showGoOverlay(step, sub = '') {
  const ov = $('#go-overlay');
  if (!step) { ov.hidden = true; ov.className = 'go-overlay'; return; }
  const d = STEP_SCREEN[step];
  ov.hidden = false;
  ov.classList.toggle('is-moving', !!d?.moving);
  ov.classList.remove('is-arrived');
  if (d) {
    $('#go-ov-ico').textContent = d.ico;
    $('#go-ov-text').textContent = d.text;
    $('#go-ov-sub').textContent = sub;
  }
}

function showArrival(r) {
  const ov = $('#go-overlay');
  ov.hidden = false;
  ov.classList.remove('is-moving');
  ov.classList.add('is-arrived');
  $('#go-ov-ico').textContent = sceneEmoji(r.scene);
  $('#go-ov-text').textContent = `${r.area || 'このあたり'}に到着！`;
  $('#go-ov-sub').textContent = [r.scene && `${r.scene}エリア`, r.mood && `ムード：${r.mood}`].filter(Boolean).join('　');
}

function setStep(step) {
  if (step && step !== 'done' && STEP_SCREEN[step]) showGoOverlay(step);
  const steps = $('#go-steps');
  steps.hidden = !step;
  const idx = STEP_ORDER.indexOf(step);
  $$('#go-steps li').forEach(li => {
    const i = STEP_ORDER.indexOf(li.dataset.step);
    li.classList.toggle('is-done', idx >= 0 && (i < idx || step === 'done'));
    li.classList.toggle('is-active', i === idx);
  });
  if (step === 'done') $$('#go-steps li').forEach(li => { li.classList.add('is-done'); li.classList.remove('is-active'); });
}

function sceneEmoji(scene = '') {
  const s = String(scene);
  if (/海|浜|港|湾|岬/.test(s)) return '🌊';
  if (/山|峠|高原|森/.test(s)) return '⛰️';
  if (/川|湖|渓/.test(s)) return '🏞️';
  if (/温泉/.test(s)) return '♨️';
  if (/車|移動|ドライブ|高速/.test(s)) return '🚗';
  if (/旅|観光|名所/.test(s)) return '🧳';
  if (/田|畑|里|農/.test(s)) return '🌾';
  if (/自宅|住宅|家/.test(s)) return '🏠';
  if (/街|都|駅|繁華|ビル/.test(s)) return '🏙️';
  return '📍';
}

function renderTicket(r) {
  const now = new Date();
  $('#ticket-time').textContent = `${now.getMonth() + 1}/${now.getDate()} ${now.getHours()}:${String(now.getMinutes()).padStart(2, '0')} 発`;
  $('#ticket-emoji').textContent = sceneEmoji(r.scene);
  $('#ticket-area').textContent = r.area || 'このあたり';
  $('#ticket-scene').textContent = r.scene ? `${r.scene}エリア` : '';
  $('#ticket-mood').textContent = r.mood || '';
  $('#ticket-cond').hidden = !r.condition;
  $('#ticket-cond').textContent = r.condition ? `条件：${r.condition}` : '';
  const t = $('#ticket');
  t.hidden = true;
  void t.offsetWidth; // アニメーションを毎回やり直す
  t.hidden = false;
}

async function runOutingFlow({ autoplay = false } = {}) {
  if (state.busyOuting) return;
  state.busyOuting = true;
  updateListening();
  setGoButtons(true);
  $('#ticket').hidden = true;
  $('#suggest-list').innerHTML = '';
  $('#go-pick-bar').hidden = true;
  setOutingStatus('');
  try {
    setStep('locate');
    const pos = await getPosition();
    setStep('guess');
    setNavi(true, '選曲中');
    const req = withTimeout(api('suggestByLocation', {
      lat: pos.coords.latitude,
      lng: pos.coords.longitude,
      speed: pos.coords.speed,
      character: state.character,
      withAudio: useGeminiVoice(),
      note: $('#outing-note').value.trim(),
      era: $('#sel-go-era').value,
      vocal: $('#sel-go-vocal').value,
      ...(window.Tabi ? Tabi.requestExtras() : {}),
    }), 45000);
    // 推理→選曲の表示を少し進める（サーバーは1回の通信で両方やる）
    const stepTimer = setTimeout(() => setStep('pick'), 2500);
    const r = await req;
    clearTimeout(stepTimer);
    setNavi(false);

    state.suggestions = (r.songs || []).map(x => ({ ...x, checked: false, registered: isInMylist(x) }));
    state.goCondition = r.condition || '';
    showArrival(r);
    renderTicket(r);
    renderSuggestions();
    setStep(autoplay ? 'go' : 'done');
    await Voice.say(r.comment, r.audio);

    if (autoplay) {
      const first = state.suggestions.find(s => s.videoId);
      if (first) {
        setSong({ videoId: first.videoId, title: first.title, artist: first.artist });
        $('#screen-empty').hidden = true;
        showGoOverlay('go', `1曲目は「${first.title}」`);
        setStep('done');
        await startWithIntro();
        showGoOverlay(null);
      } else {
        setStep('done');
        toast('再生できる動画が見つかりませんでした。候補から選んでください', 'error');
      }
    }
  } catch (err) {
    setNavi(false);
    setStep(null);
    showGoOverlay(null);
    setOutingStatus(err.message);
    toast(err.message, 'error');
  } finally {
    state.busyOuting = false;
    setGoButtons(false);
    updateListening();
    // 曲が始まっていなければ数秒後に演出を閉じる
    setTimeout(() => { if (!state.busyOuting) showGoOverlay(null); }, autoplay ? 400 : 3500);
  }
}

function setGoButtons(busy) {
  ['#btn-outing', '#btn-go', '#fab-go', '#btn-empty-go'].forEach(id => { const b = $(id); if (b) b.disabled = busy; });
}

function renderSuggestions() {
  const list = $('#suggest-list');
  const firstPlayable = state.suggestions.findIndex(s => s.videoId);
  list.innerHTML = state.suggestions.map((s, i) => `
    <li class="station${i === firstPlayable ? ' is-first' : ''}${s.checked ? ' is-checked' : ''}" data-idx="${i}">
      <span class="station-dot" aria-hidden="true"></span>
      ${i === firstPlayable ? '<span class="first-badge" style="margin-left:32px">1曲目</span>' : ''}
      <label class="station-check">
        <input type="checkbox" ${s.checked ? 'checked' : ''} ${s.registered ? 'disabled' : ''}>
        <span class="song-title">${esc(s.title)}</span>
      </label>
      <p class="song-sub">${esc(s.artist)}${s.year ? `<span>${esc(s.year)}年</span>` : ''}${s.vocal ? `<span class="vocal-chip">${esc(s.vocal)}</span>` : ''}${s.registered ? '<span class="done-chip">登録済み</span>' : ''}</p>
      <p class="song-reason">${esc(s.reason)}</p>
      <div class="song-actions">
        <button class="btn btn-sm btn-primary" data-act="sing">曲紹介から歌う</button>
        <button class="btn btn-sm btn-ghost" data-act="search">YouTubeで探す</button>
      </div>
    </li>`).join('');
  renderGoPickBar();
}

function bindOuting() {
  const go = () => {
    AC.resume().catch(() => {});
    selectTab('outing');
    runOutingFlow({ autoplay: true });
  };
  $('#btn-go').addEventListener('click', go);
  $('#fab-go').addEventListener('click', go);
  $('#btn-empty-go').addEventListener('click', go);
  $('#btn-outing').addEventListener('click', () => { AC.resume().catch(() => {}); runOutingFlow(); });

  $('#suggest-list').addEventListener('change', e => {
    const cb = e.target.closest('input[type="checkbox"]');
    if (!cb) return;
    const li = cb.closest('li');
    const s = state.suggestions[Number(li.dataset.idx)];
    if (!s) return;
    s.checked = cb.checked;
    li.classList.toggle('is-checked', cb.checked);
    renderGoPickBar();
  });

  $('#chk-go-pick-all').addEventListener('change', e => {
    state.suggestions.forEach(s => { if (!s.registered) s.checked = e.target.checked; });
    renderSuggestions();
  });
  $('#btn-go-pick-add').addEventListener('click', () => registerSongs(state.suggestions, '#btn-go-pick-add', renderSuggestions));

  ['#sel-go-era', '#sel-go-vocal'].forEach(id => $(id).addEventListener('change', savePrefs));

  $('#suggest-list').addEventListener('click', async e => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const s = state.suggestions[Number(btn.closest('li').dataset.idx)];
    if (!s) return;
    if (btn.dataset.act === 'sing') {
      const ok = await ensureVideo(s, btn);
      if (!ok) return;
      setSong({ videoId: s.videoId, title: s.title, artist: s.artist });
      startWithIntro();
    }
    if (btn.dataset.act === 'search') {
      selectTab('search');
      const q = `${s.title} ${s.artist}`;
      $('#form-search').q.value = q;
      runYouTubeSearch(q);
    }
  });

  $('#sw-listen').addEventListener('click', () => {
    AC.resume().catch(() => {});
    setListening(!state.listening);
  });
}

function setListening(on) {
  if (on) {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) { toast('このブラウザは音声認識に対応していません（Chrome・Safariの最新版をお使いください）', 'error'); return; }
    if (!state.recog) {
      const r = new SR();
      r.lang = 'ja-JP';
      r.continuous = true;
      r.interimResults = true;
      r.onstart = () => { state.recogRunning = true; updateListenUI(); };
      r.onend = () => {
        state.recogRunning = false;
        updateListenUI();
        if (shouldListen()) setTimeout(updateListening, 400);
      };
      r.onerror = ev => {
        if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') {
          state.listening = false;
          toast('音声認識のためのマイク使用が許可されていません', 'error');
          updateListenUI();
        }
      };
      r.onresult = ev => {
        for (let i = ev.resultIndex; i < ev.results.length; i++) {
          const t = ev.results[i][0].transcript;
          $('#heard').textContent = `聞き取り：${t}`;
          if (TRIGGER_WORDS.test(t)) { onTrigger(); return; }
        }
      };
      state.recog = r;
    }
    state.listening = true;
  } else {
    state.listening = false;
  }
  updateListening();
}

function shouldListen() {
  return state.listening && !Voice.speaking && state.playerState !== YT_STATE.PLAYING && !state.busyOuting && !state.dictating;
}

function updateListening() {
  if (state.recog) {
    if (shouldListen()) {
      if (!state.recogRunning) { try { state.recog.start(); state.recogRunning = true; } catch {} }
    } else if (state.recogRunning) {
      try { state.recog.abort(); } catch {}
    }
  }
  updateListenUI();
}

function updateListenUI() {
  const sw = $('#sw-listen');
  if (!sw) return;
  sw.setAttribute('aria-checked', String(state.listening));
  const st = $('#listen-state');
  let text = 'オフ';
  if (state.listening) {
    if (state.busyOuting) text = '選曲中のため待ち受けを止めています';
    else if (state.dictating) text = '音声入力中のため待ち受けを止めています';
    else if (state.playerState === YT_STATE.PLAYING) text = '再生中のため待ち受けを止めています';
    else if (Voice.speaking) text = 'ナビが話し終わるまで待っています';
    else text = '耳をすませています。「行こう！」と話しかけてください';
  }
  st.textContent = text;
  st.classList.toggle('is-active', state.listening && shouldListen());
  const ear = state.listening && shouldListen();
  $('#btn-go')?.classList.toggle('is-listening', ear);
  $('#fab-go')?.classList.toggle('is-listening', ear);
  const fe = $('#fab-ear');
  if (fe) fe.hidden = !ear;
}

async function onTrigger() {
  const now = Date.now();
  if (now - state.lastTrigger < 6000 || state.busyOuting) return;
  state.lastTrigger = now;
  try { state.recog.abort(); } catch {}
  await chime();
  selectTab('outing');
  runOutingFlow({ autoplay: true });
}

async function chime() {
  try {
    const ctx = await AC.resume();
    const t = ctx.currentTime;
    [880, 1320].forEach((f, i) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      const st = t + i * 0.12;
      o.type = 'sine';
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, st);
      g.gain.exponentialRampToValueAtTime(0.25, st + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, st + 0.35);
      o.connect(g).connect(ctx.destination);
      o.start(st);
      o.stop(st + 0.4);
    });
    await new Promise(r => setTimeout(r, 450));
  } catch {}
}

/* ---------------------------------------------------------
 * 家族・友人への限定公開（共有）
 *  - 公開先：メールアドレスで指定した会員（複数）。スイッチで一時停止もできる
 *  - 曲：マイリストの曲ごとに公開／非公開（デフォルト非公開）
 *  - 送る：LINE・ほかのアプリ・リンクのコピー（開けるのは公開先の会員だけ）
 * ------------------------------------------------------- */
const RELATION_LABEL = { family: '家族', friend: '友人', other: 'その他' };

function shareBaseUrl() {
  const b = CONFIG.SHARE_BASE_URL || (location.origin + location.pathname);
  return b.replace(/[?#].*$/, '');
}
function songLink(fav) { return `${shareBaseUrl()}?s=${encodeURIComponent(fav.id)}`; }
function listLink(key) { return `${shareBaseUrl()}?l=${encodeURIComponent(key)}`; }

/** URLの ?s=（曲）／?l=（リスト）を覚えておき、ログイン後に開く */
function captureLink() {
  const q = new URLSearchParams(location.search);
  const s = q.get('s'), l = q.get('l');
  if (s || l) {
    sessionStorage.setItem(CONFIG.PENDING_LINK_KEY, JSON.stringify(s ? { s } : { l }));
    history.replaceState(null, '', location.pathname + location.hash);
  }
}

async function handlePendingLink() {
  let link = null;
  try { link = JSON.parse(sessionStorage.getItem(CONFIG.PENDING_LINK_KEY)); } catch {}
  if (!link) return;
  sessionStorage.removeItem(CONFIG.PENDING_LINK_KEY);
  try {
    if (link.s) {
      const r = await api('getSharedSong', { id: link.s });
      setSong({ videoId: r.song.videoId, title: r.song.title, artist: r.song.artist, keyShift: r.song.keyShift });
      const who = r.isMine ? 'あなた' : `${r.nickname}さん`;
      showLine(`${who}が届けてくれた「${r.song.title}」をセットしました。「曲紹介から歌う」で始めましょう。`);
      toast(`${who}の曲「${r.song.title}」をセットしました`);
    } else if (link.l) {
      const r = await api('getSharedList', { key: link.l });
      state.focusGroup = { ownerKey: r.ownerKey, nickname: r.nickname, songs: r.songs, isMine: r.isMine };
      selectTab('share');
      renderShared();
      $('#shared-wrap')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      toast(r.isMine ? 'あなたの公開リストです（相手にはこう見えます）' : `${r.nickname}さんの公開リストを開きました`);
    }
  } catch (err) {
    toast(err.message, 'error');
  }
}

/* ----- 公開先（家族・友人） ----- */
async function loadMembers() {
  const list = $('#member-list');
  list.innerHTML = '<li class="empty">読み込み中…</li>';
  try {
    const r = await api('listShareMembers');
    state.members = r.members || [];
    state.shareKey = r.shareKey || '';
    state.membersLoaded = true;
    renderMembers();
  } catch (err) {
    list.innerHTML = `<li class="empty">${esc(err.message)}</li>`;
  }
}

function renderMembers() {
  const list = $('#member-list');
  const on = state.members.filter(m => m.enabled).length;
  $('#member-count').textContent = state.members.length ? `${on}人に公開中／${state.members.length}人` : '';
  if (!state.members.length) {
    list.innerHTML = '<li class="empty">まだ公開先がありません。上のフォームから家族や友人を追加してください。</li>';
    return;
  }
  list.innerHTML = state.members.map(m => `
    <li class="member-row${m.enabled ? '' : ' is-off'}" data-id="${esc(m.id)}">
      <div class="member-meta">
        <p class="member-name">${esc(m.label || m.email)}<span class="rel-chip rel-${esc(m.relation)}">${RELATION_LABEL[m.relation] || 'その他'}</span></p>
        <p class="member-mail">${esc(m.email)}</p>
      </div>
      <button class="switch" role="switch" aria-checked="${m.enabled}" data-act="toggle" aria-label="${esc(m.label || m.email)}に公開する"><span class="knob"></span></button>
      <button class="btn btn-sm btn-ghost" data-act="del" aria-label="${esc(m.label || m.email)}を公開先から外す">外す</button>
    </li>`).join('');
}

async function saveMember(member, quiet) {
  const r = await api('saveShareMember', { member });
  const i = state.members.findIndex(m => m.id === r.member.id);
  if (i >= 0) state.members[i] = r.member; else state.members.push(r.member);
  renderMembers();
  if (!quiet) toast(`${r.member.label || r.member.email} を公開先に追加しました`);
  return r.member;
}

/* ----- 曲の公開・非公開 ----- */
async function setPublic(ids, isPublic, all = false) {
  const before = new Map(state.favorites.map(f => [f.id, f.isPublic]));
  // 先に画面を変えて、失敗したら戻す
  state.favorites.forEach(f => { if (all || ids.includes(f.id)) f.isPublic = isPublic; });
  renderFavorites();
  renderPubList();
  try {
    const r = await api('setFavoritesPublic', all ? { all: true, isPublic } : { ids, isPublic });
    const n = (r.updated || []).length;
    if (all) toast(isPublic ? `${n}曲すべてを公開しました` : `${n}曲すべてを非公開にしました`);
    else if (n === 1) {
      const f = state.favorites.find(x => x.id === ids[0]);
      toast(isPublic ? `「${f?.title || ''}」を公開しました` : `「${f?.title || ''}」を非公開にしました`);
    }
    if (isPublic && state.membersLoaded && !state.members.some(m => m.enabled)) {
      toast('公開先がまだいません。「共有」タブで家族や友人を追加してください');
    }
    return true;
  } catch (err) {
    state.favorites.forEach(f => { if (before.has(f.id)) f.isPublic = before.get(f.id); });
    renderFavorites();
    renderPubList();
    toast(err.message, 'error');
    return false;
  }
}

function renderPubList() {
  const list = $('#pub-list');
  if (!list) return;
  const pub = state.favorites.filter(f => f.isPublic).length;
  $('#pub-count').textContent = state.favorites.length ? `公開中 ${pub}曲／${state.favorites.length}曲` : '';
  const items = state.favorites.filter(f =>
    state.pubFilter === 'all' || (state.pubFilter === 'public' ? f.isPublic : !f.isPublic));
  $('#btn-share-list').disabled = pub === 0;
  if (!state.favorites.length) {
    list.innerHTML = '<li class="empty">マイリストに曲がありません。「曲さがし」で曲を登録すると、ここで公開を選べます。</li>';
    return;
  }
  if (!items.length) {
    list.innerHTML = `<li class="empty">${state.pubFilter === 'public' ? '公開中の曲はありません（曲はすべて最初は非公開です）。' : '非公開の曲はありません。'}</li>`;
    return;
  }
  list.innerHTML = items.map(f => `
    <li class="pub-row${f.isPublic ? ' is-public' : ''}" data-id="${esc(f.id)}">
      <div class="pub-meta">
        <p class="song-title">${f.isOhako ? '<span class="ohako">十八番</span>' : ''}${esc(f.title)}</p>
        <p class="song-sub">${esc(f.artist)}</p>
      </div>
      <span class="pub-state" aria-hidden="true">${f.isPublic ? '公開' : '非公開'}</span>
      <button class="switch" role="switch" aria-checked="${f.isPublic}" data-act="pub" aria-label="${esc(f.title)}を公開する"><span class="knob"></span></button>
      <button class="btn btn-sm btn-ghost" data-act="send" aria-label="${esc(f.title)}を送る">送る</button>
    </li>`).join('');
}

/* ----- 届いている曲 ----- */
async function loadShared() {
  const wrap = $('#shared-groups');
  wrap.innerHTML = '<p class="empty">読み込み中…</p>';
  try {
    const r = await api('listSharedWithMe');
    state.sharedGroups = r.groups || [];
    state.sharedLoaded = true;
    renderShared();
  } catch (err) {
    wrap.innerHTML = `<p class="empty">${esc(err.message)}</p>`;
  }
}

function renderShared() {
  const wrap = $('#shared-groups');
  const groups = state.sharedGroups.slice();
  const fg = state.focusGroup;
  if (fg) {
    const i = groups.findIndex(g => g.ownerKey === fg.ownerKey);
    if (i >= 0) groups.splice(i, 1);
    groups.unshift({ ...fg, focused: true });
  }
  if (!groups.length) {
    wrap.innerHTML = '<p class="empty">まだ届いている曲はありません。家族や友人があなたのメールアドレスを公開先に追加し、曲を「公開」にすると、ここに表示されます。</p>';
    return;
  }
  wrap.innerHTML = groups.map((g, gi) => `
    <section class="shared-group${g.focused ? ' is-focused' : ''}" data-g="${gi}">
      <h4 class="shared-owner">${g.isMine ? 'あなた（相手からの見え方）' : `${esc(g.nickname)}さん`}<span class="count">${g.songs.length}曲</span></h4>
      ${g.songs.length ? `<ul class="song-list">${g.songs.map((s, si) => `
        <li class="song-row" data-g="${gi}" data-i="${si}">
          <img src="https://i.ytimg.com/vi/${esc(s.videoId)}/mqdefault.jpg" alt="" loading="lazy">
          <div class="song-meta">
            <p class="song-title">${s.isOhako ? '<span class="ohako">十八番</span>' : ''}${esc(s.title)}</p>
            <p class="song-sub">${esc(s.artist)}${s.keyShift ? `<span class="key-chip">${fmtKey(s.keyShift)}</span>` : ''}${isInMylist(s) ? '<span class="done-chip">登録済み</span>' : ''}</p>
          </div>
          <div class="song-actions">
            <button class="btn btn-sm btn-primary" data-act="sing">曲紹介から歌う</button>
            <button class="btn btn-sm" data-act="set">セットだけ</button>
            ${g.isMine || isInMylist(s) ? '' : '<button class="btn btn-sm" data-act="add">マイリストへ</button>'}
          </div>
        </li>`).join('')}</ul>` : '<p class="empty">いま公開中の曲はありません。</p>'}
    </section>`).join('');
  wrap._groups = groups;
}

/* ----- 送る（LINEなど） ----- */
function openShareDialog(target) {
  state.shareTarget = target;
  const d = $('#dlg-share');
  const nick = state.profile?.nickname || '';
  let what, text, warn = false;
  if (target.kind === 'song') {
    const f = target.fav;
    what = `「${f.title}」${f.artist ? `（${f.artist}）` : ''}`;
    text = `UTAGEで${nick ? nick + 'の' : ''}おすすめ曲${what}を送ります🎤\n一緒に歌ってみてね！\n${songLink(f)}`;
    warn = !f.isPublic;
  } else {
    const n = state.favorites.filter(f => f.isPublic).length;
    what = `公開中の曲リスト（${n}曲）`;
    text = `UTAGEで${nick ? nick + 'の' : ''}カラオケ曲リスト（${n}曲）を公開しました🎤\nよかったら一緒に歌おう！\n${listLink(state.shareKey)}`;
  }
  $('#share-what').textContent = what;
  $('#share-text').value = text;
  $('#share-warn').hidden = !warn;
  const noMember = state.membersLoaded && !state.members.some(m => m.enabled);
  $('#share-nomember').hidden = !noMember;
  $('#btn-share-native').hidden = !navigator.share;
  openDialog('#dlg-share');
}

function shareUrlOfTarget() {
  const t = state.shareTarget;
  if (!t) return '';
  return t.kind === 'song' ? songLink(t.fav) : listLink(state.shareKey);
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch {
    const ta = document.createElement('textarea');
    ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    let ok = false; try { ok = document.execCommand('copy'); } catch {}
    ta.remove();
    return ok;
  }
}

function bindShare() {
  // 公開先の追加
  $('#form-member').addEventListener('submit', async e => {
    e.preventDefault();
    const f = e.target;
    const email = f.email.value.trim();
    if (!email) return toast('相手のメールアドレスを入力してください', 'error');
    setBusy(f, true, '追加中…');
    try {
      await saveMember({ email, label: f.label.value.trim(), relation: f.relation.value, enabled: true });
      f.reset();
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setBusy(f, false);
    }
  });

  $('#member-list').addEventListener('click', async e => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const m = state.members.find(x => x.id === btn.closest('li').dataset.id);
    if (!m) return;
    if (btn.dataset.act === 'toggle') {
      const next = !m.enabled;
      m.enabled = next;
      renderMembers();
      try {
        await saveMember({ ...m, enabled: next }, true);
        toast(next ? `${m.label || m.email} に公開しました` : `${m.label || m.email} には見えないようにしました`);
      } catch (err) {
        m.enabled = !next;
        renderMembers();
        toast(err.message, 'error');
      }
    }
    if (btn.dataset.act === 'del') {
      if (!confirm(`${m.label || m.email} を公開先から外しますか？\n（相手からあなたの曲が見えなくなります）`)) return;
      try {
        await api('deleteShareMember', { id: m.id });
        state.members = state.members.filter(x => x.id !== m.id);
        renderMembers();
        toast('公開先から外しました');
      } catch (err) { toast(err.message, 'error'); }
    }
  });

  // 曲の公開管理
  $$('[data-pubfilter]').forEach(b => b.addEventListener('click', () => {
    state.pubFilter = b.dataset.pubfilter;
    $$('[data-pubfilter]').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
    renderPubList();
  }));
  $('#btn-pub-all').addEventListener('click', () => {
    if (!state.favorites.length) return;
    if (!confirm(`マイリストの${state.favorites.length}曲をすべて公開しますか？\n（公開先に入れた人だけが見られます）`)) return;
    setPublic([], true, true);
  });
  $('#btn-pub-none').addEventListener('click', () => {
    if (!state.favorites.some(f => f.isPublic)) return toast('公開中の曲はありません');
    setPublic([], false, true);
  });
  $('#pub-list').addEventListener('click', e => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const f = state.favorites.find(x => x.id === btn.closest('li').dataset.id);
    if (!f) return;
    if (btn.dataset.act === 'pub') setPublic([f.id], !f.isPublic);
    if (btn.dataset.act === 'send') openShareDialog({ kind: 'song', fav: f });
  });
  $('#btn-share-list').addEventListener('click', async () => {
    if (!state.shareKey) await loadMembers();
    if (!state.shareKey) return;
    openShareDialog({ kind: 'list' });
  });

  // 届いている曲
  $('#btn-shared-reload').addEventListener('click', () => { state.focusGroup = null; loadShared(); });
  $('#shared-groups').addEventListener('click', async e => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const li = btn.closest('li');
    const g = $('#shared-groups')._groups?.[Number(li.dataset.g)];
    const s = g?.songs[Number(li.dataset.i)];
    if (!s) return;
    const act = btn.dataset.act;
    if (act === 'sing' || act === 'set') {
      setSong({ videoId: s.videoId, title: s.title, artist: s.artist, keyShift: s.keyShift });
      if (act === 'sing') startWithIntro(); else toast('セットしました');
    }
    if (act === 'add') {
      btn.disabled = true;
      try {
        const r = await api('addSongsToMylist', { listId: state.targetList, items: [{ title: s.title, artist: s.artist, videoId: s.videoId }] });
        (r.added || []).forEach(upsertFav);
        toast((r.added || []).length ? `「${s.title}」を「${listName(state.targetList)}」に登録しました` : '登録済みです');
        renderShared();
      } catch (err) { toast(err.message, 'error'); btn.disabled = false; }
    }
  });

  // 送るダイアログ
  $('#btn-share-make-public').addEventListener('click', async () => {
    const t = state.shareTarget;
    if (t?.kind !== 'song') return;
    const ok = await setPublic([t.fav.id], true);
    if (ok) $('#share-warn').hidden = true;
  });
  $('#btn-share-line').addEventListener('click', () => {
    const text = $('#share-text').value.trim();
    if (!text) return;
    window.open(`https://line.me/R/share?text=${encodeURIComponent(text)}`, '_blank', 'noopener');
  });
  $('#btn-share-native').addEventListener('click', async () => {
    try {
      await navigator.share({ title: 'UTAGE', text: $('#share-text').value.trim() });
    } catch (err) {
      if (err?.name !== 'AbortError') toast('共有できませんでした', 'error');
    }
  });
  $('#btn-share-copy').addEventListener('click', async () => {
    const ok = await copyText(shareUrlOfTarget());
    toast(ok ? 'リンクをコピーしました' : 'コピーできませんでした。メッセージ欄から選んでコピーしてください', ok ? 'info' : 'error');
  });
}

/* ---------------------------------------------------------
 * タブ・ヘッダー
 * ------------------------------------------------------- */
function selectTab(name) {
  $$('.tab').forEach(t => t.setAttribute('aria-selected', String(t.dataset.tab === name)));
  $$('.panel').forEach(p => { p.hidden = p.id !== `panel-${name}`; });
  if (name === 'mic') drawMeter();
  if (name === 'share') {
    if (!state.membersLoaded) loadMembers();
    if (!state.sharedLoaded) loadShared();
    renderPubList();
  }
}

function bindApp() {
  $$('.tab').forEach(t => t.addEventListener('click', () => selectTab(t.dataset.tab)));

  $('#sel-character').addEventListener('change', e => {
    state.character = e.target.value;
    renderCharacter();
    Voice.stop();
    showLine(CHARACTERS[state.character].welcome);
    state.prefetch = {};
    if (state.song) state.prefetch.intro = fetchLine('intro');
    if (state.profile) { state.profile.character = state.character; saveSession(); }
    api('updateProfile', { character: state.character }).catch(() => {});
  });

  // Geminiモデル（セリフ・選曲・講評に使う）
  const selModel = $('#sel-model');
  selModel.innerHTML = MODEL_OPTIONS.map(o => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('');
  if (!MODEL_OPTIONS.some(o => o.value === state.geminiModel)) state.geminiModel = MODEL_OPTIONS[0].value;
  selModel.value = state.geminiModel;
  selModel.addEventListener('change', e => {
    state.geminiModel = e.target.value;
    versionInfo.usedModel = '';
    versionInfo.fallbackFrom = '';
    renderVersion();
    savePrefs();
    // 先読み済みのセリフは前のモデルで作られているので作り直す
    state.prefetch = {};
    if (state.song) state.prefetch.intro = fetchLine('intro');
    toast(`AIモデル：${modelLabel(state.geminiModel)}`);
  });

  $('#sel-tts').value = state.ttsMode;
  $('#sel-tts').addEventListener('change', e => {
    state.ttsMode = e.target.value;
    if (state.ttsMode === 'none') Voice.stop();
    if (state.ttsMode === 'gemini-notext') $('#telop').hidden = true;
    state.prefetch = {};
    if (state.song) state.prefetch.intro = fetchLine('intro');
    savePrefs();
  });

  $('#btn-logout').addEventListener('click', logout);
  $('#btn-navi-hide').addEventListener('click', () => setNaviHidden(true));
  $('#btn-navi-show').addEventListener('click', () => setNaviHidden(false));

  // 最初の操作で AudioContext を起こしておく（自動再生制限対策）
  document.addEventListener('pointerdown', () => { AC.resume().catch(() => {}); }, { once: true });

  bindPlayer();
  bindSearch();
  bindMylist();
  bindMic();
  bindOuting();
  bindShare();
  $('#btn-help').addEventListener('click', () => openDialog('#dlg-help'));
  $('#btn-change-pw').addEventListener('click', () => {
    const f = $('#form-change-pw');
    f.reset();
    f.username.value = state.profile?.email || '';
    openDialog('#dlg-password');
    setTimeout(() => f.current.focus(), 50);
  });
  $('#dlg-password').addEventListener('close', () => $('#form-change-pw').reset());
  $$('dialog [data-close]').forEach(b => b.addEventListener('click', () => b.closest('dialog').close()));
  // ダイアログの外側（背景）をタップしたら閉じる（入力フォームのダイアログは除く）
  $$('#dlg-help, #dlg-terms, #dlg-share').forEach(d => d.addEventListener('click', e => { if (e.target === d) d.close(); }));
}

/* ---------------------------------------------------------
 * 起動
 * ------------------------------------------------------- */
async function init() {
  const prefs = loadPrefs();
  if (prefs.ttsMode) state.ttsMode = prefs.ttsMode;
  if (typeof prefs.geminiModel === 'string' && MODEL_OPTIONS.some(o => o.value === prefs.geminiModel)) {
    state.geminiModel = prefs.geminiModel;
  }
  if (typeof prefs.musicVol === 'number') state.musicVol = prefs.musicVol;
  if (prefs.preset) state.preset = prefs.preset;
  if (prefs.fx) Object.assign(MicFx.p, prefs.fx);
  state.naviHidden = !!prefs.naviHidden;
  if (SONG_MODES[prefs.songMode]) state.songMode = prefs.songMode;
  if (typeof prefs.curList === 'string' && prefs.curList) state.curList = state.targetList = prefs.curList;
  if (PLAY_MODES[prefs.playMode]) state.playMode = prefs.playMode;
  state.playTalk = !!prefs.playTalk;
  state.playLoop = !!prefs.playLoop;
  if (prefs.goEra) $('#sel-go-era').value = prefs.goEra;
  if (prefs.goVocal) $('#sel-go-vocal').value = prefs.goVocal;

  captureLink();
  setupPwToggles();
  bindAuth();
  bindApp();
  syncSliders();
  applyNaviVisibility();
  renderSongMode();
  renderMicUI();
  renderNow();
  pickJaVoice();
  loadVersion();

  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(CONFIG.STORAGE_KEY)); } catch {}
  if (!saved?.token) {
    showAuth('view-login');
    if (sessionStorage.getItem(CONFIG.PENDING_LINK_KEY)) toast('共有された曲を見るには、ログインしてください');
    return;
  }

  state.token = saved.token;
  state.profile = saved.profile;
  try {
    const r = await api('me');
    state.profile = r.profile;
    saveSession();
    afterAuth(r);
  } catch {
    if (state.token) { clearSession(); showAuth('view-login'); }
  }
}

init();
