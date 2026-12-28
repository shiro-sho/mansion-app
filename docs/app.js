/**
 * マンション管理アプリ フロントエンド（GitHub Pages + GAS API）
 */

const LS_SETTINGS = 'mansion_app_settings_v1';
const LS_AUTH = 'mansion_app_auth_v1';
const CACHE_KEY = 'mansion_app_cache_v1';
const CACHE_MAX_AGE = 3 * 24 * 60 * 60 * 1000; // 前回データを表示に使う期限（3日）
const FRESH_MS = 5 * 60 * 1000;                // 編集画面を開く前に最新確認が必要になるまでの時間
const RESUME_REFRESH_MS = 60 * 1000;           // アプリへ戻ったとき自動更新するまでの時間
const API_TIMEOUT_MS = 60 * 1000;

let authState = loadAuth();
let activeTab = 'home';
let roomFilter = 'all';
let payFilter = 'all';
let payMonth = '';
let docsSub = 'docs';
let roomDirty = false;
let snackTimer = null;
let pinVisibleIds = new Set();
let unknownPicks = {}; // 振込ごとに選択中の部屋（画面が更新されても選択を保つ）

/* --------------------------------------------------------------------------
 * データの持ち方
 *  serverData  … サーバーから受け取った確定データ
 *  pendingOps  … 画面には反映済みで、サーバーの保存完了を待っている操作
 *  appData     … serverData に pendingOps を重ねた、画面表示用のデータ
 * 保存に失敗した操作は pendingOps から外して作り直すだけで、元の表示へ戻る
 * ------------------------------------------------------------------------ */
let serverData = emptyData();
let appData = serverData;
let pendingOps = [];
let opVersion = 0;                       // 操作のたびに増やし、古い読み込み結果での上書きを防ぐ
let mutationChain = Promise.resolve();   // 保存は押した順に1件ずつ送る
let sessionEpoch = 0;                    // ログアウト後に届いた応答を捨てるための番号
let refreshJob = null;
let dataPartial = true;                  // true の間は前回データ（最小限の項目のみ）を表示中
let lastSyncAt = 0;
let cacheSavedAt = 0;
let loadingCount = 0;

function emptyData() {
  return { userEmail: '', serverDate: '', months: [], rooms: [], unknownDeposits: [], memos: [], docs: [], bikes: [], archive: [] };
}

/* ==========================================================================
 * 起動・認証・設定
 * ========================================================================== */

document.addEventListener('DOMContentLoaded', () => {
  const cfg = getSettings();
  document.title = cfg.appTitle || 'マンション管理';
  document.getElementById('auth-app-title').textContent = cfg.appTitle || 'マンション管理';

  const loggedIn = Boolean(authState.passcode || (authState.idToken && !isTokenExpired(authState.idToken)));
  if (cfg.gasUrl && loggedIn) {
    hideAuthScreen();
    if (loadCache()) renderAll();
    else renderSyncLabel();
    refreshData(false);
  } else {
    clearCache();
    showAuthScreen();
    if (!cfg.gasUrl) {
      showAuthError('初回設定が必要です。下の「接続先（GAS URL）を設定」からURLを入力してください。');
    } else if (authState.idToken) {
      saveAuth({});
      showAuthError('ログインの有効期限が切れました。もう一度ログインしてください。');
    }
  }
  initGoogleSignIn();
});

// ほかのアプリから戻ったとき、裏で最新データを取りに行く
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !isLoggedIn()) return;
  if (Date.now() - lastSyncAt > RESUME_REFRESH_MS) refreshData(false);
});

window.addEventListener('beforeunload', (e) => {
  if (pendingOps.length) e.preventDefault();
});

function getSettings() {
  const base = window.APP_CONFIG || {};
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(LS_SETTINGS) || '{}'); } catch (e) {}
  return {
    appTitle: saved.appTitle || base.APP_TITLE || 'マンション管理',
    gasUrl: (saved.gasUrl || base.GAS_WEBAPP_URL || '').trim(),
    clientId: (saved.clientId || base.GOOGLE_CLIENT_ID || '').trim(),
    cacheMode: base.CACHE_MODE || 'local'
  };
}

function loadAuth() {
  try { return JSON.parse(localStorage.getItem(LS_AUTH) || '{}') || {}; } catch (e) { return {}; }
}

function saveAuth(next) {
  authState = next || {};
  try {
    if (isLoggedIn()) localStorage.setItem(LS_AUTH, JSON.stringify(authState));
    else localStorage.removeItem(LS_AUTH);
  } catch (e) {}
}

function isLoggedIn() {
  return Boolean(authState.idToken || authState.passcode);
}

function isTokenExpired(token) {
  try {
    const b64 = String(token).split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(b64)).exp * 1000 < Date.now() + 5000;
  } catch (e) {
    return true;
  }
}

function initGoogleSignIn() {
  const cfg = getSettings();
  const wrap = document.getElementById('google-login-wrap');
  const slot = document.getElementById('google-btn-slot');
  if (!cfg.clientId) {
    wrap.style.display = 'none';
    return;
  }
  wrap.style.display = 'block';
  const init = () => {
    slot.innerHTML = '';
    window.google.accounts.id.initialize({
      client_id: cfg.clientId,
      callback: (resp) => {
        if (resp && resp.credential) {
          saveAuth({ idToken: resp.credential });
          verifyAndEnter();
        }
      }
    });
    window.google.accounts.id.renderButton(slot, {
      theme: 'outline',
      size: 'large',
      shape: 'pill',
      width: 280,
      text: 'signin_with',
      locale: 'ja'
    });
  };
  if (window.google && window.google.accounts && window.google.accounts.id) {
    init();
    return;
  }
  // Googleログインを使う設定のときだけ、専用スクリプトを読み込む（合言葉ログインの起動を軽くする）
  const s = document.createElement('script');
  s.src = 'https://accounts.google.com/gsi/client';
  s.async = true;
  s.onload = init;
  document.head.appendChild(s);
}

async function loginWithPasscode(e) {
  e.preventDefault();
  const cfg = getSettings();
  if (!cfg.gasUrl) {
    showAuthError('先に下の「接続先（GAS URL）を設定」からURLを保存してください。');
    return;
  }
  const code = document.getElementById('login-passcode').value.trim();
  if (!code) return;
  saveAuth({ passcode: code });
  await verifyAndEnter();
}

// ログイン確認とデータ取得を1回の通信で済ませる
async function verifyAndEnter() {
  clearAuthError();
  const btn = document.getElementById('btn-login-submit');
  btn.disabled = true;
  btn.textContent = '確認中...';
  try {
    const json = await apiCall('getAllData', {});
    commitSnapshot(json.data);
    hideAuthScreen();
  } catch (err) {
    saveAuth({});
    showAuthError(err.message || 'ログインに失敗しました');
  } finally {
    btn.disabled = false;
    btn.textContent = 'ログイン';
  }
}

function logout() {
  const doLogout = () => {
    endSession('');
    showSnackbar('ログアウトしました');
  };
  if (pendingOps.length) {
    openDialog('保存中の変更があります', '今ログアウトすると、直前の変更が保存されないことがあります。', 'ログアウトする', doLogout);
  } else {
    doLogout();
  }
}

// 端末とメモリ、画面に残っている入居者情報をすべて消してログイン画面へ戻す
function endSession(message) {
  const lost = pendingOps.length > 0;
  sessionEpoch++;
  saveAuth({});
  clearCache();
  serverData = emptyData();
  appData = serverData;
  pendingOps = [];
  opVersion++;
  mutationChain = Promise.resolve();
  refreshJob = null;
  dataPartial = true;
  lastSyncAt = 0;
  cacheSavedAt = 0;
  payMonth = '';
  roomDirty = false;
  unknownPicks = {};
  pinVisibleIds.clear();
  document.querySelectorAll('.overlay.open').forEach((el) => el.classList.remove('open'));
  closeDialog();
  ['rs-quick-area', 'ps-body', 'ds-body', 'dunning-preview', 'mf-room'].forEach((id) => { document.getElementById(id).innerHTML = ''; });
  document.getElementById('room-form').reset();
  document.getElementById('room-search').value = '';
  document.getElementById('login-passcode').value = '';
  renderHome(); renderRooms(); renderPayments(); renderDocs(); renderSyncLabel();
  showAuthScreen();
  if (message) showAuthError(message + (lost ? '（直前の変更は保存されていない可能性があります）' : ''));
}

function showAuthScreen() {
  document.getElementById('auth-screen').classList.remove('hidden');
}

function hideAuthScreen() {
  document.getElementById('auth-screen').classList.add('hidden');
}

function showAuthError(msg) {
  const el = document.getElementById('auth-err');
  el.textContent = msg;
  el.style.display = 'block';
}

function clearAuthError() {
  const el = document.getElementById('auth-err');
  el.textContent = '';
  el.style.display = 'none';
}

function openSettingsSheet() {
  const cfg = getSettings();
  document.getElementById('sf-gas-url').value = cfg.gasUrl;
  document.getElementById('sf-client-id').value = cfg.clientId;
  document.getElementById('sheet-settings').classList.add('open');
}

function saveSettings(e) {
  e.preventDefault();
  const prevUrl = getSettings().gasUrl;
  const next = {
    gasUrl: document.getElementById('sf-gas-url').value.trim(),
    clientId: document.getElementById('sf-client-id').value.trim()
  };
  try { localStorage.setItem(LS_SETTINGS, JSON.stringify(next)); } catch (err) {}
  closeOverlay('sheet-settings');
  clearAuthError();
  // 接続先が変わったら、前の接続先のデータと合言葉を引き継がない
  if (getSettings().gasUrl !== prevUrl && isLoggedIn()) endSession('接続先を変更しました。もう一度ログインしてください。');
  initGoogleSignIn();
  showSnackbar('接続設定を保存しました');
}

/* ==========================================================================
 * 前回データの保存（起動した瞬間に表示するため）
 *  - 電話番号・生年月日・勤務先・ポスト番号・振込名義・メモ類は保存しない
 *  - 3日で無効。ログアウト・ログイン失効・接続先変更で完全に消去
 *  - 保存先は config.js の CACHE_MODE で変更可（'local' / 'session' / 'off'）
 * ========================================================================== */

function cacheStore() {
  const mode = getSettings().cacheMode;
  if (mode === 'off') return null;
  return mode === 'session' ? sessionStorage : localStorage;
}

