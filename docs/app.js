/**
 * マンション管理アプリ フロントエンド（GitHub Pages + GAS API）
 */

const LS_SETTINGS = 'mansion_app_settings_v1';
const LS_AUTH = 'mansion_app_auth_v1';

let appData = {
  userEmail: '',
  serverDate: '',
  months: [],
  rooms: [],
  unknownDeposits: [],
  memos: [],
  docs: [],
  bikes: [],
  archive: []
};

let authState = loadAuth();
let activeTab = 'home';
let roomFilter = 'all';
let payFilter = 'all';
let payMonthIdx = 0;
let docsSub = 'docs';
let roomDirty = false;
let snackTimer = null;
let pinVisibleIds = new Set();

/* ==========================================================================
 * 起動・認証・設定
 * ========================================================================== */

document.addEventListener('DOMContentLoaded', () => {
  const cfg = getSettings();
  document.title = cfg.appTitle || 'マンション管理';
  document.getElementById('auth-app-title').textContent = cfg.appTitle || 'マンション管理';

  initGoogleSignIn();

  if (cfg.gasUrl && (authState.idToken || authState.passcode)) {
    hideAuthScreen();
    refreshData(false);
  } else {
    showAuthScreen();
    if (!cfg.gasUrl) {
      showAuthError('初回設定が必要です。下の「接続先（GAS URL）を設定」からURLを入力してください。');
    }
  }
});

function getSettings() {
  const base = window.APP_CONFIG || {};
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(LS_SETTINGS) || '{}'); } catch (e) {}
  return {
    appTitle: saved.appTitle || base.APP_TITLE || 'マンション管理',
    gasUrl: (saved.gasUrl || base.GAS_WEBAPP_URL || '').trim(),
    clientId: (saved.clientId || base.GOOGLE_CLIENT_ID || '').trim()
  };
}

function loadAuth() {
  try { return JSON.parse(localStorage.getItem(LS_AUTH) || '{}'); } catch (e) { return {}; }
}

