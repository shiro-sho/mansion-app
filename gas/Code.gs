/**
 * マンション管理アプリ Google Apps Script バックエンド
 *
 * 【初期セットアップ手順】
 * 1. Googleスプレッドシートを新規作成し、「拡張機能」→「Apps Script」を開く
 * 2. この Code.gs を貼り付けて保存
 * 3. 上部メニューから関数「setupSpreadsheet」を選択して実行（必要なシートを自動作成）
 * 4. プロジェクトの設定 → スクリプト プロパティ に以下を設定:
 *    - ALLOWED_EMAILS: ログインを許可するGoogleメールアドレス（カンマ区切り）
 *    - GOOGLE_CLIENT_ID: Googleログイン用のクライアントID（任意・推奨）
 *    - APP_PASSCODE: 簡易合言葉ログインを使う場合のパスコード（Googleログイン未設定時）
 * 5. 「デプロイ」→「新しいデプロイ」→「ウェブアプリ」で公開し、URLを docs/config.js に設定
 * 6. 関数「setupTriggers」を1回実行（毎月1日の家賃自動作成・10分おきの通帳自動チェック）
 */

const SHEETS = {
  ROOMS: '1_部屋一覧',
  CONTRACTS: '2_入居者契約',
  RENT: '3_月ごとの家賃',
  MEMOS: '4_修理対応メモ',
  DOCS: '5_書類リンク',
  BIKES: '6_自転車シール',
  ARCHIVE: '7_過去の入居',
  BANK_RAW: '裏側_通帳明細',
  PAYER_RULES: '裏側_振込名義メモ'
};

const HEADERS = {
  [SHEETS.ROOMS]: ['room_id', 'floor', 'room_type', 'status', 'pin_right', 'pin_left', 'base_rent', 'base_mgmt_fee', 'note'],
  [SHEETS.CONTRACTS]: [
    'contract_id', 'room_id', 'is_active', 'tenant_name', 'tenant_kana', 'company_name',
    'birth_date', 'age_auto', 'job', 'phone_primary', 'phone_sub', 'start_date',
    'planned_moveout_date', 'end_date', 'rent', 'mgmt_fee', 'monthly_total',
    'guarantor_type', 'guarantor_name', 'payer_names', 'agency_name',
    'key_fee', 'key_fee_status', 'note'
  ],
  [SHEETS.RENT]: [
    'billing_id', 'target_month', 'room_id', 'contract_id', 'billed_amount',
    'paid_amount', 'paid_date', 'status', 'txn_hash', 'dunning_created_at', 'note'
  ],
  [SHEETS.MEMOS]: ['memo_id', 'date', 'room_id', 'category', 'text', 'cost', 'done', 'created_at'],
  [SHEETS.DOCS]: ['doc_id', 'category', 'title', 'description', 'url', 'doc_key'],
  [SHEETS.BIKES]: ['bike_id', 'sticker_no', 'room_id', 'status', 'image_url', 'note', 'updated_at'],
  [SHEETS.ARCHIVE]: ['archive_id', 'room_id', 'tenant_name', 'start_date', 'end_date', 'monthly_total', 'guarantor_name', 'note', 'archived_at'],
  [SHEETS.BANK_RAW]: ['取引日', '入出金', '金額', '残高', '摘要', 'txn_hash', 'norm_summary', 'match_status', 'matched_info', 'processed_at'],
  [SHEETS.PAYER_RULES]: ['rule_id', 'keyword_norm', 'target_rooms', 'fee_deduction', 'note', 'created_at']
};

/* ==========================================================================
 * 初期セットアップ ＆ トリガー登録
 * ========================================================================== */

function setupSpreadsheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  Object.keys(HEADERS).forEach((name) => {
    let sh = ss.getSheetByName(name);
    if (!sh) {
      sh = ss.insertSheet(name);
    }
    if (sh.getLastRow() === 0) {
      const header = HEADERS[name];
      sh.getRange(1, 1, 1, header.length).setValues([header]);
      sh.setFrozenRows(1);
      sh.getRange(1, 1, 1, header.length)
        .setBackground(name.startsWith('裏側_') ? '#e9eef6' : '#d3e3fd')
        .setFontWeight('bold');
    }
  });
  return '全シートの初期設定が完了しました';
}

function setupTriggers() {
  // 既存トリガーの重複登録を防ぐ
  ScriptApp.getProjectTriggers().forEach((t) => {
    const fn = t.getHandlerFunction();
    if (fn === 'processBankStatements' || fn === 'generateMonthlyRent') {
      ScriptApp.deleteTrigger(t);
    }
  });
  // 10分おきにMuse追記済みの通帳明細を自動チェック
  ScriptApp.newTrigger('processBankStatements').timeBased().everyMinutes(10).create();
  // 毎月1日の朝7時に当月分の家賃請求枠を自動作成
  ScriptApp.newTrigger('generateMonthlyRent').timeBased().onMonthDay(1).atHour(7).create();
  return '定期自動処理のトリガーを登録しました';
}

/* ==========================================================================
 * Webアプリ エントリポイント（GitHub PagesからのAPI呼び出し）
 * ========================================================================== */

