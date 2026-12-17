// preferences.js — ذاكرة التفضيلات على السيرفر (الطبقة الثانية: التفضيلات)
// تحفظ الأسماء والأغراض التي يذكرها المستخدم (مثل: "الريليه الثاني اسمه سخان الحمام")
// في data/preferences.json بكتابة آمنة (ملف مؤقت ثم إعادة تسمية).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(process.cwd(), 'data');
const PREFS_FILE = path.join(DATA_DIR, 'preferences.json');

const MAX_ITEMS = 100;
const MAX_TEXT_LENGTH = 200;

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT_LENGTH);
}

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(PREFS_FILE, 'utf8'));
    if (Array.isArray(raw.items)) {
      return raw.items
        .filter((item) => item && typeof item.text === 'string' && item.text.trim())
        .slice(0, MAX_ITEMS)
        .map((item) => ({
          id: typeof item.id === 'string' && item.id ? item.id : crypto.randomUUID(),
          text: cleanText(item.text),
          createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString(),
        }))
        .filter((item) => item.text);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.warn('[preferences] تعذر قراءة ملف التفضيلات، سيتم البدء بقائمة فارغة:', err.message);
    }
  }
  return [];
}

let items = load();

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
    const tmpFile = path.join(DATA_DIR, `preferences.${process.pid}.${Date.now()}.tmp`);
    const json = JSON.stringify({ items, updatedAt: new Date().toISOString() }, null, 2);
    fs.writeFileSync(tmpFile, json, 'utf8');

    let renamed = false;
    for (let attempt = 0; attempt < 5 && !renamed; attempt++) {
      try {
        fs.renameSync(tmpFile, PREFS_FILE);
        renamed = true;
      } catch (err) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) break;
        sleepSync(20 * (attempt + 1));
      }
    }
    if (!renamed) {
      fs.writeFileSync(PREFS_FILE, json, 'utf8');
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // تجاهل
      }
    }
  } catch (err) {
    console.warn('[preferences] تعذر حفظ ملف التفضيلات:', err.message);
  }
}

export function listPreferences() {
  return items.map((item) => ({ ...item }));
}

export function addPreference(text) {
  const clean = cleanText(text);
  if (!clean) return null;
  const existing = items.find((item) => item.text === clean);
  if (existing) return { ...existing };
  if (items.length >= MAX_ITEMS) items.shift();
  const item = { id: crypto.randomUUID(), text: clean, createdAt: new Date().toISOString() };
  items.push(item);
  save();
  return { ...item };
}

export function removePreference(id) {
  const index = items.findIndex((item) => item.id === id);
  if (index === -1) return false;
  items.splice(index, 1);
  save();
  return true;
}

// يحذف تفضيلاً بنصه (مطابقة تامة أولاً، ثم احتواء جزئي)
export function removePreferenceByText(text) {
  const clean = cleanText(text);
  if (!clean) return false;
  let index = items.findIndex((item) => item.text === clean);
  if (index === -1) index = items.findIndex((item) => item.text.includes(clean) || clean.includes(item.text));
  if (index === -1) return false;
  items.splice(index, 1);
  save();
  return true;
}

export function clearPreferences() {
  items = [];
  save();
}
