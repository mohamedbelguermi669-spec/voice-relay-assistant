// history.js — ذاكرة المحادثة على السيرفر
// تحفظ آخر الرسائل (كلام المستخدم وردود المساعد) في data/chat-history.json
// حتى يتذكر المساعد المحادثة بعد إعادة فتح الصفحة أو من جهاز آخر.
// الكتابة آمنة: ملف مؤقت ثم إعادة تسمية.

import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(process.cwd(), 'data');
const HISTORY_FILE = path.join(DATA_DIR, 'chat-history.json');

const MAX_MESSAGES = 60; // نُبقي آخر 30 تبادلاً (سؤال + رد)
const MAX_TEXT_LENGTH = 600;

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT_LENGTH);
}

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    if (Array.isArray(raw.messages)) {
      return raw.messages
        .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string' && m.text.trim())
        .slice(-MAX_MESSAGES)
        .map((m) => ({
          role: m.role,
          text: cleanText(m.text),
          ts: typeof m.ts === 'number' ? m.ts : Date.now(),
        }))
        .filter((m) => m.text);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.warn('[history] تعذر قراءة ملف المحادثة، سيتم البدء بمحادثة فارغة:', err.message);
    }
  }
  return [];
}

let messages = load();

function sleepSync(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // انتظار قصير متزامن قبل إعادة المحاولة
  }
}

function save() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmpFile = path.join(DATA_DIR, `chat-history.${process.pid}.${Date.now()}.tmp`);
    const json = JSON.stringify({ messages, updatedAt: new Date().toISOString() }, null, 2);
    fs.writeFileSync(tmpFile, json, 'utf8');

    let renamed = false;
    for (let attempt = 0; attempt < 5 && !renamed; attempt++) {
      try {
        fs.renameSync(tmpFile, HISTORY_FILE);
        renamed = true;
      } catch (err) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) break;
        sleepSync(20 * (attempt + 1));
      }
    }
    if (!renamed) {
      fs.writeFileSync(HISTORY_FILE, json, 'utf8');
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // تجاهل
      }
    }
  } catch (err) {
    console.warn('[history] تعذر حفظ ملف المحادثة:', err.message);
  }
}

export function listHistory() {
  return messages.map((m) => ({ ...m }));
}

// إضافة رسالة واحدة (نص فارغ يُتجاهل)
export function addMessage(role, text) {
  const clean = cleanText(text);
  if (!clean || (role !== 'user' && role !== 'assistant')) return false;
  messages.push({ role, text: clean, ts: Date.now() });
  if (messages.length > MAX_MESSAGES) messages = messages.slice(-MAX_MESSAGES);
  save();
  return true;
}

// حفظ تبادل كامل: كلام المستخدم ثم رد المساعد
export function addExchange(userText, replyText) {
  addMessage('user', userText);
  addMessage('assistant', replyText);
}

export function clearHistory() {
  messages = [];
  save();
}