function doGet() {
  return jsonOut({
    ok: true,
    service: 'mansion-manager-api',
    time: Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss')
  });
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    const raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    const req = JSON.parse(raw);

    // 認証チェック
    const auth = verifyAuth(req.auth || {});
    if (!auth.ok) {
      return jsonOut({ ok: false, error: auth.message, code: 'UNAUTHORIZED' });
    }

    const action = req.action;
    const payload = req.payload || {};

    // 書き込み系・処理系は同時実行による破損を防ぐためロック取得
    const needsLock = action !== 'ping';
    if (needsLock) {
      lock.waitLock(15000);
    }

    let data;
    switch (action) {
      case 'ping':
        data = { email: auth.email };
        break;
      case 'getAllData':
        // 読み込み時に未処理の通帳明細があれば先に裏で自動反映
        try { processBankStatements(); } catch (err) { console.error('processBankStatements:', err); }
        data = getAllData(auth.email);
        break;
      case 'saveRoom':
        data = saveRoom(payload);
        break;
      case 'moveOutRoom':
        data = moveOutRoom(payload);
        break;
      case 'undoMoveOut':
        data = undoMoveOut(payload);
        break;
      case 'updatePaymentManual':
        data = updatePaymentManual(payload);
        break;
      case 'resolveUnknownDeposit':
        data = resolveUnknownDeposit(payload);
        break;
      case 'skipUnknownDeposit':
        data = skipUnknownDeposit(payload);
        break;
      case 'undoUnknownDeposit':
        data = undoUnknownDeposit(payload);
        break;
      case 'createDunningNotice':
        data = createDunningNotice(payload);
        break;
      case 'addMemo':
        data = addMemo(payload);
        break;
      case 'toggleMemo':
        data = toggleMemo(payload);
        break;
      case 'saveDoc':
        data = saveDoc(payload);
        break;
      case 'saveBike':
        data = saveBike(payload);
        break;
      case 'generateMonthlyRent':
        data = { created: generateMonthlyRent(payload.targetMonth) };
        break;
      default:
        return jsonOut({ ok: false, error: '未対応の操作です: ' + action });
    }

    return jsonOut({ ok: true, data });
  } catch (err) {
    console.error(err);
    return jsonOut({ ok: false, error: err.message || String(err) });
  } finally {
    try { lock.releaseLock(); } catch (e2) {}
  }
}

function jsonOut(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/* ==========================================================================
 * 認証（Google IDトークン検証 ＆ 簡易合言葉モード両対応）
 * ========================================================================== */

function verifyAuth(auth) {
  const props = PropertiesService.getScriptProperties();
  const allowedRaw = (props.getProperty('ALLOWED_EMAILS') || '').trim();
  const clientId = (props.getProperty('GOOGLE_CLIENT_ID') || '').trim();
  const passcode = (props.getProperty('APP_PASSCODE') || '').trim();

  // 1. Google IDトークン認証（推奨）
  if (auth.idToken) {
    if (!clientId) {
      return { ok: false, message: 'GAS側のスクリプトプロパティに GOOGLE_CLIENT_ID が未設定です' };
    }
    const res = UrlFetchApp.fetch(
      'https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(auth.idToken),
      { muteHttpExceptions: true }
    );
    if (res.getResponseCode() !== 200) {
      return { ok: false, message: 'Googleログインの有効期限が切れました。再度ログインしてください' };
    }
    const info = JSON.parse(res.getContentText());
    if (info.aud !== clientId) {
      return { ok: false, message: 'クライアントIDが一致しません' };
    }
    if (info.email_verified !== 'true' && info.email_verified !== true) {
      return { ok: false, message: 'メール認証が完了していないGoogleアカウントです' };
    }
    const email = String(info.email || '').toLowerCase();
    const allowedList = allowedRaw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    if (allowedList.length > 0 && !allowedList.includes(email)) {
      return { ok: false, message: 'このGoogleアカウントには閲覧権限がありません' };
    }
    return { ok: true, email };
  }

  // 2. 合言葉認証（Google Cloud設定前の簡易運用向け）
  if (auth.passcode && passcode) {
    if (auth.passcode === passcode) {
      return { ok: true, email: 'passcode-user' };
    }
    return { ok: false, message: '合言葉が正しくありません' };
  }

  return { ok: false, message: 'ログインが必要です' };
}

/* ==========================================================================
 * 全データ取得
 * ========================================================================== */

function getAllData(userEmail) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const rooms = readObjects(ss, SHEETS.ROOMS);
  const contracts = readObjects(ss, SHEETS.CONTRACTS);
  const rents = readObjects(ss, SHEETS.RENT);
  const memos = readObjects(ss, SHEETS.MEMOS);
  const docs = readObjects(ss, SHEETS.DOCS);
  const bikes = readObjects(ss, SHEETS.BIKES);
  const archive = readObjects(ss, SHEETS.ARCHIVE);
  const bankRaw = readObjects(ss, SHEETS.BANK_RAW);

  // 現行契約を部屋IDでマップ化
  const activeContractByRoom = {};
  contracts.forEach((c) => {
    if (String(c.is_active).toUpperCase() === 'TRUE' || c.is_active === true) {
      activeContractByRoom[String(c.room_id)] = c;
    }
  });

  // 存在する月一覧（降順→昇順で整理）
  const monthSet = new Set();
  const currentMonth = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM');
  monthSet.add(currentMonth);
  rents.forEach((r) => {
    if (r.target_month) monthSet.add(formatYm(r.target_month));
  });
  const months = Array.from(monthSet).sort();

  // 部屋ごとの月別家賃マップ
  const rentByRoom = {};
  rents.forEach((r) => {
    const rid = String(r.room_id);
    const ym = formatYm(r.target_month);
    if (!rentByRoom[rid]) rentByRoom[rid] = {};
    rentByRoom[rid][ym] = {
      billingId: String(r.billing_id || ''),
      billedAmount: Number(r.billed_amount) || 0,
      paidAmount: Number(r.paid_amount) || 0,
      date: formatShortDate(r.paid_date),
      status: String(r.status || '未入金'),
      dunningCreatedAt: formatIsoDate(r.dunning_created_at),
      note: String(r.note || '')
    };
  });

  // 部屋＋現行契約を統合したフロント用配列
  const mergedRooms = rooms.map((rm) => {
    const rid = String(rm.room_id);
    const c = activeContractByRoom[rid] || null;
    const birthDate = c ? formatIsoDate(c.birth_date) : '';
    const plannedMoveOut = c ? formatIsoDate(c.planned_moveout_date) : '';
    const status = plannedMoveOut && rm.status === '入居中' ? '退去予定' : String(rm.status || '空室');
    return {
      roomId: rid,
      floor: String(rm.floor || ''),
      roomType: String(rm.room_type || '住居'),
      status,
      pinR: String(rm.pin_right === '' ? '' : rm.pin_right),
      pinL: String(rm.pin_left === '' ? '' : rm.pin_left),
      baseRent: Number(rm.base_rent) || 0,
      baseMgmtFee: Number(rm.base_mgmt_fee) || 0,
      roomNote: String(rm.note || ''),
      contractId: c ? String(c.contract_id) : '',
      name: c ? String(c.tenant_name || '') : '',
      kana: c ? String(c.tenant_kana || '') : '',
      company: c ? String(c.company_name || '') : '',
      birthDate,
      age: calcAgeServer(birthDate),
      job: c ? String(c.job || '') : '',
      phone: c ? String(c.phone_primary || '') : '',
      phoneSub: c ? String(c.phone_sub || '') : '',
      startDate: c ? formatIsoDate(c.start_date) : '',
      plannedMoveOut,
      rent: c ? (Number(c.rent) || 0) : (Number(rm.base_rent) || 0),
      mgmt: c ? (Number(c.mgmt_fee) || 0) : (Number(rm.base_mgmt_fee) || 0),
      guarantorType: c ? String(c.guarantor_type || '') : '',
      guarantor: c ? String(c.guarantor_name || '') : '',
      payer: c ? String(c.payer_names || '') : '',
      agency: c ? String(c.agency_name || '') : '',
      keyFee: c ? (Number(c.key_fee) || 0) : 0,
      keyStatus: c ? String(c.key_fee_status || '確認中') : '確認中',
      note: c ? String(c.note || '') : String(rm.note || ''),
      payments: rentByRoom[rid] || {}
    };
  });

  // 自動判定できなかった入金（要確認のみ）
  const unknownDeposits = bankRaw
    .filter((b) => String(b.match_status) === '要確認')
    .map((b) => ({
      txnHash: String(b.txn_hash),
      date: formatIsoDate(b['取引日']),
      amount: Number(b['金額']) || 0,
      payer: String(b['摘要'] || ''),
      normSummary: String(b.norm_summary || ''),
      suggestedRoomId: guessSuggestedRoom(b, mergedRooms)
    }));

  return {
    userEmail,
    serverDate: Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd'),
    months,
    rooms: mergedRooms,
    unknownDeposits,
    memos: memos.map((m) => ({
      id: String(m.memo_id),
      date: formatIsoDate(m.date),
      roomId: String(m.room_id || ''),
      cat: String(m.category || 'その他'),
      text: String(m.text || ''),
      cost: Number(m.cost) || 0,
      done: String(m.done).toUpperCase() === 'TRUE' || m.done === true
    })).reverse(),
    docs: docs.map((d) => ({
      id: String(d.doc_id),
      cat: String(d.category || ''),
      title: String(d.title || ''),
      desc: String(d.description || ''),
      url: String(d.url || ''),
      docKey: String(d.doc_key || '')
    })),
    bikes: bikes.map((b) => ({
      id: String(b.bike_id),
      no: String(b.sticker_no || ''),
      roomId: String(b.room_id || ''),
      status: String(b.status || '使用中'),
      imageUrl: String(b.image_url || ''),
      note: String(b.note || '')
    })),
    archive: archive.map((a) => ({
      id: String(a.archive_id),
      roomId: String(a.room_id || ''),
      name: String(a.tenant_name || ''),
      startDate: formatIsoDate(a.start_date),
      endDate: formatIsoDate(a.end_date),
      monthlyTotal: Number(a.monthly_total) || 0,
      guarantor: String(a.guarantor_name || ''),
      note: String(a.note || '')
    })).reverse()
  };
}