function saveCache() {
  try {
    const store = cacheStore();
    if (!store || dataPartial) return;
    const pick = (o, keys) => keys.reduce((acc, k) => { acc[k] = o[k]; return acc; }, {});
    const rooms = serverData.rooms.map((r) => {
      const out = pick(r, ['roomId', 'floor', 'roomType', 'status', 'contractId', 'name', 'startDate', 'plannedMoveOut', 'rent', 'mgmt']);
      out.payments = {};
      Object.keys(r.payments || {}).forEach((ym) => {
        const p = r.payments[ym];
        out.payments[ym] = pick(p, ['contractId', 'billedAmount', 'paidAmount', 'date', 'status', 'dunningCreatedAt']);
        if (p.tenant) out.payments[ym].tenant = p.tenant;
      });
      return out;
    });
    store.setItem(CACHE_KEY, JSON.stringify({
      savedAt: Date.now(), url: getSettings().gasUrl, months: serverData.months, rooms
    }));
  } catch (e) {
    clearCache();
  }
}

function loadCache() {
  try {
    const store = cacheStore();
    const c = store && JSON.parse(store.getItem(CACHE_KEY) || 'null');
    if (!c || c.url !== getSettings().gasUrl || Date.now() - c.savedAt > CACHE_MAX_AGE) {
      clearCache();
      return false;
    }
    serverData = Object.assign(emptyData(), { months: c.months, rooms: c.rooms });
    cacheSavedAt = c.savedAt;
    dataPartial = true;
    recompute();
    return true;
  } catch (e) {
    clearCache();
    return false;
  }
}

function clearCache() {
  [() => localStorage, () => sessionStorage].forEach((get) => {
    try { get().removeItem(CACHE_KEY); } catch (e) {}
  });
}

/* ==========================================================================
 * GAS API 通信
 * ========================================================================== */

function setLoading(on) {
  loadingCount = Math.max(0, loadingCount + (on ? 1 : -1));
  document.getElementById('loading-bar').classList.toggle('active', loadingCount > 0);
  document.getElementById('btn-refresh').classList.toggle('spinning', loadingCount > 0);
}

function appError(message, extra) {
  return Object.assign(new Error(message), extra || {});
}

async function apiCall(action, payload) {
  const cfg = getSettings();
  if (!cfg.gasUrl) {
    throw appError('GAS ウェブアプリURLが設定されていません');
  }
  const epoch = sessionEpoch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), API_TIMEOUT_MS);
  setLoading(true);
  try {
    let text;
    try {
      const res = await fetch(cfg.gasUrl, {
        method: 'POST',
        redirect: 'follow',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ action, payload: payload || {}, auth: authState }),
        signal: ctrl.signal
      });
      text = await res.text();
    } catch (e) {
      throw appError('通信できませんでした。電波の良い場所でもう一度お試しください', { network: true });
    }
    if (epoch !== sessionEpoch) throw appError('', { silent: true });
    let json;
    try {
      json = JSON.parse(text);
    } catch (e) {
      throw appError('サーバー応答の読み取りに失敗しました（GASのデプロイ設定をご確認ください）', { network: true });
    }
    if (!json.ok) {
      if (json.code === 'UNAUTHORIZED') {
        endSession(json.error || '再度ログインしてください');
        throw appError(json.error || '再度ログインしてください', { silent: true });
      }
      throw appError(json.error || '処理に失敗しました');
    }
    return json;
  } finally {
    clearTimeout(timer);
    setLoading(false);
  }
}

function recompute() {
  if (!pendingOps.length) {
    appData = serverData;
    return;
  }
  const draft = JSON.parse(JSON.stringify(serverData));
  pendingOps.forEach((op) => { if (op.apply) op.apply(draft); });
  appData = draft;
}

// 全データの確定。内容が前回と同じなら描き直さない（ちらつき・スクロール位置ずれ防止）
function commitSnapshot(data) {
  const changed = dataPartial || JSON.stringify(data) !== JSON.stringify(serverData);
  serverData = data;
  dataPartial = false;
  lastSyncAt = Date.now();
  recompute();
  if (changed) renderAll();
  else renderSyncLabel();
  saveCache();
}

// 保存の応答に含まれる「変わった部分」だけを確定データへ重ねる
function commitPatch(patch) {
  serverData = Object.assign({}, serverData, patch);
  recompute();
  renderAll();
  saveCache();
}

// 最新データの取得。同時に何度呼ばれても通信は1本にまとめる。成功したかどうかを返す
function refreshData(showToast) {
  if (!refreshJob) {
    const job = fetchLatest().finally(() => {
      if (refreshJob === job) refreshJob = null;
      renderSyncLabel();
    });
    refreshJob = job;
    renderSyncLabel();
  }
  return refreshJob.then(
    () => {
      if (showToast) showSnackbar('最新データに更新しました');
      return true;
    },
    (err) => {
      if (!err.silent) {
        showSnackbar(err.network && appData.rooms.length ? '通信できないため、前回のデータを表示しています' : (err.message || 'データの読み込みに失敗しました'));
      }
      return false;
    }
  );
}

async function fetchLatest() {
  const epoch = sessionEpoch;
  for (let i = 0; i < 4; i++) {
    await mutationChain;
    const version = opVersion;
    const json = await apiCall('getAllData', {});
    if (epoch !== sessionEpoch) throw appError('', { silent: true });
    // 読み込み中に保存操作があった場合、この結果は古い可能性があるため取り直す
    if (version === opVersion) {
      commitSnapshot(json.data);
      return;
    }
  }
  throw appError('', { silent: true });
}

function isFresh() {
  return !dataPartial && Date.now() - lastSyncAt < FRESH_MS;
}

// 古い内容で上書き保存しないよう、編集・記録の前に最新データであることを確かめる
async function ensureFresh() {
  if (isFresh()) return true;
  showSnackbar('最新の情報を確認しています');
  const ok = await refreshData(false);
  if (ok) hideSnackbar();
  return ok;
}

/**
 * 保存操作の共通処理（楽観的UI更新）
 *  apply(data)  … 保存完了を待たずに画面へ反映する内容
 *  undo         … 「元に戻す」で送る操作 { action, payload(結果), apply }
 *  onFail(err)  … 失敗時の案内を差し替える場合に指定
 * 応答には変わった部分のデータが含まれるため、再読み込みの通信は不要
 */
function mutate({ action, payload, apply, text, undo, onFail }) {
  const epoch = sessionEpoch;
  const op = { apply, result: null };
  const settle = () => {
    pendingOps = pendingOps.filter((x) => x !== op);
    opVersion++;
  };

  pendingOps.push(op);
  opVersion++;
  recompute();
  renderAll();
  if (text) {
    showSnackbar(text, undo ? () => mutate({
      action: undo.action,
      apply: undo.apply,
      text: '元に戻しました',
      payload: () => {
        if (!op.result) throw appError('', { silent: true }); // 元の操作が失敗していれば、戻す必要がない
        return undo.payload(op.result);
      }
    }) : null);
  }

  mutationChain = mutationChain.then(async () => {
    try {
      if (epoch !== sessionEpoch) return;
      const json = await apiCall(action, typeof payload === 'function' ? payload() : payload);
      op.result = json.data || {};
      settle();
      if (json.patch) {
        commitPatch(json.patch);
      } else {
        recompute(); // GAS側が旧バージョンのままの場合の保険
        refreshData(false);
      }
    } catch (err) {
      if (epoch !== sessionEpoch) return;
      settle();
      recompute();
      renderAll();
      if (err.silent) return;
      if (onFail) onFail(err);
      else showSnackbar(err.network ? '保存できたか確認できませんでした。最新の状態を読み込みます' : `保存できませんでした。${err.message}`);
      if (err.network) setTimeout(() => refreshData(false), 0);
    }
  });
  return mutationChain;
}

/* ==========================================================================
 * 共通ヘルパー
 * ========================================================================== */

function esc(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatRoomLabel(roomId) {
  return /^\d+$/.test(String(roomId).trim()) ? `${roomId}号室` : String(roomId);
}

function formatMonthLabel(ym) {
  const m = String(ym || '').match(/^(\d{4})-(\d{2})$/);
  return m ? `${m[1]}年 ${Number(m[2])}月分` : String(ym || '');
}

function formatMonthShort(ym) {
  const m = String(ym || '').match(/^(\d{4})-(\d{2})$/);
  return m ? `${Number(m[2])}月分` : String(ym || '');
}

// onclick 属性の中へ値を安全に埋め込む（記号や引用符を含む部屋番号でも壊れない・悪用されない）
function jsArg(v) {
  return esc(JSON.stringify(String(v == null ? '' : v)));
}

function safeUrl(url) {
  return /^https:\/\//i.test(String(url || '')) ? String(url) : '';
}

function isOccupiedStatus(st) {
  return st === '入居中' || st === '退去予定';
}

/* 家賃は「月末までに翌月分を支払う」前払い。
 * N月分の支払期限は前月の末日なので、N月1日になった時点で期限超過となる */
function jstToday() {
  return new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
}

function currentYm() {
  return jstToday().slice(0, 7);
}

function isPastDue(ym) {
  return ym <= currentYm();
}

function nextYmOf(ym) {
  const n = Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7));
  return `${Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, '0')}`;
}

function dueDateLabel(ym) {
  const d = new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)) - 1, 0));
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
}

function shortToday() {
  const t = jstToday();
  return `${Number(t.slice(5, 7))}/${Number(t.slice(8, 10))}`;
}

function billedOf(r, ym) {
  return (r.payments && r.payments[ym] && r.payments[ym].billedAmount) || ((Number(r.rent) || 0) + (Number(r.mgmt) || 0));
}

// 一部だけ入金されている月の入金額（なければ 0）
function partialPaid(p) {
  return p && p.status === '未入金' ? (Number(p.paidAmount) || 0) : 0;
}

// あといくら未入金か
function restOf(r, ym) {
  return Math.max(0, billedOf(r, ym) - partialPaid(r.payments && r.payments[ym]));
}

function restLabel(r, ym) {
  return `あと¥${restOf(r, ym).toLocaleString()}`;
}

// 契約開始月より前の月か（今の入居者の未入金として数えない）
function isBeforeStart(r, ym) {
  return Boolean(r.startDate) && r.startDate.slice(0, 7) > ym;
}

// 支払期限を過ぎた未入金の月だけを返す（期限前の翌月分、契約開始前、以前の入居者の分は含めない）
function getUnpaidMonths(room) {
  if (!isOccupiedStatus(room.status)) return [];
  return appData.months.filter((ym) => {
    const p = room.payments && room.payments[ym];
    return p && !p.tenant && p.status === '未入金' && isPastDue(ym) && !isBeforeStart(room, ym);
  });
}

