/* ==========================================================
   部屋別買い物リスト — app.js
   - ローカル保存(localStorage)を正としつつ、Googleスプレッドシートに
     書き出し / 読み込みすることで複数端末（Android / iPhone等）と
     データを共有できるようにする。
   ========================================================== */

const STORAGE_KEY = 'roomShoppingList_v1';
const SHEET_ID_KEY = 'roomShoppingList_sheetId';
const SHEET_TAB_NAME = '買い物リスト';
const SHEET_HEADER = ['部屋名', '商品名', 'URL', '個数', '金額（1個あたり）', '小計'];

// file:// で直接開いた場合など、localStorageが使えない/例外を投げる環境があるため、
// 必ずこのヘルパー経由でアクセスする（ここで例外が漏れるとスクリプト全体が
// 途中で止まり、ボタンのイベント登録すら行われなくなる）。
function safeGet(key) {
  try { return localStorage.getItem(key); } catch (e) { return null; }
}
function safeSet(key, value) {
  try { localStorage.setItem(key, value); return true; } catch (e) { return false; }
}

let state = loadState();
let tokenClient = null;
let accessToken = null;
let gapiReady = false;
let gisReady = false;
let currentSheetId = safeGet(SHEET_ID_KEY);

/* ---------------- 状態管理 ---------------- */

function loadState() {
  try {
    const raw = safeGet(STORAGE_KEY);
    if (raw) return JSON.parse(raw);
  } catch (e) { console.warn('state load failed', e); }
  return { rooms: [] };
}

let storageWarned = false;
function saveState() {
  const ok = safeSet(STORAGE_KEY, JSON.stringify(state));
  if (!ok && !storageWarned) {
    storageWarned = true;
    console.warn('ローカル保存が使えない環境のようです（file://で直接開いていませんか？）。ローカルサーバー経由で開くことを推奨します。');
  }
}

function uid() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

function addRoom(name) {
  state.rooms.push({ id: uid(), name: name || '新しい部屋', items: [] });
  saveState();
  render();
}

function deleteRoom(roomId) {
  state.rooms = state.rooms.filter(r => r.id !== roomId);
  saveState();
  render();
}

function addItem(roomId) {
  const room = state.rooms.find(r => r.id === roomId);
  if (!room) return;
  room.items.push({ id: uid(), name: '', url: '', qty: 1, price: 0 });
  saveState();
  render();
}

function deleteItem(roomId, itemId) {
  const room = state.rooms.find(r => r.id === roomId);
  if (!room) return;
  room.items = room.items.filter(i => i.id !== itemId);
  saveState();
  render();
}

function roomTotal(room) {
  return room.items.reduce((sum, i) => sum + (Number(i.qty) || 0) * (Number(i.price) || 0), 0);
}

function grandTotal() {
  return state.rooms.reduce((sum, r) => sum + roomTotal(r), 0);
}

function formatYen(n) {
  return Math.round(n).toLocaleString('ja-JP');
}

/* ---------------- 描画 ---------------- */

const roomsContainer = document.getElementById('roomsContainer');
const emptyState = document.getElementById('emptyState');
const roomTemplate = document.getElementById('roomTemplate');
const itemTemplate = document.getElementById('itemTemplate');
const grandTotalEl = document.getElementById('grandTotal');

function render() {
  roomsContainer.innerHTML = '';
  emptyState.classList.toggle('hidden', state.rooms.length > 0);

  state.rooms.forEach(room => {
    const node = roomTemplate.content.cloneNode(true);
    const card = node.querySelector('.room-card');
    card.dataset.roomId = room.id;

    const nameInput = node.querySelector('.room-name-input');
    nameInput.value = room.name;
    nameInput.addEventListener('input', () => {
      room.name = nameInput.value;
      saveState();
    });

    node.querySelector('.delete-room-btn').addEventListener('click', () => {
      if (confirm(`「${room.name || '無題の部屋'}」を削除しますか？`)) deleteRoom(room.id);
    });

    const itemList = node.querySelector('.item-list');
    room.items.forEach(item => itemList.appendChild(buildItemRow(room, item)));

    node.querySelector('.add-item-btn').addEventListener('click', () => addItem(room.id));

    node.querySelector('.room-total').textContent = formatYen(roomTotal(room));

    roomsContainer.appendChild(node);
  });

  grandTotalEl.textContent = formatYen(grandTotal());
}