/* ==========================================================================
 * 部屋・入居者の保存 ＆ 退去処理
 * ========================================================================== */

function saveRoom(p) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const roomSh = ss.getSheetByName(SHEETS.ROOMS);
  const contSh = ss.getSheetByName(SHEETS.CONTRACTS);

  const roomId = String(p.roomId || '').trim();
  if (!roomId) throw new Error('部屋番号を入力してください');

  // 退去予定日が入っていれば自動で「退去予定」に連動
  let status = String(p.status || '空室');
  const plannedMoveOut = String(p.plannedMoveOut || '').trim();
  if (plannedMoveOut && status === '入居中') {
    status = '退去予定';
  } else if (!plannedMoveOut && status === '退去予定') {
    status = '入居中';
  }

  const floor = p.floor || guessFloor(roomId);
  const roomType = p.roomType || (roomId.includes('テナント') ? 'テナント' : '住居');

  // 1. 部屋一覧の更新または追加
  const roomRows = readObjectsWithRow(roomSh);
  const existingRoom = roomRows.find((r) => String(r.obj.room_id) === roomId);
  const roomValues = [
    roomId, floor, roomType, status,
    p.pinR === undefined ? '' : p.pinR,
    p.pinL === undefined ? '' : p.pinL,
    Number(p.rent) || 0,
    Number(p.mgmt) || 0,
    status === '入居中' || status === '退去予定' ? (p.roomNote || '') : (p.note || '')
  ];

  if (existingRoom) {
    roomSh.getRange(existingRoom.rowNum, 1, 1, roomValues.length).setValues([roomValues]);
  } else {
    roomSh.appendRow(roomValues);
  }

  // 2. 入居中／退去予定の場合は現行契約を更新または新規作成
  const occupied = status === '入居中' || status === '退去予定';
  if (occupied) {
    const contRows = readObjectsWithRow(contSh);
    const activeRow = contRows.find(
      (r) => String(r.obj.room_id) === roomId && (String(r.obj.is_active).toUpperCase() === 'TRUE' || r.obj.is_active === true)
    );
    const contractId = activeRow ? String(activeRow.obj.contract_id) : ('C-' + Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyyMMddHHmmss'));
    const targetRowNum = activeRow ? activeRow.rowNum : (contSh.getLastRow() + 1);

    const contValues = [
      contractId,
      roomId,
      true,
      String(p.name || ''),
      String(p.kana || ''),
      String(p.company || ''),
      String(p.birthDate || ''),
      `=IF(G${targetRowNum}="","",DATEDIF(G${targetRowNum},TODAY(),"Y"))`,
      String(p.job || ''),
      String(p.phone || ''),
      String(p.phoneSub || ''),
      String(p.startDate || ''),
      plannedMoveOut,
      '',
      Number(p.rent) || 0,
      Number(p.mgmt) || 0,
      `=IF(O${targetRowNum}="","",N(O${targetRowNum})+N(P${targetRowNum}))`,
      String(p.guarantorType || ''),
      String(p.guarantor || ''),
      String(p.payer || ''),
      String(p.agency || ''),
      Number(p.keyFee) || 0,
      String(p.keyStatus || '確認中'),
      String(p.note || '')
    ];
    contSh.getRange(targetRowNum, 1, 1, contValues.length).setValues([contValues]);

    // 当月分の家賃枠がなければ自動作成
    ensureMonthlyRentForRoom(ss, roomId, contractId, (Number(p.rent) || 0) + (Number(p.mgmt) || 0));
  }

  return { roomId, status };
}