// 家賃タブに出す行。請求対象でない月（契約前・退去予定後・空室）は null
function paymentOf(r, ym) {
  const p = r.payments && r.payments[ym];
  if (p && !p.tenant && p.status === '未入金' && !partialPaid(p) && isBeforeStart(r, ym)) return null;
  if (p) return p;
  if (!isOccupiedStatus(r.status)) return null;
  if (r.startDate && r.startDate.slice(0, 7) > ym) return null;
  if (r.plannedMoveOut && r.plannedMoveOut.slice(0, 7) < ym) return null;
  return { status: '未入金', date: '', note: '', billedAmount: (Number(r.rent) || 0) + (Number(r.mgmt) || 0) };
}

/* 入居中の部屋に必要な情報
 *  must: 家賃の計算に使うため、新しい入居では入力しないと保存できない項目 */
const REQUIRED_INFO = [
  { id: 'rf-name', label: '契約者のお名前', must: true, ok: (r) => r.name },
  { id: 'rf-start', label: '契約開始日', must: true, ok: (r) => r.startDate },
  { id: 'rf-rent', label: '家賃', must: true, ok: (r) => Number(r.rent) > 0 },
  { id: 'rf-phone', label: '電話番号', must: false, ok: (r) => r.phone },
  { id: 'rf-payer', label: '振込時の名義（またはフリガナ）', must: false, ok: (r) => r.payer || r.kana }
];

function missingInfo(r) {
  return isOccupiedStatus(r.status) ? REQUIRED_INFO.filter((x) => !x.ok(r)) : [];
}

function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function putRoom(data, roomId, room) {
  const i = data.rooms.findIndex((r) => r.roomId === roomId);
  if (i >= 0) data.rooms[i] = clone(room);
}

function calcAge(birthStr) {
  if (!birthStr) return null;
  const p = String(birthStr).split('-').map(Number);
  if (p.length !== 3 || p.some(isNaN)) return null;
  const today = new Date();
  let age = today.getFullYear() - p[0];
  const mDiff = (today.getMonth() + 1) - p[1];
  if (mDiff < 0 || (mDiff === 0 && today.getDate() < p[2])) age--;
  return age >= 0 && age < 130 ? age : null;
}

function statusClass(st) {
  if (st === '入居中') return 'st-occupied';
  if (st === '修理中') return 'st-repair';
  if (st === '退去予定') return 'st-leaving';
  return 'st-vacant';
}

function showSnackbar(text, actionFn, actionLabel, ms) {
  const bar = document.getElementById('snackbar');
  const btn = document.getElementById('snackbar-undo');
  document.getElementById('snackbar-text').textContent = text;
  btn.textContent = actionLabel || '元に戻す';
  btn.style.display = actionFn ? 'inline-block' : 'none';
  btn.onclick = actionFn ? () => {
    hideSnackbar();
    actionFn();
  } : null;
  bar.classList.add('show');
  clearTimeout(snackTimer);
  snackTimer = setTimeout(hideSnackbar, ms || 7000);
}

function hideSnackbar() {
  clearTimeout(snackTimer);
  document.getElementById('snackbar').classList.remove('show');
}

// extra.html: 追加の入力欄 / extra.check(): 入力の不備があれば案内文を返す（空なら実行）
function openDialog(title, body, okLabel, onOk, isDanger = true, extra = {}) {
  document.getElementById('cd-extra').innerHTML = extra.html || '';
  document.getElementById('cd-err').textContent = '';
  document.getElementById('cd-title').textContent = title;
  document.getElementById('cd-body').textContent = body;
  const ok = document.getElementById('cd-ok');
  ok.textContent = okLabel;
  ok.className = isDanger ? 'btn btn-danger' : 'btn btn-filled';
  ok.onclick = () => {
    const problem = extra.check ? extra.check() : '';
    if (problem) {
      document.getElementById('cd-err').textContent = problem;
      return;
    }
    closeDialog();
    if (onOk) onOk();
  };
  document.getElementById('confirm-dialog').classList.add('open');
}

function closeDialog() {
  document.getElementById('confirm-dialog').classList.remove('open');
}

function closeOverlay(id) {
  document.getElementById(id).classList.remove('open');
}

/* ==========================================================================
 * タブ切替 ＆ 全体再描画
 * ========================================================================== */

const TAB_TITLES = {
  home: 'ホーム',
  rooms: '部屋・入居者',
  payments: '家賃',
  docs: '管理・書類'
};

function switchTab(tab) {
  activeTab = tab;
  document.querySelectorAll('.tab-pane').forEach((p) => p.classList.remove('active'));
  document.querySelectorAll('.nav-item').forEach((b) => b.classList.remove('active'));
  document.getElementById('tab-' + tab).classList.add('active');
  document.querySelector('.nav-item[data-tab="' + tab + '"]').classList.add('active');
  document.getElementById('top-title').textContent = TAB_TITLES[tab];
  document.getElementById('fab-add-room').style.display = tab === 'rooms' ? 'inline-flex' : 'none';
  document.getElementById('main-scroll').scrollTop = 0;
  renderAll();
}

// 表示中のタブだけを描く（ほかのタブは切り替えた時に描く）
function renderAll() {
  renderSyncLabel();
  ({ home: renderHome, rooms: renderRooms, payments: renderPayments, docs: renderDocs })[activeTab]();
  const needsAction = appData.unknownDeposits.length > 0 || appData.rooms.some((r) => getUnpaidMonths(r).length >= 3);
  document.getElementById('nav-home-dot').style.display = needsAction ? 'block' : 'none';
}

function renderSyncLabel() {
  const time = (ms, withDate) => {
    const d = new Date(ms);
    const hm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
    return withDate ? `${d.getMonth() + 1}/${d.getDate()} ${hm}` : hm;
  };
  let state = '';
  if (pendingOps.length) state = '保存中...';
  else if (refreshJob) state = dataPartial && !cacheSavedAt ? '読み込み中...' : '最新の情報を確認中...';
  else if (dataPartial) state = cacheSavedAt ? `前回のデータを表示中（${time(cacheSavedAt, true)}）` : '';
  else state = `${time(lastSyncAt)} 更新`;
  const count = appData.rooms.length ? `全${appData.rooms.length}区画` : '';
  document.getElementById('top-sub').textContent = [count, state].filter(Boolean).join('・') || '-';
}

const WAITING_HTML = '<div style="font-size:12.5px;color:var(--md-on-surface-variant);padding:4px 0;">最新の情報を確認しています...</div>';

/* ==========================================================================
 * 1. ホーム画面
 * ========================================================================== */

function renderHome() {
  const ym = currentYm();
  const nextYm = nextYmOf(ym);
  const occupied = appData.rooms.filter((r) => isOccupiedStatus(r.status));
  const paidIn = (m) => occupied.filter((r) => r.payments && r.payments[m] && !r.payments[m].tenant && r.payments[m].status === '入金済').length;
  const vacant = appData.rooms.filter((r) => r.status === '空室').length;
  const repair = appData.rooms.filter((r) => r.status === '修理中').length;
  const small = 'font-size:11.5px;font-weight:500;color:#444746;';

  document.getElementById('kpi-month-lbl').textContent = `${formatMonthShort(ym)}の入金済み`;
  document.getElementById('kpi-paid').innerHTML = `${paidIn(ym)} / ${occupied.length} <span style="font-size:12px;font-weight:500;color:#444746;">室</span>${
    appData.months.includes(nextYm) ? `<div style="${small}">${esc(formatMonthShort(nextYm))}（期限 ${dueDateLabel(nextYm)}）${paidIn(nextYm)}室</div>` : ''}`;
  document.getElementById('kpi-occupancy').innerHTML = `入居中 ${occupied.length}室<br><span style="${small}">空室 ${vacant}室・修理中 ${repair}室</span>`;

  const unpaidAll = appData.rooms
    .map((r) => ({ r, unpaid: getUnpaidMonths(r) }))
    .filter((x) => x.unpaid.length > 0)
    .sort((a, b) => b.unpaid.length - a.unpaid.length);

  // 3ヶ月以上未入金（督促状対象）
  document.getElementById('home-dunning-area').innerHTML = unpaidAll.filter((x) => x.unpaid.length >= 3).map(({ r, unpaid }) => {
    const total = unpaid.reduce((acc, m) => acc + restOf(r, m), 0);
    const hasCreated = unpaid.some((m) => r.payments[m].dunningCreatedAt);
    return `
      <div class="card" style="background:var(--md-error-container);border-color:#f2b8b5;">
        <div style="font-size:12.5px;font-weight:800;color:var(--md-error);display:flex;align-items:center;gap:6px;margin-bottom:5px;">
          <svg class="ico ico-sm"><use href="#i-warn"/></svg> 督促状の対象です（${unpaid.length}ヶ月未入金）
        </div>
        <div style="font-size:14.5px;font-weight:700;color:#410e0b;">${esc(formatRoomLabel(r.roomId))}・${esc(r.name)} 様</div>
        <div style="font-size:12px;color:#410e0b;margin:2px 0 10px;">
          未入金：${esc(unpaid.map(formatMonthShort).join('・'))}（<strong>合計 ¥${total.toLocaleString()}</strong>）
          ${hasCreated ? '<div style="margin-top:4px;color:var(--md-tertiary);font-weight:700;">※督促状を作成済み（メモに記録済み）</div>' : ''}
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button class="btn btn-danger btn-sm" type="button" onclick="openDunningSheet(${jsArg(r.roomId)})">
            <svg class="ico ico-xs"><use href="#i-doc"/></svg> ${hasCreated ? '督促状を再作成' : '督促状を作成する'}
          </button>
          <button class="btn btn-outlined btn-sm" style="border-color:#b3261e;color:#b3261e;" type="button" onclick="openRoomEditor(${jsArg(r.roomId)})">連絡先・詳細</button>
        </div>
      </div>
    `;
  }).join('');

  document.getElementById('home-unknown-area').innerHTML = appData.unknownDeposits.map((u) => unknownCardHtml(u, occupied)).join('');

  // 支払期限を過ぎた未入金一覧（過去月を含む）
  document.getElementById('home-unpaid-count').textContent = `${unpaidAll.length}室`;
  const uList = document.getElementById('home-unpaid-list');
  if (!appData.rooms.length) {
    uList.innerHTML = WAITING_HTML;
  } else if (!unpaidAll.length) {
    uList.innerHTML = '<div style="font-size:12.5px;color:var(--md-tertiary);font-weight:600;padding:6px 0;display:flex;align-items:center;gap:6px;"><svg class="ico ico-sm"><use href="#i-check"/></svg> 過去月を含め、未入金はありません</div>';
  } else {
    uList.innerHTML = unpaidAll.map(({ r, unpaid }) => {
      const sum = unpaid.reduce((acc, m) => acc + restOf(r, m), 0);
      const label = (m) => formatMonthShort(m) + (partialPaid(r.payments[m]) ? `（${restLabel(r, m)}）` : '');
      const bCls = unpaid.length >= 3 ? 'chip-error' : (unpaid.length === 2 ? 'chip-warn' : 'chip-neutral');
      return `
        <div class="list-row clickable" onclick="openRoomEditor(${jsArg(r.roomId)})">
          <div style="min-width:0;">
            <div style="font-size:13.5px;font-weight:700;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <span>${esc(formatRoomLabel(r.roomId))}・${esc(r.name)}</span>
              <span class="chip ${bCls}" style="font-size:10.5px;padding:1px 8px;">${unpaid.length}ヶ月未入金</span>
            </div>
            <div style="font-size:12px;color:var(--md-on-surface-variant);margin-top:2px;">
              ${esc(unpaid.map(label).join('・'))} ／ 計 ¥${sum.toLocaleString()}
            </div>
          </div>
          <svg class="ico ico-sm" style="color:#747775;"><use href="#i-chevron"/></svg>
        </div>
      `;
    }).join('');
  }

  // 入力が必要な情報（起動直後の前回データには電話番号などが無いため、最新を読み込んでから出す）
  const lacking = dataPartial ? [] : appData.rooms
    .map((r) => ({ r, miss: missingInfo(r) }))
    .filter((x) => x.miss.length)
    .sort((a, b) => b.miss.filter((m) => m.must).length - a.miss.filter((m) => m.must).length);
  document.getElementById('home-missing-area').innerHTML = !lacking.length ? '' : `
    <div class="card">
      <div class="card-head">
        <div class="card-title"><svg class="ico ico-sm" style="color:var(--md-warn);"><use href="#i-warn"/></svg> 入力が必要な情報</div>
        <span class="chip chip-warn">${lacking.length}室</span>
      </div>
      <div class="card-sub">タップすると入力画面が開きます。「必須」は未入金の計算に使う項目です。</div>
      ${lacking.map(({ r, miss }) => `
        <div class="list-row clickable" onclick="openRoomEditor(${jsArg(r.roomId)}, null, true)">
          <div style="min-width:0;">
            <div style="font-size:13.5px;font-weight:700;">${esc(formatRoomLabel(r.roomId))}${r.name ? '・' + esc(r.name) : ''}</div>
            <div style="display:flex;gap:5px;flex-wrap:wrap;margin-top:4px;">${miss.map((m) => `<span class="chip ${m.must ? 'chip-error' : 'chip-neutral'}" style="font-size:10.5px;padding:1px 8px;">${m.must ? '必須：' : ''}${esc(m.label)}</span>`).join('')}</div>
          </div>
          <svg class="ico ico-sm" style="color:#747775;"><use href="#i-chevron"/></svg>
        </div>`).join('')}
    </div>`;

  // 対応中メモ
  const openMemos = appData.memos.filter((m) => !m.done);
  const mList = document.getElementById('home-memo-list');
  if (dataPartial && !openMemos.length) {
    mList.innerHTML = WAITING_HTML;
  } else if (!openMemos.length) {
    mList.innerHTML = '<div style="font-size:12.5px;color:var(--md-on-surface-variant);padding:4px 0;">対応中のメモはありません</div>';
  } else {
    mList.innerHTML = openMemos.map((m) => `
      <div class="list-row">
        <div style="min-width:0;">
          <div style="font-size:12.5px;font-weight:700;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <span>${esc(formatRoomLabel(m.roomId))}</span>
            <span class="chip chip-neutral" style="font-size:10px;padding:1px 7px;">${esc(m.cat)}</span>
            <span style="font-size:11px;font-weight:500;color:#747775;">${esc(m.date)}</span>
          </div>
          <div style="font-size:12.5px;color:var(--md-on-surface-variant);margin-top:2px;">${esc(m.text)}</div>
        </div>
        <button class="btn btn-outlined btn-sm" style="padding:4px 10px;font-size:11px;" type="button" onclick="completeMemo(${jsArg(m.id)})">完了にする</button>
      </div>
    `).join('');
  }
}