function saveAuth(next) {
  authState = next || {};
  try { localStorage.setItem(LS_AUTH, JSON.stringify(authState)); } catch (e) {}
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
  const tryInit = () => {
    if (window.google && window.google.accounts && window.google.accounts.id) {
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
    } else {
      setTimeout(tryInit, 300);
    }
  };
  tryInit();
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

async function verifyAndEnter() {
  clearAuthError();
  const btn = document.getElementById('btn-login-submit');
  btn.disabled = true;
  btn.textContent = '確認中...';
  try {
    await apiCall('ping', {});
    hideAuthScreen();
    await refreshData(false);
  } catch (err) {
    saveAuth({});
    showAuthError(err.message || 'ログインに失敗しました');
  } finally {
    btn.disabled = false;
    btn.textContent = 'ログイン';
  }
}

function logout() {
  closeOverlay('sheet-settings');
  saveAuth({});
  document.getElementById('login-passcode').value = '';
  showAuthScreen();
  showSnackbar('ログアウトしました');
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
  const next = {
    gasUrl: document.getElementById('sf-gas-url').value.trim(),
    clientId: document.getElementById('sf-client-id').value.trim()
  };
  try { localStorage.setItem(LS_SETTINGS, JSON.stringify(next)); } catch (err) {}
  closeOverlay('sheet-settings');
  clearAuthError();
  initGoogleSignIn();
  showSnackbar('接続設定を保存しました');
}

/* ==========================================================================
 * GAS API 通信
 * ========================================================================== */

function setLoading(on) {
  document.getElementById('loading-bar').classList.toggle('active', on);
  document.getElementById('btn-refresh').classList.toggle('spinning', on);
}

async function apiCall(action, payload) {
  const cfg = getSettings();
  if (!cfg.gasUrl) {
    throw new Error('GAS ウェブアプリURLが設定されていません');
  }
  setLoading(true);
  try {
    const res = await fetch(cfg.gasUrl, {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        action,
        payload: payload || {},
        auth: authState
      })
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch (e) {
      throw new Error('サーバー応答の読み取りに失敗しました（GASのデプロイ設定をご確認ください）');
    }
    if (!json.ok) {
      if (json.code === 'UNAUTHORIZED') {
        saveAuth({});
        showAuthScreen();
        showAuthError(json.error || '再度ログインしてください');
      }
      throw new Error(json.error || '処理に失敗しました');
    }
    return json.data;
  } finally {
    setLoading(false);
  }
}

async function refreshData(showToast) {
  try {
    const prevMonthKey = appData.months[payMonthIdx] || '';
    const data = await apiCall('getAllData', {});
    appData = data;
    if (prevMonthKey && appData.months.includes(prevMonthKey)) {
      payMonthIdx = appData.months.indexOf(prevMonthKey);
    } else {
      payMonthIdx = Math.max(0, appData.months.length - 1);
    }
    renderAll();
    if (showToast) showSnackbar('最新データに更新しました');
  } catch (err) {
    showSnackbar(err.message || 'データの読み込みに失敗しました');
  }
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

function isOccupiedStatus(st) {
  return st === '入居中' || st === '退去予定';
}

function getUnpaidMonths(room) {
  if (!isOccupiedStatus(room.status)) return [];
  return appData.months.filter((ym) => room.payments && room.payments[ym] && room.payments[ym].status === '未入金');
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

function showSnackbar(text, undoFn) {
  const bar = document.getElementById('snackbar');
  const txt = document.getElementById('snackbar-text');
  const btn = document.getElementById('snackbar-undo');
  txt.textContent = text;
  if (undoFn) {
    btn.style.display = 'inline-block';
    btn.onclick = () => {
      undoFn();
      bar.classList.remove('show');
      clearTimeout(snackTimer);
    };
  } else {
    btn.style.display = 'none';
  }
  bar.classList.add('show');
  clearTimeout(snackTimer);
  snackTimer = setTimeout(() => bar.classList.remove('show'), 7000);
}

function openDialog(title, body, okLabel, onOk, isDanger = true) {
  document.getElementById('cd-title').textContent = title;
  document.getElementById('cd-body').textContent = body;
  const ok = document.getElementById('cd-ok');
  ok.textContent = okLabel;
  ok.className = isDanger ? 'btn btn-danger' : 'btn btn-filled';
  ok.onclick = () => {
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

function renderAll() {
  const cfg = getSettings();
  document.getElementById('top-sub').textContent = `${cfg.appTitle}（全${appData.rooms.length}区画）`;
  renderHome();
  renderRooms();
  renderPayments();
  renderDocs();
}

/* ==========================================================================
 * 1. ホーム画面
 * ========================================================================== */

function renderHome() {
  const latestYm = appData.months[appData.months.length - 1] || '';
  const occupied = appData.rooms.filter((r) => isOccupiedStatus(r.status));
  const paidLatest = occupied.filter((r) => r.payments && r.payments[latestYm] && r.payments[latestYm].status === '入金済');
  const vacant = appData.rooms.filter((r) => r.status === '空室').length;
  const repair = appData.rooms.filter((r) => r.status === '修理中').length;

  document.getElementById('kpi-month-lbl').textContent = `${formatMonthShort(latestYm) || '今月'}の入金済み`;
  document.getElementById('kpi-paid').innerHTML = `${paidLatest.length} / ${occupied.length} <span style="font-size:12px;font-weight:500;color:#444746;">室</span>`;
  document.getElementById('kpi-occupancy').innerHTML = `入居中 ${occupied.length}室<br><span style="font-size:11.5px;font-weight:500;color:#444746;">空室 ${vacant}室・修理中 ${repair}室</span>`;

  // 3ヶ月以上未入金（督促状対象）
  const dunningTargets = appData.rooms
    .map((r) => ({ r, unpaid: getUnpaidMonths(r) }))
    .filter((x) => x.unpaid.length >= 3);

  const navDot = document.getElementById('nav-home-dot');
  navDot.style.display = (dunningTargets.length > 0 || appData.unknownDeposits.length > 0) ? 'block' : 'none';

  const dunningArea = document.getElementById('home-dunning-area');
  dunningArea.innerHTML = dunningTargets.map(({ r, unpaid }) => {
    const total = unpaid.reduce((acc, ym) => acc + ((r.payments[ym] && r.payments[ym].billedAmount) || (r.rent + r.mgmt)), 0);
    const hasCreated = unpaid.some((ym) => r.payments[ym] && r.payments[ym].dunningCreatedAt);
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
          <button class="btn btn-danger btn-sm" type="button" onclick="openDunningSheet('${esc(r.roomId)}')">
            <svg class="ico ico-xs"><use href="#i-doc"/></svg> ${hasCreated ? '督促状を再作成' : '督促状を作成する'}
          </button>
          <button class="btn btn-outlined btn-sm" style="border-color:#b3261e;color:#b3261e;" type="button" onclick="openRoomEditor('${esc(r.roomId)}')">連絡先・詳細</button>
        </div>
      </div>
    `;
  }).join('');

  // 入居者と名前が違う振込の確認エリア
  const unknownArea = document.getElementById('home-unknown-area');
  if (appData.unknownDeposits.length) {
    unknownArea.innerHTML = appData.unknownDeposits.map((u) => {
      return `
        <div class="card" style="background:var(--md-warn-container);border-color:transparent;">
          <div style="font-size:12.5px;font-weight:700;color:var(--md-warn);display:flex;align-items:center;gap:6px;margin-bottom:5px;">
            <svg class="ico ico-sm"><use href="#i-notify"/></svg> 入居者と名前が違う振込がありました
          </div>
          <div style="font-size:12px;color:#444746;margin-bottom:8px;">
            ${esc(u.date)} <strong>¥${Number(u.amount).toLocaleString()}</strong>（振込人：${esc(u.payer)}）<br>
            ご本人以外（ご家族や会社など）からの振込のため、どの部屋の家賃か1度だけ教えてください。<br>
            <span style="font-size:11px;color:#5f6368;">※一度選ぶと、来月からは自動で入金済みになります</span>
          </div>
          <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
            <select id="unk-sel-${esc(u.txnHash)}" style="border:1px solid #8f4e00;border-radius:10px;padding:6px 10px;font-size:12.5px;background:#fff;font-family:inherit;">
              ${occupied.map((r) => `<option value="${esc(r.roomId)}" ${r.roomId === u.suggestedRoomId ? 'selected' : ''}>${esc(formatRoomLabel(r.roomId))}（${esc(r.name)}）</option>`).join('')}
            </select>
            <button class="btn btn-filled btn-sm" type="button" onclick="assignUnknownDeposit('${esc(u.txnHash)}')">この部屋の家賃として記録</button>
            <button class="btn btn-outlined btn-sm" type="button" onclick="skipUnknownDeposit('${esc(u.txnHash)}')">家賃ではない</button>
          </div>
        </div>
      `;
    }).join('');
  } else {
    unknownArea.innerHTML = '';
  }

  // 過去月を含めた未入金一覧
  const unpaidAll = appData.rooms
    .map((r) => ({ r, unpaid: getUnpaidMonths(r) }))
    .filter((x) => x.unpaid.length > 0)
    .sort((a, b) => b.unpaid.length - a.unpaid.length);

  document.getElementById('home-unpaid-count').textContent = `${unpaidAll.length}室`;
  const uList = document.getElementById('home-unpaid-list');
  if (!unpaidAll.length) {
    uList.innerHTML = '<div style="font-size:12.5px;color:var(--md-tertiary);font-weight:600;padding:6px 0;display:flex;align-items:center;gap:6px;"><svg class="ico ico-sm"><use href="#i-check"/></svg> 過去月を含め、未入金はありません</div>';
  } else {
    uList.innerHTML = unpaidAll.map(({ r, unpaid }) => {
      const sum = unpaid.reduce((acc, ym) => acc + ((r.payments[ym] && r.payments[ym].billedAmount) || (r.rent + r.mgmt)), 0);
      const bCls = unpaid.length >= 3 ? 'chip-error' : (unpaid.length === 2 ? 'chip-warn' : 'chip-neutral');
      return `
        <div class="list-row clickable" onclick="openRoomEditor('${esc(r.roomId)}')">
          <div style="min-width:0;">
            <div style="font-size:13.5px;font-weight:700;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <span>${esc(formatRoomLabel(r.roomId))}・${esc(r.name)}</span>
              <span class="chip ${bCls}" style="font-size:10.5px;padding:1px 8px;">${unpaid.length}ヶ月未入金</span>
            </div>
            <div style="font-size:12px;color:var(--md-on-surface-variant);margin-top:2px;">
              ${esc(unpaid.map(formatMonthShort).join('・'))} ／ 計 ¥${sum.toLocaleString()}
            </div>
          </div>
          <svg class="ico ico-sm" style="color:#747775;"><use href="#i-chevron"/></svg>
        </div>
      `;
    }).join('');
  }

  // 対応中メモ
  const openMemos = appData.memos.filter((m) => !m.done);
  const mList = document.getElementById('home-memo-list');
  if (!openMemos.length) {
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
        <button class="btn btn-outlined btn-sm" style="padding:4px 10px;font-size:11px;" type="button" onclick="toggleMemo('${esc(m.id)}')">完了にする</button>
      </div>
    `).join('');
  }
}

async function assignUnknownDeposit(txnHash) {
  const sel = document.getElementById('unk-sel-' + txnHash);
  if (!sel) return;
  const roomId = sel.value;
  try {
    const res = await apiCall('resolveUnknownDeposit', { txnHash, roomId });
    await refreshData(false);
    showSnackbar(`${formatRoomLabel(roomId)}の家賃として記録しました`, async () => {
      await apiCall('undoUnknownDeposit', { txnHash, ruleId: res.ruleId });
      await refreshData(false);
    });
  } catch (err) {
    showSnackbar(err.message);
  }
}

async function skipUnknownDeposit(txnHash) {
  try {
    await apiCall('skipUnknownDeposit', { txnHash });
    await refreshData(false);
    showSnackbar('「家賃ではない」として一覧から外しました', async () => {
      await apiCall('undoUnknownDeposit', { txnHash });
      await refreshData(false);
    });
  } catch (err) {
    showSnackbar(err.message);
  }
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
    wrap.innerHTML = '<div style="text-align:center;color:#747775;padding:32px 0;">該当する部屋が見つかりません</div>';
    return;
  }

  const latestYm = appData.months[appData.months.length - 1] || '';
  filtered.forEach((r) => {
    const total = (Number(r.rent) || 0) + (Number(r.mgmt) || 0);
    const age = r.age !== null && r.age !== undefined ? r.age : calcAge(r.birthDate);
    const occ = isOccupiedStatus(r.status);
    const unpaid = getUnpaidMonths(r);
    const latestPay = r.payments ? r.payments[latestYm] : null;

    let payHtml = '';
    if (occ) {
      if (unpaid.length >= 3) {
        payHtml = `<span class="pay-status ng"><svg class="ico ico-xs"><use href="#i-warn"/></svg> ${unpaid.length}ヶ月未入金（督促対象）</span>`;
      } else if (unpaid.length > 0) {
        payHtml = `<span class="pay-status warn"><svg class="ico ico-xs"><use href="#i-schedule"/></svg> 未入金（${esc(unpaid.map(formatMonthShort).join('・'))}）</span>`;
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

function markRoomDirty() { roomDirty = true; }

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
}

function openRoomEditor(roomId) {
  roomDirty = false;
  const quick = document.getElementById('rs-quick-area');
  const moveoutBtn = document.getElementById('btn-room-moveout');

  if (!roomId) {
    document.getElementById('rs-title').textContent = '新しい部屋の追加';
    document.getElementById('rf-orig-id').value = '';
    document.getElementById('rf-room').value = '';
    document.getElementById('rf-status').value = '空室';
    document.getElementById('rf-name').value = '';
    document.getElementById('rf-kana').value = '';
    document.getElementById('rf-company').value = '';
    document.getElementById('rf-job').value = '';
    document.getElementById('rf-birth').value = '';
    document.getElementById('rf-moveout-date').value = '';
    document.getElementById('rf-rent').value = 40000;
    document.getElementById('rf-mgmt').value = 0;
    document.getElementById('rf-guarantor').value = '';
    document.getElementById('rf-phone').value = '';
    document.getElementById('rf-phone-sub').value = '';
    document.getElementById('rf-payer').value = '';
    document.getElementById('rf-start').value = '';
    document.getElementById('rf-key').value = '確認中';
    document.getElementById('rf-pin-r').value = '';
    document.getElementById('rf-pin-l').value = '';
    document.getElementById('rf-agency').value = '';
    document.getElementById('rf-note').value = '';
    quick.innerHTML = '';
    moveoutBtn.style.display = 'none';
  } else {
    const r = appData.rooms.find((x) => x.roomId === roomId);
    if (!r) return;
    document.getElementById('rs-title').textContent = `${formatRoomLabel(r.roomId)}の詳細・編集`;
    document.getElementById('rf-orig-id').value = r.roomId;
    document.getElementById('rf-room').value = r.roomId;
    document.getElementById('rf-status').value = r.status;
    document.getElementById('rf-name').value = r.name || '';
    document.getElementById('rf-kana').value = r.kana || '';
    document.getElementById('rf-company').value = r.company || '';
    document.getElementById('rf-job').value = r.job || '';
    document.getElementById('rf-birth').value = r.birthDate || '';
    document.getElementById('rf-moveout-date').value = r.plannedMoveOut || '';
    document.getElementById('rf-rent').value = r.rent || 0;
    document.getElementById('rf-mgmt').value = r.mgmt || 0;
    document.getElementById('rf-guarantor').value = r.guarantor || '';
    document.getElementById('rf-phone').value = r.phone || '';
    document.getElementById('rf-phone-sub').value = r.phoneSub || '';
    document.getElementById('rf-payer').value = r.payer || '';
    document.getElementById('rf-start').value = r.startDate || '';
    document.getElementById('rf-key').value = r.keyStatus || '確認中';
    document.getElementById('rf-pin-r').value = r.pinR || '';
    document.getElementById('rf-pin-l').value = r.pinL || '';
    document.getElementById('rf-agency').value = r.agency || '';
    document.getElementById('rf-note').value = r.note || '';
    moveoutBtn.style.display = isOccupiedStatus(r.status) ? 'inline-flex' : 'none';

    const pinShown = pinVisibleIds.has(r.roomId);
    const hasPin = r.pinR !== '' && r.pinR !== '-';
    const pinLabel = hasPin ? (pinShown ? `右 ${r.pinR} ／ 左 ${r.pinL}` : '●●（押して表示）') : '設定なし';
    const unpaid = getUnpaidMonths(r);
    const recentMonths = appData.months.slice(-6);
    const histPills = isOccupiedStatus(r.status)
      ? recentMonths.map((ym) => {
          const p = r.payments && r.payments[ym];
          if (!p) return '';
          if (p.status === '入金済') return `<span class="chip chip-green" style="font-size:10.5px;">${formatMonthShort(ym)} 済(${esc(p.date)})</span>`;
          if (p.status === '返金済') return `<span class="chip chip-neutral" style="font-size:10.5px;">${formatMonthShort(ym)} 返金済</span>`;
          return `<span class="chip chip-error" style="font-size:10.5px;">${formatMonthShort(ym)} 未入金</span>`;
        }).join(' ')
      : '';

    quick.innerHTML = `
      <div class="tonal-panel">
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:${histPills ? '10px' : '0'};">
          ${r.phone ? `<a class="btn btn-tonal btn-sm" href="tel:${esc(r.phone)}"><svg class="ico ico-xs"><use href="#i-call"/></svg> ${esc(r.phone)}</a>` : ''}
          ${hasPin ? `<button class="btn btn-outlined btn-sm" type="button" onclick="toggleSheetPin('${esc(r.roomId)}')"><svg class="ico ico-xs"><use href="#i-lock"/></svg> ポスト：${esc(pinLabel)}</button>` : ''}
          <button class="btn btn-outlined btn-sm" type="button" onclick="openAddMemoSheet('${esc(r.roomId)}')">
            <svg class="ico ico-xs"><use href="#i-note"/></svg> 修理メモ追加
          </button>
          ${unpaid.length >= 3 ? `<button class="btn btn-danger btn-sm" type="button" onclick="closeOverlay('sheet-room'); openDunningSheet('${esc(r.roomId)}')"><svg class="ico ico-xs"><use href="#i-doc"/></svg> 督促状作成</button>` : ''}
        </div>
        ${histPills ? `<div style="font-size:11px;font-weight:700;color:#444746;margin-bottom:5px;">直近の入金履歴</div><div style="display:flex;gap:5px;flex-wrap:wrap;">${histPills}</div>` : ''}
      </div>
    `;
  }

  updateAgePreview();
  updateTotalPreview();
  document.getElementById('sheet-room').classList.add('open');
}

function toggleSheetPin(roomId) {
  if (pinVisibleIds.has(roomId)) pinVisibleIds.delete(roomId);
  else pinVisibleIds.add(roomId);
  const wasDirty = roomDirty;
  openRoomEditor(roomId);
  roomDirty = wasDirty;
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

async function saveRoom(e) {
  e.preventDefault();
  const btn = document.getElementById('btn-room-save');
  btn.disabled = true;
  btn.textContent = '保存中...';

  const origId = document.getElementById('rf-orig-id').value;
  const prevRoom = origId ? appData.rooms.find((r) => r.roomId === origId) : null;

  const payload = {
    roomId: document.getElementById('rf-room').value.trim(),
    status: document.getElementById('rf-status').value,
    name: document.getElementById('rf-name').value.trim(),
    kana: document.getElementById('rf-kana').value.trim(),
    company: document.getElementById('rf-company').value.trim(),
    job: document.getElementById('rf-job').value.trim(),
    birthDate: document.getElementById('rf-birth').value,
    plannedMoveOut: document.getElementById('rf-moveout-date').value,
    rent: Number(document.getElementById('rf-rent').value) || 0,
    mgmt: Number(document.getElementById('rf-mgmt').value) || 0,
    guarantor: document.getElementById('rf-guarantor').value.trim(),
    phone: document.getElementById('rf-phone').value.trim(),
    phoneSub: document.getElementById('rf-phone-sub').value.trim(),
    payer: document.getElementById('rf-payer').value.trim(),
    startDate: document.getElementById('rf-start').value,
    keyStatus: document.getElementById('rf-key').value,
    pinR: document.getElementById('rf-pin-r').value.trim(),
    pinL: document.getElementById('rf-pin-l').value.trim(),
    agency: document.getElementById('rf-agency').value.trim(),
    note: document.getElementById('rf-note').value.trim()
  };

  try {
    await apiCall('saveRoom', payload);
    roomDirty = false;
    closeOverlay('sheet-room');
    await refreshData(false);
    showSnackbar(`${formatRoomLabel(payload.roomId)}を保存しました`, prevRoom ? async () => {
      await apiCall('saveRoom', prevRoom);
      await refreshData(false);
    } : null);
  } catch (err) {
    showSnackbar(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '保存する';
  }
}

function askMoveOut() {
  const roomId = document.getElementById('rf-orig-id').value;
  const r = appData.rooms.find((x) => x.roomId === roomId);
  if (!r) return;
  openDialog(
    `${formatRoomLabel(r.roomId)}を退去済みにしますか？`,
    `${r.name}様の契約を「管理・書類 ＞ 過去の入居」へ移し、部屋を「空室」にします。過去の記録は消えません。`,
    '退去済みにする',
    async () => {
      try {
        const res = await apiCall('moveOutRoom', { roomId: r.roomId, nextStatus: '空室' });
        roomDirty = false;
        closeOverlay('sheet-room');
        await refreshData(false);
        showSnackbar(`${formatRoomLabel(r.roomId)}を退去済みにしました`, async () => {
          await apiCall('undoMoveOut', res);
          await refreshData(false);
        });
      } catch (err) {
        showSnackbar(err.message);
      }
    },
    true
  );
}

/* ==========================================================================
 * 督促状作成
 * ========================================================================== */

function openDunningSheet(roomId) {
  const r = appData.rooms.find((x) => x.roomId === roomId);
  if (!r) return;
  const unpaid = getUnpaidMonths(r);
  const total = unpaid.reduce((acc, ym) => acc + ((r.payments[ym] && r.payments[ym].billedAmount) || (r.rent + r.mgmt)), 0);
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
      const res = await apiCall('createDunningNotice', { roomId: r.roomId });
      closeOverlay('sheet-dunning');
      await refreshData(false);
      showSnackbar('督促状を作成しました', res.url ? () => window.open(res.url, '_blank') : null);
      if (res.url) window.open(res.url, '_blank');
    } catch (err) {
      showSnackbar(err.message);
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

function changeMonth(delta) {
  const next = payMonthIdx + delta;
  if (next < 0 || next >= appData.months.length) return;
  payMonthIdx = next;
  renderPayments();
}

function setPayFilter(val, btn) {
  payFilter = val;
  btn.parentElement.querySelectorAll('.filter-chip').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  renderPayments();
}

function renderPayments() {
  const ym = appData.months[payMonthIdx] || '';
  document.getElementById('pay-month-title').textContent = formatMonthLabel(ym) || '-';
  document.getElementById('btn-prev-month').disabled = payMonthIdx <= 0;
  document.getElementById('btn-next-month').disabled = payMonthIdx >= appData.months.length - 1;

  const occupied = appData.rooms.filter((r) => isOccupiedStatus(r.status) || (r.payments && r.payments[ym]));
  let paidCount = 0, paidSum = 0, unpaidSum = 0;

  occupied.forEach((r) => {
    const p = (r.payments && r.payments[ym]) || { status: '未入金', billedAmount: r.rent + r.mgmt };
    const amt = p.billedAmount || (r.rent + r.mgmt);
    if (p.status === '入金済') { paidCount++; paidSum += amt; }
    else if (p.status === '未入金') { unpaidSum += amt; }
  });

  document.getElementById('pay-month-sub').textContent = `入金済み ${paidCount}室 ／ 未入金 ${occupied.length - paidCount}室`;
  document.getElementById('pay-sum-ok').textContent = `¥${paidSum.toLocaleString()}`;
  document.getElementById('pay-sum-ng').textContent = `¥${unpaidSum.toLocaleString()}`;

  const wrap = document.getElementById('payments-list');
  const rows = occupied.filter((r) => {
    const st = (r.payments && r.payments[ym]) ? r.payments[ym].status : '未入金';
    if (payFilter === 'unpaid') return st === '未入金';
    if (payFilter === 'paid') return st === '入金済';
    return true;
  });

  if (!rows.length) {
    wrap.innerHTML = '<div style="text-align:center;color:#747775;padding:28px 0;">該当する部屋はありません</div>';
    return;
  }

  wrap.innerHTML = rows.map((r) => {
    const p = (r.payments && r.payments[ym]) || { status: '未入金', date: '', note: '', billedAmount: r.rent + r.mgmt };
    const total = p.billedAmount || (r.rent + r.mgmt);
    let badge = '<span class="chip chip-error">未入金</span>';
    if (p.status === '入金済') badge = '<span class="chip chip-green"><svg class="ico ico-xs"><use href="#i-check"/></svg> 入金済</span>';
    if (p.status === '返金済') badge = '<span class="chip chip-neutral">返金済</span>';

    return `
      <div class="card" style="padding:12px 14px;margin-bottom:9px;cursor:pointer;" onclick="openPaySheet('${esc(r.roomId)}', '${esc(ym)}')">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
          <div style="display:flex;align-items:center;gap:10px;min-width:0;">
            <div style="min-width:48px;height:38px;border-radius:10px;background:var(--md-surface-container);display:grid;place-items:center;font-weight:800;font-size:${String(r.roomId).length > 4 ? '10.5px' : '14px'};color:var(--md-on-primary-container);padding:0 4px;">${esc(r.roomId)}</div>
            <div style="min-width:0;">
              <div style="font-size:14px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(r.name || '名称未設定')}</div>
              <div style="font-size:12px;color:var(--md-on-surface-variant);">
                ¥${total.toLocaleString()} ${p.date ? '・' + esc(p.date) : '・未入金'} ${p.note ? '・' + esc(p.note) : ''}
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

function openPaySheet(roomId, ym) {
  const r = appData.rooms.find((x) => x.roomId === roomId);
  if (!r) return;
  const p = (r.payments && r.payments[ym]) || { status: '未入金', date: '', note: '', billedAmount: r.rent + r.mgmt };
  const total = p.billedAmount || (r.rent + r.mgmt);

  document.getElementById('ps-title').textContent = `${formatRoomLabel(r.roomId)}（${formatMonthLabel(ym)}）`;
  document.getElementById('ps-body').innerHTML = `
    <div class="tonal-panel" style="font-size:13px;">
      <div><strong>${esc(r.name)} 様</strong> ／ 月額 ¥${total.toLocaleString()}</div>
      <div style="margin-top:4px;">現在の状態：<strong>${esc(p.status)}</strong> ${p.date ? `（${esc(p.date)}）` : ''}</div>
      ${p.note ? `<div style="margin-top:2px;font-size:12px;color:#444746;">備考：${esc(p.note)}</div>` : ''}
    </div>
    <div class="field">
      <label>変更時のメモ（任意：現金手渡し・返金理由など）</label>
      <input id="ps-note" value="${esc(p.note || '')}" placeholder="例: 現金で直接受領 / 2ヶ月分返金済み" />
    </div>
    <div style="display:flex;flex-direction:column;gap:8px;margin-top:12px;">
      ${p.status !== '入金済' ? `<button class="btn btn-green" type="button" onclick="confirmPayChange('${esc(r.roomId)}','${esc(ym)}','入金済')">例外：現金受取等で「入金済み」にする</button>` : ''}
      ${p.status !== '未入金' ? `<button class="btn btn-danger-tonal" type="button" onclick="confirmPayChange('${esc(r.roomId)}','${esc(ym)}','未入金')">例外：「未入金」に戻す（取り消し）</button>` : ''}
      ${p.status !== '返金済' ? `<button class="btn btn-outlined" type="button" onclick="confirmPayChange('${esc(r.roomId)}','${esc(ym)}','返金済')">例外：「返金済み」にする</button>` : ''}
    </div>
  `;
  document.getElementById('sheet-pay').classList.add('open');
}

function confirmPayChange(roomId, ym, nextStatus) {
  const r = appData.rooms.find((x) => x.roomId === roomId);
  if (!r) return;
  const noteVal = document.getElementById('ps-note').value.trim();
  closeOverlay('sheet-pay');
  openDialog(
    `${formatRoomLabel(r.roomId)}（${formatMonthShort(ym)}）を「${nextStatus}」に変更しますか？`,
    '例外的な手動変更として記録します。変更後すぐに「元に戻す」こともできます。',
    `${nextStatus}にする`,
    async () => {
      try {
        const res = await apiCall('updatePaymentManual', {
          roomId,
          targetMonth: ym,
          status: nextStatus,
          note: noteVal,
          billedAmount: r.rent + r.mgmt,
          contractId: r.contractId
        });
        await refreshData(false);
        showSnackbar(`${formatRoomLabel(roomId)}を「${nextStatus}」に変更しました`, async () => {
          await apiCall('updatePaymentManual', {
            roomId,
            targetMonth: ym,
            status: res.prev.status,
            paidDate: res.prev.paidDate,
            note: res.prev.note
          });
          await refreshData(false);
        });
      } catch (err) {
        showSnackbar(err.message);
      }
    },
    nextStatus === '未入金'
  );
}

/* ==========================================================================
 * メモ
 * ========================================================================== */

function openAddMemoSheet(defaultRoomId) {
  const sel = document.getElementById('mf-room');
  sel.innerHTML = appData.rooms
    .map((r) => `<option value="${esc(r.roomId)}" ${r.roomId === defaultRoomId ? 'selected' : ''}>${esc(formatRoomLabel(r.roomId))} ${r.name ? '(' + esc(r.name) + ')' : ''}</option>`)
    .join('');
  document.getElementById('mf-text').value = '';
  document.getElementById('sheet-memo').classList.add('open');
}

async function saveMemo(e) {
  e.preventDefault();
  const roomId = document.getElementById('mf-room').value;
  const cat = document.getElementById('mf-cat').value;
  const text = document.getElementById('mf-text').value.trim();
  try {
    await apiCall('addMemo', { roomId, cat, text });
    closeOverlay('sheet-memo');
    await refreshData(false);
    showSnackbar(`${formatRoomLabel(roomId)}のメモを追加しました`);
  } catch (err) {
    showSnackbar(err.message);
  }
}

async function toggleMemo(id) {
  try {
    await apiCall('toggleMemo', { id });
    await refreshData(false);
    showSnackbar('メモを「完了」にしました', async () => {
      await apiCall('toggleMemo', { id });
      await refreshData(false);
    });
  } catch (err) {
    showSnackbar(err.message);
  }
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
          <a class="btn btn-outlined btn-sm" style="padding:5px 10px;font-size:11px;" href="${esc(d.url)}" target="_blank" rel="noopener">
            開く <svg class="ico ico-xs"><use href="#i-open"/></svg>
          </a>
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
              ? `<button class="btn btn-outlined btn-sm" style="padding:5px 11px;font-size:12px;font-variant-numeric:tabular-nums;" type="button" onclick="toggleListPin('${esc(r.roomId)}')">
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
          <div class="list-row clickable" onclick="openBikeEditor('${esc(b.id)}')">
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

async function saveDoc(e) {
  e.preventDefault();
  try {
    await apiCall('saveDoc', {
      cat: document.getElementById('df-cat').value.trim(),
      title: document.getElementById('df-title').value.trim(),
      desc: document.getElementById('df-desc').value.trim(),
      url: document.getElementById('df-url').value.trim()
    });
    closeOverlay('sheet-doc');
    await refreshData(false);
    showSnackbar('定型書類を追加しました');
  } catch (err) {
    showSnackbar(err.message);
  }
}

function openBikeEditor(bikeId) {
  const b = bikeId ? appData.bikes.find((x) => x.id === bikeId) : null;
  document.getElementById('ds-title').textContent = b ? `自転車シール ${b.no} の編集` : '自転車シールの追加';
  document.getElementById('ds-body').innerHTML = `
    <form onsubmit="saveBike(event, '${esc(bikeId || '')}')">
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

async function saveBike(e, bikeId) {
  e.preventDefault();
  try {
    await apiCall('saveBike', {
      id: bikeId || undefined,
      no: document.getElementById('bf-no').value.trim(),
      roomId: document.getElementById('bf-room').value.trim(),
      status: document.getElementById('bf-status').value,
      note: document.getElementById('bf-note').value.trim()
    });
    closeOverlay('sheet-doc');
    await refreshData(false);
    showSnackbar('自転車シールを保存しました');
  } catch (err) {
    showSnackbar(err.message);
  }
}
