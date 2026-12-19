/**
 * =========================================================
 *  UTAGE — YouTubeカラオケ  バックエンド (Google Apps Script)
 *  - 会員認証（仮パスワード / SHA-256+salt+pepper / ロック）
 *  - お気に入り（十八番・キー・練習メモ）
 *  - Gemini：キャラ別セリフ生成 + Gemini TTS 音声合成
 *  - GPS（逆ジオコーディング）→ Gemini選曲 → YouTube検索
 *  - 規約同意（注意事項・免責・自己責任・当事者間解決）
 *  - 指定会員（家族・友人）だけへのマイリスト公開／共有リンク
 *
 *  スクリプトプロパティ:
 *    GEMINI_API_KEY   (必須)
 *    YOUTUBE_API_KEY  (必須：曲検索・GPS選曲の動画特定)
 *    PEPPER           (setup() で自動生成。後から変更しないこと)
 *    APP_URL          (任意：メールに載せるURL)
 *    SPREADSHEET_ID   (任意：スタンドアロンGASの場合)
 *    TEXT_MODEL       (任意：自動モード時に使うモデル。未設定なら汎用の最新モデル)
 *    TTS_MODEL        (任意：既定 gemini-2.5-flash-preview-tts)
 *
 *  Geminiモデルの決め方（文章生成）:
 *    1. 画面の「AI」で選ばれたモデル（config.js の GEMINI_MODEL_OPTIONS）
 *    2. スクリプトプロパティ TEXT_MODEL
 *    3. 汎用の最新モデル FALLBACK_TEXT_MODELS を先頭から順に試す
 *    指定モデルが廃止・未公開・名前違いなら、自動で 3 に切り替えて続行する
 *    VOICE_MAMA / VOICE_DJ / VOICE_PRO (任意：TTSボイス名の上書き)
 *    AI_DAILY_LIMIT   (任意：1ユーザーあたりAI呼び出し上限 既定300)
 * =========================================================
 */

const APP_NAME = 'UTAGE';
// サーバー側のバージョン：Code.gs を直したら上げて「新バージョン」で再デプロイ
const APP_VERSION = '1.10.0';
const APP_UPDATED = '2026-12-19';
// 指定なし・該当なしの時に使う汎用の最新モデル（先頭から順に試す）
//   gemini-flash-latest : Googleが常に最新の汎用モデルへ差し替えるエイリアス
//   gemini-4-hydrogen   : 2026年11月時点の汎用最新モデル（日々の暮らしをサポート）
//   gemini-3.8-flash    : 最終的な保険
const FALLBACK_TEXT_MODELS = ['gemini-flash-latest', 'gemini-4-hydrogen', 'gemini-3.8-flash'];
// TTS（音声）は文章用とは別モデル。該当がなければ順に試す
const FALLBACK_TTS_MODELS = ['gemini-2.5-flash-preview-tts', 'gemini-2.5-flash-tts', 'gemini-2.5-pro-preview-tts'];
const GEMINI_MODEL_PATTERN = /^gemini-[a-z0-9][a-z0-9.\-]{0,60}$/;
// 1回のリクエスト中だけ使う値（doPost で設定）
let REQ_MODEL_ = '';
let USED_MODEL_ = '';
// 規約の版：文面を大きく変えたら日付を上げる（既存会員にも再同意を求める）
const TERMS_VERSION = '2026-11-05';
const SHEETS = { USERS: 'users', FAVS: 'favorites', SHARES: 'shares', LISTS: 'mylists' };
const USER_COLS = ['email', 'passwordHash', 'salt', 'status', 'mustReset', 'nickname', 'character',
  'failCount', 'lockedUntil', 'createdAt', 'updatedAt', 'lastLoginAt', 'shareKey', 'termsVersion', 'agreedAt'];
// v1.9.0：listId（どのマイリストか・空=既定の「マイリスト」）、songMode（曲の種類）、sortOrder（リスト内の並び順）を追加
const FAV_COLS = ['id', 'email', 'videoId', 'title', 'artist', 'keyShift', 'memo', 'isOhako', 'createdAt', 'updatedAt', 'isPublic',
  'listId', 'songMode', 'sortOrder'];
// マイリスト（最大30個。既定の「マイリスト」は行を持たない仮想リスト）
const LIST_COLS = ['id', 'email', 'name', 'sortOrder', 'createdAt', 'updatedAt'];
// 公開先（家族・友人）：ownerEmail が memberEmail に自分の公開曲を見せる
const SHARE_COLS = ['id', 'ownerEmail', 'memberEmail', 'label', 'relation', 'enabled', 'createdAt', 'updatedAt'];
// 文字列として保持したい列（数値・指数表記への自動変換を防ぐ）
const TEXT_COLS = {
  users: ['email', 'passwordHash', 'salt', 'shareKey', 'termsVersion'],
  favorites: ['id', 'email', 'videoId', 'listId', 'songMode'],
  shares: ['id', 'ownerEmail', 'memberEmail'],
  mylists: ['id', 'email', 'name']
};
const MAX_MEMBERS = 30;
const RELATIONS = { family: '家族', friend: '友人', other: 'その他' };

const SESSION_TTL = 21600;   // 6時間（アクセスごとに延長）
const MAX_FAIL = 5;
const LOCK_MINUTES = 15;
const MAX_FAVS = 1000;          // 1人あたりの曲数（全リスト合計）
const MAX_PER_LIST = 200;       // 1リストあたりの曲数
const MAX_LISTS = 30;           // マイリストの数（既定の「マイリスト」を含む）
const DEFAULT_LIST_ID = 'default';
const DEFAULT_LIST_NAME = 'マイリスト';
const SONG_MODES = { karaoke: 'カラオケ音源', any: '原曲・MVもOK', original: 'カラオケ以外' };
const STATUS = { TEMP: '仮登録', ACTIVE: '有効', STOP: '停止' };
const ERAS = {
  '1960s': '1960年代', '1970s': '1970年代', '1980s': '1980年代', '1990s': '1990年代',
  '2000s': '2000年代', '2010s': '2010年代', '2020s': '2020年代'
};
const VOCALS = { female: '女性ボーカル', male: '男性ボーカル', duet: '男女デュエット', group: 'グループ・合唱' };

const PERSONAS = {
  mama: {
    name: 'スナックのママ・百合子',
    voice: 'Sulafat',
    persona: '昭和から続く路地裏のスナックのママ。一人称は「あたし」、相手を「あなた」と呼ぶ。語尾は「〜ねぇ」「〜のよ」「〜かしら」。包容力があって褒め上手、少し艶っぽい。昭和歌謡と演歌に詳しい。'
  },
  dj: {
    name: '熱血ライブDJ・ジョー',
    voice: 'Fenrir',
    persona: 'フェスを沸かせる熱血ライブDJ。一人称は「オレ」。「Yeah!!」「神曲キター！」「ぶっ飛ばしていこうぜ！」のように英語混じりで煽る。とにかくポジティブで勢いがある。'
  },
  pro: {
    name: '辛口AIプロデューサー・K-01',
    voice: 'Charon',
    persona: '冷静沈着なAI音楽プロデューサー。です・ます調。感情を表に出さず、リズム・ブレス・発声・抑揚など技術的で具体的な指摘をする。褒めるときも控えめ。「85点以上を目指しましょう」のように数値目標を好む。'
  }
};

/* ---------------------------------------------------------
 * エントリポイント
 * ------------------------------------------------------- */
function doGet() {
  return json_({ ok: true, app: APP_NAME, version: APP_VERSION, updated: APP_UPDATED, message: 'UTAGE API is running' });
}

function doPost(e) {
  let req;
  try {
    req = JSON.parse(e && e.postData ? e.postData.contents : '{}');
  } catch (err) {
    return json_({ ok: false, error: 'リクエストの形式が正しくありません' });
  }
  const action = String(req.action || '');
  REQ_MODEL_ = resolveTextModel_(req.model);
  USED_MODEL_ = '';

  const PUBLIC = {
    version: version_,
    register: register_,
    login: login_,
    forgotPassword: forgotPassword_
  };
  const PRIVATE = {
    me: me_,
    logout: logout_,
    setPassword: setPassword_,
    changePassword: changePassword_,
    updateProfile: updateProfile_,
    listFavorites: listFavorites_,
    saveFavorite: saveFavorite_,
    deleteFavorite: deleteFavorite_,
    saveMylist: saveMylist_,
    deleteMylist: deleteMylist_,
    reorderFavorites: reorderFavorites_,
    aiSpeak: aiSpeak_,
    tts: tts_,
    suggestByLocation: suggestByLocation_,
    searchVideos: searchVideos_,
    aiPickSongs: aiPickSongs_,
    resolveVideos: resolveVideos_,
    addSongsToMylist: addSongsToMylist_,
    tabiPlace: tabiPlace_,
    tabiLine: tabiLine_,
    agreeTerms: agreeTerms_,
    listShareMembers: listShareMembers_,
    saveShareMember: saveShareMember_,
    deleteShareMember: deleteShareMember_,
    setFavoritesPublic: setFavoritesPublic_,
    listSharedWithMe: listSharedWithMe_,
    getSharedSong: getSharedSong_,
    getSharedList: getSharedList_
  };

  try {
    if (PUBLIC[action]) return json_(withModel_(PUBLIC[action](req)));
    if (!PRIVATE[action]) throw appError_('不明な操作です: ' + action);
    const sess = requireSession_(req.token);
    if (sess.mustReset && ['setPassword', 'logout', 'me'].indexOf(action) === -1) {
      throw appError_('先に新しいパスワードを設定してください', 'NEED_RESET');
    }
    if (sess.needTerms && ['agreeTerms', 'setPassword', 'logout', 'me'].indexOf(action) === -1) {
      throw appError_('利用規約への同意が必要です', 'NEED_TERMS');
    }
    return json_(withModel_(PRIVATE[action](req, sess)));
  } catch (err) {
    console.error(action, err && err.stack ? err.stack : err);
    return json_({ ok: false, error: (err && err.message) || String(err), code: (err && err.code) || '' });
  }
}

/* ---------------------------------------------------------
 * バージョン
 * ------------------------------------------------------- */
function version_() {
  return {
    ok: true, app: APP_NAME, version: APP_VERSION, updated: APP_UPDATED,
    defaultModel: resolveTextModel_(''), fallbackModels: FALLBACK_TEXT_MODELS
  };
}

/** AIを使った応答に、実際に使ったモデル名を添える（画面のバージョン欄に表示） */
function withModel_(out) {
  if (out && typeof out === 'object' && USED_MODEL_) {
    out.model = USED_MODEL_;
    out.requestedModel = REQ_MODEL_;
    out.fallback = USED_MODEL_ !== REQ_MODEL_;
  }
  return out;
}

/* ---------------------------------------------------------
 * 認証
 * ------------------------------------------------------- */
