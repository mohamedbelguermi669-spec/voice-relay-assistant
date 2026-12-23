// app.js — واجهة الهاتف: WebSocket + الصوت + الذاكرة المحلية + PWA

// ============================================================
// إعدادات الريليهات: عدّل الأسماء والغرف من هنا فقط
// ============================================================
const RELAYS = [
  { id: 1, name: 'إضاءة الصالة', nameEn: 'Living room light', room: 'الصالة', roomEn: 'Living room', icon: 'bulb' },
];

const ICONS = {
  bulb: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18h6"/><path d="M10 21h4"/><path d="M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1.1 2.1h4.8c.1-.9.5-1.6 1.1-2.1A6 6 0 0 0 12 3z"/></svg>`,
  heater: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3c1.8 2.2 2.8 3.9 2.8 5.6A2.8 2.8 0 0 1 12 11.4a2.8 2.8 0 0 1-2.8-2.8C9.2 6.9 10.2 5.2 12 3z"/><rect x="4" y="14" width="16" height="6" rx="2"/><path d="M8 17h8"/></svg>`,
  fan: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="2"/><path d="M12 10c0-3 1-6 3.2-6 1.5 0 2.3 1.3 2.3 2.5C17.5 8.5 15 10 12 10z"/><path d="M14 12c3 0 6 1 6 3.2 0 1.5-1.3 2.3-2.5 2.3-1.9 0-3.5-2.5-3.5-5.5z"/><path d="M12 14c0 3-1 6-3.2 6-1.5 0-2.3-1.3-2.3-2.5C6.5 15.5 9 14 12 14z"/><path d="M10 12c-3 0-6-1-6-3.2 0-1.5 1.3-2.3 2.5-2.3C8.5 6.5 10 9 10 12z"/></svg>`,
};

const KEYS = {
  token: 'sami.token',
  server: 'sami.server',
  deviceId: 'sami.deviceId',
  board: 'sami.board',
  history: 'sami.history',
  prefs: 'sami.prefs',
  lang: 'sami.lang',
  boardNames: 'sami.boardNames',
};

const HISTORY_LIMIT = 20;
const PREFS_LIMIT = 100;

// لغة المساعد: ar أو en
let lang = localStorage.getItem(KEYS.lang) === 'en' ? 'en' : 'ar';
const isEn = () => lang === 'en';
const t = (ar, en) => (lang === 'en' ? en : ar);
const relayName = (r) => (isEn() ? r.nameEn : r.name);
const relayRoom = (r) => (isEn() ? r.roomEn : r.room);

// ============================================================
// عناصر الصفحة
// ============================================================
const $ = (id) => document.getElementById(id);

const connPill = $('connPill');
const connText = $('connText');
const micBtn = $('micBtn');
const micHint = $('micHint');
const webVoiceBtn = $('webVoiceBtn');
const webVoiceStatus = $('webVoiceStatus');
const userEl = $('userText');
const aiEl = $('aiText');
const aiState = $('aiState');
const clearChatBtn = $('clearChatBtn');
const relayGrid = $('relayGrid');
const relaySummary = $('relaySummary');
const boardsList = $('boardsList');
const boardsSummary = $('boardsSummary');
const espDot = $('espDot');
const espText = $('espText');
const boardSelect = $('boardSelect');
const updatedText = $('updatedText');
const prefsBtn = $('prefsBtn');
const settingsBtn = $('settingsBtn');
const prefsModal = $('prefsModal');
const prefsList = $('prefsList');
const clearPrefsBtn = $('clearPrefsBtn');
const settingsModal = $('settingsModal');
const settingsError = $('settingsError');
const settingsDesc = $('settingsDesc');
const wifiDesc = $('wifiDesc');
const langSelect = $('langSelect');
const serverInput = $('serverInput');
const tokenInput = $('tokenInput');
const saveTokenBtn = $('saveTokenBtn');
const wifiBtn = $('wifiBtn');
const wifiModal = $('wifiModal');
const wifiBoardName = $('wifiBoardName');
const wifiStatus = $('wifiStatus');
const wifiSsidInput = $('wifiSsidInput');
const wifiPassInput = $('wifiPassInput');
const wifiSendBtn = $('wifiSendBtn');
const bleConnectBtn = $('bleConnectBtn');
const bleStatus = $('bleStatus');
const toastEl = $('toast');

// في تطبيق أندرويد (Capacitor) نستخدم الإضافة الأصلية SpeechPlugin،
// وفي المتصفح نستخدم SpeechRecognition.
const Cap = window.Capacitor;
const isNative = Boolean(Cap && typeof Cap.isNativePlatform === 'function' && Cap.isNativePlatform());
const nativeSpeech = isNative && Cap.Plugins && Cap.Plugins.Speech ? Cap.Plugins.Speech : null;
const SpeechRecognitionCtor = window.SpeechRecognition || window.webkitSpeechRecognition;
const supportsVoice = Boolean(nativeSpeech || SpeechRecognitionCtor);
function baseHint() {
  return supportsVoice
    ? t('اضغط على الميكروفون وقل أمرك', 'Tap the microphone and say your command')
    : t('الصوت غير مدعوم هنا — استخدم الأزرار', 'Voice is not supported here — use the buttons');
}

// أسماء مخصصة للوحات ESP32 (تُحفظ على الهاتف فقط)
function loadBoardNames() {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEYS.boardNames) || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out = {};
    for (const [id, name] of Object.entries(parsed)) {
      const clean = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 30);
      if (id && clean) out[id] = clean;
    }
    return out;
  } catch {
    return {};
  }
}

function saveBoardNames() {
  try {
    localStorage.setItem(KEYS.boardNames, JSON.stringify(boardNames));
  } catch {
    // تجاهل
  }
}

let boardNames = loadBoardNames();
const boardDisplayName = (id) => boardNames[id] || id;

// ============================================================
// الحالة العامة
// ============================================================
const state = {
  relays: RELAYS.map(() => false),
  esp32Online: false,
  esp32Count: 0,
  boards: [],
  board: localStorage.getItem(KEYS.board) || 'esp32-1',
  devices: {},
  onlineDevices: [],
  processing: false,
  listening: false,
  wsStatus: 'connecting', // connected | connecting | offline
};

let ws = null;
let reconnectTimer = null;
let reconnectAttempt = 0;
let tokenDialogShown = false;
let pendingAction = null;

// ============================================================
// التخزين المحلي: الرمز، رقم الجهاز، المحادثة، التفضيلات
// ============================================================
function getToken() {
  return localStorage.getItem(KEYS.token) || '';
}

// عنوان السيرفر: فارغ في المتصفح (نفس الأصل)، ويُضبط في تطبيق أندرويد
function getServerBase() {
  const raw = (localStorage.getItem(KEYS.server) || '').trim().replace(/\/+$/, '');
  return /^https?:\/\/[^\s/]+/i.test(raw) ? raw : '';
}

function apiUrl(url) {
  const base = getServerBase();
  if (!base || !url.startsWith('/')) return url;
  return base + url;
}

function getDeviceId() {
  let id = localStorage.getItem(KEYS.deviceId);
  if (!id) {
    id = 'phone-' + Math.random().toString(36).slice(2, 8);
    localStorage.setItem(KEYS.deviceId, id);
  }
  return id;
}

function loadHistory() {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEYS.history) || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string' && m.text.trim())
      .map((m) => ({ role: m.role, text: m.text.trim().slice(0, 600), ts: m.ts || Date.now() }))
      .slice(-HISTORY_LIMIT);
  } catch {
    return [];
  }
}

function saveHistory() {
  try {
    localStorage.setItem(KEYS.history, JSON.stringify(history.slice(-HISTORY_LIMIT)));
  } catch {
    // التخزين ممتلئ أو معطل
  }
}

let history = loadHistory();

// جلب آخر المحادثات المحفوظة على السيرفر (تظهر أيضاً من جهاز آخر أو بعد مسح المتصفح)
async function syncHistory() {
  try {
    const data = await api('/api/history');
    const serverItems = Array.isArray(data?.messages) ? data.messages : [];
    if (!serverItems.length) return;
    history = serverItems
      .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string' && m.text.trim())
      .map((m) => ({ role: m.role, text: m.text.trim().slice(0, 600), ts: Number(m.ts) || Date.now() }))
      .slice(-HISTORY_LIMIT);
    saveHistory();
    restoreBubble();
  } catch (err) {
    if (err.status === 401 && !tokenDialogShown) {
      tokenDialogShown = true;
      openSettings(t('رمز الدخول غير صحيح أو مفقود. أدخل رمز TOKEN للمتابعة.', 'The access token is wrong or missing. Enter the TOKEN to continue.'));
    }
  }
}

function pushHistory(role, text) {
  history.push({ role, text, ts: Date.now() });
  history = history.slice(-HISTORY_LIMIT);
  saveHistory();
}

function loadPrefs() {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEYS.prefs) || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((p) => p && typeof p.text === 'string' && p.text.trim())
      .map((p) => ({ id: p.id || null, text: p.text.trim().slice(0, 200), createdAt: p.createdAt || null }))
      .slice(0, PREFS_LIMIT);
  } catch {
    return [];
  }
}

function savePrefs() {
  try {
    localStorage.setItem(KEYS.prefs, JSON.stringify(prefs.slice(0, PREFS_LIMIT)));
  } catch {
    // تجاهل
  }
}

let prefs = loadPrefs();

function mergePrefs(items) {
  let changed = false;
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item.text !== 'string') continue;
    const text = item.text.replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!text) continue;
    const existing = prefs.find((p) => p.text === text);
    if (existing) {
      if (item.id && existing.id !== item.id) {
        existing.id = item.id;
        changed = true;
      }
    } else {
      prefs.push({ id: item.id || null, text, createdAt: item.createdAt || null });
      changed = true;
    }
  }
  if (changed) {
    prefs = prefs.slice(-PREFS_LIMIT);
    savePrefs();
    renderPrefs();
  }
}

// ============================================================
// طلبات REST
// ============================================================
async function api(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body) headers['content-type'] = 'application/json';
  const token = getToken();
  if (token) headers['x-token'] = token;
  const response = await fetch(apiUrl(url), { ...options, headers });
  let data = null;
  try {
    data = await response.json();
  } catch {
    // ليست JSON
  }
  if (!response.ok) {
    const error = new Error(data?.error || t(`خطأ ${response.status}`, `Error ${response.status}`));
    error.status = response.status;
    throw error;
  }
  return data;
}

// ============================================================
// WebSocket: اتصال، إعادة اتصال تلقائية، واستقبال الحالة
// ============================================================
function setConnStatus(status) {
  state.wsStatus = status;
  connPill.dataset.status = status;
  connText.textContent =
    status === 'connected'
      ? t('متصل', 'Connected')
      : status === 'connecting'
        ? t('جارٍ الاتصال', 'Connecting')
        : t('غير متصل', 'Offline');
}

function wsUrl() {
  const params = new URLSearchParams({ device: getDeviceId() });
  const token = getToken();
  if (token) params.set('token', token);

  const base = getServerBase();
  if (base) {
    try {
      const url = new URL(base);
      const wsProtocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      const prefix = url.pathname.replace(/\/+$/, '');
      return `${wsProtocol}//${url.host}${prefix}/ws/phone?${params.toString()}`;
    } catch {
      // تجاهل والعودة إلى نفس الأصل
    }
  }

  const protocol = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${protocol}://${location.host}/ws/phone?${params.toString()}`;
}

