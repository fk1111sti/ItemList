/* ==========================================================
   部屋別買い物リスト — app.js
   - Android端末1台での利用を想定した、ローカル保存(localStorage)のみの
     シンプル版。外部サービス（Googleログイン等）への依存はなし。
   ========================================================== */

const STORAGE_KEY = 'roomShoppingList_v1';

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
   PWA インストール導線（Android / Chrome）
   ========================================================== */

let deferredInstallPrompt = null;
const installBtn = document.getElementById('installBtn');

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

/* ---------------- 初期表示 ---------------- */

render();