function register_(req) {
  const email = normEmail_(req.email);
  const nickname = String(req.nickname || '').trim().slice(0, 20);
  if (!isEmail_(email)) throw appError_('メールアドレスの形式が正しくありません');
  if (!nickname) throw appError_('ニックネームを入力してください');
  if (!agreeOk_(req.agree)) throw appError_('注意事項・免責事項・自己責任・当事者間での問題解決のすべてに同意してください');

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const f = findUser_(email);
    if (f.user && f.user.status === STATUS.ACTIVE) {
      throw appError_('このメールアドレスは登録済みです。パスワードがわからない場合は「パスワードを忘れた」から再発行してください');
    }
    if (f.user && f.user.status === STATUS.STOP) throw appError_('このアカウントは利用停止中です');

    const temp = tempPassword_();
    const salt = newSalt_();
    const now = new Date();
    if (f.user) {
      Object.assign(f.user, {
        passwordHash: hash_(temp, salt), salt: salt, nickname: nickname, mustReset: true,
        failCount: 0, lockedUntil: '', updatedAt: now,
        termsVersion: TERMS_VERSION, agreedAt: now, shareKey: f.user.shareKey || newShareKey_()
      });
      writeUser_(f.sh, f.rowNum, f.user);
    } else {
      const user = {
        email: email, passwordHash: hash_(temp, salt), salt: salt, status: STATUS.TEMP, mustReset: true,
        nickname: nickname, character: 'mama', failCount: 0, lockedUntil: '',
        createdAt: now, updatedAt: now, lastLoginAt: '',
        shareKey: newShareKey_(), termsVersion: TERMS_VERSION, agreedAt: now
      };
      f.sh.appendRow(toRow_(USER_COLS, user));
    }
    sendTempPassword_(email, nickname, temp, false);
  } finally {
    lock.releaseLock();
  }
  return { ok: true, message: '仮パスワードをメールで送りました。メールを確認してログインしてください' };
}

function login_(req) {
  const email = normEmail_(req.email);
  const pw = String(req.password || '');
  if (!email || !pw) throw appError_('メールアドレスとパスワードを入力してください');
  const NG = 'メールアドレスまたはパスワードが違います';

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const f = findUser_(email);
    const u = f.user;
    if (!u) throw appError_(NG);
    if (u.status === STATUS.STOP) throw appError_('このアカウントは利用停止中です');

    const now = new Date();
    if (u.lockedUntil && new Date(u.lockedUntil) > now) {
      const m = Math.ceil((new Date(u.lockedUntil) - now) / 60000);
      throw appError_('ログインに' + MAX_FAIL + '回失敗したため、あと' + m + '分ログインできません');
    }

    if (hash_(pw, String(u.salt)) !== String(u.passwordHash)) {
      u.failCount = Number(u.failCount || 0) + 1;
      let msg = NG + '（あと' + (MAX_FAIL - u.failCount) + '回でロックされます）';
      if (u.failCount >= MAX_FAIL) {
        u.lockedUntil = new Date(now.getTime() + LOCK_MINUTES * 60000);
        u.failCount = 0;
        msg = NG + '。' + LOCK_MINUTES + '分間ログインをロックしました';
      }
      u.updatedAt = now;
      writeUser_(f.sh, f.rowNum, u);
      throw appError_(msg);
    }

    u.failCount = 0;
    u.lockedUntil = '';
    u.lastLoginAt = now;
    if (!u.shareKey) u.shareKey = newShareKey_();
    writeUser_(f.sh, f.rowNum, u);

    const mustReset = u.status === STATUS.TEMP || isTrue_(u.mustReset);
    const needTerms = String(u.termsVersion || '') !== TERMS_VERSION;
    const token = createSession_(u, mustReset, needTerms);
    return { ok: true, token: token, mustReset: mustReset, needTerms: needTerms, profile: profile_(u) };
  } finally {
    lock.releaseLock();
  }
}

function forgotPassword_(req) {
  const email = normEmail_(req.email);
  if (!isEmail_(email)) throw appError_('メールアドレスの形式が正しくありません');
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const f = findUser_(email);
    if (f.user && f.user.status !== STATUS.STOP) {
      const temp = tempPassword_();
      const salt = newSalt_();
      Object.assign(f.user, {
        passwordHash: hash_(temp, salt), salt: salt, mustReset: true,
        failCount: 0, lockedUntil: '', updatedAt: new Date()
      });
      writeUser_(f.sh, f.rowNum, f.user);
      sendTempPassword_(email, f.user.nickname, temp, true);
    }
  } finally {
    lock.releaseLock();
  }
  // 登録有無を推測されないよう、常に同じ応答
  return { ok: true, message: '登録済みのアドレスであれば、新しい仮パスワードを送りました' };
}

function setPassword_(req, sess) {
  const pw = String(req.newPassword || '');
  if (pw.length < 8 || !/[A-Za-z]/.test(pw) || !/\d/.test(pw)) {
    throw appError_('パスワードは英字と数字を含む8文字以上にしてください');
  }
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  let u;
  try {
    const f = findUser_(sess.email);
    if (!f.user) throw appError_('ユーザーが見つかりません', 'SESSION_EXPIRED');
    u = f.user;
    const salt = newSalt_();
    Object.assign(u, {
      passwordHash: hash_(pw, salt), salt: salt, status: STATUS.ACTIVE, mustReset: false, updatedAt: new Date()
    });
    writeUser_(f.sh, f.rowNum, u);
  } finally {
    lock.releaseLock();
  }
  updateSession_(sess, { mustReset: false });
  return { ok: true, profile: profile_(u), needTerms: !!sess.needTerms };
}

/**
 * ログイン中のパスワード変更（現在のパスワードの確認つき）
 *  - 現在のパスワードを MAX_FAIL 回まちがえるとロックしてログアウト
 */
function changePassword_(req, sess) {
  const cur = String(req.currentPassword || '');
  const pw = String(req.newPassword || '');
  if (!cur) throw appError_('現在のパスワードを入力してください');
  if (pw.length < 8 || !/[A-Za-z]/.test(pw) || !/\d/.test(pw)) {
    throw appError_('新しいパスワードは英字と数字を含む8文字以上にしてください');
  }
  if (pw === cur) throw appError_('新しいパスワードは現在のものと違うものにしてください');

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  let u;
  try {
    const f = findUser_(sess.email);
    if (!f.user) throw appError_('ユーザーが見つかりません', 'SESSION_EXPIRED');
    u = f.user;
    const now = new Date();
    if (u.lockedUntil && new Date(u.lockedUntil) > now) {
      throw appError_('ロック中のため変更できません。時間をおいて、もう一度ログインしてください', 'SESSION_EXPIRED');
    }
    if (hash_(cur, String(u.salt)) !== String(u.passwordHash)) {
      u.failCount = Number(u.failCount || 0) + 1;
      if (u.failCount >= MAX_FAIL) {
        u.lockedUntil = new Date(now.getTime() + LOCK_MINUTES * 60000);
        u.failCount = 0;
        u.updatedAt = now;
        writeUser_(f.sh, f.rowNum, u);
        CacheService.getScriptCache().remove('sess_' + sess.token);
        throw appError_('現在のパスワードを' + MAX_FAIL + '回まちがえたため、' + LOCK_MINUTES + '分間ロックしてログアウトしました', 'SESSION_EXPIRED');
      }
      u.updatedAt = now;
      writeUser_(f.sh, f.rowNum, u);
      throw appError_('現在のパスワードが違います（あと' + (MAX_FAIL - u.failCount) + '回でロックされます）');
    }
    const salt = newSalt_();
    Object.assign(u, {
      passwordHash: hash_(pw, salt), salt: salt, status: STATUS.ACTIVE, mustReset: false,
      failCount: 0, lockedUntil: '', updatedAt: now
    });
    writeUser_(f.sh, f.rowNum, u);
  } finally {
    lock.releaseLock();
  }
  sendPasswordChangedMail_(sess.email, u.nickname);
  return { ok: true, profile: profile_(u), message: 'パスワードを変更しました' };
}

/** パスワード変更のお知らせメール（失敗しても変更自体は成功扱い） */
function sendPasswordChangedMail_(email, nickname) {
  try {
    MailApp.sendEmail({
      to: email,
      subject: '【' + APP_NAME + '】パスワードを変更しました',
      body: (nickname || '会員') + ' さん\n\n' + APP_NAME + ' のパスワードを変更しました（' +
        Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/MM/dd HH:mm') + '）。\n\n' +
        'お心当たりがない場合は、ログイン画面の「パスワードを忘れた」から仮パスワードを再発行し、パスワードを設定し直してください。\n',
      name: 'UTAGE カラオケ'
    });
  } catch (err) {
    console.warn('sendPasswordChangedMail_', err);
  }
}

function me_(req, sess) {
  const f = findUser_(sess.email);
  if (!f.user) throw appError_('ユーザーが見つかりません', 'SESSION_EXPIRED');
  const needTerms = String(f.user.termsVersion || '') !== TERMS_VERSION;
  if (needTerms !== !!sess.needTerms) updateSession_(sess, { needTerms: needTerms });
  return { ok: true, profile: profile_(f.user), mustReset: !!sess.mustReset, needTerms: needTerms };
}

/** 規約への同意（既存会員の再同意用） */
function agreeTerms_(req, sess) {
  if (!agreeOk_(req.agree)) throw appError_('すべての項目にチェックしてください');
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  let u;
  try {
    const f = findUser_(sess.email);
    if (!f.user) throw appError_('ユーザーが見つかりません', 'SESSION_EXPIRED');
    u = f.user;
    u.termsVersion = TERMS_VERSION;
    u.agreedAt = new Date();
    if (!u.shareKey) u.shareKey = newShareKey_();
    u.updatedAt = new Date();
    writeUser_(f.sh, f.rowNum, u);
  } finally {
    lock.releaseLock();
  }
  updateSession_(sess, { needTerms: false });
  return { ok: true, profile: profile_(u) };
}

function agreeOk_(a) {
  return !!a && a.notice === true && a.disclaimer === true && a.selfResponsibility === true && a.parties === true;
}

function logout_(req, sess) {
  CacheService.getScriptCache().remove('sess_' + sess.token);
  return { ok: true };
}

function updateProfile_(req, sess) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  let u;
  try {
    const f = findUser_(sess.email);
    if (!f.user) throw appError_('ユーザーが見つかりません', 'SESSION_EXPIRED');
    u = f.user;
    if (req.nickname !== undefined) {
      const n = String(req.nickname).trim().slice(0, 20);
      if (!n) throw appError_('ニックネームを入力してください');
      u.nickname = n;
    }
    if (req.character !== undefined && PERSONAS[req.character]) u.character = req.character;
    u.updatedAt = new Date();
    writeUser_(f.sh, f.rowNum, u);
  } finally {
    lock.releaseLock();
  }
  updateSession_(sess, { nickname: u.nickname });
  return { ok: true, profile: profile_(u) };
}

function profile_(u) {
  return { email: u.email, nickname: u.nickname, character: PERSONAS[u.character] ? u.character : 'mama' };
}

/* ---------------------------------------------------------
 * お気に入り（マイリスト）
 * ------------------------------------------------------- */