function connectWS() {
  clearTimeout(reconnectTimer);
  reconnectTimer = null;

  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

  // تطبيق أندرويد يحتاج عنوان السيرفر أولاً
  if (isNative && !getServerBase()) {
    setConnStatus('offline');
    return;
  }

  setConnStatus('connecting');

  let socket;
  try {
    socket = new WebSocket(wsUrl());
  } catch {
    scheduleReconnect();
    return;
  }
  ws = socket;

  socket.onopen = () => {
    if (ws !== socket) return;
    reconnectAttempt = 0;
    setConnStatus('connected');
    safeSend({ type: 'get' });
    if (pendingAction) {
      const action = pendingAction;
      pendingAction = null;
      executeAction(action);
    }
  };

  socket.onmessage = (event) => {
    if (ws !== socket) return;
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (msg && msg.type === 'state') applyServerState(msg);
    else if (msg && msg.type === 'wifi_result') handleWifiResult(msg);
  };

  socket.onclose = () => {
    if (ws !== socket) return;
    ws = null;
    scheduleReconnect();
  };

  socket.onerror = () => {
    try {
      socket.close();
    } catch {
      // تجاهل
    }
  };
}

function scheduleReconnect() {
  reconnectAttempt += 1;
  const offline = navigator.onLine === false || reconnectAttempt >= 4;
  setConnStatus(offline ? 'offline' : 'connecting');

  // إذا تكرر الفشل، تحقق هل السبب رمز الدخول
  if (reconnectAttempt === 2) checkAuthOnce();

  const delay = Math.min(15000, 800 * 2 ** Math.min(reconnectAttempt, 4));
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connectWS, delay);
}

function reconnectNow() {
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  reconnectAttempt = 0;
  if (ws) {
    const old = ws;
    ws = null;
    try {
      old.close();
    } catch {
      // تجاهل
    }
  }
  connectWS();
}

async function checkAuthOnce() {
  if (tokenDialogShown) return;
  try {
    await api('/api/preferences');
  } catch (err) {
    if (err.status === 401) {
      tokenDialogShown = true;
      openSettings(t('رمز الدخول غير صحيح أو مفقود. أدخل رمز TOKEN للمتابعة.', 'The access token is wrong or missing. Enter the TOKEN to continue.'));
    }
  }
}

function safeSend(payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function applyServerState(msg) {
  const devices = msg.devices && typeof msg.devices === 'object' ? msg.devices : null;
  const online = Array.isArray(msg.esp32Devices)
    ? msg.esp32Devices
    : msg.esp32Online
      ? ['esp32-1']
      : [];
  const known = Array.isArray(msg.knownDevices) ? msg.knownDevices : [];
  state.onlineDevices = online;
  state.esp32Count = online.length;

  if (devices) {
    state.devices = devices;
    const ids = [...new Set([...known, ...Object.keys(devices), ...online])].filter(Boolean).sort();
    if (ids.length && !ids.includes(state.board)) {
      state.board = ids[0];
      localStorage.setItem(KEYS.board, state.board);
    }
    state.boards = ids;
  }

  const current = devices ? devices[state.board] : null;
  if (current && Array.isArray(current.relays) && current.relays.length >= RELAYS.length) {
    state.relays = current.relays.slice(0, RELAYS.length).map(Boolean);
  } else if (Array.isArray(msg.relays) && msg.relays.length >= RELAYS.length && state.board === 'esp32-1') {
    state.relays = msg.relays.slice(0, RELAYS.length).map(Boolean);
  }

  state.esp32Online = online.includes(state.board);
  updateRelayCards();
  renderBoardSelect();
  renderBoards();
  updateEspUI(current?.updatedAt || msg.updatedAt);
}

// ============================================================
// عرض الريليهات
// ============================================================
function buildRelayCards() {
  relayGrid.innerHTML = '';
  for (const relay of RELAYS) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'relay-card glass';
    card.dataset.relay = String(relay.id);
    card.setAttribute('aria-pressed', 'false');
    card.setAttribute('aria-label', `${relayName(relay)} — ${relayRoom(relay)}`);

    const top = document.createElement('span');
    top.className = 'relay-top';
    const icon = document.createElement('span');
    icon.className = 'relay-icon';
    icon.innerHTML = ICONS[relay.icon] || ICONS.bulb;
    const led = document.createElement('span');
    led.className = 'relay-led';
    top.append(icon, led);

    const name = document.createElement('span');
    name.className = 'relay-name';
    name.textContent = relayName(relay);
    const room = document.createElement('span');
    room.className = 'relay-room';
    room.textContent = relayRoom(relay);

    const bottom = document.createElement('span');
    bottom.className = 'relay-bottom';
    const sw = document.createElement('span');
    sw.className = 'switch';
    const knob = document.createElement('span');
    knob.className = 'knob';
    sw.appendChild(knob);
    const status = document.createElement('span');
    status.className = 'relay-state';
    bottom.append(sw, status);

    card.append(top, name, room, bottom);
    relayGrid.appendChild(card);
  }
  updateRelayCards();
}