function moveOutRoom(p) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const roomSh = ss.getSheetByName(SHEETS.ROOMS);
  const contSh = ss.getSheetByName(SHEETS.CONTRACTS);
  const archSh = ss.getSheetByName(SHEETS.ARCHIVE);

  const roomId = String(p.roomId || '').trim();
  const today = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd');
  const nextStatus = p.nextStatus || '空室';

  const roomRows = readObjectsWithRow(roomSh);
  const targetRoom = roomRows.find((r) => String(r.obj.room_id) === roomId);
  if (!targetRoom) throw new Error('指定された部屋が見つかりません');

  const prevStatus = String(targetRoom.obj.status);
  roomSh.getRange(targetRoom.rowNum, 4).setValue(nextStatus);

  const contRows = readObjectsWithRow(contSh);
  const activeCont = contRows.find(
    (r) => String(r.obj.room_id) === roomId && (String(r.obj.is_active).toUpperCase() === 'TRUE' || r.obj.is_active === true)
  );

  let archiveId = '';
  let contractId = '';
  if (activeCont) {
    contractId = String(activeCont.obj.contract_id);
    contSh.getRange(activeCont.rowNum, 3).setValue(false); // is_active = FALSE
    contSh.getRange(activeCont.rowNum, 14).setValue(today); // end_date

    archiveId = 'A-' + Date.now();
    const monthlyTotal = (Number(activeCont.obj.rent) || 0) + (Number(activeCont.obj.mgmt_fee) || 0);
    archSh.appendRow([
      archiveId,
      roomId,
      String(activeCont.obj.tenant_name || '名称未設定'),
      formatIsoDate(activeCont.obj.start_date),
      today,
      monthlyTotal,
      String(activeCont.obj.guarantor_name || ''),
      String(activeCont.obj.note || ''),
      Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss')
    ]);
  }

  return { roomId, prevStatus, contractId, archiveId };
}

function undoMoveOut(p) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const roomSh = ss.getSheetByName(SHEETS.ROOMS);
  const contSh = ss.getSheetByName(SHEETS.CONTRACTS);
  const archSh = ss.getSheetByName(SHEETS.ARCHIVE);

  const roomRows = readObjectsWithRow(roomSh);
  const targetRoom = roomRows.find((r) => String(r.obj.room_id) === String(p.roomId));
  if (targetRoom) {
    roomSh.getRange(targetRoom.rowNum, 4).setValue(p.prevStatus || '入居中');
  }
  if (p.contractId) {
    const contRows = readObjectsWithRow(contSh);
    const targetCont = contRows.find((r) => String(r.obj.contract_id) === String(p.contractId));
    if (targetCont) {
      contSh.getRange(targetCont.rowNum, 3).setValue(true);
      contSh.getRange(targetCont.rowNum, 14).setValue('');
    }
  }
  if (p.archiveId) {
    const archRows = readObjectsWithRow(archSh);
    const targetArch = archRows.find((r) => String(r.obj.archive_id) === String(p.archiveId));
    if (targetArch) {
      archSh.deleteRow(targetArch.rowNum);
    }
  }
  return { undone: true };
}

/* ==========================================================================
 * 毎月の家賃枠自動作成 ＆ 例外手動更新
 * ========================================================================== */

function generateMonthlyRent(targetMonthOpt) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const ym = targetMonthOpt || Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM');
  const rooms = readObjects(ss, SHEETS.ROOMS);
  const contracts = readObjects(ss, SHEETS.CONTRACTS);
  let count = 0;

  contracts.forEach((c) => {
    const active = String(c.is_active).toUpperCase() === 'TRUE' || c.is_active === true;
    if (!active) return;
    const rid = String(c.room_id);
    const room = rooms.find((r) => String(r.room_id) === rid);
    if (!room || (room.status !== '入居中' && room.status !== '退去予定')) return;

    const total = (Number(c.rent) || 0) + (Number(c.mgmt_fee) || 0);
    if (ensureMonthlyRentForRoom(ss, rid, String(c.contract_id), total, ym)) {
      count++;
    }
  });
  return count;
}

function ensureMonthlyRentForRoom(ss, roomId, contractId, billedAmount, ymOpt) {
  const rentSh = ss.getSheetByName(SHEETS.RENT);
  const ym = ymOpt || Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM');
  const billingId = `${ym}_${roomId}`;
  const rows = readObjectsWithRow(rentSh);
  const exists = rows.find((r) => String(r.obj.billing_id) === billingId);
  if (exists) return false;
  rentSh.appendRow([billingId, ym, roomId, contractId, billedAmount, 0, '', '未入金', '', '', '']);
  return true;
}