/** 曲がどのリストか（空・不明は既定の「マイリスト」） */
function listIdOf_(o) {
  const id = String((o && o.listId) || '');
  return id || DEFAULT_LIST_ID;
}
/** 曲の種類（不明は「カラオケ音源」） */
function normSongMode_(m) {
  m = String(m || '');
  return SONG_MODES[m] ? m : 'karaoke';
}
/** リスト内の並び順（未設定の古い曲は登録順で後ろへ） */
function favOrderKey_(o) {
  const n = Number(o.sortOrder);
  if (o.sortOrder !== '' && o.sortOrder !== null && o.sortOrder !== undefined && isFinite(n)) return n;
  return 1e9 + (o.createdAt ? new Date(o.createdAt).getTime() / 1000 : 0);
}
function sortFavs_(a, b) {
  return favOrderKey_(a) - favOrderKey_(b);
}

/** 自分のマイリスト一覧（先頭は既定の「マイリスト」） */
function myLists_(email) {
  const rows = readAll_(SHEETS.LISTS, LIST_COLS).rows
    .filter(function (r) { return normEmail_(r.obj.email) === email; })
    .map(function (r) { return r.obj; })
    .sort(function (a, b) {
      return (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0)
        || new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    });
  return [{ id: DEFAULT_LIST_ID, name: DEFAULT_LIST_NAME, isDefault: true }].concat(rows.map(function (o) {
    return { id: String(o.id), name: String(o.name || '（名前なし）'), isDefault: false };
  }));
}
/** 指定のリストIDが自分のものか確かめる（無効なら既定のリスト） */
function validListId_(email, id) {
  id = String(id || '');
  if (!id || id === DEFAULT_LIST_ID) return DEFAULT_LIST_ID;
  const ok = myLists_(email).some(function (l) { return l.id === id; });
  if (!ok) throw appError_('登録先のリストが見つかりません。画面を読み込み直してください');
  return id;
}
/** そのリストの次の並び順（いちばん後ろ） */
function nextOrder_(mineRows, listId) {
  let max = 0;
  mineRows.forEach(function (r) {
    if (listIdOf_(r.obj) !== listId) return;
    const n = Number(r.obj.sortOrder);
    if (r.obj.sortOrder !== '' && isFinite(n) && n > max) max = n;
  });
  return max + 1;
}

function listFavorites_(req, sess) {
  const all = readAll_(SHEETS.FAVS, FAV_COLS);
  const mine = all.rows.filter(function (r) { return normEmail_(r.obj.email) === sess.email; }).map(function (r) { return r.obj; });
  mine.sort(sortFavs_);
  const lists = myLists_(sess.email);
  const known = {};
  lists.forEach(function (l) { known[l.id] = true; });
  const favs = mine.map(function (o) {
    const f = favOut_(o);
    if (!known[f.listId]) f.listId = DEFAULT_LIST_ID;   // 消えたリストの曲は既定へ
    return f;
  });
  return { ok: true, favorites: favs, lists: lists, maxLists: MAX_LISTS, maxPerList: MAX_PER_LIST };
}

function saveFavorite_(req, sess) {
  const f = req.fav || {};
  const videoId = String(f.videoId || '');
  if (!/^[\w-]{11}$/.test(videoId)) throw appError_('動画IDが正しくありません');
  const title = String(f.title || '').trim().slice(0, 120) || '（曲名未設定）';
  const artist = String(f.artist || '').trim().slice(0, 80);
  const keyShift = Math.max(-12, Math.min(12, Math.round(Number(f.keyShift) || 0)));
  const memo = String(f.memo || '').slice(0, 500);
  const isOhako = !!f.isOhako;
  const hasPublic = f.isPublic !== undefined && f.isPublic !== null;
  const hasList = f.listId !== undefined && f.listId !== null && f.listId !== '';
  const hasMode = !!SONG_MODES[String(f.songMode || '')];

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const all = readAll_(SHEETS.FAVS, FAV_COLS);
    const mine = all.rows.filter(function (r) { return normEmail_(r.obj.email) === sess.email; });
    let hit = null;
    if (f.id) hit = mine.find(function (r) { return String(r.obj.id) === String(f.id); }) || null;
    const listId = hasList ? validListId_(sess.email, f.listId) : (hit ? listIdOf_(hit.obj) : DEFAULT_LIST_ID);
    if (!hit) {
      hit = mine.find(function (r) { return String(r.obj.videoId) === videoId && listIdOf_(r.obj) === listId; }) || null;
    }

    const now = new Date();
    let obj;
    if (hit) {
      const moving = listIdOf_(hit.obj) !== listId;
      if (moving) {
        const dup = mine.some(function (r) {
          return r !== hit && String(r.obj.videoId) === videoId && listIdOf_(r.obj) === listId;
        });
        if (dup) throw appError_('移動先のリストに同じ曲がすでにあります');
        const inList = mine.filter(function (r) { return listIdOf_(r.obj) === listId; }).length;
        if (inList >= MAX_PER_LIST) throw appError_('1つのリストに入れられるのは' + MAX_PER_LIST + '曲までです');
      }
      obj = Object.assign(hit.obj, {
        videoId: videoId, title: title, artist: artist, keyShift: keyShift, memo: memo, isOhako: isOhako,
        isPublic: hasPublic ? !!f.isPublic : isTrue_(hit.obj.isPublic), updatedAt: now,
        listId: listId,
        songMode: hasMode ? String(f.songMode) : normSongMode_(hit.obj.songMode),
        sortOrder: moving ? nextOrder_(mine, listId) : hit.obj.sortOrder
      });
      all.sh.getRange(hit.rowNum, 1, 1, FAV_COLS.length).setValues([toRow_(FAV_COLS, obj)]);
    } else {
      if (mine.length >= MAX_FAVS) throw appError_('マイリストは全部で' + MAX_FAVS + '曲までです。不要な曲を削除してください');
      const inList = mine.filter(function (r) { return listIdOf_(r.obj) === listId; }).length;
      if (inList >= MAX_PER_LIST) throw appError_('1つのリストに入れられるのは' + MAX_PER_LIST + '曲までです');
      obj = {
        id: Utilities.getUuid(), email: sess.email, videoId: videoId, title: title, artist: artist,
        keyShift: keyShift, memo: memo, isOhako: isOhako, createdAt: now, updatedAt: now,
        isPublic: hasPublic ? !!f.isPublic : false,   // 公開はデフォルト非公開
        listId: listId,
        songMode: hasMode ? String(f.songMode) : songMode_(req),
        sortOrder: nextOrder_(mine, listId)
      };
      all.sh.appendRow(toRow_(FAV_COLS, obj));
    }
    return { ok: true, fav: favOut_(obj) };
  } finally {
    lock.releaseLock();
  }
}

function deleteFavorite_(req, sess) {
  const id = String(req.id || '');
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const all = readAll_(SHEETS.FAVS, FAV_COLS);
    const hit = all.rows.find(function (r) {
      return String(r.obj.id) === id && normEmail_(r.obj.email) === sess.email;
    });
    if (!hit) throw appError_('対象の曲が見つかりません');
    all.sh.deleteRow(hit.rowNum);
  } finally {
    lock.releaseLock();
  }
  return { ok: true };
}

/** マイリストの作成・名前変更 */
function saveMylist_(req, sess) {
  const l = req.list || {};
  const name = String(l.name || '').replace(/[\r\n\t]/g, ' ').trim().slice(0, 30);
  if (!name) throw appError_('リストの名前を入れてください');
  const id = String(l.id || '');
  if (id === DEFAULT_LIST_ID) throw appError_('「' + DEFAULT_LIST_NAME + '」は名前を変えられません');
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const all = readAll_(SHEETS.LISTS, LIST_COLS);
    const mine = all.rows.filter(function (r) { return normEmail_(r.obj.email) === sess.email; });
    const now = new Date();
    let created = null;
    if (id) {
      const hit = mine.find(function (r) { return String(r.obj.id) === id; });
      if (!hit) throw appError_('リストが見つかりません');
      hit.obj.name = name;
      hit.obj.updatedAt = now;
      all.sh.getRange(hit.rowNum, 1, 1, LIST_COLS.length).setValues([toRow_(LIST_COLS, hit.obj)]);
    } else {
      if (mine.length + 1 >= MAX_LISTS) throw appError_('マイリストは' + MAX_LISTS + '個までです。使わないリストを削除してください');
      let max = 0;
      mine.forEach(function (r) { max = Math.max(max, Number(r.obj.sortOrder) || 0); });
      created = { id: Utilities.getUuid(), email: sess.email, name: name, sortOrder: max + 1, createdAt: now, updatedAt: now };
      all.sh.appendRow(toRow_(LIST_COLS, created));
    }
    return { ok: true, lists: myLists_(sess.email), createdId: created ? created.id : '' };
  } finally {
    lock.releaseLock();
  }
}

/** マイリストの削除（中の曲も一緒に削除） */
function deleteMylist_(req, sess) {
  const id = String(req.id || '');
  if (!id || id === DEFAULT_LIST_ID) throw appError_('「' + DEFAULT_LIST_NAME + '」は削除できません');
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  let removed = 0;
  try {
    const lists = readAll_(SHEETS.LISTS, LIST_COLS);
    const hit = lists.rows.find(function (r) { return String(r.obj.id) === id && normEmail_(r.obj.email) === sess.email; });
    if (!hit) throw appError_('リストが見つかりません');
    const favs = readAll_(SHEETS.FAVS, FAV_COLS);
    favs.rows
      .filter(function (r) { return normEmail_(r.obj.email) === sess.email && String(r.obj.listId) === id; })
      .map(function (r) { return r.rowNum; })
      .sort(function (a, b) { return b - a; })
      .forEach(function (n) { favs.sh.deleteRow(n); removed++; });
    lists.sh.deleteRow(hit.rowNum);
  } finally {
    lock.releaseLock();
  }
  return { ok: true, removed: removed, lists: myLists_(sess.email) };
}

/** リスト内の曲の並び順を保存（ids の順番どおり） */
function reorderFavorites_(req, sess) {
  const ids = (Array.isArray(req.ids) ? req.ids : []).slice(0, MAX_PER_LIST).map(String);
  if (!ids.length) return { ok: true };
  const order = {};
  ids.forEach(function (id, i) { order[id] = i + 1; });
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const all = readAll_(SHEETS.FAVS, FAV_COLS);
    if (!all.rows.length) return { ok: true };
    const col = FAV_COLS.indexOf('sortOrder') + 1;
    const range = all.sh.getRange(2, col, all.rows.length, 1);
    const vals = range.getValues();
    let changed = 0;
    all.rows.forEach(function (r, i) {
      if (normEmail_(r.obj.email) !== sess.email) return;
      const o = order[String(r.obj.id)];
      if (o && vals[i][0] !== o) { vals[i][0] = o; changed++; }
    });
    if (changed) range.setValues(vals);
  } finally {
    lock.releaseLock();
  }
  return { ok: true };
}

function favOut_(o) {
  return {
    id: String(o.id), videoId: String(o.videoId), title: String(o.title || ''), artist: String(o.artist || ''),
    keyShift: Number(o.keyShift) || 0, memo: String(o.memo || ''), isOhako: isTrue_(o.isOhako),
    isPublic: isTrue_(o.isPublic),
    listId: listIdOf_(o), songMode: normSongMode_(o.songMode),
    sortOrder: favOrderKey_(o),
    updatedAt: o.updatedAt ? new Date(o.updatedAt).getTime() : 0
  };
}