function updateRelayCards() {
  const cards = relayGrid.querySelectorAll('[data-relay]');
  cards.forEach((card) => {
    const id = Number(card.dataset.relay);
    const on = Boolean(state.relays[id - 1]);
    card.classList.toggle('on', on);
    card.setAttribute('aria-pressed', String(on));
    const sw = card.querySelector('.switch');
    if (sw) sw.classList.toggle('on', on);
    const status = card.querySelector('.relay-state');
    if (status) status.textContent = on ? t('قيد التشغيل', 'On') : t('متوقف', 'Off');
  });
  const onCount = state.relays.filter(Boolean).length;
  relaySummary.textContent = t(`${onCount} من ${RELAYS.length} قيد التشغيل`, `${onCount} of ${RELAYS.length} on`);
}

function renderBoardSelect() {
  if (!boardSelect) return;
  const ids = state.boards.length ? state.boards : [state.board];
  boardSelect.innerHTML = '';
  for (const id of ids) {
    const opt = document.createElement('option');
    opt.value = id;
    const online = state.onlineDevices.includes(id);
    opt.textContent = `${boardDisplayName(id)} — ${online ? t('متصل', 'connected') : t('غير متصل', 'offline')}`;
    boardSelect.appendChild(opt);
  }
  boardSelect.value = state.board;
}

function updateWifiBoardName() {
  const el = document.getElementById('wifiBoardName');
  if (el) el.textContent = boardDisplayName(state.board);
}

// اختيار لوحة ESP32 وتحديث الريليه والأزرار
function selectBoard(id) {
  const next = id || 'esp32-1';
  state.board = next;
  localStorage.setItem(KEYS.board, next);
  const current = state.devices[next];
  if (current && Array.isArray(current.relays)) {
    state.relays = current.relays.slice(0, RELAYS.length).map(Boolean);
  } else {
    state.relays = RELAYS.map(() => false);
  }
  state.esp32Online = state.onlineDevices.includes(next);
  updateRelayCards();
  renderBoardSelect();
  renderBoards();
  updateWifiBoardName();
  updateEspUI(current?.updatedAt || null);
  if (ws && ws.readyState === WebSocket.OPEN) safeSend({ type: 'get', board: next });
}

// لوحة ESP32 على الصفحة: تعرض كل اللوحات المتاحة مع إمكانية تسميتها
function renderBoards() {
  if (!boardsList) return;
  const ids = state.boards.length ? state.boards : [state.board];
  const onlineCount = ids.filter((id) => state.onlineDevices.includes(id)).length;
  if (boardsSummary) {
    boardsSummary.textContent = t(`${onlineCount} من ${ids.length} متصلة`, `${onlineCount} of ${ids.length} online`);
  }
  boardsList.innerHTML = '';
  if (!state.boards.length) {
    const empty = document.createElement('div');
    empty.className = 'board-empty glass';
    empty.textContent = t('لا توجد لوحات ESP32 متصلة بعد', 'No ESP32 boards connected yet');
    boardsList.appendChild(empty);
    return;
  }
  for (const id of ids) {
    const online = state.onlineDevices.includes(id);
    const active = id === state.board;
    const row = document.createElement('div');
    row.className = `board-item glass${active ? ' active' : ''}`;
    row.dataset.board = id;

    const dot = document.createElement('span');
    dot.className = `dot ${online ? 'online' : 'offline'}`;

    const main = document.createElement('div');
    main.className = 'board-main';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'board-name-input';
    input.maxLength = 30;
    input.dir = 'auto';
    input.value = boardDisplayName(id);
    input.setAttribute('aria-label', t('اسم اللوحة', 'Board name'));
    input.title = t(`اسم مخصص للوحة ${id}`, `Custom name for board ${id}`);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') input.blur();
      if (event.key === 'Escape') {
        input.value = boardDisplayName(id);
        input.blur();
      }
    });
    const commitName = () => {
      const clean = input.value.replace(/\s+/g, ' ').trim().slice(0, 30);
      const nextName = !clean || clean === id ? '' : clean;
      if ((boardNames[id] || '') === nextName) {
        input.value = boardDisplayName(id);
        return;
      }
      if (nextName) boardNames[id] = nextName;
      else delete boardNames[id];
      saveBoardNames();
      input.value = boardDisplayName(id);
      renderBoardSelect();
      updateWifiBoardName();
      toast(t('تم حفظ اسم اللوحة', 'Board name saved'));
    };
    input.addEventListener('change', commitName);
    input.addEventListener('blur', commitName);

    const idLabel = document.createElement('span');
    idLabel.className = 'board-id';
    idLabel.textContent = id;
    main.append(input, idLabel);

    const pick = document.createElement('button');
    pick.type = 'button';
    pick.className = 'board-pick';
    pick.textContent = active ? t('محددة', 'Selected') : t('اختيار', 'Select');
    pick.setAttribute('aria-pressed', String(active));
    pick.addEventListener('click', () => {
      if (id !== state.board) selectBoard(id);
    });

    row.append(dot, main, pick);
    boardsList.appendChild(row);
  }
}

let lastEspUpdate = null;
function updateEspUI(updatedAt) {
  espDot.classList.toggle('online', state.esp32Online);
  espDot.classList.toggle('offline', !state.esp32Online);
  espText.textContent = state.esp32Online ? t('متصل', 'Connected') : t('غير متصل', 'Offline');
  if (updatedAt) lastEspUpdate = updatedAt;
  if (lastEspUpdate) {
    const date = new Date(lastEspUpdate);
    if (!Number.isNaN(date.getTime())) {
      const time = date.toLocaleTimeString(isEn() ? 'en-US' : 'ar-SA', { hour: '2-digit', minute: '2-digit' });
      updatedText.textContent = t(`آخر تحديث ${time}`, `Updated ${time}`);
    }
  }
}

function stateSummary() {
  return RELAYS.map(
    (r) => `${relayName(r)} ${state.relays[r.id - 1] ? t('قيد التشغيل', 'on') : t('متوقف', 'off')}`,
  ).join(t('، ', ', '));
}

// ============================================================
// فقاعة النص والإشعارات
// ============================================================
function setBubble(userText, aiText) {
  if (userText !== undefined && userText !== null) userEl.textContent = userText;
  if (aiText !== undefined && aiText !== null) aiEl.textContent = aiText;
}

function restoreBubble() {
  if (!history.length) return;
  const lastAssistant = [...history].reverse().find((m) => m.role === 'assistant');
  const lastUser = [...history].reverse().find((m) => m.role === 'user');
  if (lastUser && lastAssistant) setBubble(lastUser.text, lastAssistant.text);
}

let toastTimer = null;
function toast(message) {
  if (!message) return;
  toastEl.textContent = message;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 3200);
}

// ============================================================
// النطق بالعربية
// ============================================================
// كشف عاطفة بسيطة من النص لضبط نبرة الصوت
function detectEmotion(text) {
  const s = String(text || '');
  if (/خط[أا]|تعذّر|تعذر|فشل|خطأ|غير متصل|لم أفهم|لم أسمع|\b(error|failed|cannot|offline|did not understand)\b/i.test(s)) {
    return { pitch: 0.85, rate: 0.9 };
  }
  if (/تم |نجح|شكرا|مرحبا|أهلا|جاهز|\b(done|turned on|turned off|thanks|hello|ready)\b/i.test(s)) {
    return { pitch: 1.15, rate: 1.05 };
  }
  if (/؟|\?/.test(s)) return { pitch: 1.05, rate: 1.0 };
  return { pitch: 1.0, rate: 1.0 };
}

// تمكين الصوت على الأجهزة (خاصة iOS/Android) عبر نطق فارغ عند أول تفاعل
let speechUnlocked = false;
function unlockSpeech() {
  if (speechUnlocked || !('speechSynthesis' in window)) return;
  try {
    const u = new SpeechSynthesisUtterance('');
    u.volume = 0;
    window.speechSynthesis.speak(u);
    speechUnlocked = true;
  } catch {
    // تجاهل
  }
}