function buildItemRow(room, item) {
  const node = itemTemplate.content.cloneNode(true);
  const row = node.querySelector('.item-row');
  row.dataset.itemId = item.id;

  const nameInput = row.querySelector('.item-name');
  const urlInput = row.querySelector('.item-url');
  const qtyInput = row.querySelector('.item-qty');
  const priceInput = row.querySelector('.item-price');
  const subtotalEl = row.querySelector('.item-subtotal-value');
  const fetchStatus = row.querySelector('.url-fetch-status');

  nameInput.value = item.name;
  urlInput.value = item.url;
  qtyInput.value = item.qty;
  priceInput.value = item.price;

  function updateSubtotal() {
    const s = (Number(qtyInput.value) || 0) * (Number(priceInput.value) || 0);
    subtotalEl.textContent = formatYen(s);
    // 部屋合計・全体合計も再計算
    item.qty = Number(qtyInput.value) || 0;
    item.price = Number(priceInput.value) || 0;
    saveState();
    const card = row.closest('.room-card');
    card.querySelector('.room-total').textContent = formatYen(roomTotal(room));
    grandTotalEl.textContent = formatYen(grandTotal());
  }

  nameInput.addEventListener('input', () => { item.name = nameInput.value; saveState(); });
  qtyInput.addEventListener('input', updateSubtotal);
  priceInput.addEventListener('input', updateSubtotal);

  urlInput.addEventListener('input', () => { item.url = urlInput.value; saveState(); });
  urlInput.addEventListener('change', () => tryAutoFillFromUrl(urlInput.value, nameInput, item, fetchStatus));

  row.querySelector('.delete-item-btn').addEventListener('click', () => deleteItem(room.id, item.id));

  updateSubtotal();
  return node;
}

/* ---------------- URLからの自動入力（ベストエフォート） ----------------
   GitHub Pages は静的ホスティングでサーバー側処理を持てないため、
   ページのタイトルを公開のCORSプロキシ経由で取得することを試みる。
   取得できない場合は何もしない（商品名は手入力のままでOK）。
   金額の自動取得は行わない（サイトごとに構造が違い信頼性が低いため）。
------------------------------------------------------------------- */
async function tryAutoFillFromUrl(url, nameInput, item, statusEl) {
  if (!url || nameInput.value.trim() !== '') return; // 商品名が既にあれば上書きしない
  if (!/^https?:\/\//i.test(url)) return;

  statusEl.textContent = '取得中…';
  try {
    const proxyUrl = 'https://api.allorigins.win/raw?url=' + encodeURIComponent(url);
    const res = await fetch(proxyUrl, { signal: AbortSignal.timeout(6000) });
    if (!res.ok) throw new Error('fetch failed');
    const html = await res.text();
    const match = html.match(/<title[^>]*>([^<]*)<\/title>/i);
    if (match && match[1]) {
      const title = decodeHtmlEntities(match[1].trim());
      nameInput.value = title.slice(0, 120);
      item.name = nameInput.value;
      saveState();
      statusEl.textContent = '商品名を自動取得しました';
      setTimeout(() => (statusEl.textContent = ''), 2500);
    } else {
      statusEl.textContent = '';
    }
  } catch (e) {
    statusEl.textContent = '自動取得できませんでした（手入力してください）';
    setTimeout(() => (statusEl.textContent = ''), 3000);
  }
}

function decodeHtmlEntities(str) {
  const el = document.createElement('textarea');
  el.innerHTML = str;
  return el.value;
}

/* ---------------- 部屋追加ボタン ---------------- */

document.getElementById('addRoomBtn').addEventListener('click', () => {
  const name = prompt('部屋名を入力してください', '');
  if (name === null) return;
  addRoom(name.trim() || '新しい部屋');
});

/* ==========================================================
   PWA インストール導線
   ========================================================== */

let deferredInstallPrompt = null;
const installBtn = document.getElementById('installBtn');
const iosInstallHint = document.getElementById('iosInstallHint');
const iosHintClose = document.getElementById('iosHintClose');

function isStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  installBtn.classList.remove('hidden');
});

installBtn.addEventListener('click', async () => {
  if (!deferredInstallPrompt) return;
  deferredInstallPrompt.prompt();
  await deferredInstallPrompt.userChoice;
  deferredInstallPrompt = null;
  installBtn.classList.add('hidden');
});