/* ---------------------------------------------------------
 * 家族・友人への限定公開
 *  - 公開先（shares）に入れた会員だけが、持ち主の「公開」にした曲を見られる
 *  - 曲はデフォルト非公開。練習メモは公開しない
 * ------------------------------------------------------- */
function shareOut_(o) {
  return {
    id: String(o.id), email: normEmail_(o.memberEmail), label: String(o.label || ''),
    relation: RELATIONS[o.relation] ? String(o.relation) : 'other', enabled: isTrue_(o.enabled)
  };
}

function listShareMembers_(req, sess) {
  const shareKey = ensureShareKey_(sess.email);
  const all = readAll_(SHEETS.SHARES, SHARE_COLS);
  const members = all.rows
    .filter(function (r) { return normEmail_(r.obj.ownerEmail) === sess.email; })
    .map(function (r) { return shareOut_(r.obj); });
  return { ok: true, members: members, shareKey: shareKey };
}

function saveShareMember_(req, sess) {
  const m = req.member || {};
  const email = normEmail_(m.email);
  if (!isEmail_(email)) throw appError_('メールアドレスの形式が正しくありません');
  if (email === sess.email) throw appError_('自分自身は公開先に追加できません');
  const label = String(m.label || '').trim().slice(0, 20);
  const relation = RELATIONS[m.relation] ? m.relation : 'other';
  const enabled = m.enabled === undefined ? true : !!m.enabled;

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const all = readAll_(SHEETS.SHARES, SHARE_COLS);
    const mine = all.rows.filter(function (r) { return normEmail_(r.obj.ownerEmail) === sess.email; });
    let hit = null;
    if (m.id) hit = mine.find(function (r) { return String(r.obj.id) === String(m.id); }) || null;
    const dup = mine.find(function (r) { return normEmail_(r.obj.memberEmail) === email; }) || null;
    if (!hit && dup) hit = dup;
    if (hit && dup && hit !== dup) throw appError_('このメールアドレスはすでに公開先にあります');

    const now = new Date();
    let obj;
    if (hit) {
      obj = Object.assign(hit.obj, { memberEmail: email, label: label, relation: relation, enabled: enabled, updatedAt: now });
      all.sh.getRange(hit.rowNum, 1, 1, SHARE_COLS.length).setValues([toRow_(SHARE_COLS, obj)]);
    } else {
      if (mine.length >= MAX_MEMBERS) throw appError_('公開先は' + MAX_MEMBERS + '人までです');
      obj = {
        id: Utilities.getUuid(), ownerEmail: sess.email, memberEmail: email, label: label,
        relation: relation, enabled: enabled, createdAt: now, updatedAt: now
      };
      all.sh.appendRow(toRow_(SHARE_COLS, obj));
    }
    return { ok: true, member: shareOut_(obj) };
  } finally {
    lock.releaseLock();
  }
}

function deleteShareMember_(req, sess) {
  const id = String(req.id || '');
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const all = readAll_(SHEETS.SHARES, SHARE_COLS);
    const hit = all.rows.find(function (r) {
      return String(r.obj.id) === id && normEmail_(r.obj.ownerEmail) === sess.email;
    });
    if (!hit) throw appError_('対象の公開先が見つかりません');
    all.sh.deleteRow(hit.rowNum);
  } finally {
    lock.releaseLock();
  }
  return { ok: true };
}

/** 曲の公開・非公開をまとめて切り替え（ids を省略して all:true なら全曲） */
function setFavoritesPublic_(req, sess) {
  const isPublic = !!req.isPublic;
  const ids = {};
  (Array.isArray(req.ids) ? req.ids : []).slice(0, MAX_FAVS).forEach(function (id) { ids[String(id)] = true; });
  const all = !!req.all;
  if (!all && !Object.keys(ids).length) throw appError_('対象の曲を選んでください');

  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const t = readAll_(SHEETS.FAVS, FAV_COLS);
    if (!t.rows.length) return { ok: true, updated: [] };
    const col = FAV_COLS.indexOf('isPublic') + 1;
    const values = t.rows.map(function (r) { return [isTrue_(r.obj.isPublic)]; });
    const updated = [];
    t.rows.forEach(function (r, i) {
      if (normEmail_(r.obj.email) !== sess.email) return;
      if (!all && !ids[String(r.obj.id)]) return;
      values[i][0] = isPublic;
      updated.push(String(r.obj.id));
    });
    t.sh.getRange(2, col, values.length, 1).setValues(values);
    return { ok: true, updated: updated, isPublic: isPublic };
  } finally {
    lock.releaseLock();
  }
}

/** 自分に公開されている曲（持ち主ごと） */
function listSharedWithMe_(req, sess) {
  const shares = readAll_(SHEETS.SHARES, SHARE_COLS).rows
    .filter(function (r) { return normEmail_(r.obj.memberEmail) === sess.email && isTrue_(r.obj.enabled); });
  if (!shares.length) return { ok: true, groups: [] };
  const owners = {};
  shares.forEach(function (r) { owners[normEmail_(r.obj.ownerEmail)] = true; });
  const users = usersByEmail_();
  const favs = readAll_(SHEETS.FAVS, FAV_COLS).rows;
  const groups = Object.keys(owners).map(function (owner) {
    const u = users[owner];
    if (!u || u.status === STATUS.STOP) return null;
    const songs = favs
      .filter(function (r) { return normEmail_(r.obj.email) === owner && isTrue_(r.obj.isPublic); })
      .map(function (r) { return sharedSongOut_(r.obj); })
      .filter(uniqVideo_())
      .sort(function (a, b) { return a.isOhako !== b.isOhako ? (a.isOhako ? -1 : 1) : b.updatedAt - a.updatedAt; });
    return { ownerKey: String(u.shareKey || ''), nickname: String(u.nickname || '会員'), songs: songs };
  }).filter(Boolean).sort(function (a, b) { return b.songs.length - a.songs.length; });
  return { ok: true, groups: groups };
}

/** 共有リンク（曲）を開く */
function getSharedSong_(req, sess) {
  const id = String(req.id || '');
  const NG = 'この曲は見られません（非公開か、公開先に入っていない可能性があります）';
  const hit = readAll_(SHEETS.FAVS, FAV_COLS).rows.find(function (r) { return String(r.obj.id) === id; });
  if (!hit) throw appError_(NG);
  const owner = normEmail_(hit.obj.email);
  const isMine = owner === sess.email;
  if (!isMine && !(isTrue_(hit.obj.isPublic) && canView_(owner, sess.email))) throw appError_(NG);
  const u = usersByEmail_()[owner] || {};
  return { ok: true, song: sharedSongOut_(hit.obj), nickname: String(u.nickname || '会員'), isMine: isMine };
}

/** 共有リンク（公開中の曲リスト）を開く */
function getSharedList_(req, sess) {
  const key = String(req.key || '');
  const NG = 'このリストは見られません（公開先に入っていない可能性があります）';
  if (!/^[\w-]{8,64}$/.test(key)) throw appError_(NG);
  const users = usersByEmail_();
  const owner = Object.keys(users).find(function (e) { return String(users[e].shareKey || '') === key; });
  if (!owner || users[owner].status === STATUS.STOP) throw appError_(NG);
  const isMine = owner === sess.email;
  if (!isMine && !canView_(owner, sess.email)) throw appError_(NG);
  const songs = readAll_(SHEETS.FAVS, FAV_COLS).rows
    .filter(function (r) { return normEmail_(r.obj.email) === owner && isTrue_(r.obj.isPublic); })
    .map(function (r) { return sharedSongOut_(r.obj); })
    .filter(uniqVideo_());
  return { ok: true, ownerKey: key, nickname: String(users[owner].nickname || '会員'), songs: songs, isMine: isMine };
}

/** 複数のマイリストに入っている同じ曲は、共有では1曲にまとめる */
function uniqVideo_() {
  const seen = {};
  return function (s) {
    if (seen[s.videoId]) return false;
    seen[s.videoId] = true;
    return true;
  };
}

function canView_(ownerEmail, viewerEmail) {
  return readAll_(SHEETS.SHARES, SHARE_COLS).rows.some(function (r) {
    return normEmail_(r.obj.ownerEmail) === ownerEmail && normEmail_(r.obj.memberEmail) === viewerEmail && isTrue_(r.obj.enabled);
  });
}

function sharedSongOut_(o) {
  // 練習メモは本人だけのもの。公開しない
  return {
    id: String(o.id), videoId: String(o.videoId), title: String(o.title || ''), artist: String(o.artist || ''),
    keyShift: Number(o.keyShift) || 0, isOhako: isTrue_(o.isOhako),
    updatedAt: o.updatedAt ? new Date(o.updatedAt).getTime() : 0
  };
}

function usersByEmail_() {
  const map = {};
  readAll_(SHEETS.USERS, USER_COLS).rows.forEach(function (r) { map[normEmail_(r.obj.email)] = r.obj; });
  return map;
}

function ensureShareKey_(email) {
  const f = findUser_(email);
  if (!f.user) throw appError_('ユーザーが見つかりません', 'SESSION_EXPIRED');
  if (f.user.shareKey) return String(f.user.shareKey);
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const g = findUser_(email);
    if (!g.user.shareKey) {
      g.user.shareKey = newShareKey_();
      writeUser_(g.sh, g.rowNum, g.user);
    }
    return String(g.user.shareKey);
  } finally {
    lock.releaseLock();
  }
}

function newShareKey_() {
  return Utilities.getUuid().replace(/-/g, '').slice(0, 20);
}

/* ---------------------------------------------------------
 * AIナビ（セリフ生成 + TTS）
 * ------------------------------------------------------- */
function aiSpeak_(req, sess) {
  checkAiQuota_(sess.email);
  const ch = PERSONAS[req.character] ? req.character : 'mama';
  const scene = ['intro', 'interlude', 'outro', 'chat'].indexOf(req.scene) >= 0 ? req.scene : 'chat';
  const text = buildLine_(ch, scene, req, sess.nickname || 'お客');
  if (!text) throw appError_('セリフを生成できませんでした');

  let audio = null, ttsError = '';
  if (req.withAudio) {
    try { audio = geminiTts_(text, ch); } catch (e) { ttsError = e.message; }
  }
  return { ok: true, text: text, audio: audio, ttsError: ttsError };
}

function tts_(req, sess) {
  checkAiQuota_(sess.email);
  const ch = PERSONAS[req.character] ? req.character : 'mama';
  const text = String(req.text || '').slice(0, 300);
  if (!text) throw appError_('読み上げる文章がありません');
  return { ok: true, audio: geminiTts_(text, ch) };
}