// صوت واحد يعمل في الوقت نفسه
let activeAudio = null;
let activeAudioUrl = null;
let speakSeq = 0;

function stopAudio() {
  if (activeAudio) {
    try {
      activeAudio.pause();
    } catch {
      // تجاهل
    }
    activeAudio = null;
  }
  if (activeAudioUrl) {
    try {
      URL.revokeObjectURL(activeAudioUrl);
    } catch {
      // تجاهل
    }
    activeAudioUrl = null;
  }
  try {
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  } catch {
    // تجاهل
  }
}

// 1) صوت عصبي طبيعي من السيرفر (Edge TTS) — الخيار الافتراضي
// يعيد { ok: true } أو { ok: false, reason } لمعرفة سبب الفشل
async function speakFromServer(text, emo, seq) {
  let res;
  try {
    const token = getToken();
    const url = apiUrl(
      `/api/tts?text=${encodeURIComponent(text)}&pitch=${encodeURIComponent(emo.pitch)}&rate=${encodeURIComponent(emo.rate)}&lang=${lang}${token ? `&token=${encodeURIComponent(token)}` : ''}`,
    );
    res = await fetch(url);
  } catch {
    return { ok: false, reason: 'network' };
  }
  if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
  try {
    const blob = await res.blob();
    if (seq !== speakSeq) return { ok: false, reason: 'superseded' };
    if (!blob.size) return { ok: false, reason: 'empty' };
    const objUrl = URL.createObjectURL(blob);
    const audio = new Audio(objUrl);
    activeAudio = audio;
    activeAudioUrl = objUrl;
    await audio.play();
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: (err && err.name) || 'play' };
  }
}

// 2) نطق محلي احتياطي (أندرويد أو المتصفح) عند تعذر صوت السيرفر
function speakLocal(text, emo) {
  const speechLang = isEn() ? 'en-US' : 'ar-SA';
  if (nativeSpeech) {
    try {
      const result = nativeSpeech.speak({ text, language: speechLang, pitch: emo.pitch, rate: emo.rate });
      if (result && typeof result.catch === 'function') result.catch(() => {});
      return;
    } catch {
      // المتابعة إلى speechSynthesis
    }
  }
  if (!('speechSynthesis' in window)) return;
  try {
    const synth = window.speechSynthesis;
    synth.resume();
    const voices = synth.getVoices() || [];
    const voice = isEn()
      ? voices.find((v) => /^en[-_]US/i.test(v.lang || '')) || voices.find((v) => /^en([-_]|$)/i.test(v.lang || ''))
      : voices.find((v) => /^ar([-_]|$)/i.test(v.lang || '')) || voices.find((v) => /arab/i.test(v.name || ''));
    if (!voice) return;
    synth.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = voice.lang || speechLang;
    utterance.voice = voice;
    utterance.rate = emo.rate;
    utterance.pitch = emo.pitch;
    utterance.volume = 1;
    synth.speak(utterance);
  } catch {
    // تجاهل
  }
}

function speak(text, emotion) {
  if (!text) return;
  const emo = emotion || detectEmotion(text);
  const seq = ++speakSeq;
  stopAudio();
  speakFromServer(text, emo, seq).then((r) => {
    if (seq !== speakSeq) return;
    if (r.ok) return;
    if (r.reason !== 'superseded') {
      console.warn('[tts] server voice failed:', r.reason);
      toast(t(`صوت السيرفر غير متاح (${r.reason}) — أستخدم الصوت المحلي`, `Server voice is unavailable (${r.reason}) — using local voice`));
    }
    speakLocal(text, emo);
  });
}

if ('speechSynthesis' in window) {
  try {
    window.speechSynthesis.getVoices();
    window.speechSynthesis.addEventListener?.('voiceschanged', () => window.speechSynthesis.getVoices());
  } catch {
    // تجاهل
  }
}

// ============================================================
// التعرف على الصوت (SpeechRecognition عربي)
// ============================================================
let recognition = null;
let recognitionFailed = false;

function updateMicHint() {
  if (!supportsVoice) {
    micHint.textContent = baseHint();
    return;
  }
  if (state.listening) micHint.textContent = t('أستمع إليك... اضغط مرة أخرى للإيقاف', 'Listening... tap again to stop');
  else if (state.processing) micHint.textContent = t('جارٍ فهم الأمر...', 'Understanding...');
  else micHint.textContent = baseHint();
}

function setListeningUI(on) {
  state.listening = on;
  micBtn.classList.toggle('listening', on);
  micBtn.setAttribute('aria-pressed', String(on));
  updateMicHint();
}

function showVoiceUnsupported() {
  const message = t(
    'التعرّف على الصوت غير مدعوم في هذا المتصفح. استخدم أزرار الريليهات والأوامر السريعة، أو افتح الصفحة في Chrome على أندرويد.',
    'Speech recognition is not supported in this browser. Use the relay buttons and quick commands, or open the page in Chrome on Android.',
  );
  setBubble('—', message);
  aiState.textContent = '';
  toast(t('التعرّف على الصوت غير مدعوم في هذا المتصفح', 'Speech recognition is not supported in this browser'));
  speak(message);
}

function stopListening() {
  if (nativeSpeech) {
    try {
      nativeSpeech.stop();
    } catch {
      // تجاهل
    }
    return;
  }
  try {
    recognition?.stop();
  } catch {
    // تجاهل
  }
}

function listeningLabel() {
  return t('جارٍ الاستماع...', 'Listening...');
}

function startNativeListening() {
  recognitionFailed = false;
  setListeningUI(true);
  aiState.textContent = t('أستمع...', 'Listening...');
  setBubble(listeningLabel(), '...');

  Promise.resolve()
    .then(() => nativeSpeech.listen({ language: isEn() ? 'en-US' : 'ar-SA' }))
    .then((result) => {
      setListeningUI(false);
      aiState.textContent = '';
      const text = String(result?.text || '').trim();
      const error = String(result?.error || '');
      if (error === 'aborted') {
        if (userEl.textContent === listeningLabel()) userEl.textContent = '';
        return;
      }
      if (text) {
        handleUserCommand(text);
        return;
      }
      const message = result?.message || t('لم أسمع أمراً واضحاً. اضغط الميكروفون وتحدّث مرة أخرى.', 'I did not hear a clear command. Tap the microphone and speak again.');
      if (userEl.textContent === listeningLabel()) userEl.textContent = '';
      aiEl.textContent = message;
      toast(message);
    })
    .catch(() => {
      setListeningUI(false);
      aiState.textContent = '';
      if (userEl.textContent === listeningLabel()) userEl.textContent = '';
      const message = t('تعذّر تشغيل الميكروفون. حاول مرة أخرى.', 'Could not start the microphone. Try again.');
      aiEl.textContent = message;
      toast(message);
    });
}

