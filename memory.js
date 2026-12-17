// memory.js — ذاكرة حالة الريليهات على السيرفر (الطبقة الثالثة: حالة الريليهات)
// يحفظ آخر حالة في data/relay-state.json بكتابة آمنة (ملف مؤقت ثم إعادة تسمية)
// حتى لا يتلف الملف إذا توقف السيرفر في منتصف الكتابة.

import fs from 'node:fs';
import path from 'node:path';

export const RELAY_COUNT = 4;

const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(process.cwd(), 'data');
const STATE_FILE = path.join(DATA_DIR, 'relay-state.json');

const emptyState = () => ({ relays: Array(RELAY_COUNT).fill(false), updatedAt: null });

let state = emptyState();
let loadedFromDisk = false;

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (Array.isArray(raw.relays) && raw.relays.length === RELAY_COUNT) {
      state = {
        relays: raw.relays.map(Boolean),
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
      };
      loadedFromDisk = true;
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
    const json = JSON.stringify({ relays: state.relays, updatedAt: state.updatedAt }, null, 2);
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
    loadedFromDisk = true;
  } catch (err) {
    console.warn('[memory] تعذر حفظ ملف الحالة:', err.message);
  }
}

function touch() {
  state.updatedAt = new Date().toISOString();
  save();
}

load();

// هل توجد حالة محفوظة فعلاً على القرص؟
// إذا لم توجد (أول تشغيل أو بعد إعادة نشر Render المجانية) نعتمد حالة ESP32 عند اتصاله.
export function hasSavedState() {
  return loadedFromDisk;
}

export function getState() {
  return { relays: [...state.relays], updatedAt: state.updatedAt };
}

export function getRelays() {
  return [...state.relays];
}

export function setRelay(relay, value) {
  const index = relay - 1;
  if (!Number.isInteger(index) || index < 0 || index >= RELAY_COUNT) return false;
  const next = Boolean(value);
  if (state.relays[index] !== next) {
    state.relays[index] = next;
    touch();
  }
  return next;
}

export function toggleRelay(relay) {
  const index = relay - 1;
  if (!Number.isInteger(index) || index < 0 || index >= RELAY_COUNT) return false;
  state.relays[index] = !state.relays[index];
  touch();
  return state.relays[index];
}

export function setAll(value) {
  const next = Boolean(value);
  state.relays = Array(RELAY_COUNT).fill(next);
  touch();
  return next;
}

// اعتماد حالة أبلغ عنها ESP32 (مثلاً بعد إعادة تشغيل السيرفر بدون ملف حالة)
export function adoptRelays(relays) {
  if (!Array.isArray(relays) || relays.length !== RELAY_COUNT) return false;
  const next = relays.map(Boolean);
  const changed = next.some((v, i) => v !== state.relays[i]);
  if (!changed && loadedFromDisk) return false;
  state.relays = next;
  touch();
  return true;
}