function buildLine_(ch, scene, req, nickname) {
  const p = PERSONAS[ch];
  const song = req.song || {};
  const songTxt = song.title
    ? '曲名：「' + clip_(song.title, 80) + '」' + (song.artist ? '／歌手：' + clip_(song.artist, 40) : '')
    : '曲名：不明';
  const k = Number(song.keyShift) || 0;
  const keyTxt = k ? 'キー設定：' + (k > 0 ? '+' + k : String(k)) : '';
  const memoTxt = song.memo ? '本人の練習メモ：' + clip_(song.memo, 100) : '';

  let task;
  if (scene === 'intro') {
    task = 'これから' + nickname + 'さんがこの曲を歌います。曲紹介をしてください。曲の魅力や時代の空気にさらっと触れ、歌い方のコツを一つ添え、最後は歌い出しを促す。70文字以内。'
      + (keyTxt ? 'キー設定にも軽く触れてよい。' : '')
      + (memoTxt ? '練習メモを踏まえたアドバイスにする。' : '');
  } else if (scene === 'interlude') {
    task = 'いま曲の間奏中です。歌っている人を盛り上げる合いの手・応援を一言。25文字以内。曲名は言わない。';
  } else if (scene === 'outro') {
    const sc = req.score;
    const st = req.stats || {};
    if (sc === null || sc === undefined || sc === '') {
      task = '曲が終わりました。今回はマイクOFFのため採点なし。選曲をねぎらい、次はマイクをONにして歌うよう誘う。80文字以内。';
    } else {
      task = '曲が終わりました。採点結果は' + sc + '点（声を出していた割合' + (st.voicedPct || '?') + '%、声量の安定感は「' + (st.stability || '?') + '」）。'
        + '点数を読み上げ、キャラクターらしく講評し、次の一曲への一言で締める。100文字以内。';
    }
  } else {
    task = nickname + 'さんにひとこと話しかけてください。40文字以内。';
  }

  const sys = 'あなたはカラオケアプリ「UTAGE」の案内役キャラクター「' + p.name + '」です。\n'
    + '人物設定：' + p.persona + '\n'
    + '出力ルール：セリフの本文だけを出力する。かっこ書き・ト書き・絵文字・記号の装飾・改行・前置きは書かない。'
    + '「〜で読み上げてください」「〜として話します」「セリフ：」のような話し方の指示やラベルは絶対に書かない。音声で読み上げられるので自然な話し言葉にする。';
  const user = [task, songTxt, keyTxt, memoTxt].filter(String).join('\n');
  return cleanLine_(geminiText_(sys, user, { temperature: 1.0 }));
}

/* ---------------------------------------------------------
 * GPS連動「お出かけ選曲」
 * ------------------------------------------------------- */
function suggestByLocation_(req, sess) {
  checkAiQuota_(sess.email);
  const lat = Number(req.lat), lng = Number(req.lng);
  if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw appError_('位置情報が正しくありません');
  }
  const ch = PERSONAS[req.character] ? req.character : 'mama';
  const p = PERSONAS[ch];

  let address = '';
  try {
    const g = Maps.newGeocoder().setLanguage('ja').reverseGeocode(lat, lng);
    if (g && g.status === 'OK' && g.results && g.results.length) address = g.results[0].formatted_address;
  } catch (e) {
    console.warn('reverseGeocode', e);
  }

  const speed = (req.speed !== null && req.speed !== undefined && Number(req.speed) >= 0)
    ? Math.round(Number(req.speed) * 3.6) : null;
  const now = new Date();
  const month = Number(Utilities.formatDate(now, 'Asia/Tokyo', 'M'));
  const season = month <= 2 || month === 12 ? '冬' : month <= 5 ? '春' : month <= 8 ? '夏' : '秋';
  const dateStr = Utilities.formatDate(now, 'Asia/Tokyo', 'M月d日 H時m分');
  const note = clip_(String(req.note || ''), 80);
  const era = ERAS[req.era] || '';
  const vocal = VOCALS[req.vocal] || '';
  const count = 8;
  // 運行モード（移動中の連続選曲）の情報
  const tr = req.travel || null;
  const exclude = (Array.isArray(req.exclude) ? req.exclude : []).slice(-15)
    .map(function (x) { return clip_(String(x || ''), 60); }).filter(String);
  const travelTxt = tr
    ? '- 運行モード中：' + clip_(tr.mode, 20) + (tr.kmh !== null && tr.kmh !== undefined ? '（約' + Number(tr.kmh) + 'km/h）' : '')
      + '、出発から' + (Number(tr.km) || 0) + 'km・' + (Number(tr.minutes) || 0) + '分、これまで' + (Number(tr.songs) || 0) + '曲'
      + (tr.tunnel ? '、いまトンネルの中' : '') + '\n'
    : '';

  const sys = 'あなたはカラオケアプリ「UTAGE」の案内役キャラクター「' + p.name + '」です。\n'
    + '人物設定：' + p.persona + '\n'
    + (isAnyMode_(req)
      ? 'あなたは、その場所とシチュエーションにぴったりの曲（カラオケ曲に限らない）を選ぶ名人でもあります。'
      : 'あなたは、その場所とシチュエーションにぴったりのカラオケ曲を選ぶ名人でもあります。');
  const user = '現在地の情報：\n'
    + '- 住所（逆ジオコーディング）：' + (address || '取得できず') + '\n'
    + '- 緯度経度（概算）：' + lat.toFixed(3) + ', ' + lng.toFixed(3) + '\n'
    + '- 移動速度：' + (speed === null ? '不明' : speed + 'km/h') + '\n'
    + '- 日時：' + dateStr + '（' + season + '）\n'
    + '- 本人のひとこと：' + (note || 'なし') + '\n'
    + '- 年代の指定：' + (era || '指定なし') + '\n'
    + '- ボーカルの指定：' + (vocal || '指定なし') + '\n'
    + travelTxt
    + (exclude.length ? '- すでに歌った曲（選ばないこと）：' + exclude.join('、') + '\n' : '')
    + '\n'
    + 'この場所が「海沿い・山道・街中・田園・観光地や旅先・自宅周辺・移動中の車内」などのどれに近いかを推定し、'
    + (isAnyMode_(req)
      ? 'その場のムードにぴったりの曲を' + count + '曲選んでください。' + (isOriginalMode_(req) ? '原曲・公式MV・ライブ映像で聴いて楽しむ曲として選び、' : '') + 'カラオケ用でなくてよく、邦楽・洋楽・アニメ/ゲーム曲・映画音楽・インストも可（YouTubeで公式MVや原曲が見つかりやすい曲を優先）。実在する曲名とアーティスト名を正確に書くこと。\n'
      : 'その場のムードにぴったりの、日本で有名なカラオケ定番曲を' + count + '曲選んでください。実在する曲名と歌手名を正確に書くこと。\n')
    + (era ? '年代の指定は必ず守ること（発売年がその年代の曲だけ）。\n' : '年代はばらけさせること。\n')
    + (vocal ? 'ボーカルの指定は必ず守ること。\n' : '')
    + 'commentでは、年代やボーカルの指定があれば一言触れてよい。\n'
    + (tr ? '運行モード中なので、移動ペースに曲のテンポを合わせること（停車中や徒歩はゆったり、ドライブは軽快、高速や新幹線は疾走感）。'
      + '旅の途中である流れを意識し、commentは「次の停車駅は」のような車内アナウンス風にしてよい。\n' : '')
    + 'area：「横浜・みなとみらい周辺」程度の大まかな地名（番地や建物名は書かない）\n'
    + 'scene：推定した環境（例：海沿い）\n'
    + 'mood：その場のムードを一言で\n'
    + 'comment：キャラクターの口調で、場所の雰囲気に触れながら選曲を紹介するセリフ（70文字以内、読み上げ用、絵文字なし、話し方の指示文は入れない）\n'
    + 'songs[].year：発売年（西暦の数値）\n'
    + 'songs[].vocal：「女性」「男性」「デュエット」「グループ」のいずれか\n'
    + 'songs[].reason：その曲を選んだ理由（30文字以内）';

  const schema = {
    type: 'OBJECT',
    properties: {
      area: { type: 'STRING' },
      scene: { type: 'STRING' },
      mood: { type: 'STRING' },
      comment: { type: 'STRING' },
      songs: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            title: { type: 'STRING' }, artist: { type: 'STRING' }, year: { type: 'INTEGER' },
            vocal: { type: 'STRING' }, reason: { type: 'STRING' }
          },
          required: ['title', 'artist', 'year', 'vocal', 'reason']
        }
      }
    },
    required: ['area', 'scene', 'mood', 'comment', 'songs']
  };

  let out;
  try {
    out = JSON.parse(geminiText_(sys, user, { json: true, schema: schema, temperature: 0.9 }));
  } catch (e) {
    throw appError_('選曲の生成に失敗しました。もう一度お試しください');
  }
  const songs = (out.songs || []).slice(0, count).map(function (s) {
    return {
      title: clip_(s.title, 80), artist: clip_(s.artist, 40), year: Number(s.year) || '',
      vocal: clip_(s.vocal, 10), reason: clip_(s.reason, 60)
    };
  });

  // YouTube APIの節約：自動再生用に先頭2曲だけ動画を探す（残りは歌う・登録の時に探す）
  try { ytResolve_(songs.slice(0, 2), songMode_(req)); } catch (e) { console.warn('ytResolve', e); }

  const comment = cleanLine_(out.comment || '');
  let audio = null;
  if (req.withAudio && comment) {
    try { audio = geminiTts_(comment, ch); } catch (e) { console.warn('tts', e); }
  }
  // 位置情報はスプレッドシートに保存しない
  return {
    ok: true, area: clip_(out.area, 40), scene: clip_(out.scene, 20), mood: clip_(out.mood, 30),
    comment: comment, songs: songs, audio: audio,
    condition: [era, vocal, { any: '原曲・MVもOK', original: 'カラオケ以外' }[songMode_(req)] || ''].filter(String).join('／')
  };
}

/* ---------------------------------------------------------
 * UTAGE号 運行モード
 *  tabiPlace：現在地 → 都道府県・市区町村（Gemini不使用。位置は保存しない）
 *  tabiLine ：駅に着いた時のご当地アナウンス／終着駅の称号と講評
 * ------------------------------------------------------- */
function tabiPlace_(req, sess) {
  const lat = Number(req.lat), lng = Number(req.lng);
  if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw appError_('位置情報が正しくありません');
  }
  // 約100m四方でキャッシュ（逆ジオコーディングの回数節約）
  const cache = CacheService.getScriptCache();
  const ckey = 'geo_' + lat.toFixed(3) + '_' + lng.toFixed(3);
  const hit = cache.get(ckey);
  if (hit) return JSON.parse(hit);

  let pref = '', city = '', ward = '', area2 = '';
  try {
    const g = Maps.newGeocoder().setLanguage('ja').reverseGeocode(lat, lng);
    const results = (g && g.status === 'OK' && g.results) ? g.results : [];
    results.forEach(function (r) {
      (r.address_components || []).forEach(function (c) {
        const ty = c.types || [];
        const name = String(c.long_name || '');
        if (!pref && ty.indexOf('administrative_area_level_1') >= 0) pref = name;
        if (!city && ty.indexOf('locality') >= 0) city = name;
        if (!area2 && ty.indexOf('administrative_area_level_2') >= 0) area2 = name;
        if (!ward && (ty.indexOf('ward') >= 0 || (ty.indexOf('sublocality_level_1') >= 0 && /区$/.test(name)))) ward = name;
      });
    });
  } catch (e) {
    console.warn('tabiPlace', e);
    throw appError_('現在地の地名を取得できませんでした');
  }
  if (!city) city = area2;
  if (ward === city) ward = '';
  const out = { ok: true, pref: clip_(pref, 10), city: clip_(city, 20), ward: clip_(ward, 20) };
  cache.put(ckey, JSON.stringify(out), 21600);
  return out;
}