function startListening() {
  if (nativeSpeech) {
    startNativeListening();
    return;
  }
  recognitionFailed = false;
  let rec;
  try {
    rec = new SpeechRecognitionCtor();
  } catch {
    aiEl.textContent = t('تعذّر تشغيل الميكروفون في هذا المتصفح.', 'Could not start the microphone in this browser.');
    return;
  }
  recognition = rec;
  rec.lang = isEn() ? 'en-US' : 'ar-SA';
  rec.interimResults = true;
  rec.continuous = false;
  rec.maxAlternatives = 1;

  let finalText = '';

  rec.onstart = () => {
    setListeningUI(true);
    aiState.textContent = t('أستمع...', 'Listening...');
    setBubble(listeningLabel(), '...');
  };

  rec.onresult = (event) => {
    let interim = '';
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const transcript = event.results[i][0]?.transcript || '';
      if (event.results[i].isFinal) finalText += transcript;
      else interim += transcript;
    }
    const shown = (finalText + interim).trim();
    if (shown) userEl.textContent = shown;
  };

  rec.onerror = (event) => {
    const code = event.error || '';
    if (code === 'aborted') return;
    recognitionFailed = true;
    const messages = {
      'not-allowed': t('لم يُسمح باستخدام الميكروفون. اسمح بالوصول من إعدادات المتصفح ثم أعد المحاولة.', 'Microphone access is not allowed. Allow it from the browser settings and try again.'),
      'service-not-allowed': t('خدمة التعرّف على الصوت غير مسموحة في هذا المتصفح.', 'Speech recognition service is not allowed in this browser.'),
      'no-speech': t('لم أسمع أي صوت. اضغط الميكروفون وحاول مرة أخرى.', 'I did not hear any sound. Tap the microphone and try again.'),
      'audio-capture': t('لا يوجد ميكروفون متاح على هذا الجهاز.', 'No microphone is available on this device.'),
      network: t('خدمة التعرّف على الصوت تحتاج اتصالاً بالإنترنت.', 'Speech recognition needs an internet connection.'),
    };
    const message = messages[code] || t('تعذّر التعرّف على الصوت. حاول مرة أخرى.', 'Speech recognition failed. Try again.');
    aiEl.textContent = message;
    aiState.textContent = '';
    toast(message);
  };

  rec.onend = () => {
    if (recognition === rec) recognition = null;
    setListeningUI(false);
    aiState.textContent = '';
    if (recognitionFailed) {
      if (userEl.textContent === listeningLabel()) userEl.textContent = '';
      return;
    }
    const text = finalText.trim();
    if (text) {
      handleUserCommand(text);
    } else {
      if (userEl.textContent === listeningLabel()) userEl.textContent = '';
      aiEl.textContent = t('لم أسمع أمراً واضحاً. اضغط الميكروفون وتحدّث مرة أخرى.', 'I did not hear a clear command. Tap the microphone and speak again.');
    }
  };

  try {
    rec.start();
  } catch {
    recognition = null;
    aiEl.textContent = t('تعذّر بدء الاستماع. حاول مرة أخرى.', 'Could not start listening. Try again.');
  }
}

micBtn.addEventListener('click', () => {
  unlockSpeech();
  if (!supportsVoice) {
    showVoiceUnsupported();
    return;
  }
  if (state.listening) {
    stopListening();
    return;
  }
  if (state.processing) {
    toast(t('انتظر لحظة...', 'Please wait...'));
    return;
  }
  startListening();
});

// ============================================================
// تنفيذ الأوامر عبر WebSocket
// ============================================================
function executeAction(action) {
  if (!action || !action.type || action.type === 'none') return false;
  const board = action.board || state.board;
  if (action.type === 'set') {
    return safeSend({ type: 'set', relay: Number(action.relay), state: Boolean(action.state), board });
  }
  if (action.type === 'toggle') return safeSend({ type: 'toggle', relay: Number(action.relay), board });
  if (action.type === 'all') return safeSend({ type: 'all', state: Boolean(action.state), board });
  if (action.type === 'get') return safeSend({ type: 'get', board });
  return false;
}

async function handleUserCommand(text) {
  const clean = String(text || '').trim();
  if (!clean || state.processing) return;

  state.processing = true;
  updateMicHint();
  aiState.textContent = t('يفكّر...', 'Thinking...');
  setBubble(clean, '...');

  const priorHistory = history.slice(-HISTORY_LIMIT);
  pushHistory('user', clean);

  let reply = t('حدث خطأ غير متوقع.', 'An unexpected error occurred.');
  let ok = false;

  try {
    const data = await api('/api/ai', {
      method: 'POST',
      body: JSON.stringify({
        text: clean,
        history: priorHistory,
        board: state.board,
        lang,
        labels: RELAYS.map((r) => ({ id: r.id, name: relayName(r), room: relayRoom(r) })),
        preferences: prefs.map((p) => p.text),
      }),
    });

    reply = String(data?.reply || '').trim() || t('تم.', 'Done.');
    if (Array.isArray(data?.addedPreferences) && data.addedPreferences.length) {
      mergePrefs(data.addedPreferences);
    }
    if (Array.isArray(data?.removedPreferences) && data.removedPreferences.length) {
      const removedTexts = data.removedPreferences.map((t) => String(t).trim());
      prefs = prefs.filter((p) => !removedTexts.some((t) => p.text === t || p.text.includes(t) || t.includes(p.text)));
      savePrefs();
      renderPrefs();
    }

    const actions = Array.isArray(data?.actions) && data.actions.length ? data.actions : data?.action ? [data.action] : [];
    for (const action of actions) {
      if (!action || !action.type || action.type === 'none') continue;
      const scoped = { ...action, board: state.board };
      if (!executeAction(scoped)) {
        reply = t(
          'الأمر جاهز لكن الاتصال بالسيرفر انقطع. سأرسله تلقائياً عند عودة الاتصال.',
          'The command is ready, but the server connection dropped. I will send it when the connection returns.',
        );
        pendingAction = scoped;
        break;
      }
    }
    ok = true;
  } catch (err) {
    if (err.status === 401) {
      reply = t('رمز الدخول غير صحيح. افتح الإعدادات وأدخل رمز TOKEN.', 'The access token is wrong. Open settings and enter the TOKEN.');
      tokenDialogShown = true;
      openSettings(t('رمز الدخول غير صحيح أو مفقود. أدخل رمز TOKEN للمتابعة.', 'The access token is wrong or missing. Enter the TOKEN to continue.'));
    } else {
      reply = t(
        'تعذّر الوصول إلى المساعد. تحقق من اتصالك بالإنترنت ثم حاول مرة أخرى.',
        'Could not reach the assistant. Check your internet connection and try again.',
      );
    }
  }

  state.processing = false;
  setBubble(clean, reply);
  aiState.textContent = '';
  updateMicHint();
  pushHistory('assistant', reply);
  if (ok || reply) speak(reply);

  if (pendingAction && ws && ws.readyState === WebSocket.OPEN) {
    const action = pendingAction;
    pendingAction = null;
    executeAction(action);
  }
}

// ============================================================
// أحداث الريليهات والأوامر السريعة
// ============================================================
relayGrid.addEventListener('click', (event) => {
  const card = event.target.closest('[data-relay]');
  if (!card) return;
  const id = Number(card.dataset.relay);
  if (!id || state.relays[id - 1] === undefined) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    toast(t('غير متصل بالسيرفر، انتظر إعادة الاتصال', 'Not connected to the server. Wait for reconnection'));
    return;
  }
  // تحديث متفائل ثم تأكيد من السيرفر
  state.relays[id - 1] = !state.relays[id - 1];
  updateRelayCards();
  if (!safeSend({ type: 'toggle', relay: id, board: state.board })) {
    state.relays[id - 1] = !state.relays[id - 1];
    updateRelayCards();
    toast(t('تعذّر إرسال الأمر. حاول مرة أخرى', 'Could not send the command. Try again'));
  }
});

document.querySelectorAll('[data-quick]').forEach((button) => {
  button.addEventListener('click', () => quickCommand(button.dataset.quick));
});

function quickCommand(kind) {
  unlockSpeech();
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    toast(t('غير متصل بالسيرفر، انتظر إعادة الاتصال', 'Not connected to the server. Wait for reconnection'));
    return;
  }
  let userText = '';
  let reply = '';
  let action = null;

  const mainName = relayName(RELAYS[0]);
  if (kind === 'on') {
    userText = t(`شغّل ${mainName}`, `Turn on ${mainName}`);
    reply = t(`تم تشغيل ${mainName}.`, `Turned on ${mainName}.`);
    action = { type: 'set', relay: 1, state: true, board: state.board };
  } else if (kind === 'off') {
    userText = t(`أطفئ ${mainName}`, `Turn off ${mainName}`);
    reply = t(`تم إطفاء ${mainName}.`, `Turned off ${mainName}.`);
    action = { type: 'set', relay: 1, state: false, board: state.board };
  } else if (kind === 'status') {
    userText = t('ما الحالة؟', 'What is the status?');
    reply = t(`الحالة الحالية: ${stateSummary()}.`, `Current state: ${stateSummary()}.`);
    action = { type: 'get', board: state.board };
  } else {
    return;
  }

  if (!safeSend(action)) {
    toast(t('تعذّر إرسال الأمر. حاول مرة أخرى', 'Could not send the command. Try again'));
    return;
  }

  if (kind !== 'status') {
    state.relays[0] = action.state;
    updateRelayCards();
  }

  setBubble(userText, reply);
  pushHistory('user', userText);
  pushHistory('assistant', reply);
  speak(reply);
}