function updatePaymentManual(p) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const rentSh = ss.getSheetByName(SHEETS.RENT);
  const ym = String(p.targetMonth);
  const roomId = String(p.roomId);
  const billingId = `${ym}_${roomId}`;
  const rows = readObjectsWithRow(rentSh);
  const target = rows.find((r) => String(r.obj.billing_id) === billingId);

  const nextStatus = String(p.status || '未入金');
  const todayShort = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'M/d');
  const paidDate = p.paidDate !== undefined
    ? String(p.paidDate)
    : (nextStatus === '入金済' ? todayShort : (nextStatus === '返金済' ? todayShort + '返金' : ''));
  const note = String(p.note || '');

  if (target) {
    const prev = {
      status: String(target.obj.status || '未入金'),
      paidAmount: Number(target.obj.paid_amount) || 0,
      paidDate: formatShortDate(target.obj.paid_date),
      note: String(target.obj.note || '')
    };
    const billed = Number(target.obj.billed_amount) || 0;
    const paidAmount = nextStatus === '入金済' ? billed : 0;
    rentSh.getRange(target.rowNum, 6, 1, 3).setValues([[paidAmount, paidDate, nextStatus]]);
    rentSh.getRange(target.rowNum, 11).setValue(note);
    return { billingId, prev };
  } else {
    const billed = Number(p.billedAmount) || 0;
    const paidAmount = nextStatus === '入金済' ? billed : 0;
    rentSh.appendRow([billingId, ym, roomId, String(p.contractId || ''), billed, paidAmount, paidDate, nextStatus, '', '', note]);
    return { billingId, prev: { status: '未入金', paidAmount: 0, paidDate: '', note: '' } };
  }
}

/* ==========================================================================
 * 裏側：Museが追記した通帳明細の自動チェック ＆ 古い未入金月からの自動反映
 * ========================================================================== */

function processBankStatements() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const bankSh = ss.getSheetByName(SHEETS.BANK_RAW);
  if (!bankSh || bankSh.getLastRow() < 2) return { processed: 0 };

  const bankRows = readObjectsWithRow(bankSh);
  const seenHashes = new Set();
  bankRows.forEach((r) => {
    if (r.obj.txn_hash && r.obj.match_status) {
      seenHashes.add(String(r.obj.txn_hash));
    }
  });

  const rules = readObjects(ss, SHEETS.PAYER_RULES);
  const contracts = readObjects(ss, SHEETS.CONTRACTS).filter(
    (c) => String(c.is_active).toUpperCase() === 'TRUE' || c.is_active === true
  );

  let processedCount = 0;
  const nowStr = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss');

  bankRows.forEach((r) => {
    const o = r.obj;
    if (o.match_status) return; // 処理済み
    if (!o['取引日'] && !o['金額'] && !o['摘要']) return; // 空行

    const txnDate = formatIsoDate(o['取引日']);
    const direction = String(o['入出金'] || '').trim();
    const amount = Number(String(o['金額'] || '0').replace(/[^\d.-]/g, '')) || 0;
    const balance = String(o['残高'] || '').replace(/[^\d.-]/g, '');
    const rawSummary = String(o['摘要'] || '').trim();
    const norm = normalizeSummary(rawSummary);
    const hash = makeHash(`${txnDate}|${direction}|${amount}|${balance}|${rawSummary}`);

    if (seenHashes.has(hash)) {
      bankSh.getRange(r.rowNum, 6, 1, 5).setValues([[hash, norm, '重複スキップ', '既に取込済', nowStr]]);
      return;
    }
    seenHashes.add(hash);

    if (direction !== '入金' || amount <= 0) {
      bankSh.getRange(r.rowNum, 6, 1, 5).setValues([[hash, norm, '対象外', direction || '金額0', nowStr]]);
      return;
    }

    // 1. ルール辞書（裏側_振込名義メモ）で一致確認
    let matchedRooms = [];
    for (let i = 0; i < rules.length; i++) {
      const kw = normalizeSummary(rules[i].keyword_norm);
      if (kw && norm.includes(kw)) {
        matchedRooms = String(rules[i].target_rooms || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        break;
      }
    }

    // 2. 現行契約の振込名義・フリガナ・氏名・会社名・保証会社で一致確認
    if (matchedRooms.length === 0) {
      const candidates = contracts.filter((c) => {
        const keywords = [
          ...String(c.payer_names || '').split(/[/,、]/),
          c.tenant_kana,
          c.tenant_name,
          c.company_name,
          c.guarantor_name
        ]
          .map((k) => normalizeSummary(k))
          .filter((k) => k.length >= 2);
        return keywords.some((kw) => norm.includes(kw));
      });

      if (candidates.length === 1) {
        matchedRooms = [String(candidates[0].room_id)];
      } else if (candidates.length > 1) {
        // 複数部屋ヒット時：合計金額が一致すれば合算振込として全部屋に充当
        const sumRent = candidates.reduce((acc, c) => acc + (Number(c.rent) || 0) + (Number(c.mgmt_fee) || 0), 0);
        if (Math.abs(amount - sumRent) <= 1000) {
          matchedRooms = candidates.map((c) => String(c.room_id));
        } else {
          // 1部屋分の金額と完全一致する部屋が1つだけならその部屋を採用
          const exact = candidates.filter((c) => ((Number(c.rent) || 0) + (Number(c.mgmt_fee) || 0)) === amount);
          if (exact.length === 1) matchedRooms = [String(exact[0].room_id)];
        }
      }
    }

    if (matchedRooms.length > 0) {
      const applied = applyDepositToRooms(ss, matchedRooms, amount, txnDate, hash, rawSummary);
      bankSh.getRange(r.rowNum, 6, 1, 5).setValues([[hash, norm, '反映済', applied.join(', '), nowStr]]);
      processedCount++;
    } else {
      bankSh.getRange(r.rowNum, 6, 1, 5).setValues([[hash, norm, '要確認', '名義一致なし', nowStr]]);
    }
  });

  return { processed: processedCount };
}