function tabiLine_(req, sess) {
  checkAiQuota_(sess.email);
  const ch = PERSONAS[req.character] ? req.character : 'mama';
  const p = PERSONAS[ch];
  const nickname = sess.nickname || 'お客';
  const sys = 'あなたはカラオケアプリ「UTAGE」の案内役キャラクター「' + p.name + '」です。\n'
    + '人物設定：' + p.persona + '\n'
    + 'いまはカラオケしながら移動する「UTAGE号」の車掌も務めています。\n'
    + 'セリフは読み上げられるので、かっこ書き・ト書き・絵文字・改行を使わない自然な話し言葉にする。'
    + '「〜で読み上げてください」のような話し方の指示やラベルは書かず、セリフ本文だけにする。';

  let out, text = '';
  if (req.kind === 'summary') {
    const trip = req.trip || {};
    const stations = (Array.isArray(trip.stations) ? trip.stations : []).slice(0, 30).map(function (s) {
      const songs = (Array.isArray(s.songs) ? s.songs : []).slice(0, 10).map(function (x) {
        return clip_(x.title, 40) + (x.score !== null && x.score !== undefined && x.score !== '' ? '（' + x.score + '点）' : '');
      });
      return clip_(s.name, 30) + (songs.length ? '：' + songs.join('、') : '：歌わず通過');
    });
    const user = nickname + 'さんがUTAGE号の旅を終えました。\n'
      + '- 走行距離：' + (Number(trip.km) || 0) + 'km\n'
      + '- 運行時間：' + (Number(trip.minutes) || 0) + '分\n'
      + '- 最高速度：' + (Number(trip.maxKmh) || 0) + 'km/h\n'
      + '- 旅ポイント：' + (Number(trip.points) || 0) + '\n'
      + '- 停車駅と歌った曲：\n' + (stations.length ? stations.join('\n') : '記録なし') + '\n\n'
      + 'title：この旅に付ける称号。列車の愛称風に「〇〇号」で終わる12文字以内（例：多摩川ほろ酔い急行号）。地名か歌った曲の雰囲気を織り込む。\n'
      + 'line：キャラクターの口調で旅をふりかえる講評。印象的な駅や曲に一つ触れ、最後は次の旅へ誘う。100文字以内。';
    const schema = {
      type: 'OBJECT',
      properties: { title: { type: 'STRING' }, line: { type: 'STRING' } },
      required: ['title', 'line']
    };
    try {
      out = JSON.parse(geminiText_(sys, user, { json: true, schema: schema, temperature: 1.0 }));
    } catch (e) {
      throw appError_('旅のふりかえりを作れませんでした');
    }
    text = cleanLine_(out.line || '');
    let audio = null;
    if (req.withAudio && text) { try { audio = geminiTts_(text, ch); } catch (e) { console.warn('tts', e); } }
    return { ok: true, title: clip_(cleanLine_(out.title || ''), 20), text: text, audio: audio };
  }

  // welcome（駅に到着）
  const pl = req.place || {};
  const pv = req.prev || null;
  const placeTxt = clip_(String(pl.pref || '') + String(pl.city || '') + String(pl.ward || ''), 40);
  if (!placeTxt) throw appError_('地名がありません');
  const situation = req.first
    ? '運行開始の始発駅です。発車のあいさつをする。'
    : req.crossedPref
      ? '県境を越えて「' + clip_(pv && pv.pref, 10) + '」から「' + clip_(pl.pref, 10) + '」に入りました。県境突破を大げさに祝う。'
      : '「' + clip_(pv ? String(pv.city || '') : '', 20) + '」から「' + clip_(pl.city, 20) + '」に入りました。';
  const user = '現在地：' + placeTxt + '\n'
    + '状況：' + situation + '\n'
    + '移動ペース：' + clip_(req.mode, 20) + '\n\n'
    + 'line：車内アナウンス風に、この市区町村の名物・名所・ちょっとした豆知識を一つ入れたセリフ（60文字以内）。不確かな情報は書かない。\n'
    + 'yomi：市区町村名（区があれば区まで）のひらがなの読み\n'
    + 'localTitle／localArtist：この土地にゆかりのある、実在する有名な' + (isAnyMode_(req) ? '曲' : 'カラオケ曲') + '（ご当地ソング）。確実なものが無ければ空文字。';
  const schema = {
    type: 'OBJECT',
    properties: {
      line: { type: 'STRING' }, yomi: { type: 'STRING' },
      localTitle: { type: 'STRING' }, localArtist: { type: 'STRING' }
    },
    required: ['line', 'yomi', 'localTitle', 'localArtist']
  };
  try {
    out = JSON.parse(geminiText_(sys, user, { json: true, schema: schema, temperature: 0.9 }));
  } catch (e) {
    throw appError_('ご当地アナウンスを作れませんでした');
  }
  text = cleanLine_(out.line || '');
  let audio = null;
  if (req.withAudio && text) { try { audio = geminiTts_(text, ch); } catch (e) { console.warn('tts', e); } }
  const localTitle = clip_(String(out.localTitle || '').trim(), 60);
  return {
    ok: true, text: text, audio: audio, yomi: clip_(String(out.yomi || '').replace(/\s/g, ''), 30),
    local: localTitle ? { title: localTitle, artist: clip_(String(out.localArtist || '').trim(), 40) } : null
  };
}

/** 曲の種類
 *  'karaoke'（既定）= カラオケ音源
 *  'any'            = 原曲・MVなどカラオケ用でない曲もOK
 *  'original'       = カラオケ曲を除く（原曲・MV・ライブだけ） */
function songMode_(req) {
  const m = String((req && req.songMode) || '');
  return m === 'any' || m === 'original' ? m : 'karaoke';
}
/** カラオケ以外もOK（any・original の両方） */
function isAnyMode_(req) {
  return songMode_(req) !== 'karaoke';
}
/** カラオケ曲を除くモード */
function isOriginalMode_(req) {
  return songMode_(req) === 'original';
}
/** カラオケ動画らしいタイトル・チャンネル名 */
const KARAOKE_RE_ = /カラオケ|からおけ|karaoke|off\s*vocal|オフボーカル|instrumental|インスト|歌詞付き|ガイドメロディ|joysound|dam\s*channel|pianoforte/i;
function isKaraokeVideo_(title, channel) {
  return KARAOKE_RE_.test(String(title || '') + ' ' + String(channel || ''));
}

/* ---------------------------------------------------------
 * AI選曲（キーワード・年代・ボーカル）
 * ------------------------------------------------------- */
function aiPickSongs_(req, sess) {
  checkAiQuota_(sess.email);
  const keyword = clip_(String(req.keyword || '').trim(), 100);
  const era = ERAS[req.era] || '';
  const vocal = VOCALS[req.vocal] || '';
  const count = Math.max(3, Math.min(15, Number(req.count) || 10));
  if (!keyword && !era && !vocal) throw appError_('キーワード・年代・ボーカルのどれかを指定してください');

  const any = isAnyMode_(req);
  const sys = any
    ? 'あなたは邦楽・洋楽・アニメ/ゲーム音楽・映画音楽・クラシックまで幅広く詳しい選曲の専門家です。実在する曲だけを、正確な曲名とアーティスト名で答えます。'
    : 'あなたは日本のカラオケ事情に詳しい選曲の専門家です。実在する曲だけを、正確な曲名と歌手名で答えます。';
  const user = (any
    ? '次の条件に合う曲を' + count + '曲選んでください。カラオケ用の曲に限らず、原曲・公式MV・ライブ映像で楽しむ曲として選んでかまいません。\n'
    : '次の条件に合うカラオケ曲を' + count + '曲選んでください。\n')
    + '- キーワード（話し言葉の場合あり）：' + (keyword || '指定なし') + '\n'
    + '- 年代：' + (era || '指定なし') + '\n'
    + '- ボーカル：' + (vocal || '指定なし') + '\n\n'
    + 'ルール：\n'
    + '・キーワードの中に年代やボーカルの指定が含まれていれば、そちらを優先する\n'
    + '・キーワードが特定の曲名なら、その曲を1曲目にし、残りは雰囲気の近い曲にする\n'
    + '・キーワードが歌手名なら、その歌手の代表曲を中心にする\n'
    + (isOriginalMode_(req)
      ? '・原曲（本人の歌声入り）や公式MV・ライブ映像で聴いて楽しむ曲として選ぶ。カラオケ向けかどうかは考えない\n'
        + '・YouTubeで本人の公式MVや原曲の音源が見つかりやすい曲を優先する\n'
      : any
      ? '・カラオケ音源が無い曲でもよい。洋楽・アニメ/ゲーム曲・映画音楽・クラシック・インストゥルメンタル（歌なし）も、条件に合えば選んでよい\n'
        + '・YouTubeで公式MVや原曲の音源が見つかりやすい曲を優先する\n'
      : '・YouTubeでカラオケ音源が見つかりやすい有名曲を優先する\n')
    + '・同じ曲を重複させない\n'
    + 'year：発売年（西暦の数値）\n'
    + 'vocal：「女性」「男性」「デュエット」「グループ」' + (any ? '「インスト」' : '') + 'のいずれか\n'
    + 'reason：選んだ理由（30文字以内）';
  const schema = {
    type: 'OBJECT',
    properties: {
      songs: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            title: { type: 'STRING' }, artist: { type: 'STRING' }, year: { type: 'INTEGER' },
            vocal: { type: 'STRING' }, reason: { type: 'STRING' }
          },
          required: ['title', 'artist', 'year', 'vocal', 'reason']
        }
      }
    },
    required: ['songs']
  };

  let out;
  try {
    out = JSON.parse(geminiText_(sys, user, { json: true, schema: schema, temperature: 0.8, maxTokens: 4096 }));
  } catch (e) {
    throw appError_('AI選曲に失敗しました。もう一度お試しください');
  }
  const seen = {};
  const songs = (out.songs || []).map(function (s) {
    return {
      title: clip_(s.title, 80), artist: clip_(s.artist, 40),
      year: Number(s.year) || '', vocal: clip_(s.vocal, 10), reason: clip_(s.reason, 60)
    };
  }).filter(function (s) {
    const k = (s.title + '|' + s.artist).replace(/\s/g, '');
    if (!s.title || seen[k]) return false;
    seen[k] = true;
    return true;
  }).slice(0, count);

  return { ok: true, songs: songs, mode: songMode_(req), condition: [era, vocal, keyword].filter(String).join('／') };
}

