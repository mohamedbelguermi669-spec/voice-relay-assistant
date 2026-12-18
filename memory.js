// memory.js — ذاكرة حالة الريليهات على السيرفر (الطبقة الثالثة: حالة الريليهات)
// يدعم عدة لوحات ESP32 مستقلة: لكل جهاز (DEVICE_ID) حالته الخاصة من الريليهات.
// يحفظ آخر حالة في data/relay-state.json بكتابة آمنة (ملف مؤقت ثم إعادة تسمية)
// حتى لا يتلف الملف إذا توقف السيرفر في منتصف الكتابة.

import fs from 'node:fs';
import path from 'node:path';

export const RELAY_COUNT = 4;
export const DEFAULT_DEVICE = 'esp32-1';

const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(process.cwd(), 'data');
const STATE_FILE = path.join(DATA_DIR, 'relay-state.json');

const emptyRelays = () => ({ relays: Array(RELAY_COUNT).fill(false), updatedAt: null });

// deviceId -> { relays, updatedAt }
const devices = new Map();
// الأجهزة التي لها حالة محفوظة فعلاً على القرص
const savedDevices = new Set();

export function sanitizeDevice(value) {
  const id = String(value ?? '').replace(/[^\w.-]/g, '').slice(0, 40);
  return id || DEFAULT_DEVICE;
}

function ensureDevice(device) {
  const id = sanitizeDevice(device);
  let entry = devices.get(id);
  if (!entry) {
    entry = emptyRelays();
    devices.set(id, entry);
  }
  return entry;
}

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    // الصيغة الجديدة: { devices: { "esp32-1": { relays, updatedAt } } }
    if (raw && raw.devices && typeof raw.devices === 'object') {
      for (const [key, value] of Object.entries(raw.devices)) {
        if (Array.isArray(value?.relays) && value.relays.length === RELAY_COUNT) {
          const id = sanitizeDevice(key);
          devices.set(id, {
            relays: value.relays.map(Boolean),
            updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : null,
          });
          savedDevices.add(id);
        }
      }
    } else if (Array.isArray(raw?.relays) && raw.relays.length === RELAY_COUNT) {
      // الصيغة القديمة (جهاز واحد) → ننقلها إلى الجهاز الافتراضي
      devices.set(DEFAULT_DEVICE, {
        relays: raw.relays.map(Boolean),
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
      });
      savedDevices.add(DEFAULT_DEVICE);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.warn('[memory] تعذر قراءة ملف الحالة، سيتم البدء بحالة افتراضية:', err.message);
    }
  }
}

function sleepSync(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // انتظار قصير متزامن قبل إعادة المحاولة
  }
}

// كتابة آمنة: ملف مؤقت ثم إعادة تسمية.
// على Windows قد يفشل rename مؤقتاً (EPERM/EBUSY) بسبب مكافح الفيروسات،
// لذلك نعيد المحاولة، وكحل أخير نكتب مباشرة إلى الملف الهدف.
function save() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmpFile = path.join(DATA_DIR, `relay-state.${process.pid}.${Date.now()}.tmp`);
    const payload = { devices: Object.fromEntries(devices) };
    const json = JSON.stringify(payload, null, 2);
    fs.writeFileSync(tmpFile, json, 'utf8');

    let renamed = false;
    for (let attempt = 0; attempt < 5 && !renamed; attempt++) {
      try {
        fs.renameSync(tmpFile, STATE_FILE);
        renamed = true;
      } catch (err) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) break;
        sleepSync(20 * (attempt + 1));
      }
    }
    if (!renamed) {
      fs.writeFileSync(STATE_FILE, json, 'utf8');
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // تجاهل
      }
    }
  } catch (err) {
    console.warn('[memory] تعذر حفظ ملف الحالة:', err.message);
  }
}

function touch(device, entry) {
  entry.updatedAt = new Date().toISOString();
  savedDevices.add(sanitizeDevice(device));
  save();
}

load();

// هل توجد حالة محفوظة فعلاً على القرص لهذا الجهاز؟
// إذا لم توجد (أول تشغيل أو بعد إعادة نشر Render المجانية) نعتمد حالة ESP32 عند اتصاله.
export function hasSavedState(device = DEFAULT_DEVICE) {
  return savedDevices.has(sanitizeDevice(device));
}

export function getState(device = DEFAULT_DEVICE) {
  const entry = ensureDevice(device);
  return { relays: [...entry.relays], updatedAt: entry.updatedAt };
}

export function getRelays(device = DEFAULT_DEVICE) {
  return [...ensureDevice(device).relays];
}

export function getAllStates() {
  const out = {};
  for (const [id, entry] of devices) {
    out[id] = { relays: [...entry.relays], updatedAt: entry.updatedAt };
  }
  return out;
}

export function listDevices() {
  return [...devices.keys()];
}

export function setRelay(relay, value, device = DEFAULT_DEVICE) {
  const index = relay - 1;
  if (!Number.isInteger(index) || index < 0 || index >= RELAY_COUNT) return false;
  const entry = ensureDevice(device);
  const next = Boolean(value);
  if (entry.relays[index] !== next) {
    entry.relays[index] = next;
    touch(device, entry);
  }
  return next;
}

export function toggleRelay(relay, device = DEFAULT_DEVICE) {
  const index = relay - 1;
  if (!Number.isInteger(index) || index < 0 || index >= RELAY_COUNT) return false;
  const entry = ensureDevice(device);
  entry.relays[index] = !entry.relays[index];
  touch(device, entry);
  return entry.relays[index];
}

export function setAll(value, device = DEFAULT_DEVICE) {
  const entry = ensureDevice(device);
  const next = Boolean(value);
  entry.relays = Array(RELAY_COUNT).fill(next);
  touch(device, entry);
  return next;
}

// اعتماد حالة أبلغ عنها ESP32 (مثلاً بعد إعادة تشغيل السيرفر بدون ملف حالة)
export function adoptRelays(relays, device = DEFAULT_DEVICE) {
  if (!Array.isArray(relays) || relays.length !== RELAY_COUNT) return false;
  const id = sanitizeDevice(device);
  const entry = ensureDevice(id);
  const next = relays.map(Boolean);
  const changed = next.some((v, i) => v !== entry.relays[i]);
  if (!changed && savedDevices.has(id)) return false;
  entry.relays = next;
  touch(id, entry);
  return true;
}