// 古い未入金月から順番に入金済みに充当する
function applyDepositToRooms(ss, roomIds, totalAmount, txnDateIso, txnHash, rawSummary) {
  const rentSh = ss.getSheetByName(SHEETS.RENT);
  const rentRows = readObjectsWithRow(rentSh);
  const shortDate = formatShortDate(txnDateIso);
  const appliedLogs = [];

  if (roomIds.length === 1) {
    const rid = roomIds[0];
    const unpaidRows = rentRows
      .filter((r) => String(r.obj.room_id) === rid && String(r.obj.status) === '未入金')
      .sort((a, b) => formatYm(a.obj.target_month).localeCompare(formatYm(b.obj.target_month)));

    let remaining = totalAmount;
    for (let i = 0; i < unpaidRows.length; i++) {
      const ur = unpaidRows[i];
      const billed = Number(ur.obj.billed_amount) || 0;
      if (billed > 0 && remaining >= billed - 500) {
        rentSh.getRange(ur.rowNum, 6, 1, 4).setValues([[billed, shortDate, '入金済', txnHash]]);
        appliedLogs.push(`${rid}(${formatYm(ur.obj.target_month)})`);
        remaining -= billed;
      } else {
        break;
      }
    }
    if (appliedLogs.length === 0 && unpaidRows.length > 0) {
      // 金額に差がある場合も一番古い月に記録して備考を残す
      const first = unpaidRows[0];
      rentSh.getRange(first.rowNum, 6, 1, 4).setValues([[totalAmount, shortDate, '入金済', txnHash]]);
      rentSh.getRange(first.rowNum, 11).setValue(`振込額¥${totalAmount.toLocaleString()} (${rawSummary})`);
      appliedLogs.push(`${rid}(${formatYm(first.obj.target_month)})`);
    }
  } else {
    // 複数部屋合算振込：各部屋の一番古い未入金月を1ヶ月ずつ充当
    roomIds.forEach((rid) => {
      const unpaidRows = rentRows
        .filter((r) => String(r.obj.room_id) === rid && String(r.obj.status) === '未入金')
        .sort((a, b) => formatYm(a.obj.target_month).localeCompare(formatYm(b.obj.target_month)));
      if (unpaidRows.length > 0) {
        const first = unpaidRows[0];
        const billed = Number(first.obj.billed_amount) || 0;
        rentSh.getRange(first.rowNum, 6, 1, 4).setValues([[billed, shortDate, '入金済', txnHash]]);
        appliedLogs.push(`${rid}(${formatYm(first.obj.target_month)})`);
      }
    });
  }

  return appliedLogs;
}

// ホーム画面「入居者と名前が違う振込」の確認ボタン実行
function resolveUnknownDeposit(p) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const bankSh = ss.getSheetByName(SHEETS.BANK_RAW);
  const ruleSh = ss.getSheetByName(SHEETS.PAYER_RULES);

  const bankRows = readObjectsWithRow(bankSh);
  const target = bankRows.find((r) => String(r.obj.txn_hash) === String(p.txnHash));
  if (!target) throw new Error('対象の振込明細が見つかりません');

  const roomIds = Array.isArray(p.roomIds) ? p.roomIds.map(String) : [String(p.roomId)];
  const txnDate = formatIsoDate(target.obj['取引日']);
  const amount = Number(target.obj['金額']) || 0;
  const rawSummary = String(target.obj['摘要'] || '');
  const norm = String(target.obj.norm_summary || normalizeSummary(rawSummary));

  const applied = applyDepositToRooms(ss, roomIds, amount, txnDate, String(p.txnHash), rawSummary);
  const nowStr = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss');
  bankSh.getRange(target.rowNum, 8, 1, 3).setValues([['反映済', applied.join(', '), nowStr]]);

  // 次回から自動反映されるよう振込名義メモへ記録
  let ruleId = '';
  if (norm.length >= 2) {
    const rules = readObjects(ss, SHEETS.PAYER_RULES);
    const exists = rules.find((r) => normalizeSummary(r.keyword_norm) === norm);
    if (!exists) {
      ruleId = 'RULE-' + Date.now();
      ruleSh.appendRow([ruleId, norm, roomIds.join(','), 0, `${rawSummary} → ${roomIds.join(',')}`, nowStr]);
    }
  }

  return { applied, ruleId, txnHash: String(p.txnHash) };
}

function skipUnknownDeposit(p) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const bankSh = ss.getSheetByName(SHEETS.BANK_RAW);
  const target = readObjectsWithRow(bankSh).find((r) => String(r.obj.txn_hash) === String(p.txnHash));
  if (!target) throw new Error('対象の振込明細が見つかりません');
  const nowStr = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss');
  bankSh.getRange(target.rowNum, 8, 1, 3).setValues([['対象外(手動)', '家賃ではない', nowStr]]);
  return { skipped: true, txnHash: String(p.txnHash) };
}

function undoUnknownDeposit(p) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const bankSh = ss.getSheetByName(SHEETS.BANK_RAW);
  const rentSh = ss.getSheetByName(SHEETS.RENT);
  const ruleSh = ss.getSheetByName(SHEETS.PAYER_RULES);

  const target = readObjectsWithRow(bankSh).find((r) => String(r.obj.txn_hash) === String(p.txnHash));
  if (target) {
    bankSh.getRange(target.rowNum, 8, 1, 2).setValues([['要確認', '']]);
  }
  // このtxn_hashで入金済みになった家賃行を未入金へ戻す
  readObjectsWithRow(rentSh).forEach((r) => {
    if (String(r.obj.txn_hash) === String(p.txnHash)) {
      rentSh.getRange(r.rowNum, 6, 1, 4).setValues([[0, '', '未入金', '']]);
    }
  });
  if (p.ruleId) {
    const rTarget = readObjectsWithRow(ruleSh).find((r) => String(r.obj.rule_id) === String(p.ruleId));
    if (rTarget) ruleSh.deleteRow(rTarget.rowNum);
  }
  return { undone: true };
}