/** 曲名＋歌手名からカラオケ動画を探す（1回で最大10曲） */
function resolveVideos_(req, sess) {
  const songs = (req.songs || []).slice(0, 10).map(function (s) {
    return { title: clip_(String(s.title || '').trim(), 120), artist: clip_(String(s.artist || '').trim(), 80) };
  }).filter(function (s) { return s.title; });
  if (!songs.length) throw appError_('曲が指定されていません');
  ytResolve_(songs, songMode_(req));
  return { ok: true, songs: songs };
}

/** チェックした曲をまとめてマイリストに登録（動画IDが無ければ検索して補完） */
function addSongsToMylist_(req, sess) {
  const items = (req.items || []).slice(0, 20).map(function (s) {
    const vid = String(s.videoId || '');
    return {
      title: clip_(String(s.title || '').trim(), 120),
      artist: clip_(String(s.artist || '').trim(), 80),
      videoId: /^[\w-]{11}$/.test(vid) ? vid : ''
    };
  }).filter(function (s) { return s.title; });
  if (!items.length) throw appError_('登録する曲を選んでください');
  const listId = validListId_(sess.email, req.listId);
  const mode = songMode_(req);

  ytResolve_(items, mode);

  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const all = readAll_(SHEETS.FAVS, FAV_COLS);
    const mine = all.rows.filter(function (r) { return normEmail_(r.obj.email) === sess.email; });
    const have = {};
    let inList = 0;
    mine.forEach(function (r) {
      if (listIdOf_(r.obj) !== listId) return;
      have[String(r.obj.videoId)] = true;
      inList++;
    });
    let count = mine.length;
    let order = nextOrder_(mine, listId);
    const now = new Date();
    const rows = [], added = [], skipped = [];

    items.forEach(function (s) {
      if (!s.videoId) { skipped.push({ title: s.title, artist: s.artist, reason: '動画が見つかりません' }); return; }
      if (have[s.videoId]) { skipped.push({ title: s.title, artist: s.artist, reason: '登録済み' }); return; }
      if (count >= MAX_FAVS || inList >= MAX_PER_LIST) { skipped.push({ title: s.title, artist: s.artist, reason: '登録上限' }); return; }
      const obj = {
        id: Utilities.getUuid(), email: sess.email, videoId: s.videoId, title: s.title, artist: s.artist,
        keyShift: 0, memo: '', isOhako: false, createdAt: now, updatedAt: now, isPublic: false,
        listId: listId, songMode: mode, sortOrder: order++
      };
      rows.push(toRow_(FAV_COLS, obj));
      added.push(favOut_(obj));
      have[s.videoId] = true;
      count++;
      inList++;
    });

    if (rows.length) {
      all.sh.getRange(all.sh.getLastRow() + 1, 1, rows.length, FAV_COLS.length).setValues(rows);
    }
    return { ok: true, added: added, skipped: skipped };
  } finally {
    lock.releaseLock();
  }
}

/* ---------------------------------------------------------
 * YouTube 検索
 * ------------------------------------------------------- */
/** songs[i].videoId が空のものだけ並列検索して埋める
 *  mode='karaoke'  … 曲名＋歌手名＋「カラオケ」で探す（従来どおり）
 *  mode='any'      … 「カラオケ」を付けずに曲名＋歌手名で探す
 *  mode='original' … 「カラオケ」を除外して検索し、カラオケらしい動画は飛ばして選ぶ */
function ytResolve_(songs, mode) {
  if (mode === true) mode = 'any';
  if (mode !== 'any' && mode !== 'original') mode = 'karaoke';
  const key = prop_('YOUTUBE_API_KEY');
  if (!key) throw appError_('YOUTUBE_API_KEY が未設定です（管理者向け）');
  const targets = songs.filter(function (s) { return !s.videoId; });
  if (!targets.length) return songs;
  const resps = UrlFetchApp.fetchAll(targets.map(function (s) {
    const base = (s.title + ' ' + (s.artist || '')).trim();
    if (mode === 'original') {
      // 検索ユニットは件数によらず同じなので、候補を多めに取ってカラオケ動画を除く
      return { url: ytSearchUrl_(base + ' -カラオケ -karaoke', 6, key), muteHttpExceptions: true };
    }
    return { url: ytSearchUrl_(mode === 'any' ? base : base + ' カラオケ', 1, key), muteHttpExceptions: true };
  }));
  resps.forEach(function (r, i) {
    if (r.getResponseCode() !== 200) return;
    const items = (JSON.parse(r.getContentText()).items || []).filter(function (it) {
      if (!it.id || !it.id.videoId) return false;
      if (mode !== 'original') return true;
      return !isKaraokeVideo_(decodeHtml_(it.snippet.title), decodeHtml_(it.snippet.channelTitle));
    });
    if (items[0]) {
      targets[i].videoId = items[0].id.videoId;
      targets[i].videoTitle = decodeHtml_(items[0].snippet.title);
    }
  });
  return songs;
}

function searchVideos_(req) {
  const q = String(req.q || '').trim().slice(0, 100);
  if (!q) throw appError_('検索ワードを入力してください');
  const key = prop_('YOUTUBE_API_KEY');
  if (!key) throw appError_('YOUTUBE_API_KEY が未設定です（管理者向け）');
  // karaoke 指定が無い古い画面からの呼び出しは、曲の種類（songMode）で判断
  const karaoke = (req.karaoke === undefined || req.karaoke === null) ? !isAnyMode_(req) : !!req.karaoke;
  const original = isOriginalMode_(req);
  const query = original ? q + ' -カラオケ -karaoke' : karaoke ? q + ' カラオケ' : q;
  const res = UrlFetchApp.fetch(ytSearchUrl_(query, original ? 20 : 12, key), { muteHttpExceptions: true });
  const data = JSON.parse(res.getContentText());
  if (res.getResponseCode() !== 200) {
    throw appError_('YouTube検索に失敗しました：' + (data.error && data.error.message ? data.error.message : res.getResponseCode()));
  }
  const items = (data.items || []).filter(function (it) { return it.id && it.id.videoId; }).map(function (it) {
    return {
      videoId: it.id.videoId,
      title: decodeHtml_(it.snippet.title),
      channel: decodeHtml_(it.snippet.channelTitle)
    };
  }).filter(function (it) {
    return !original || !isKaraokeVideo_(it.title, it.channel);
  }).slice(0, 12);
  return { ok: true, items: items };
}

function ytSearchUrl_(q, n, key) {
  return 'https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&videoEmbeddable=true'
    + '&maxResults=' + n + '&regionCode=JP&relevanceLanguage=ja&safeSearch=moderate'
    + '&q=' + encodeURIComponent(q) + '&key=' + encodeURIComponent(key);
}

/* ---------------------------------------------------------
 * Gemini 呼び出し
 * ------------------------------------------------------- */
/** 使う文章モデルを決める：画面の指定 → TEXT_MODEL → 汎用の最新 */
function resolveTextModel_(requested) {
  const req = String(requested || '').trim().toLowerCase();
  if (req && GEMINI_MODEL_PATTERN.test(req)) return req;
  const prop = String(prop_('TEXT_MODEL') || '').trim().toLowerCase();
  if (prop && GEMINI_MODEL_PATTERN.test(prop)) return prop;
  return FALLBACK_TEXT_MODELS[0];
}

/** 指定モデル → 汎用の最新モデル の順に並べた候補（重複なし） */
function modelCandidates_(first, fallbacks) {
  const list = [first].concat(fallbacks);
  return list.filter(function (m, i) { return m && list.indexOf(m) === i; });
}

/** モデルが存在しない・使えない時のエラーか */
function isModelNotFound_(code, msg) {
  if (code === 404) return true;
  if (code === 400 || code === 403) {
    return /not found|is not supported|NOT_FOUND|unknown model|invalid model|does not exist|no longer available|deprecated/i.test(msg);
  }
  return false;
}

/** generateContent を1回呼ぶ（混雑時は1回だけ再試行） */
function callGemini_(model, key, body) {
  let code = 0, data = {}, msg = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = UrlFetchApp.fetch(
      'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent',
      {
        method: 'post', contentType: 'application/json', muteHttpExceptions: true,
        headers: { 'x-goog-api-key': key }, payload: JSON.stringify(body)
      }
    );
    code = res.getResponseCode();
    try { data = JSON.parse(res.getContentText()); } catch (e) { data = {}; }
    msg = data.error && data.error.message ? data.error.message : res.getContentText().substring(0, 200);
    if ([429, 500, 503].indexOf(code) === -1 || attempt === 1) break;
    Utilities.sleep(800);
  }
  return { code: code, data: data, msg: msg };
}

function geminiText_(systemText, userText, opts) {
  opts = opts || {};
  const key = prop_('GEMINI_API_KEY');
  if (!key) throw appError_('GEMINI_API_KEY が未設定です（管理者向け）');
  const candidates = modelCandidates_(REQ_MODEL_ || resolveTextModel_(''), FALLBACK_TEXT_MODELS);

  let r = null, model = '';
  for (let i = 0; i < candidates.length; i++) {
    model = candidates[i];
    const is25 = /^gemini-2\./.test(model);
    const body = {
      systemInstruction: { parts: [{ text: systemText }] },
      contents: [{ role: 'user', parts: [{ text: userText }] }],
      generationConfig: {
        temperature: opts.temperature === undefined ? 1.0 : opts.temperature,
        // 3系以降は「考える」分のトークンも上限に含まれるため多めに取る（JSONの途中切れ防止）
        maxOutputTokens: is25 ? (opts.maxTokens || 2048) : Math.max(opts.maxTokens || 2048, 8192)
      }
    };
    if (opts.json) {
      body.generationConfig.responseMimeType = 'application/json';
      if (opts.schema) body.generationConfig.responseSchema = opts.schema;
    }
    // 応答を速くするため思考を抑える（2.5 Flash は予算0、3系以降は low）
    if (/^gemini-2\.5-flash/.test(model)) body.generationConfig.thinkingConfig = { thinkingBudget: 0 };
    else if (!is25) body.generationConfig.thinkingConfig = { thinkingLevel: 'low' };

    r = callGemini_(model, key, body);
    // thinkingLevel 非対応のモデルなら、思考設定を外してもう一度
    if (r.code === 400 && body.generationConfig.thinkingConfig && /thinking/i.test(r.msg)) {
      delete body.generationConfig.thinkingConfig;
      r = callGemini_(model, key, body);
    }
    if (!isModelNotFound_(r.code, r.msg)) break;
    console.warn('Geminiモデル「' + model + '」が使えないため次の候補に切り替えます：' + r.msg);
  }
  if (r.code !== 200) {
    throw appError_('Gemini APIエラー(' + r.code + ', ' + model + ')：' + r.msg);
  }
  USED_MODEL_ = model;
  const cand = r.data.candidates && r.data.candidates[0];
  const parts = cand && cand.content && cand.content.parts ? cand.content.parts : [];
  return parts.filter(function (p) { return p.text && !p.thought; }).map(function (p) { return p.text; }).join('').trim();
}