// 自動で部屋を決められなかった振込の確認カード
const UNKNOWN_TEXT = {
  name: {
    title: '入居者と名前が違う振込がありました',
    body: 'ご本人以外（ご家族や会社など）からの振込のため、どの部屋の家賃か1度だけ教えてください。',
    foot: '※一度選ぶと、来月からは自動で入金済みになります'
  },
  amount: {
    title: '家賃と金額が違う振込がありました',
    body: '家賃の金額と合わないため、記録してよいか確認してください。',
    foot: '※記録すると、一番古い未入金の月から順に充てます。足りない分は「あと○円」と表示されます'
  },
  multi: {
    title: 'どの部屋の分か確認が必要な振込です',
    body: '同じ名義の部屋が複数あります。どの部屋の家賃か選んでください。',
    foot: '※数部屋分をまとめた振込は「部屋を追加」で選べます'
  }
};

function picksOf(u) {
  if (!unknownPicks[u.txnHash]) {
    const s = u.suggestedRoomIds || (u.suggestedRoomId ? [u.suggestedRoomId] : []);
    unknownPicks[u.txnHash] = s.length ? s.slice() : [''];
  }
  return unknownPicks[u.txnHash];
}

function unknownCardHtml(u, occupied) {
  const t = UNKNOWN_TEXT[u.reason] || UNKNOWN_TEXT.name;
  const picks = picksOf(u);
  const selects = picks.map((picked, i) => `
    <select aria-label="部屋を選ぶ" onchange="pickUnknownRoom(${jsArg(u.txnHash)}, ${i}, this.value)" style="border:1px solid #8f4e00;border-radius:10px;padding:6px 10px;font-size:12.5px;background:#fff;font-family:inherit;max-width:100%;">
      <option value="">部屋を選んでください</option>
      ${occupied.map((r) => `<option value="${esc(r.roomId)}" ${r.roomId === picked ? 'selected' : ''}>${esc(formatRoomLabel(r.roomId))}（${esc(r.name)}）</option>`).join('')}
    </select>`).join('');
  return `
    <div class="card" style="background:var(--md-warn-container);border-color:transparent;">
      <div style="font-size:12.5px;font-weight:700;color:var(--md-warn);display:flex;align-items:center;gap:6px;margin-bottom:5px;">
        <svg class="ico ico-sm"><use href="#i-notify"/></svg> ${t.title}
      </div>
      <div style="font-size:12px;color:#444746;margin-bottom:8px;">
        ${esc(u.date)} <strong>¥${Number(u.amount).toLocaleString()}</strong>（振込人：${esc(u.payer)}）<br>
        ${t.body}<br>
        <span style="font-size:11px;color:#5f6368;">${t.foot}</span>
      </div>
      <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
        ${selects}
        <button class="btn btn-text btn-sm" type="button" onclick="addUnknownRoom(${jsArg(u.txnHash)})">部屋を追加</button>
      </div>
      <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-top:8px;">
        <button class="btn btn-filled btn-sm" type="button" onclick="assignUnknownDeposit(${jsArg(u.txnHash)})">この部屋の家賃として記録</button>
        <button class="btn btn-outlined btn-sm" type="button" onclick="skipUnknownDeposit(${jsArg(u.txnHash)})">家賃ではない</button>
      </div>
    </div>
  `;
}

function pickUnknownRoom(txnHash, index, value) {
  if (unknownPicks[txnHash]) unknownPicks[txnHash][index] = value;
}

function addUnknownRoom(txnHash) {
  if (unknownPicks[txnHash]) unknownPicks[txnHash].push('');
  renderHome();
}

function removeUnknown(data, txnHash) {
  data.unknownDeposits = data.unknownDeposits.filter((x) => x.txnHash !== txnHash);
}

async function assignUnknownDeposit(txnHash) {
  if (!(await ensureFresh())) return;
  const u = appData.unknownDeposits.find((x) => x.txnHash === txnHash);
  if (!u) return;
  const roomIds = picksOf(u).filter((v, i, all) => v && all.indexOf(v) === i);
  if (!roomIds.length) {
    showSnackbar('どの部屋の家賃か選んでください');
    return;
  }
  const before = roomIds.map((id) => clone(appData.rooms.find((r) => r.roomId === id))).filter(Boolean);
  mutate({
    action: 'resolveUnknownDeposit',
    payload: { txnHash, roomIds },
    text: `${roomIds.map(formatRoomLabel).join('・')}の家賃として記録しました`,
    apply: (d) => {
      removeUnknown(d, txnHash);
      roomIds.forEach((id) => {
        const r = d.rooms.find((x) => x.roomId === id);
        const ym = r && Object.keys(r.payments || {}).sort().find((m) => r.payments[m].status === '未入金' && !r.payments[m].tenant && !isBeforeStart(r, m));
        if (!ym) return;
        // 正確な割り当てはGASが行い、直後の応答で置き換わる
        const short = roomIds.length === 1 && Number(u.amount) < restOf(r, ym) - 500;
        Object.assign(r.payments[ym], short
          ? { paidAmount: partialPaid(r.payments[ym]) + Number(u.amount), date: shortDate(u.date) }
          : { status: '入金済', date: shortDate(u.date) });
      });
    },
    undo: {
      action: 'undoUnknownDeposit',
      payload: (res) => ({ txnHash, ruleId: res.ruleId }),
      apply: (d) => {
        before.forEach((r) => putRoom(d, r.roomId, r));
        removeUnknown(d, txnHash);
        d.unknownDeposits.push(u);
      }
    }
  });
}

function shortDate(iso) {
  const m = String(iso || '').match(/^\d{4}-(\d{2})-(\d{2})$/);
  return m ? `${Number(m[1])}/${Number(m[2])}` : String(iso || '');
}

async function skipUnknownDeposit(txnHash) {
  if (!(await ensureFresh())) return;
  const u = appData.unknownDeposits.find((x) => x.txnHash === txnHash);
  if (!u) return;
  mutate({
    action: 'skipUnknownDeposit',
    payload: { txnHash },
    text: '「家賃ではない」として一覧から外しました',
    apply: (d) => removeUnknown(d, txnHash),
    undo: {
      action: 'undoUnknownDeposit',
      payload: () => ({ txnHash }),
      apply: (d) => { removeUnknown(d, txnHash); d.unknownDeposits.push(u); }
    }
  });
}

/* ==========================================================================
 * 2. 部屋・入居者タブ
 * ========================================================================== */

function setRoomFilter(val, btn) {
  roomFilter = val;
  document.querySelectorAll('#room-filters .filter-chip').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  renderRooms();
}