/* ==========================================================================
 * 3ヶ月未入金：督促状（Googleドキュメント）自動作成
 * ========================================================================== */

function createDunningNotice(p) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const roomId = String(p.roomId || '');
  const contracts = readObjects(ss, SHEETS.CONTRACTS);
  const active = contracts.find(
    (c) => String(c.room_id) === roomId && (String(c.is_active).toUpperCase() === 'TRUE' || c.is_active === true)
  );
  if (!active) throw new Error('現行の契約情報が見つかりません');

  const rentSh = ss.getSheetByName(SHEETS.RENT);
  const unpaidRows = readObjectsWithRow(rentSh)
    .filter((r) => String(r.obj.room_id) === roomId && String(r.obj.status) === '未入金')
    .sort((a, b) => formatYm(a.obj.target_month).localeCompare(formatYm(b.obj.target_month)));

  if (unpaidRows.length === 0) throw new Error('未入金の月がありません');

  const totalAmount = unpaidRows.reduce((acc, r) => acc + (Number(r.obj.billed_amount) || 0), 0);
  const monthLabels = unpaidRows.map((r) => formatYmJp(r.obj.target_month));
  const todayStr = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy年M月d日');
  const todayIso = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd');
  const deadline = new Date();
  deadline.setDate(deadline.getDate() + 7);
  const deadlineStr = Utilities.formatDate(deadline, 'Asia/Tokyo', 'yyyy年M月d日');
  const roomLabel = /^\d+$/.test(roomId) ? `${roomId}号室` : roomId;

  // 定型GoogleドキュメントIDを取得
  const docs = readObjects(ss, SHEETS.DOCS);
  const tmplDoc = docs.find((d) => String(d.doc_key) === 'DUNNING_TEMPLATE' || String(d.title).includes('未入金'));
  const docId = tmplDoc ? extractGoogleDocId(tmplDoc.url) : '';

  let createdUrl = '';
  const newFileName = `督促状_${roomLabel}_${active.tenant_name}_${todayIso}`;

  if (docId) {
    const copyFile = DriveApp.getFileById(docId).makeCopy(newFileName);
    const doc = DocumentApp.openById(copyFile.getId());
    const body = doc.getBody();
    const hasPlaceholder = body.getText().includes('{{');

    if (hasPlaceholder) {
      body.replaceText('\\{\\{部屋番号\\}\\}', roomLabel);
      body.replaceText('\\{\\{入居者名\\}\\}', String(active.tenant_name));
      body.replaceText('\\{\\{未入金期間\\}\\}', monthLabels.join('、'));
      body.replaceText('\\{\\{未入金月数\\}\\}', String(unpaidRows.length));
      body.replaceText('\\{\\{合計金額\\}\\}', '¥' + totalAmount.toLocaleString());
      body.replaceText('\\{\\{作成日\\}\\}', todayStr);
      body.replaceText('\\{\\{支払期限\\}\\}', deadlineStr);
    } else {
      // 既存ドキュメントに差し込みタグがない場合は先頭に明細を挿入
      body.insertParagraph(0, `━━━━━━━━━━━━━━━━━━━━\n作成日：${todayStr}\n宛先：${roomLabel}　${active.tenant_name} 様\n未入金対象：${monthLabels.join('、')}（計${unpaidRows.length}ヶ月分）\n合計お支払金額：¥${totalAmount.toLocaleString()}\nお支払期限：${deadlineStr}\n━━━━━━━━━━━━━━━━━━━━\n`);
    }
    doc.saveAndClose();
    createdUrl = copyFile.getUrl();
  } else {
    // テンプレート未登録時でも新規Googleドキュメントを自動生成
    const doc = DocumentApp.create(newFileName);
    const body = doc.getBody();
    body.appendParagraph('未入金家賃のお支払いについて（督促状）').setHeading(DocumentApp.ParagraphHeading.HEADING1);
    body.appendParagraph(`作成日：${todayStr}`);
    body.appendParagraph(`${roomLabel}　${active.tenant_name} 様`);
    body.appendParagraph('');
    body.appendParagraph('平素より当マンションをご利用いただきありがとうございます。下記期間の賃料につきまして、現在ご入金の確認が取れておりません。つきましては、期日までにお振込みくださいますようお願い申し上げます。');
    body.appendParagraph('');
    body.appendParagraph(`・未入金対象：${monthLabels.join('、')}（計${unpaidRows.length}ヶ月分）`);
    body.appendParagraph(`・合計お支払金額：¥${totalAmount.toLocaleString()}`);
    body.appendParagraph(`・お支払期限：${deadlineStr}`);
    doc.saveAndClose();
    createdUrl = doc.getUrl();
  }

  // 家賃シートに督促状作成日を記録
  unpaidRows.forEach((r) => {
    rentSh.getRange(r.rowNum, 10).setValue(todayIso);
  });

  // 修理・対応メモへ自動記録
  addMemo({
    roomId,
    cat: '連絡・催促',
    text: `督促状を作成（${monthLabels.join('・')} 合計¥${totalAmount.toLocaleString()}）`,
    date: todayIso
  });

  return { url: createdUrl, fileName: newFileName, totalAmount, months: monthLabels };
}

/* ==========================================================================
 * メモ・書類・自転車シールの保存
 * ========================================================================== */

function addMemo(p) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(SHEETS.MEMOS);
  const id = 'M-' + Date.now();
  const date = p.date || Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd');
  const nowStr = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss');
  sh.appendRow([id, date, String(p.roomId || ''), String(p.cat || 'その他'), String(p.text || ''), Number(p.cost) || 0, false, nowStr]);
  return { id };
}