window.addEventListener('appinstalled', () => {
  installBtn.classList.add('hidden');
});

(function maybeShowIosHint() {
  const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const dismissed = safeGet('iosInstallHintDismissed');
  if (isIos && !isStandalone() && !dismissed) {
    iosInstallHint.classList.remove('hidden');
  }
})();

iosHintClose.addEventListener('click', () => {
  iosInstallHint.classList.add('hidden');
  safeSet('iosInstallHintDismissed', '1');
});

/* ==========================================================
   Google ログイン & スプレッドシート連携
   ========================================================== */

const syncStatusText = document.getElementById('syncStatusText');
const syncTagDot = document.querySelector('.tag-dot');
const syncActions = document.getElementById('syncActions');
const googleSignInBtn = document.getElementById('googleSignInBtn');
const signedInInfo = document.getElementById('signedInInfo');
const userEmailEl = document.getElementById('userEmail');
const signOutBtn = document.getElementById('signOutBtn');
const sheetIdInput = document.getElementById('sheetIdInput');
const connectSheetBtn = document.getElementById('connectSheetBtn');
const createSheetBtn = document.getElementById('createSheetBtn');
const pushBtn = document.getElementById('pushBtn');
const pullBtn = document.getElementById('pullBtn');
const sheetLink = document.getElementById('sheetLink');

function isConfigured() {
  return window.APP_CONFIG &&
    APP_CONFIG.CLIENT_ID && !APP_CONFIG.CLIENT_ID.startsWith('YOUR_') &&
    APP_CONFIG.API_KEY && !APP_CONFIG.API_KEY.startsWith('YOUR_');
}

window.addEventListener('load', () => {
  render();

  if (!isConfigured()) {
    syncStatusText.textContent = '未設定 — config.js に Google の CLIENT_ID / API_KEY を設定すると同期できます';
    googleSignInBtn.disabled = true;
    return;
  }

  initGapi();
  initGis();
});

function initGapi() {
  const check = setInterval(() => {
    if (window.gapi) {
      clearInterval(check);
      gapi.load('client', async () => {
        await gapi.client.init({
          apiKey: APP_CONFIG.API_KEY,
          discoveryDocs: ['https://sheets.googleapis.com/$discovery/rest?version=v4'],
        });
        gapiReady = true;
      });
    }
  }, 100);
}

function initGis() {
  const check = setInterval(() => {
    if (window.google && google.accounts && google.accounts.oauth2) {
      clearInterval(check);
      tokenClient = google.accounts.oauth2.initTokenClient({
        client_id: APP_CONFIG.CLIENT_ID,
        scope: 'https://www.googleapis.com/auth/spreadsheets',
        callback: (resp) => {
          if (resp.error) {
            syncStatusText.textContent = 'ログインに失敗しました: ' + resp.error;
            return;
          }
          accessToken = resp.access_token;
          onSignedIn();
        },
      });
      gisReady = true;
    }
  }, 100);
}

googleSignInBtn.addEventListener('click', () => {
  if (!tokenClient) return;
  tokenClient.requestAccessToken({ prompt: 'consent' });
});

signOutBtn.addEventListener('click', () => {
  if (accessToken) {
    google.accounts.oauth2.revoke(accessToken, () => {});
  }
  accessToken = null;
  googleSignInBtn.classList.remove('hidden');
  signedInInfo.classList.add('hidden');
  syncActions.classList.add('hidden');
  pushBtn.disabled = true;
  pullBtn.disabled = true;
  syncTagDot.classList.remove('on');
  syncStatusText.textContent = '未接続 — ログインするとスプレッドシートと共有できます';
});

async function onSignedIn() {
  gapi.client.setToken({ access_token: accessToken });
  googleSignInBtn.classList.add('hidden');
  signedInInfo.classList.remove('hidden');
  syncActions.classList.remove('hidden');
  syncTagDot.classList.add('on');

  try {
    const info = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: 'Bearer ' + accessToken },
    }).then(r => r.json());
    userEmailEl.textContent = info.email || '';
  } catch (e) { /* ignore */ }

  if (currentSheetId) {
    sheetIdInput.value = currentSheetId;
    setConnected(currentSheetId);
    syncStatusText.textContent = '接続済み — 書き出し/読み込みができます';
  } else {
    syncStatusText.textContent = 'ログイン済み — 新規作成するか既存のシートIDを入力してください';
  }
}