// ============================================================
// اختيار لوحة ESP32 (كل لوحة لها حالة مستقلة)
// ============================================================
if (boardSelect) {
  boardSelect.addEventListener('change', () => selectBoard(boardSelect.value));
}

// ============================================================
// المحادثة: مسح
// ============================================================
clearChatBtn.addEventListener('click', async () => {
  history = [];
  saveHistory();
  setBubble(
    t('قل: شغّل الإضاءة', 'Say: turn on the light'),
    t('تم مسح المحادثة. أنا جاهز لأمر جديد.', 'Chat cleared. I am ready for a new command.'),
  );
  aiState.textContent = '';
  try {
    await api('/api/history', { method: 'DELETE' });
  } catch (err) {
    if (err.status === 401) {
      tokenDialogShown = true;
      openSettings(t('رمز الدخول غير صحيح أو مفقود. أدخل رمز TOKEN للمتابعة.', 'The access token is wrong or missing. Enter the TOKEN to continue.'));
      return;
    }
  }
  toast(t('تم مسح المحادثة', 'Chat cleared'));
});

// ============================================================
// التفضيلات: عرض، حذف، مزامنة مع السيرفر
// ============================================================
function renderPrefs() {
  prefsList.innerHTML = '';
  if (!prefs.length) {
    const empty = document.createElement('li');
    empty.className = 'prefs-empty';
    empty.textContent = t(
      'لا توجد تفضيلات محفوظة بعد. قل مثلاً: الريليه اسمه إضاءة المدخل.',
      'No saved preferences yet. Say for example: relay 1 is the entrance light.',
    );
    prefsList.appendChild(empty);
    clearPrefsBtn.hidden = true;
    return;
  }
  clearPrefsBtn.hidden = false;
  for (const item of prefs) {
    const li = document.createElement('li');
    li.className = 'pref-item';

    const text = document.createElement('span');
    text.className = 'pref-text';
    text.textContent = item.text;

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'pref-del';
    del.textContent = t('حذف', 'Delete');
    del.setAttribute('aria-label', t(`حذف التفضيل: ${item.text}`, `Delete preference: ${item.text}`));
    del.addEventListener('click', () => deletePref(item));

    li.append(text, del);
    prefsList.appendChild(li);
  }
}