function toggleMemo(p) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(SHEETS.MEMOS);
  const target = readObjectsWithRow(sh).find((r) => String(r.obj.memo_id) === String(p.id));
  if (!target) throw new Error('メモが見つかりません');
  const nextVal = !(String(target.obj.done).toUpperCase() === 'TRUE' || target.obj.done === true);
  sh.getRange(target.rowNum, 7).setValue(nextVal);
  return { id: String(p.id), done: nextVal };
}

function saveDoc(p) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(SHEETS.DOCS);
  const id = p.id || ('D-' + Date.now());
  const rows = readObjectsWithRow(sh);
  const existing = rows.find((r) => String(r.obj.doc_id) === String(id));
  const vals = [id, String(p.cat || ''), String(p.title || ''), String(p.desc || ''), String(p.url || ''), String(p.docKey || '')];
  if (existing) sh.getRange(existing.rowNum, 1, 1, vals.length).setValues([vals]);
  else sh.appendRow(vals);
  return { id };
}

function saveBike(p) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(SHEETS.BIKES);
  const id = p.id || ('B-' + Date.now());
  const rows = readObjectsWithRow(sh);
  const existing = rows.find((r) => String(r.obj.bike_id) === String(id));
  const nowStr = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm:ss');
  const vals = [id, String(p.no || ''), String(p.roomId || ''), String(p.status || '使用中'), String(p.imageUrl || ''), String(p.note || ''), nowStr];
  if (existing) sh.getRange(existing.rowNum, 1, 1, vals.length).setValues([vals]);
  else sh.appendRow(vals);
  return { id };
}

/* ==========================================================================
 * ユーティリティ関数
 * ========================================================================== */

function readObjects(ss, sheetName) {
  const sh = ss.getSheetByName(sheetName);
  if (!sh || sh.getLastRow() < 2) return [];
  const data = sh.getDataRange().getValues();
  const headers = data[0].map((h) => String(h).trim());
  const out = [];
  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    if (row.every((v) => v === '' || v === null)) continue;
    const obj = {};
    headers.forEach((h, idx) => { obj[h] = row[idx]; });
    out.push(obj);
  }
  return out;
}

function readObjectsWithRow(sh) {
  if (!sh || sh.getLastRow() < 2) return [];
  const data = sh.getDataRange().getValues();
  const headers = data[0].map((h) => String(h).trim());
  const out = [];
  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    if (row.every((v) => v === '' || v === null)) continue;
    const obj = {};
    headers.forEach((h, idx) => { obj[h] = row[idx]; });
    out.push({ rowNum: i + 1, obj });
  }
  return out;
}

function normalizeSummary(str) {
  if (!str) return '';
  let s = String(str).normalize('NFKC').toUpperCase();
  // ひらがな → カタカナ
  s = s.replace(/[\u3041-\u3096]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 0x60));
  // 装飾語・記号・空白を除去
  s = s.replace(/フリコミ|振込|振替|カブシキガイシャ|ユウゲンガイシャ|\(カ\)|カ\)|\(カ|\(ユ\)|ユ\)|\(ユ/g, '');
  s = s.replace(/[\s　・\-_.()（）[\]「」]/g, '');
  return s;
}

function makeHash(text) {
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8);
  return bytes.map((b) => ('0' + ((b + 256) % 256).toString(16)).slice(-2)).join('').slice(0, 20);
}

function guessSuggestedRoom(bankRow, rooms) {
  const amount = Number(bankRow['金額']) || 0;
  const exact = rooms.find((r) => (r.status === '入居中' || r.status === '退去予定') && (r.rent + r.mgmt) === amount);
  return exact ? exact.roomId : '';
}

function guessFloor(roomId) {
  const m = String(roomId).match(/^(\d)/);
  return m ? m[1] : '';
}

function calcAgeServer(birthIso) {
  if (!birthIso) return null;
  const parts = birthIso.split('-').map(Number);
  if (parts.length !== 3 || parts.some(isNaN)) return null;
  const today = new Date();
  let age = today.getFullYear() - parts[0];
  const mDiff = (today.getMonth() + 1) - parts[1];
  if (mDiff < 0 || (mDiff === 0 && today.getDate() < parts[2])) age--;
  return age >= 0 && age < 130 ? age : null;
}

function formatIsoDate(val) {
  if (!val) return '';
  if (Object.prototype.toString.call(val) === '[object Date]' && !isNaN(val.getTime())) {
    return Utilities.formatDate(val, 'Asia/Tokyo', 'yyyy-MM-dd');
  }
  return String(val).trim().replace(/\//g, '-');
}

function formatShortDate(val) {
  if (!val) return '';
  if (Object.prototype.toString.call(val) === '[object Date]' && !isNaN(val.getTime())) {
    return Utilities.formatDate(val, 'Asia/Tokyo', 'M/d');
  }
  const s = String(val).trim();
  const m = s.match(/^\d{4}[-/](\d{1,2})[-/](\d{1,2})$/);
  return m ? `${Number(m[1])}/${Number(m[2])}` : s;
}

function formatYm(val) {
  if (!val) return '';
  if (Object.prototype.toString.call(val) === '[object Date]' && !isNaN(val.getTime())) {
    return Utilities.formatDate(val, 'Asia/Tokyo', 'yyyy-MM');
  }
  const s = String(val).trim().replace(/\//g, '-');
  const m = s.match(/^(\d{4})-(\d{1,2})/);
  return m ? `${m[1]}-${('0' + Number(m[2])).slice(-2)}` : s;
}

function formatYmJp(val) {
  const ym = formatYm(val);
  const m = ym.match(/^(\d{4})-(\d{2})$/);
  return m ? `${m[1]}年${Number(m[2])}月分` : ym;
}

function extractGoogleDocId(url) {
  const m = String(url || '').match(/\/document\/d\/([a-zA-Z0-9_-]+)/);
  return m ? m[1] : '';
}