function extractSheetId(input) {
  const m = input.match(/\/d\/([a-zA-Z0-9-_]+)/);
  return m ? m[1] : input.trim();
}

function setConnected(sheetId) {
  currentSheetId = sheetId;
  safeSet(SHEET_ID_KEY, sheetId);
  pushBtn.disabled = false;
  pullBtn.disabled = false;
  sheetLink.href = `https://docs.google.com/spreadsheets/d/${sheetId}/edit`;
  sheetLink.classList.remove('hidden');
  syncTagDot.classList.add('on');
}

connectSheetBtn.addEventListener('click', async () => {
  const raw = sheetIdInput.value.trim();
  if (!raw) { alert('スプレッドシートIDまたはURLを入力してください'); return; }
  const id = extractSheetId(raw);
  syncStatusText.textContent = '接続を確認しています…';
  try {
    await gapi.client.sheets.spreadsheets.get({ spreadsheetId: id });
    setConnected(id);
    syncStatusText.textContent = '接続済み — 書き出し/読み込みができます';
  } catch (e) {
    syncStatusText.textContent = '接続に失敗しました。IDやアクセス権限を確認してください';
  }
});

createSheetBtn.addEventListener('click', async () => {
  syncStatusText.textContent = 'スプレッドシートを作成しています…';
  try {
    const res = await gapi.client.sheets.spreadsheets.create({
      properties: { title: '部屋別買い物リスト' },
      sheets: [{ properties: { title: SHEET_TAB_NAME } }],
    });
    const id = res.result.spreadsheetId;
    setConnected(id);
    sheetIdInput.value = id;
    await pushToSheet();
    syncStatusText.textContent = '新規作成し、現在のデータを書き出しました';
  } catch (e) {
    console.error(e);
    syncStatusText.textContent = '作成に失敗しました';
  }
});

pushBtn.addEventListener('click', pushToSheet);
pullBtn.addEventListener('click', pullFromSheet);

async function pushToSheet() {
  if (!currentSheetId) return;
  syncStatusText.textContent = '書き出し中…';
  const rows = [SHEET_HEADER];
  state.rooms.forEach(room => {
    if (room.items.length === 0) {
      rows.push([room.name, '', '', '', '', '']);
    }
    room.items.forEach(item => {
      const subtotal = (Number(item.qty) || 0) * (Number(item.price) || 0);
      rows.push([room.name, item.name, item.url, item.qty, item.price, subtotal]);
    });
  });
  try {
    await gapi.client.sheets.spreadsheets.values.clear({
      spreadsheetId: currentSheetId, range: SHEET_TAB_NAME,
    });
    await gapi.client.sheets.spreadsheets.values.update({
      spreadsheetId: currentSheetId,
      range: `${SHEET_TAB_NAME}!A1`,
      valueInputOption: 'USER_ENTERED',
      resource: { values: rows },
    });
    syncStatusText.textContent = '書き出しが完了しました';
  } catch (e) {
    console.error(e);
    syncStatusText.textContent = '書き出しに失敗しました';
  }
}

async function pullFromSheet() {
  if (!currentSheetId) return;
  if (!confirm('スプレッドシートの内容でこの端末のデータを上書きします。よろしいですか？')) return;
  syncStatusText.textContent = '読み込み中…';
  try {
    const res = await gapi.client.sheets.spreadsheets.values.get({
      spreadsheetId: currentSheetId, range: SHEET_TAB_NAME,
    });
    const rows = res.result.values || [];
    const dataRows = rows.slice(1); // ヘッダーを除く
    const roomsMap = new Map();
    dataRows.forEach(r => {
      const [roomName, itemName, url, qty, price] = r;
      if (!roomName) return;
      if (!roomsMap.has(roomName)) {
        roomsMap.set(roomName, { id: uid(), name: roomName, items: [] });
      }
      if (itemName) {
        roomsMap.get(roomName).items.push({
          id: uid(), name: itemName || '', url: url || '',
          qty: Number(qty) || 0, price: Number(price) || 0,
        });
      }
    });
    state = { rooms: Array.from(roomsMap.values()) };
    saveState();
    render();
    syncStatusText.textContent = '読み込みが完了しました';
  } catch (e) {
    console.error(e);
    syncStatusText.textContent = '読み込みに失敗しました';
  }
}