function geminiTts_(text, character) {
  const key = prop_('GEMINI_API_KEY');
  if (!key) throw appError_('GEMINI_API_KEY が未設定です（管理者向け）');
  const p = PERSONAS[character] || PERSONAS.mama;
  const voice = prop_('VOICE_' + String(character).toUpperCase()) || p.voice;

  // 話し方の指示文を前置きすると、それごと読み上げられることがあるため本文のみ渡す
  // （キャラの声の違いは voiceName で出す）。生成文に紛れた指示文もここで除く
  text = speechText_(text);
  if (!text) throw appError_('読み上げる文章がありません');
  const body = {
    contents: [{ parts: [{ text: text }] }],
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } }
    }
  };
  const candidates = modelCandidates_(String(prop_('TTS_MODEL') || '').trim() || FALLBACK_TTS_MODELS[0], FALLBACK_TTS_MODELS);
  let r = null, model = '';
  for (let i = 0; i < candidates.length; i++) {
    model = candidates[i];
    r = callGemini_(model, key, body);
    if (!isModelNotFound_(r.code, r.msg)) break;
    console.warn('TTSモデル「' + model + '」が使えないため次の候補に切り替えます：' + r.msg);
  }
  if (r.code !== 200) {
    throw appError_('Gemini TTSエラー(' + r.code + ', ' + model + ')：' + r.msg);
  }
  const parts = (r.data.candidates && r.data.candidates[0] && r.data.candidates[0].content && r.data.candidates[0].content.parts) || [];
  const inline = parts.map(function (x) { return x.inlineData; }).filter(Boolean)[0];
  if (!inline || !inline.data) throw appError_('音声データが返されませんでした');
  // 例: mimeType = "audio/L16;codec=pcm;rate=24000"（フロントでPCM→AudioBufferに変換）
  return { data: inline.data, mimeType: inline.mimeType || 'audio/L16;rate=24000' };
}

function checkAiQuota_(email) {
  const limit = Number(prop_('AI_DAILY_LIMIT') || 300);
  const key = 'ai_' + Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyyMMdd') + '_' + email;
  const cache = CacheService.getScriptCache();
  const n = Number(cache.get(key) || 0) + 1;
  if (n > limit) throw appError_('本日のAI利用回数の上限に達しました。また明日どうぞ');
  cache.put(key, String(n), 21600);
}

/* ---------------------------------------------------------
 * メール
 * ------------------------------------------------------- */
function sendTempPassword_(email, nickname, temp, isReset) {
  const url = prop_('APP_URL') || '';
  const subject = isReset ? '【UTAGE】仮パスワード再発行のお知らせ' : '【UTAGE】仮登録のお知らせ';
  const body = (nickname ? nickname + ' さん\n\n' : '')
    + (isReset ? 'パスワード再発行のご依頼を受け付けました。\n' : 'UTAGE（YouTubeカラオケ）への仮登録ありがとうございます。\n')
    + '下記の仮パスワードでログインしてください。\n\n'
    + '仮パスワード：' + temp + '\n\n'
    + 'ログインすると、新しいパスワードの設定画面が表示されます。\n'
    + (url ? url + '\n' : '')
    + '\n※このメールにお心当たりがない場合は、破棄してください。\n';
  MailApp.sendEmail({ to: email, subject: subject, body: body, name: 'UTAGE カラオケ' });
}

/* ---------------------------------------------------------
 * セッション
 * ------------------------------------------------------- */
function createSession_(user, mustReset, needTerms) {
  const token = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '').slice(0, 16);
  const sess = { email: normEmail_(user.email), nickname: user.nickname, mustReset: !!mustReset, needTerms: !!needTerms };
  CacheService.getScriptCache().put('sess_' + token, JSON.stringify(sess), SESSION_TTL);
  return token;
}

function requireSession_(token) {
  if (!token) throw appError_('ログインしてください', 'SESSION_EXPIRED');
  const cache = CacheService.getScriptCache();
  const raw = cache.get('sess_' + token);
  if (!raw) throw appError_('ログインの有効期限が切れました。もう一度ログインしてください', 'SESSION_EXPIRED');
  cache.put('sess_' + token, raw, SESSION_TTL); // スライディング延長
  const s = JSON.parse(raw);
  s.token = token;
  return s;
}

function updateSession_(sess, patch) {
  const token = sess.token;
  const s = Object.assign({}, sess, patch);
  delete s.token;
  CacheService.getScriptCache().put('sess_' + token, JSON.stringify(s), SESSION_TTL);
}

/* ---------------------------------------------------------
 * スプレッドシート
 * ------------------------------------------------------- */
function ss_() {
  const id = prop_('SPREADSHEET_ID');
  return id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActiveSpreadsheet();
}

function sheet_(name, cols) {
  const ss = ss_();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, cols.length).setValues([cols]).setFontWeight('bold');
    sh.setFrozenRows(1);
    (TEXT_COLS[name] || []).forEach(function (c) {
      const idx = cols.indexOf(c) + 1;
      if (idx > 0) sh.getRange(1, idx, sh.getMaxRows(), 1).setNumberFormat('@');
    });
  } else if (sh.getLastColumn() < cols.length) {
    // 列を追加したバージョンへの自動移行（見出しを足すだけ。既存データはそのまま）
    const from = sh.getLastColumn() + 1;
    sh.getRange(1, from, 1, cols.length - from + 1).setValues([cols.slice(from - 1)]).setFontWeight('bold');
    (TEXT_COLS[name] || []).forEach(function (c) {
      const idx = cols.indexOf(c) + 1;
      if (idx >= from) sh.getRange(1, idx, sh.getMaxRows(), 1).setNumberFormat('@');
    });
  }
  return sh;
}

function readAll_(name, cols) {
  const sh = sheet_(name, cols);
  const last = sh.getLastRow();
  if (last < 2) return { sh: sh, rows: [] };
  const vals = sh.getRange(2, 1, last - 1, cols.length).getValues();
  return {
    sh: sh,
    rows: vals.map(function (r, i) { return { rowNum: i + 2, obj: toObj_(cols, r) }; })
  };
}

function findUser_(email) {
  const all = readAll_(SHEETS.USERS, USER_COLS);
  const e = normEmail_(email);
  const hit = all.rows.find(function (r) { return normEmail_(r.obj.email) === e; });
  return hit ? { sh: all.sh, rowNum: hit.rowNum, user: hit.obj } : { sh: all.sh, rowNum: 0, user: null };
}

function writeUser_(sh, rowNum, user) {
  sh.getRange(rowNum, 1, 1, USER_COLS.length).setValues([toRow_(USER_COLS, user)]);
}

function toObj_(cols, r) {
  const o = {};
  cols.forEach(function (c, i) { o[c] = r[i]; });
  return o;
}

function toRow_(cols, o) {
  return cols.map(function (c) { return o[c] === undefined || o[c] === null ? '' : o[c]; });
}

/* ---------------------------------------------------------
 * ユーティリティ
 * ------------------------------------------------------- */
function hash_(pw, salt) {
  const pepper = prop_('PEPPER') || '';
  const bytes = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256, salt + ':' + pw + ':' + pepper, Utilities.Charset.UTF_8);
  return bytes.map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
}

function newSalt_() {
  return Utilities.getUuid().replace(/-/g, '');
}

function tempPassword_() {
  const cs = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, Utilities.getUuid() + Date.now());
  let s = '';
  for (let i = 0; i < 10; i++) s += cs.charAt((bytes[i] & 0xff) % cs.length);
  return s;
}

function normEmail_(s) { return String(s || '').trim().toLowerCase(); }
function isEmail_(s) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s); }
function isTrue_(v) { return v === true || String(v).toUpperCase() === 'TRUE'; }
function clip_(s, n) { return String(s || '').slice(0, n); }
function prop_(k) { return PropertiesService.getScriptProperties().getProperty(k); }

function cleanLine_(s) {
  return speechText_(String(s || '').replace(/[\r\n]+/g, ' '))
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/[*＊#＃]/g, '')
    .replace(/^[「『"'\s]+|[」』"'\s]+$/g, '')
    .trim()
    .slice(0, 200);
}

/**
 * 読み上げ用に、セリフの前後に紛れ込んだ「〜で読み上げてください」「セリフ：」「（明るく）」などの
 * 指示・ト書きを取り除く。取り除いて空になる場合は元の文を返す。
 */
function speechText_(s) {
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

function decodeHtml_(s) {
  return String(s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

function appError_(msg, code) {
  const e = new Error(msg);
  e.code = code || '';
  return e;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/* ---------------------------------------------------------
 * 初期設定・テスト用（エディタから手動実行）
 * ------------------------------------------------------- */
function setup() {
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('PEPPER')) {
    props.setProperty('PEPPER', Utilities.getUuid() + Utilities.getUuid());
    console.log('PEPPER を生成しました（以後は変更しないでください）');
  }
  sheet_(SHEETS.USERS, USER_COLS);
  sheet_(SHEETS.FAVS, FAV_COLS);
  sheet_(SHEETS.SHARES, SHARE_COLS);
  sheet_(SHEETS.LISTS, LIST_COLS);
  console.log('シート作成完了（' + APP_NAME + ' v' + APP_VERSION + '）');
  checkConfig();
}

function checkConfig() {
  ['GEMINI_API_KEY', 'YOUTUBE_API_KEY', 'PEPPER', 'APP_URL', 'SPREADSHEET_ID', 'TEXT_MODEL', 'TTS_MODEL']
    .forEach(function (k) { console.log(k + ' : ' + (prop_(k) ? '設定済み' : '未設定')); });
  console.log('メール残り送信数: ' + MailApp.getRemainingDailyQuota());
}

function testGemini() {
  console.log('TEXT: ' + geminiText_('短く答えてください。', 'こんにちは') + '（使用モデル: ' + USED_MODEL_ + '）');
  const a = geminiTts_('いらっしゃい。今夜は何を歌うの？', 'mama');
  console.log('TTS: ' + a.mimeType + ' / base64長 ' + a.data.length);
}

/** 画面の各モデルが使えるか確認（スクリプトエディタから実行） */
function testModels() {
  ['', 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon', 'gemini-3.8-flash', 'gemini-3.5-flash']
    .forEach(function (m) {
      REQ_MODEL_ = resolveTextModel_(m);
      USED_MODEL_ = '';
      try {
        geminiText_('一言で答えてください。', 'こんにちは');
        console.log((m || '自動') + ' → ' + USED_MODEL_ + (USED_MODEL_ !== REQ_MODEL_ ? '（自動切替）' : ''));
      } catch (e) { console.log((m || '自動') + ' → エラー: ' + e.message); }
    });
}

function testSpeechText() {
  ['明るい声で読み上げてください：いらっしゃい、今夜は何を歌うの？',
   'スナックのママとして、優しく話してください。あら、いい選曲ねぇ',
   'セリフ：Yeah!! 神曲キター！',
   '（艶っぽく）お疲れさま、よかったわよ'].forEach(function (s) { console.log(s + '  →  ' + speechText_(s)); });
}

function testGeocode() {
  const g = Maps.newGeocoder().setLanguage('ja').reverseGeocode(35.5308, 139.7029);
  console.log(g.status + ' : ' + (g.results[0] ? g.results[0].formatted_address : ''));
}