async function deletePref(item) {
  if (item.id) {
    try {
      await api(`/api/preferences/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
    } catch (err) {
      if (err.status === 401) {
        tokenDialogShown = true;
        openSettings(t('رمز الدخول غير صحيح أو مفقود. أدخل رمز TOKEN للمتابعة.', 'The access token is wrong or missing. Enter the TOKEN to continue.'));
        return;
      }
      // السيرفر غير متاح: نحذف محلياً وسيُزامن لاحقاً
    }
  }
  prefs = prefs.filter((p) => p.text !== item.text);
  savePrefs();
  renderPrefs();
  toast(t('تم حذف التفضيل', 'Preference deleted'));
}

clearPrefsBtn.addEventListener('click', async () => {
  try {
    await api('/api/preferences', { method: 'DELETE' });
  } catch (err) {
    if (err.status === 401) {
      tokenDialogShown = true;
      openSettings(t('رمز الدخول غير صحيح أو مفقود. أدخل رمز TOKEN للمتابعة.', 'The access token is wrong or missing. Enter the TOKEN to continue.'));
      return;
    }
  }
  prefs = [];
  savePrefs();
  renderPrefs();
  toast(t('تم حذف كل التفضيلات', 'All preferences deleted'));
});

async function syncPreferences() {
  try {
    const data = await api('/api/preferences');
    const serverItems = Array.isArray(data?.preferences) ? data.preferences : [];
    mergePrefs(serverItems);
    // ارفع التفضيلات المحلية التي لا تملك معرّفاً من السيرفر بعد
    for (const item of [...prefs]) {
      if (item.id) continue;
      try {
        const added = await api('/api/preferences', {
          method: 'POST',
          body: JSON.stringify({ text: item.text }),
        });
        if (added?.item) mergePrefs([added.item]);
      } catch (err) {
        if (err.status === 401) break;
      }
    }
  } catch (err) {
    if (err.status === 401 && !tokenDialogShown) {
      tokenDialogShown = true;
      openSettings(t('رمز الدخول غير صحيح أو مفقود. أدخل رمز TOKEN للمتابعة.', 'The access token is wrong or missing. Enter the TOKEN to continue.'));
    }
  }
}

// ============================================================
// النوافذ المنبثقة
// ============================================================
function openModal(modal) {
  modal.hidden = false;
}

function closeModal(modal) {
  modal.hidden = true;
}

function openSettings(message) {
  settingsError.textContent = message || '';
  settingsError.hidden = !message;
  openModal(settingsModal);
}

prefsBtn.addEventListener('click', () => {
  renderPrefs();
  openModal(prefsModal);
});

settingsBtn.addEventListener('click', () => openSettings(''));

[prefsModal, settingsModal, wifiModal].forEach((modal) => {
  modal.addEventListener('click', (event) => {
    if (event.target.closest('[data-close]')) closeModal(modal);
  });
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    closeModal(prefsModal);
    closeModal(settingsModal);
    closeModal(wifiModal);
  }
});

saveTokenBtn.addEventListener('click', () => {
  settingsError.hidden = true;
  tokenDialogShown = false;
  closeModal(settingsModal);
});

// ============================================================
// تغيير شبكة الواي فاي من الموقع
// ============================================================
function showWifiStatus(message, ok) {
  wifiStatus.textContent = message || '';
  wifiStatus.hidden = !message;
  wifiStatus.className = ok ? 'form-status ok' : 'form-status err';
}

function handleWifiResult(msg) {
  if (msg.board && msg.board !== state.board) return;
  const message = msg.message || (msg.ok ? t('تم الإرسال', 'Sent') : t('تعذّر تغيير الشبكة', 'Could not change the network'));
  showWifiStatus(message, Boolean(msg.ok));
  toast(message);
}

function openWifiModal() {
  wifiSsidInput.value = '';
  wifiPassInput.value = '';
  showWifiStatus('', true);
  showBleStatus('', true);
  updateWifiBoardName();
  openModal(wifiModal);
}

wifiBtn.addEventListener('click', openWifiModal);

function readWifiInputs() {
  const ssid = wifiSsidInput.value.trim();
  const password = wifiPassInput.value;
  if (!ssid) {
    showWifiStatus(t('أدخل اسم الشبكة الجديدة', 'Enter the new network name'), false);
    wifiSsidInput.focus();
    return null;
  }
  if (password.length > 0 && password.length < 8) {
    showWifiStatus(
      t(
        'كلمة مرور الواي فاي يجب أن تكون 8 أحرف على الأقل، أو اتركها فارغة لشبكة مفتوحة',
        'The Wi-Fi password must be at least 8 characters, or leave it empty for an open network',
      ),
      false,
    );
    return null;
  }
  return { ssid, password };
}

wifiSendBtn.addEventListener('click', () => {
  const data = readWifiInputs();
  if (!data) return;
  const { ssid, password } = data;
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    showWifiStatus(t('غير متصل بالسيرفر. انتظر عودة الاتصال ثم أعد المحاولة.', 'Not connected to the server. Wait for reconnection and try again.'), false);
    return;
  }
  showWifiStatus(t('جارٍ إرسال البيانات إلى اللوحة...', 'Sending data to the board...'), true);
  if (!safeSend({ type: 'wifi', board: state.board, ssid, password })) {
    showWifiStatus(t('تعذّر إرسال الأمر. حاول مرة أخرى.', 'Could not send the command. Try again.'), false);
    return;
  }
  wifiPassInput.value = '';
});

wifiPassInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') wifiSendBtn.click();
});

// ============================================================
// إعداد الواي فاي من الموقع عبر البلوتوث (Web Bluetooth)
// للوحة الجديدة التي لم تعرف أي شبكة واي فاي بعد
// ============================================================
const BLE_SERVICE_UUID = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
const BLE_RX_UUID = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';
const BLE_TX_UUID = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';
let bleDevice = null;

function showBleStatus(message, ok) {
  bleStatus.textContent = message || '';
  bleStatus.hidden = !message;
  bleStatus.className = ok ? 'form-status ok' : 'form-status err';
}

function disconnectBle() {
  try {
    if (bleDevice && bleDevice.gatt && bleDevice.gatt.connected) bleDevice.gatt.disconnect();
  } catch (err) {
    // تجاهل
  }
  bleDevice = null;
}

bleConnectBtn.addEventListener('click', async () => {
  const data = readWifiInputs();
  if (!data) return;
  if (!navigator.bluetooth) {
    showBleStatus(
      t(
        'هذا المتصفح لا يدعم البلوتوث للمواقع. استخدم Chrome على أندرويد أو الكمبيوتر، أو اتصل بشبكة الإعداد RelaySetup-… من الهاتف.',
        'This browser does not support Bluetooth for websites. Use Chrome on Android or desktop, or join the RelaySetup-… setup network from the phone.',
      ),
      false,
    );
    return;
  }
  bleConnectBtn.disabled = true;
  showBleStatus(t('جارٍ البحث عن اللوحة...', 'Looking for the board...'), true);
  try {
    const device = await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: 'RelaySetup-' }],
      optionalServices: [BLE_SERVICE_UUID],
    });
    bleDevice = device;
    device.addEventListener('gattserverdisconnected', () => {
      bleDevice = null;
    });

    showBleStatus(t('جارٍ الاتصال باللوحة...', 'Connecting to the board...'), true);
    const server = await device.gatt.connect();
    const service = await server.getPrimaryService(BLE_SERVICE_UUID);
    const rx = await service.getCharacteristic(BLE_RX_UUID);
    const tx = await service.getCharacteristic(BLE_TX_UUID);

    let finished = false;
    let timer = null;
    const finish = (message, ok) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      showBleStatus(message, ok);
      if (ok) {
        toast(message);
        closeModal(wifiModal);
      }
      disconnectBle();
    };

    await tx.startNotifications();
    tx.addEventListener('characteristicvaluechanged', (event) => {
      const status = new TextDecoder().decode(event.target.value);
      if (status === 'connecting') {
        showBleStatus(t('جارٍ الاتصال بشبكتك...', 'Connecting to your network...'), true);
      } else if (status === 'connected') {
        finish(
          t('تم! اللوحة اتصلت بشبكتك وستظهر في الموقع بعد ثوانٍ.', 'Done! The board joined your network and will appear on the site in a few seconds.'),
          true,
        );
      } else if (status === 'failed') {
        finish(
          t(
            'فشل الاتصال بالشبكة. تحقق من الاسم (2.4GHz) وكلمة المرور.',
            'Could not join the network. Check the network name (2.4GHz) and password.',
          ),
          false,
        );
      } else if (status === 'error') {
        finish(t('بيانات الشبكة غير صحيحة.', 'The network data is not valid.'), false);
      }
    });

    timer = setTimeout(() => {
      finish(t('انتهت المهلة. تأكد من تشغيل اللوحة وحاول مرة أخرى.', 'Timed out. Make sure the board is on and try again.'), false);
    }, 45000);

    // إرسال البيانات على أجزاء صغيرة (18 بايت) لأن البلوتوث يحدّ حجم الرسالة
    const payload = new TextEncoder().encode(JSON.stringify(data));
    for (let i = 0; i < payload.length; i += 18) {
      const chunk = payload.slice(i, i + 18);
      if (rx.writeValueWithResponse) await rx.writeValueWithResponse(chunk);
      else await rx.writeValue(chunk);
    }
    wifiPassInput.value = '';
  } catch (err) {
    if (err && err.name === 'NotFoundError') {
      showBleStatus(t('لم يتم اختيار اللوحة.', 'No board was selected.'), false);
    } else {
      showBleStatus(t('تعذّر الاتصال بالبلوتوث: ', 'Bluetooth connection failed: ') + (err && err.message ? err.message : ''), false);
    }
    disconnectBle();
  } finally {
    bleConnectBtn.disabled = false;
  }
});

// ============================================================
// لغة الواجهة: عربي / إنجليزي
// ============================================================
const UI_EN = {
  'المساعد الصوتي': 'Voice Assistant',
  'تحكّم منزلي ذكي': 'Smart home control',
  'تغيير شبكة الواي فاي': 'Change Wi-Fi network',
  'الواي فاي': 'Wi-Fi',
  'التفضيلات المحفوظة': 'Saved preferences',
  'التفضيلات': 'Preferences',
  'الإعدادات': 'Settings',
  'اضغط للتحدث': 'Tap to speak',
  'اضغط على الميكروفون وقل أمرك': 'Tap the microphone and say your command',
  'أنت': 'You',
  'قل: شغّل الإضاءة': 'Say: turn on the light',
  'المساعد': 'Assistant',
  'أنا جاهز. اضغط الميكروفون وتحدّث بالأمر.': 'I am ready. Tap the microphone and speak your command.',
  'مسح المحادثة': 'Clear chat',
  'الريليهات': 'Relays',
  'أوامر سريعة': 'Quick commands',
  'شغّل': 'Turn on',
  'أطفئ': 'Turn off',
  'ما الحالة؟': 'Status?',
  'اختر لوحة ESP32': 'Select ESP32 board',
  'غير متصل': 'Offline',
  'أسماء وأغراض ذكرتها للمساعد. تُحفظ على الهاتف وعلى السيرفر وتُرسل مع كل طلب.'
    : 'Names and uses you told the assistant. They are saved on the phone and the server and sent with each request.',
  'حذف الكل': 'Delete all',
  'إغلاق': 'Close',
  'إلغاء': 'Cancel',
  'اسم الشبكة': 'Network name',
  'كلمة مرور الشبكة': 'Network password',
  'اتركها فارغة إذا كانت الشبكة بلا كلمة مرور': 'Leave empty if the network has no password',
  'تغيير الشبكة': 'Change network',
  'لغة المساعد': 'Assistant language',
  'عنوان السيرفر (لتطبيق أندرويد)': 'Server address (for Android app)',
  'رمز الدخول (TOKEN)': 'Access token (TOKEN)',
  'اتركه فارغاً إذا لم تضبط TOKEN': 'Leave empty if TOKEN is not set',
  'حفظ وإعادة الاتصال': 'Save and reconnect',
  'لوحات ESP32': 'ESP32 boards',
  'لا توجد لوحات ESP32 متصلة بعد': 'No ESP32 boards connected yet',
  'اسم اللوحة': 'Board name',
  'اختيار': 'Select',
  'محددة': 'Selected',
};
const UI_AR = Object.fromEntries(Object.entries(UI_EN).map(([ar, en]) => [en, ar]));

const DESC_AR = {
  settings: settingsDesc ? settingsDesc.innerHTML : '',
  wifi: wifiDesc ? wifiDesc.innerHTML : '',
};

function translateTextNode(node, toEnglish) {
  const raw = node.nodeValue;
  const trimmed = raw.trim();
  if (!trimmed) return;
  const map = toEnglish ? UI_EN : UI_AR;
  const next = map[trimmed];
  if (!next) return;
  node.nodeValue = raw.replace(trimmed, next);
}

function translateAttributes(el, toEnglish) {
  const map = toEnglish ? UI_EN : UI_AR;
  for (const attr of ['title', 'aria-label', 'placeholder']) {
    const val = el.getAttribute(attr);
    if (!val) continue;
    const next = map[val.trim()];
    if (next) el.setAttribute(attr, next);
  }
}

function applyLanguage() {
  document.documentElement.lang = isEn() ? 'en' : 'ar';
  document.documentElement.dir = isEn() ? 'ltr' : 'rtl';
  document.title = t('المساعد الصوتي', 'Voice Assistant');
  if (settingsDesc && DESC_AR.settings) {
    settingsDesc.innerHTML = isEn()
      ? 'In the browser leave the server address empty. In the Android app enter the Render link here. Enter the same <code>TOKEN</code> set on the server. Values are saved on this device only.'
      : DESC_AR.settings;
  }
  if (wifiDesc && DESC_AR.wifi) {
    wifiDesc.innerHTML = isEn()
      ? 'The new network is sent to board <strong id="wifiBoardName"></strong> over an encrypted connection. It is saved on the board flash only and not stored on the server. Use a 2.4GHz network.'
      : DESC_AR.wifi;
  }
  updateWifiBoardName();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const parent = node.parentElement;
    if (!parent || parent.closest('script, style')) continue;
    translateTextNode(node, isEn());
  }
  document
    .querySelectorAll('[title], [aria-label], [placeholder]')
    .forEach((el) => translateAttributes(el, isEn()));
  if (langSelect) langSelect.value = lang;
  buildRelayCards();
  renderBoardSelect();
  renderBoards();
  updateWifiBoardName();
  updateEspUI(lastEspUpdate);
  setConnStatus(state.wsStatus);
  updateMicHint();
  renderPrefs();
}

if (langSelect) {
  langSelect.addEventListener('change', () => {
    lang = langSelect.value === 'en' ? 'en' : 'ar';
    localStorage.setItem(KEYS.lang, lang);
    applyLanguage();
    toast(t('تم اختيار اللغة العربية', 'English selected'));
  });
}

// ============================================================
// بدء التشغيل
// ============================================================
function consumeTokenFromUrl() {
  try {
    const url = new URL(location.href);
    const token = url.searchParams.get('token');
    if (token) {
      localStorage.setItem(KEYS.token, token.trim());
      url.searchParams.delete('token');
      historyReplace(url);
    }
  } catch {
    // تجاهل
  }
}

function historyReplace(url) {
  try {
    window.history.replaceState({}, '', url.pathname + url.search + url.hash);
  } catch {
    // تجاهل
  }
}

function registerServiceWorker() {
  if (isNative) return; // التطبيق الأصلي يعمل من ملفات محلية أصلاً
  if (!('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

function setupOnlineOffline() {
  window.addEventListener('online', () => {
    reconnectAttempt = 0;
    reconnectNow();
  });
  window.addEventListener('offline', () => {
    setConnStatus('offline');
  });
}

function boot() {
  consumeTokenFromUrl();

  // زر الإعدادات في الجانب الأيسر من الترويسة
  const topbarEl = document.querySelector('.topbar');
  if (topbarEl && settingsBtn) topbarEl.appendChild(settingsBtn);

  buildRelayCards();
  renderBoardSelect();
  renderBoards();
  restoreBubble();
  renderPrefs();

  if (!supportsVoice) {
    micBtn.classList.add('unsupported');
    micHint.textContent = baseHint();
  }
  applyLanguage();
  updateEspUI(null);
  setConnStatus('connecting');

  setupOnlineOffline();

  // تطبيق أندرويد: يحتاج رابط السيرفر قبل الاتصال
  if (isNative && !getServerBase()) {
    setConnStatus('offline');
    openSettings(t('أدخل عنوان السيرفر (رابط Render) ثم اضغط حفظ وإعادة الاتصال.', 'Enter the server address (Render link) and tap Save and reconnect.'));
    registerServiceWorker();
    return;
  }

  connectWS();
  syncPreferences();
  syncHistory();
  registerServiceWorker();
}

// ============================================================
// صوت من المتصفح: تسجيل PCM وإرساله للسيرفر (الموقع كجهاز صوتي)
// ============================================================
let webVoiceRecording = false;
let webVoiceChunks = [];
let webVoiceContext = null;
let webVoiceSource = null;
let webVoiceProcessor = null;
let webVoiceStream = null;

function writeStr(view, off, s) {
  for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
}

function encodeWav(pcm, sampleRate) {
  const buffer = new ArrayBuffer(44 + pcm.length * 2);
  const view = new DataView(buffer);
  writeStr(view, 0, 'RIFF');
  view.setUint32(4, 36 + pcm.length * 2, true);
  writeStr(view, 8, 'WAVE');
  writeStr(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(view, 36, 'data');
  view.setUint32(40, pcm.length * 2, true);
  let off = 44;
  for (let i = 0; i < pcm.length; i++) {
    view.setInt16(off, pcm[i], true);
    off += 2;
  }
  return new Blob([view], { type: 'audio/wav' });
}

async function startWebVoice() {
  if (webVoiceRecording) return;
  try {
    webVoiceStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    const msg = t('تعذّر الوصول للميكروفون.', 'Could not access the microphone.');
    toast(msg);
    if (webVoiceStatus) webVoiceStatus.textContent = msg;
    return;
  }
  webVoiceContext = new (window.AudioContext || window.webkitAudioContext)();
  webVoiceSource = webVoiceContext.createMediaStreamSource(webVoiceStream);
  webVoiceProcessor = webVoiceContext.createScriptProcessor(4096, 1, 1);
  webVoiceChunks = [];
  webVoiceProcessor.onaudioprocess = (e) => {
    const data = e.inputBuffer.getChannelData(0);
    webVoiceChunks.push(new Float32Array(data));
  };
  webVoiceSource.connect(webVoiceProcessor);
  webVoiceProcessor.connect(webVoiceContext.destination);
  webVoiceRecording = true;
  if (webVoiceBtn) webVoiceBtn.textContent = t('إيقاف وإرسال', 'Stop and send');
  if (webVoiceStatus) webVoiceStatus.textContent = t('جارٍ التسجيل... اضغط مرة أخرى للإيقاف.', 'Recording... tap again to stop.');
}

async function stopWebVoice() {
  if (!webVoiceRecording) return;
  webVoiceRecording = false;
  try { webVoiceProcessor?.disconnect(); } catch (e) {}
  try { webVoiceSource?.disconnect(); } catch (e) {}
  try { webVoiceStream?.getTracks().forEach((t) => t.stop()); } catch (e) {}

  const sampleRate = webVoiceContext ? webVoiceContext.sampleRate : 44100;
  let total = 0;
  for (const c of webVoiceChunks) total += c.length;
  const samples = new Float32Array(total);
  let off = 0;
  for (const c of webVoiceChunks) {
    samples.set(c, off);
    off += c.length;
  }

  const targetRate = 16000;
  const ratio = sampleRate / targetRate;
  const newLen = Math.max(1, Math.round(samples.length / ratio));
  const down = new Float32Array(newLen);
  for (let i = 0; i < newLen; i++) {
    const idx = Math.min(samples.length - 1, Math.round(i * ratio));
    down[i] = samples[idx];
  }
  const pcm = new Int16Array(down.length);
  for (let i = 0; i < down.length; i++) {
    let s = Math.max(-1, Math.min(1, down[i]));
    pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  const wav = encodeWav(pcm, targetRate);

  if (webVoiceBtn) webVoiceBtn.textContent = t('جارٍ الإرسال...', 'Sending...');
  if (webVoiceStatus) webVoiceStatus.textContent = t('جارٍ معالجة الصوت...', 'Processing audio...');

  try {
    const token = getToken();
    const url = apiUrl('/api/voice?lang=' + (isEn() ? 'en' : 'ar'));
    const res = await fetch(url, {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'audio/wav' }, token ? { 'x-token': token } : {}),
      body: wav,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      const msg = data.error || t('فشل معالجة الصوت.', 'Audio processing failed.');
      if (webVoiceStatus) webVoiceStatus.textContent = msg;
      toast(msg);
      return;
    }
    if (data.heard) userEl.textContent = data.heard;
    if (data.reply) {
      aiEl.textContent = data.reply;
      speak(data.reply);
    } else if (data.ignored) {
      const msg = t('لم أسمع أمراً واضحاً.', 'I did not hear a clear command.');
      aiEl.textContent = msg;
    }
    if (webVoiceStatus) webVoiceStatus.textContent = '';
  } catch (e) {
    const msg = t('خطأ في الاتصال بالسيرفر.', 'Server connection error.');
    if (webVoiceStatus) webVoiceStatus.textContent = msg;
    toast(msg);
  } finally {
    if (webVoiceBtn) webVoiceBtn.textContent = t('سجل', 'Record');
    webVoiceChunks = [];
    try { webVoiceContext?.close(); } catch (e) {}
    webVoiceContext = null;
  }
}

if (webVoiceBtn) {
  webVoiceBtn.addEventListener('click', () => {
    if (webVoiceRecording) stopWebVoice();
    else startWebVoice();
  });
}

boot();