function renderRooms() {
  const q = (document.getElementById('room-search').value || '').trim().toLowerCase();
  const wrap = document.getElementById('rooms-list');
  wrap.innerHTML = '';

  const filtered = appData.rooms.filter((r) => {
    const unpaid = getUnpaidMonths(r);
    if (roomFilter === '未入金') {
      if (unpaid.length === 0) return false;
    } else if (roomFilter !== 'all' && r.status !== roomFilter) {
      return false;
    }
    if (q) {
      const hay = [r.roomId, r.name, r.kana, r.company, r.job, r.guarantor, r.payer, r.note].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (!filtered.length) {
    wrap.innerHTML = appData.rooms.length ? '<div style="text-align:center;color:#747775;padding:32px 0;">該当する部屋が見つかりません</div>' : WAITING_HTML;
    return;
  }

  const latestYm = currentYm();
  filtered.forEach((r) => {
    const total = (Number(r.rent) || 0) + (Number(r.mgmt) || 0);
    const age = calcAge(r.birthDate);
    const occ = isOccupiedStatus(r.status);
    const unpaid = getUnpaidMonths(r);
    const latestPay = r.payments ? r.payments[latestYm] : null;

    let payHtml = '';
    if (occ) {
      if (unpaid.length >= 3) {
        payHtml = `<span class="pay-status ng"><svg class="ico ico-xs"><use href="#i-warn"/></svg> ${unpaid.length}ヶ月未入金（督促対象）</span>`;
      } else if (unpaid.length > 0) {
        payHtml = `<span class="pay-status warn"><svg class="ico ico-xs"><use href="#i-schedule"/></svg> 未入金（${esc(unpaid.map(formatMonthShort).join('・'))}）</span>`;
      } else if (!latestPay || latestPay.tenant || latestPay.status !== '入金済') {
        payHtml = '<span class="pay-status ok"><svg class="ico ico-xs"><use href="#i-check"/></svg> 未入金なし</span>';
      } else {
        payHtml = `<span class="pay-status ok"><svg class="ico ico-xs"><use href="#i-check"/></svg> 入金済 ${latestPay && latestPay.date ? '(' + esc(latestPay.date) + ')' : ''}</span>`;
      }
    } else {
      payHtml = '<span style="font-size:11.5px;color:#747775;">タップして詳細・編集</span>';
    }

    const isLong = String(r.roomId).length > 4;
    const card = document.createElement('div');
    card.className = 'room-card';
    card.onclick = () => openRoomEditor(r.roomId);
    card.innerHTML = `
      <div class="room-badge ${statusClass(r.status)}">
        <div class="room-badge-num ${isLong ? 'small-txt' : ''}">${esc(r.roomId)}</div>
        <div class="room-badge-sub">${esc(r.status)}</div>
      </div>
      <div class="room-info">
        <div class="room-top">
          <div class="tenant-name">${esc(r.name || (r.status === '修理中' ? '現在 修理対応中' : '入居者なし（募集中）'))}</div>
          ${age !== null ? `<span class="age-pill">${age}歳</span>` : '<svg class="ico ico-sm" style="color:#747775;"><use href="#i-chevron"/></svg>'}
        </div>
        ${occ ? `<div class="tenant-meta">${r.company ? `<span>${esc(r.company)}</span>` : ''}${r.job ? `<span>${esc(r.job)}</span>` : ''}${r.guarantor ? `<span>・${esc(r.guarantor)}</span>` : ''}${r.plannedMoveOut ? `<span style="color:var(--md-warn);font-weight:700;">・${esc(r.plannedMoveOut)} 退去予定</span>` : ''}</div>` : ''}
        <div class="room-bottom">
          <span style="font-weight:700;">月額 ¥${total.toLocaleString()}</span>
          ${payHtml}
        </div>
        ${r.note ? `<div class="room-note"><svg class="ico ico-xs" style="color:var(--md-primary);"><use href="#i-note"/></svg> <span>${esc(r.note)}</span></div>` : ''}
      </div>
    `;
    wrap.appendChild(card);
  });
}

function markRoomDirty() {
  roomDirty = true;
  updateMissingInfo();
}

// 編集画面で、未入力の必要項目に印を付ける（入力するとその場で消える）
function updateMissingInfo() {
  const miss = missingInfo(readRoomForm());
  REQUIRED_INFO.forEach((x) => {
    document.getElementById(x.id).closest('.field').classList.toggle('missing', miss.includes(x));
  });
  const box = document.getElementById('rf-missing');
  box.style.display = miss.length ? 'block' : 'none';
  box.textContent = miss.length ? `未入力：${miss.map((m) => m.label + (m.must ? '（必須）' : '')).join('、')}` : '';
}

function focusRoomField(id) {
  const el = document.getElementById(id);
  el.scrollIntoView({ block: 'center' });
  el.focus({ preventScroll: true });
}

function updateAgePreview() {
  const age = calcAge(document.getElementById('rf-birth').value);
  document.getElementById('rf-age-preview').textContent = age !== null ? `現在 ${age}歳（自動更新）` : '';
}

function updateTotalPreview() {
  const t = (Number(document.getElementById('rf-rent').value) || 0) + (Number(document.getElementById('rf-mgmt').value) || 0);
  document.getElementById('rf-total-preview').textContent = `合計 ¥${t.toLocaleString()}`;
}

function syncPlannedMoveOut() {
  const dt = document.getElementById('rf-moveout-date').value;
  const sel = document.getElementById('rf-status');
  if (dt && sel.value === '入居中') sel.value = '退去予定';
  else if (!dt && sel.value === '退去予定') sel.value = '入居中';
  updateMissingInfo();
}

// 編集画面の入力欄とデータ項目の対応
const ROOM_FIELDS = {
  'rf-room': 'roomId', 'rf-status': 'status', 'rf-name': 'name', 'rf-kana': 'kana', 'rf-company': 'company', 'rf-job': 'job',
  'rf-birth': 'birthDate', 'rf-moveout-date': 'plannedMoveOut', 'rf-rent': 'rent', 'rf-mgmt': 'mgmt', 'rf-guarantor': 'guarantor',
  'rf-phone': 'phone', 'rf-phone-sub': 'phoneSub', 'rf-payer': 'payer', 'rf-start': 'startDate', 'rf-key': 'keyStatus',
  'rf-pin-r': 'pinR', 'rf-pin-l': 'pinL', 'rf-agency': 'agency', 'rf-note': 'note'
};

function fillRoomForm(v) {
  Object.keys(ROOM_FIELDS).forEach((id) => {
    const val = v[ROOM_FIELDS[id]];
    document.getElementById(id).value = val === undefined || val === null ? '' : val;
  });
  updateAgePreview();
  updateTotalPreview();
  updateMissingInfo();
}

function readRoomForm() {
  const out = {};
  Object.keys(ROOM_FIELDS).forEach((id) => { out[ROOM_FIELDS[id]] = document.getElementById(id).value.trim(); });
  out.rent = Number(out.rent) || 0;
  out.mgmt = Number(out.mgmt) || 0;
  return out;
}

// draft: 保存に失敗したときに、入力していた内容を復元して開き直す
// toMissing: 開いたときに、最初の未入力項目まで移動する
async function openRoomEditor(roomId, draft, toMissing) {
  if (!(await ensureFresh())) return;
  const r = roomId ? appData.rooms.find((x) => x.roomId === roomId) : null;
  if (roomId && !r) return;
  roomDirty = Boolean(draft);
  document.getElementById('rf-orig-id').value = r ? r.roomId : '';
  document.getElementById('rf-room').readOnly = Boolean(r);
  document.getElementById('rs-title').textContent = r ? `${formatRoomLabel(r.roomId)}の詳細・編集` : '新しい部屋の追加';
  document.getElementById('btn-room-moveout').style.display = r && isOccupiedStatus(r.status) ? 'inline-flex' : 'none';
  fillRoomForm(draft || r || { status: '空室', rent: 40000, mgmt: 0, keyStatus: '確認中' });
  renderRoomQuick(r);
  document.getElementById('sheet-room').classList.add('open');
  const first = toMissing && r ? missingInfo(r)[0] : null;
  if (first) focusRoomField(first.id);
}

function renderRoomQuick(r) {
  const quick = document.getElementById('rs-quick-area');
  if (!r) {
    quick.innerHTML = '';
    return;
  }
  const hasPin = r.pinR !== '' && r.pinR !== '-';
  const pinLabel = pinVisibleIds.has(r.roomId) ? `右 ${r.pinR} ／ 左 ${r.pinL}` : '●●（押して表示）';
  const unpaid = getUnpaidMonths(r);
  const histPills = isOccupiedStatus(r.status)
    ? appData.months.slice(-6).map((ym) => {
        const p = r.payments && r.payments[ym];
        if (!p || p.tenant || (p.status === '未入金' && !partialPaid(p) && isBeforeStart(r, ym))) return '';
        const label = esc(formatMonthShort(ym));
        if (p.status === '入金済') return `<span class="chip chip-green" style="font-size:10.5px;">${label} 済(${esc(p.date)})</span>`;
        if (p.status === '返金済') return `<span class="chip chip-neutral" style="font-size:10.5px;">${label} 返金済</span>`;
        if (partialPaid(p)) return `<span class="chip chip-warn" style="font-size:10.5px;">${label} ${restLabel(r, ym)}</span>`;
        if (!isPastDue(ym)) return `<span class="chip chip-neutral" style="font-size:10.5px;">${label} 期限 ${dueDateLabel(ym)}</span>`;
        return `<span class="chip chip-error" style="font-size:10.5px;">${label} 未入金</span>`;
      }).join(' ')
    : '';

  quick.innerHTML = `
    <div class="tonal-panel">
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:${histPills ? '10px' : '0'};">
        ${r.phone ? `<a class="btn btn-tonal btn-sm" href="tel:${esc(String(r.phone).replace(/[^\d+*#-]/g, ''))}"><svg class="ico ico-xs"><use href="#i-call"/></svg> ${esc(r.phone)}</a>` : ''}
        ${hasPin ? `<button class="btn btn-outlined btn-sm" type="button" onclick="toggleSheetPin(${jsArg(r.roomId)})"><svg class="ico ico-xs"><use href="#i-lock"/></svg> ポスト：${esc(pinLabel)}</button>` : ''}
        <button class="btn btn-outlined btn-sm" type="button" onclick="openAddMemoSheet(${jsArg(r.roomId)})">
          <svg class="ico ico-xs"><use href="#i-note"/></svg> 修理メモ追加
        </button>
        ${unpaid.length >= 3 ? `<button class="btn btn-danger btn-sm" type="button" onclick="openDunningFromRoom(${jsArg(r.roomId)})"><svg class="ico ico-xs"><use href="#i-doc"/></svg> 督促状作成</button>` : ''}
      </div>
      ${histPills ? `<div style="font-size:11px;font-weight:700;color:#444746;margin-bottom:5px;">直近の入金履歴</div><div style="display:flex;gap:5px;flex-wrap:wrap;">${histPills}</div>` : ''}
    </div>
  `;
}

// 入力途中の内容を消さないよう、ポスト番号の表示部分だけを描き直す
function toggleSheetPin(roomId) {
  if (pinVisibleIds.has(roomId)) pinVisibleIds.delete(roomId);
  else pinVisibleIds.add(roomId);
  renderRoomQuick(appData.rooms.find((x) => x.roomId === roomId));
}

function openDunningFromRoom(roomId) {
  const go = () => {
    roomDirty = false;
    closeOverlay('sheet-room');
    openDunningSheet(roomId);
  };
  if (roomDirty) {
    openDialog('編集内容を破棄しますか？', '保存していない変更があります。このまま進むと入力した内容が消えます。', '保存せず進む', go);
  } else {
    go();
  }
}

function tryCloseRoomSheet() {
  if (roomDirty) {
    openDialog(
      '編集内容を破棄しますか？',
      '保存していない変更があります。このまま閉じると入力した内容が消えます。',
      '保存せず閉じる',
      () => {
        roomDirty = false;
        closeOverlay('sheet-room');
      },
      true
    );
  } else {
    closeOverlay('sheet-room');
  }
}

function saveRoom(e) {
  e.preventDefault();
  const origId = document.getElementById('rf-orig-id').value;
  const prevRoom = origId ? clone(appData.rooms.find((r) => r.roomId === origId)) : null;
  const form = readRoomForm();

  if (!form.roomId) {
    showSnackbar('部屋番号を入力してください');
    return;
  }
  if (!prevRoom && appData.rooms.some((r) => r.roomId === form.roomId)) {
    showSnackbar(`${formatRoomLabel(form.roomId)}はすでに登録されています`);
    return;
  }
  if (prevRoom && isOccupiedStatus(prevRoom.status) && form.status === '空室') {
    showSnackbar('退去の手続きは、左下の「退去済みにする」から行ってください');
    return;
  }
  if (form.status === '退去予定' && !form.plannedMoveOut) {
    showSnackbar('退去予定日を入力してください');
    focusRoomField('rf-moveout-date');
    return;
  }
  if (form.plannedMoveOut && form.startDate && form.plannedMoveOut < form.startDate) {
    showSnackbar('退去予定日が契約開始日より前になっています');
    focusRoomField('rf-moveout-date');
    return;
  }
  const miss = missingInfo(form);
  // 新しい入居では必須項目を空のまま保存できない。入居中の部屋では、入っていた必須項目を空にできない
  const isNewTenant = !prevRoom || !prevRoom.contractId;
  const blocked = miss.filter((m) => m.must && (isNewTenant || m.ok(prevRoom)));
  if (blocked.length) {
    showSnackbar(`${blocked.map((m) => m.label).join('・')}を入力してください`);
    focusRoomField(blocked[0].id);
    return;
  }
  if (miss.length) {
    openDialog(
      '未入力の項目があります',
      `${miss.map((m) => m.label).join('、')}が未入力です。分からない場合はこのまま保存できます。入力するまでホーム画面に表示します。`,
      'このまま保存',
      () => commitRoomForm(form, prevRoom, origId),
      false
    );
    return;
  }
  commitRoomForm(form, prevRoom, origId);
}

function commitRoomForm(form, prevRoom, origId) {
  // 退去予定日の有無と部屋の状態をそろえる
  if (form.plannedMoveOut && form.status === '入居中') form.status = '退去予定';
  else if (!form.plannedMoveOut && form.status === '退去予定') form.status = '入居中';

  roomDirty = false;
  closeOverlay('sheet-room');

  mutate({
    action: 'saveRoom',
    payload: Object.assign({ isNew: !prevRoom }, form),
    text: `${formatRoomLabel(form.roomId)}を保存しました`,
    apply: (d) => {
      let r = d.rooms.find((x) => x.roomId === form.roomId);
      if (!r) {
        r = { payments: {} };
        d.rooms.push(r);
      }
      const occ = isOccupiedStatus(form.status);
      Object.assign(r, form, { age: occ ? calcAge(form.birthDate) : null }, occ ? {} : { name: '' });
    },
    undo: prevRoom ? {
      action: 'saveRoom',
      payload: (res) => {
        const back = { undoContractId: res.createdContractId || '' };
        Object.values(ROOM_FIELDS).concat(['floor', 'roomType', 'guarantorType', 'keyFee', 'roomNote']).forEach((k) => { back[k] = prevRoom[k]; });
        return back;
      },
      apply: (d) => putRoom(d, prevRoom.roomId, prevRoom)
    } : null,
    onFail: (err) => {
      const label = formatRoomLabel(form.roomId);
      showSnackbar(
        err.network ? `${label}を保存できたか確認できませんでした` : `${label}を保存できませんでした。${err.message}`,
        () => openRoomEditor(origId, form), '入力内容を開く', 30000
      );
    }
  });
}

function askMoveOut() {
  const roomId = document.getElementById('rf-orig-id').value;
  const r = clone(appData.rooms.find((x) => x.roomId === roomId));
  if (!r) return;
  const today = jstToday();
  const unpaid = getUnpaidMonths(r);
  const owed = unpaid.reduce((acc, ym) => acc + restOf(r, ym), 0);
  const val = (id) => { const el = document.getElementById(id); return el ? el.value : ''; };
  let endDate = '';
  let startDate = '';
  openDialog(
    `${formatRoomLabel(r.roomId)}を退去済みにしますか？`,
    `${r.name}様の契約を「管理・書類 ＞ 過去の入居」へ移し、部屋を「空室」にします。過去の記録は消えません。${
      owed ? `【未入金があります】${unpaid.map(formatMonthShort).join('・')} 計¥${owed.toLocaleString()}。空室にするとホームの未入金一覧に出なくなります。` : ''}`,
    '退去済みにする',
    () => {
      roomDirty = false;
      closeOverlay('sheet-room');
      const tempId = 'temp-' + Date.now();
      mutate({
        action: 'moveOutRoom',
        payload: { roomId: r.roomId, nextStatus: '空室', endDate, startDate },
        text: `${formatRoomLabel(r.roomId)}を退去済みにしました`,
        apply: (d) => {
          const x = d.rooms.find((y) => y.roomId === r.roomId);
          if (x) Object.assign(x, { status: '空室', contractId: '', name: '', company: '', job: '', guarantor: '', age: null, startDate: '', plannedMoveOut: '', note: x.roomNote || '' });
          d.archive.unshift({ id: tempId, roomId: r.roomId, name: r.name, startDate: r.startDate || startDate, endDate, monthlyTotal: r.rent + r.mgmt, note: r.note });
        },
        undo: {
          action: 'undoMoveOut',
          payload: (res) => res,
          apply: (d) => {
            putRoom(d, r.roomId, r);
            const i = d.archive.findIndex((a) => a.roomId === r.roomId && a.endDate === endDate);
            if (i >= 0) d.archive.splice(i, 1);
          }
        }
      });
    },
    true,
    {
      html: `
        <div class="field"><label>実際の退去日（必須）</label><input id="cd-end" type="date" max="${today}" value="${esc(r.plannedMoveOut && r.plannedMoveOut <= today ? r.plannedMoveOut : '')}" /></div>
        ${r.startDate ? '' : `<div class="field"><label>契約開始日（未入力です。分かれば入力）</label><input id="cd-start" type="date" max="${today}" /></div>`}`,
      check: () => {
        endDate = val('cd-end');
        startDate = val('cd-start');
        if (!endDate) return '退去日を入力してください';
        if (endDate > today) return '先の日付です。退去予定日として保存してください';
        const start = r.startDate || startDate;
        if (start && endDate < start) return '退去日が契約開始日より前になっています';
        return '';
      }
    }
  );
}

/* ==========================================================================
 * 督促状作成
 * ========================================================================== */

async function openDunningSheet(roomId) {
  if (!(await ensureFresh())) return;
  const r = appData.rooms.find((x) => x.roomId === roomId);
  if (!r) return;
  const unpaid = getUnpaidMonths(r);
  if (!unpaid.length) {
    showSnackbar('支払期限を過ぎた未入金はありません');
    return;
  }
  const total = unpaid.reduce((acc, ym) => acc + restOf(r, ym), 0);
  const monthNames = unpaid.map(formatMonthLabel).join('、');

  document.getElementById('dunning-preview').innerHTML = `
    <h4>未入金家賃のお支払いについて（督促状）</h4>
    <div><strong>${esc(formatRoomLabel(r.roomId))}　${esc(r.name)} 様</strong></div>
    <div style="margin-top:8px;">
      平素より当マンションをご利用いただきありがとうございます。下記期間の賃料につきまして、現在ご入金の確認ができておりません。つきましては、期日までにお振込みくださいますようお願い申し上げます。
    </div>
    <div style="background:#f8fafd;border:1px solid #dde3ea;border-radius:10px;padding:10px 12px;margin:10px 0;">
      <div>・未入金対象：<strong>${esc(monthNames)}（計${unpaid.length}ヶ月分）</strong></div>
      <div>・合計お支払金額：<strong>¥${total.toLocaleString()}</strong></div>
      <div>・お支払期限：作成日より7日以内</div>
    </div>
  `;

  const btn = document.getElementById('btn-dunning-confirm');
  btn.onclick = async () => {
    btn.disabled = true;
    btn.textContent = '作成中...';
    try {
      await mutationChain;
      const json = await apiCall('createDunningNotice', { roomId: r.roomId });
      closeOverlay('sheet-dunning');
      opVersion++;
      if (json.patch) commitPatch(json.patch);
      else refreshData(false);
      const url = safeUrl(json.data.url);
      // iPhoneでは通信後に自動で別画面を開けないため、押して開くボタンを出す
      showSnackbar('督促状を作成しました', url ? () => window.open(url, '_blank', 'noopener') : null, '開く', 20000);
    } catch (err) {
      if (!err.silent) showSnackbar(err.message);
    } finally {
      btn.disabled = false;
      btn.innerHTML = '<svg class="ico ico-xs"><use href="#i-doc"/></svg> Googleドキュメントで作成';
    }
  };
  document.getElementById('sheet-dunning').classList.add('open');
}

/* ==========================================================================
 * 3. 家賃タブ
 * ========================================================================== */

function payMonthIndex() {
  const i = appData.months.indexOf(payMonth);
  return i >= 0 ? i : Math.max(0, appData.months.indexOf(currentYm()));
}

function changeMonth(delta) {
  const next = appData.months[payMonthIndex() + delta];
  if (!next) return;
  payMonth = next;
  renderPayments();
}

function setPayFilter(val, btn) {
  payFilter = val;
  btn.parentElement.querySelectorAll('.filter-chip').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  renderPayments();
}

function renderPayments() {
  const idx = payMonthIndex();
  const ym = appData.months[idx] || currentYm();
  const pastDue = isPastDue(ym);
  document.getElementById('pay-month-title').textContent = formatMonthLabel(ym);
  document.getElementById('btn-prev-month').disabled = idx <= 0;
  document.getElementById('btn-next-month').disabled = idx >= appData.months.length - 1;

  const items = appData.rooms.map((r) => ({ r, p: paymentOf(r, ym) })).filter((x) => x.p);
  const amountOf = ({ r, p }) => p.billedAmount || ((Number(r.rent) || 0) + (Number(r.mgmt) || 0));
  const paid = items.filter((x) => x.p.status === '入金済');
  const unpaid = items.filter((x) => x.p.status === '未入金');
  const sum = (list) => list.reduce((acc, x) => acc + amountOf(x), 0);
  const partialSum = unpaid.reduce((acc, x) => acc + partialPaid(x.p), 0);

  document.getElementById('pay-month-sub').textContent = pastDue
    ? `入金済み ${paid.length}室 ／ 未入金 ${unpaid.length}室`
    : `支払期限 ${dueDateLabel(ym)} ／ 入金済み ${paid.length}室・これから ${unpaid.length}室`;
  document.getElementById('pay-sum-ok').textContent = `¥${(sum(paid) + partialSum).toLocaleString()}`;
  document.getElementById('pay-sum-ng').textContent = `¥${(sum(unpaid) - partialSum).toLocaleString()}`;
  document.getElementById('pay-sum-ng').style.color = pastDue ? 'var(--md-error)' : 'var(--md-on-surface-variant)';
  document.getElementById('pay-sum-ng-lbl').textContent = pastDue ? 'この月の未入金合計' : 'これから入金予定の合計';

  const wrap = document.getElementById('payments-list');
  const rows = payFilter === 'unpaid' ? unpaid : (payFilter === 'paid' ? paid : items);
  if (!rows.length) {
    wrap.innerHTML = appData.rooms.length ? '<div style="text-align:center;color:#747775;padding:28px 0;">該当する部屋はありません</div>' : WAITING_HTML;
    return;
  }

  wrap.innerHTML = rows.map((x) => {
    const { r, p } = x;
    let badge = pastDue ? '<span class="chip chip-error">未入金</span>' : '<span class="chip chip-neutral">期限前</span>';
    const part = partialPaid(p);
    const rest = `あと¥${Math.max(0, amountOf(x) - part).toLocaleString()}`;
    if (part) badge = `<span class="chip chip-warn">${rest}</span>`;
    if (p.status === '入金済') badge = '<span class="chip chip-green"><svg class="ico ico-xs"><use href="#i-check"/></svg> 入金済</span>';
    if (p.status === '返金済') badge = '<span class="chip chip-neutral">返金済</span>';
    const sub = part ? `¥${part.toLocaleString()} 入金（${p.date}）` : p.date || (p.status === '未入金' ? (pastDue ? '未入金' : `期限 ${dueDateLabel(ym)}`) : '');
    const name = p.tenant ? `${p.tenant}（以前の入居者）` : (r.name || '名称未設定');

    return `
      <div class="card" style="padding:12px 14px;margin-bottom:9px;cursor:pointer;" onclick="openPaySheet(${jsArg(r.roomId)}, ${jsArg(ym)})">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
          <div style="display:flex;align-items:center;gap:10px;min-width:0;">
            <div style="min-width:48px;height:38px;border-radius:10px;background:var(--md-surface-container);display:grid;place-items:center;font-weight:800;font-size:${String(r.roomId).length > 4 ? '10.5px' : '14px'};color:var(--md-on-primary-container);padding:0 4px;">${esc(r.roomId)}</div>
            <div style="min-width:0;">
              <div style="font-size:14px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(name)}</div>
              <div style="font-size:12px;color:var(--md-on-surface-variant);">
                ¥${amountOf(x).toLocaleString()} ${sub ? '・' + esc(sub) : ''} ${p.note ? '・' + esc(p.note) : ''}
              </div>
            </div>
          </div>
          <div style="display:flex;align-items:center;gap:4px;flex-shrink:0;">
            ${badge}
            <svg class="ico ico-sm" style="color:#747775;"><use href="#i-chevron"/></svg>
          </div>
        </div>
      </div>
    `;
  }).join('');
}

async function openPaySheet(roomId, ym) {
  if (!(await ensureFresh())) return;
  const r = appData.rooms.find((x) => x.roomId === roomId);
  const p = r && paymentOf(r, ym);
  if (!p) return;
  const total = p.billedAmount || (r.rent + r.mgmt);
  const part = partialPaid(p);
  const status = part ? `一部入金 ¥${part.toLocaleString()}・あと¥${Math.max(0, total - part).toLocaleString()}` : p.status === '未入金' && !isPastDue(ym) ? `入金待ち（期限 ${dueDateLabel(ym)}）` : p.status;
  const change = (next) => `onclick="confirmPayChange(${jsArg(r.roomId)},${jsArg(ym)},${jsArg(next)})"`;

  document.getElementById('ps-title').textContent = `${formatRoomLabel(r.roomId)}（${formatMonthLabel(ym)}）`;
  document.getElementById('ps-body').innerHTML = `
    <div class="tonal-panel" style="font-size:13px;">
      <div><strong>${esc(p.tenant || r.name)} 様</strong>${p.tenant ? '（以前の入居者）' : ''} ／ 月額 ¥${total.toLocaleString()}</div>
      <div style="margin-top:4px;">現在の状態：<strong>${esc(status)}</strong> ${p.date ? `（${esc(p.date)}）` : ''}</div>
      ${p.note ? `<div style="margin-top:2px;font-size:12px;color:#444746;">備考：${esc(p.note)}</div>` : ''}
    </div>
    <div class="field">
      <label>変更時のメモ（任意：現金手渡し・返金理由など）</label>
      <input id="ps-note" value="${esc(p.note || '')}" placeholder="例: 現金で直接受領 / 2ヶ月分返金済み" />
    </div>
    <div style="display:flex;flex-direction:column;gap:8px;margin-top:12px;">
      ${p.status !== '入金済' ? `<button class="btn btn-green" type="button" ${change('入金済')}>例外：現金受取等で「入金済み」にする</button>` : ''}
      ${p.status !== '未入金' ? `<button class="btn btn-danger-tonal" type="button" ${change('未入金')}>例外：「未入金」に戻す（取り消し）</button>` : ''}
      ${p.status !== '返金済' ? `<button class="btn btn-outlined" type="button" ${change('返金済')}>例外：「返金済み」にする</button>` : ''}
    </div>
  `;
  document.getElementById('sheet-pay').classList.add('open');
}

function confirmPayChange(roomId, ym, nextStatus) {
  const r = appData.rooms.find((x) => x.roomId === roomId);
  if (!r) return;
  const note = document.getElementById('ps-note').value.trim();
  const before = clone(r.payments && r.payments[ym]);
  const billed = (Number(r.rent) || 0) + (Number(r.mgmt) || 0);
  closeOverlay('sheet-pay');
  openDialog(
    `${formatRoomLabel(r.roomId)}（${formatMonthShort(ym)}）を「${nextStatus}」に変更しますか？`,
    '例外的な手動変更として記録します。変更後すぐに「元に戻す」こともできます。',
    `${nextStatus}にする`,
    () => mutate({
      action: 'updatePaymentManual',
      payload: { roomId, targetMonth: ym, status: nextStatus, note, billedAmount: billed, contractId: r.contractId },
      text: `${formatRoomLabel(roomId)}を「${nextStatus}」に変更しました`,
      apply: (d) => {
        const x = d.rooms.find((y) => y.roomId === roomId);
        if (!x) return;
        x.payments = x.payments || {};
        x.payments[ym] = Object.assign({ billedAmount: billed, contractId: r.contractId }, x.payments[ym], {
          status: nextStatus,
          paidAmount: nextStatus === '入金済' ? billed : 0,
          note,
          date: { '入金済': shortToday(), '返金済': shortToday() + '返金', '未入金': '' }[nextStatus]
        });
      },
      undo: {
        action: 'updatePaymentManual',
        payload: ({ prev }) => (prev.existed === false
          ? { roomId, targetMonth: ym, removeCreated: true }
          : { roomId, targetMonth: ym, status: prev.status, paidDate: prev.paidDate, paidAmount: prev.paidAmount, note: prev.note, txnHash: prev.txnHash }),
        apply: (d) => {
          const x = d.rooms.find((y) => y.roomId === roomId);
          if (!x || !x.payments) return;
          if (before) x.payments[ym] = clone(before);
          else delete x.payments[ym];
        }
      }
    }),
    nextStatus === '未入金'
  );
}

/* ==========================================================================
 * メモ
 * ========================================================================== */

function openAddMemoSheet(defaultRoomId) {
  document.getElementById('mf-room').innerHTML = appData.rooms
    .map((r) => `<option value="${esc(r.roomId)}" ${r.roomId === defaultRoomId ? 'selected' : ''}>${esc(formatRoomLabel(r.roomId))} ${r.name ? '(' + esc(r.name) + ')' : ''}</option>`)
    .join('');
  document.getElementById('mf-text').value = '';
  document.getElementById('sheet-memo').classList.add('open');
}

function newId(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function saveMemo(e) {
  e.preventDefault();
  const memo = {
    id: newId('M'),
    date: jstToday(),
    roomId: document.getElementById('mf-room').value,
    cat: document.getElementById('mf-cat').value,
    text: document.getElementById('mf-text').value.trim()
  };
  if (!memo.text) return;
  closeOverlay('sheet-memo');
  mutate({
    action: 'addMemo',
    payload: memo,
    text: `${formatRoomLabel(memo.roomId)}のメモを追加しました`,
    apply: (d) => d.memos.unshift(Object.assign({ done: false, cost: 0 }, memo)),
    onFail: (err) => showSnackbar(
      err.network ? 'メモを保存できたか確認できませんでした' : `メモを保存できませんでした。${err.message}`,
      () => {
        openAddMemoSheet(memo.roomId);
        document.getElementById('mf-cat').value = memo.cat;
        document.getElementById('mf-text').value = memo.text;
      }, '入力内容を開く', 30000
    )
  });
}

function completeMemo(id) {
  const setDone = (done) => (d) => {
    const m = d.memos.find((x) => x.id === id);
    if (m) m.done = done;
  };
  mutate({
    action: 'toggleMemo',
    payload: { id, done: true },
    text: 'メモを「完了」にしました',
    apply: setDone(true),
    undo: { action: 'toggleMemo', payload: () => ({ id, done: false }), apply: setDone(false) }
  });
}

/* ==========================================================================
 * 4. 管理・書類タブ
 * ========================================================================== */

function setDocsSub(sub, btn) {
  docsSub = sub;
  btn.parentElement.querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  ['docs', 'pins', 'bikes', 'archive'].forEach((k) => {
    document.getElementById('docs-sub-' + k).style.display = k === sub ? 'block' : 'none';
  });
  renderDocs();
}

function renderDocs() {
  if (dataPartial) {
    ['docs', 'pins', 'bikes', 'archive'].forEach((k) => { document.getElementById('docs-sub-' + k).innerHTML = `<div class="card">${WAITING_HTML}</div>`; });
    return;
  }
  // 1. 定型書類
  document.getElementById('docs-sub-docs').innerHTML = `
    <div class="card">
      <div class="card-head">
        <div class="card-title"><svg class="ico ico-sm" style="color:var(--md-primary);"><use href="#i-doc"/></svg> 定型書類・テンプレート</div>
        <button class="btn btn-tonal btn-sm" type="button" onclick="openAddDoc()">＋ 追加</button>
      </div>
      ${appData.docs.length ? appData.docs.map((d) => `
        <div class="list-row">
          <div style="min-width:0;">
            <div style="font-size:13.5px;font-weight:700;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <span class="chip chip-neutral" style="font-size:10px;padding:1px 7px;">${esc(d.cat)}</span>
              <span>${esc(d.title)}</span>
            </div>
            <div style="font-size:11.5px;color:var(--md-on-surface-variant);margin-top:2px;">${esc(d.desc)}</div>
          </div>
          ${safeUrl(d.url) ? `<a class="btn btn-outlined btn-sm" style="padding:5px 10px;font-size:11px;" href="${esc(safeUrl(d.url))}" target="_blank" rel="noopener">
            開く <svg class="ico ico-xs"><use href="#i-open"/></svg>
          </a>` : ''}
        </div>
      `).join('') : '<div style="font-size:12.5px;color:#747775;padding:10px 0;">登録された書類はありません</div>'}
    </div>
  `;

  // 2. ポスト暗証番号一覧
  document.getElementById('docs-sub-pins').innerHTML = `
    <div class="card">
      <div class="card-head">
        <div class="card-title"><svg class="ico ico-sm" style="color:var(--md-primary);"><use href="#i-mail"/></svg> ポスト暗証番号一覧</div>
        <span class="chip chip-neutral">タップで表示</span>
      </div>
      <div class="card-sub">普段は隠して表示しています。確認したい部屋のボタンを押してください。</div>
      ${appData.rooms.map((r) => {
        const shown = pinVisibleIds.has('list-' + r.roomId);
        const hasPin = r.pinR !== '' && r.pinR !== '-';
        return `
          <div class="list-row">
            <div style="display:flex;align-items:center;gap:10px;">
              <strong style="min-width:64px;">${esc(r.roomId)}</strong>
              <span style="font-size:12px;color:var(--md-on-surface-variant);">${esc(r.name || r.status)}</span>
            </div>
            ${hasPin
              ? `<button class="btn btn-outlined btn-sm" style="padding:5px 11px;font-size:12px;font-variant-numeric:tabular-nums;" type="button" onclick="toggleListPin(${jsArg(r.roomId)})">
                  <svg class="ico ico-xs"><use href="#i-eye"/></svg> ${shown ? `右 ${esc(r.pinR)} ／ 左 ${esc(r.pinL)}` : '●●（表示）'}
                </button>`
              : '<span style="font-size:11.5px;color:#747775;">対象外</span>'}
          </div>
        `;
      }).join('')}
    </div>
  `;

  // 3. 自転車シール
  document.getElementById('docs-sub-bikes').innerHTML = `
    <div class="card">
      <div class="card-head">
        <div class="card-title"><svg class="ico ico-sm" style="color:var(--md-primary);"><use href="#i-bike"/></svg> 自転車シール管理</div>
        <button class="btn btn-tonal btn-sm" type="button" onclick="openBikeEditor(null)">＋ 追加</button>
      </div>
      ${appData.bikes.length ? appData.bikes.map((b) => {
        const cls = b.status === '使用中' ? 'chip-green' : (b.status === '紛失' ? 'chip-error' : 'chip-neutral');
        return `
          <div class="list-row clickable" onclick="openBikeEditor(${jsArg(b.id)})">
            <div>
              <div style="font-size:13.5px;font-weight:700;display:flex;align-items:center;gap:6px;">
                <span>${esc(b.no)}</span>
                <span class="chip ${cls}" style="font-size:10.5px;">${esc(b.status)}</span>
                ${b.roomId ? `<span style="font-size:12px;color:var(--md-primary);">${esc(formatRoomLabel(b.roomId))}</span>` : ''}
              </div>
              ${b.note ? `<div style="font-size:11.5px;color:var(--md-on-surface-variant);margin-top:2px;">${esc(b.note)}</div>` : ''}
            </div>
            <svg class="ico ico-sm" style="color:#747775;"><use href="#i-edit"/></svg>
          </div>
        `;
      }).join('') : '<div style="font-size:12.5px;color:#747775;padding:10px 0;">まだ登録がありません</div>'}
    </div>
  `;

  // 4. 過去の入居履歴
  document.getElementById('docs-sub-archive').innerHTML = `
    <div class="card">
      <div class="card-head">
        <div class="card-title"><svg class="ico ico-sm" style="color:var(--md-primary);"><use href="#i-history"/></svg> 過去の入居履歴</div>
        <span class="chip chip-neutral">${appData.archive.length}件</span>
      </div>
      <div class="card-sub">退去手続きを行った入居者データは消えずにここに残ります。</div>
      ${appData.archive.length ? appData.archive.map((a) => `
        <div class="list-row">
          <div>
            <div style="font-size:13.5px;font-weight:700;">${esc(formatRoomLabel(a.roomId))}・${esc(a.name)}</div>
            <div style="font-size:11.5px;color:var(--md-on-surface-variant);">${esc(a.startDate || '不明')} 〜 ${esc(a.endDate || '不明')} ／ 月額 ¥${Number(a.monthlyTotal || 0).toLocaleString()}</div>
            ${a.note ? `<div style="font-size:11.5px;color:#444746;margin-top:2px;">${esc(a.note)}</div>` : ''}
          </div>
        </div>
      `).join('') : '<div style="font-size:12.5px;color:#747775;padding:10px 0;">まだ履歴はありません</div>'}
    </div>
  `;
}

function toggleListPin(roomId) {
  const k = 'list-' + roomId;
  if (pinVisibleIds.has(k)) pinVisibleIds.delete(k);
  else pinVisibleIds.add(k);
  renderDocs();
}

function openAddDoc() {
  document.getElementById('ds-title').textContent = '定型書類リンクの追加';
  document.getElementById('ds-body').innerHTML = `
    <form onsubmit="saveDoc(event)">
      <div class="field"><label>分類</label><input id="df-cat" required placeholder="例: 入居時 / 退去時 / 未入金" /></div>
      <div class="field"><label>書類名</label><input id="df-title" required placeholder="例: 定型-ご入居者様へ" /></div>
      <div class="field"><label>説明</label><input id="df-desc" placeholder="どんな時に使う書類か" /></div>
      <div class="field"><label>GoogleドキュメントURL</label><input id="df-url" type="url" required placeholder="https://docs.google.com/..." /></div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px;">
        <button class="btn btn-outlined btn-sm" type="button" onclick="closeOverlay('sheet-doc')">キャンセル</button>
        <button class="btn btn-filled btn-sm" type="submit">追加する</button>
      </div>
    </form>
  `;
  document.getElementById('sheet-doc').classList.add('open');
}


function saveDoc(e) {
  e.preventDefault();
  const doc = {
    id: newId('D'),
    cat: document.getElementById('df-cat').value.trim(),
    title: document.getElementById('df-title').value.trim(),
    desc: document.getElementById('df-desc').value.trim(),
    url: document.getElementById('df-url').value.trim()
  };
  if (!safeUrl(doc.url)) {
    showSnackbar('URLは https:// から始まるものを入力してください');
    return;
  }
  closeOverlay('sheet-doc');
  mutate({
    action: 'saveDoc',
    payload: doc,
    text: '定型書類を追加しました',
    apply: (d) => d.docs.push(doc)
  });
}

function openBikeEditor(bikeId) {
  const b = bikeId ? appData.bikes.find((x) => x.id === bikeId) : null;
  document.getElementById('ds-title').textContent = b ? `自転車シール ${b.no} の編集` : '自転車シールの追加';
  document.getElementById('ds-body').innerHTML = `
    <form onsubmit="saveBike(event, ${jsArg(bikeId || '')})">
      <div class="row-2">
        <div class="field"><label>シール番号</label><input id="bf-no" required value="${esc(b ? b.no : '')}" placeholder="例: S-05" /></div>
        <div class="field">
          <label>状態</label>
          <select id="bf-status">
            <option value="使用中" ${b && b.status === '使用中' ? 'selected' : ''}>使用中</option>
            <option value="返却済・在庫" ${b && b.status === '返却済・在庫' ? 'selected' : ''}>返却済・在庫</option>
            <option value="紛失" ${b && b.status === '紛失' ? 'selected' : ''}>紛失</option>
          </select>
        </div>
      </div>
      <div class="field"><label>割当部屋（在庫なら空欄）</label><input id="bf-room" value="${esc(b ? b.roomId : '')}" placeholder="例: 201" /></div>
      <div class="field"><label>メモ</label><input id="bf-note" value="${esc(b ? b.note : '')}" placeholder="返却日や流用メモなど" /></div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px;">
        <button class="btn btn-outlined btn-sm" type="button" onclick="closeOverlay('sheet-doc')">キャンセル</button>
        <button class="btn btn-filled btn-sm" type="submit">保存する</button>
      </div>
    </form>
  `;
  document.getElementById('sheet-doc').classList.add('open');
}


function saveBike(e, bikeId) {
  e.preventDefault();
  const bike = {
    id: bikeId || newId('B'),
    no: document.getElementById('bf-no').value.trim(),
    roomId: document.getElementById('bf-room').value.trim(),
    status: document.getElementById('bf-status').value,
    note: document.getElementById('bf-note').value.trim()
  };
  closeOverlay('sheet-doc');
  mutate({
    action: 'saveBike',
    payload: bike,
    text: '自転車シールを保存しました',
    apply: (d) => {
      const b = d.bikes.find((x) => x.id === bike.id);
      if (b) Object.assign(b, bike);
      else d.bikes.push(bike);
    }
  });
}
