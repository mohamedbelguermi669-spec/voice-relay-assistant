// server.js — سيرفر "المساعد الصوتي": Express + WebSocket + Google Gemini
// - يقدّم واجهة الهاتف PWA من مجلد public/
// - WebSocket للهاتف: /ws/phone?device=...&token=...
// - WebSocket للـ ESP32: /ws/esp32?device=...&token=...
// - REST: /api/ai (أوامر عربية عبر RouterPlus أو Gemini) و /api/preferences و /api/health

import 'dotenv/config';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';

import {
  DEFAULT_DEVICE,
  RELAY_COUNT,
  adoptRelays,
  getAllStates,
  getRelays,
  getState,
  hasSavedState,
  listDevices,
  sanitizeDevice,
  setAll,
  setRelay,
  toggleRelay,
} from './memory.js';
import {
  addPreference,
  clearPreferences,
  listPreferences,
  removePreference,
  removePreferenceByText,
} from './preferences.js';
import { addExchange, clearHistory, listHistory } from './history.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const TOKEN = String(process.env.PUBLIC_TOKEN || '').trim(); // افتراضياً عام (بلا حماية) unless PUBLIC_TOKEN مضبوط
const GEMINI_API_KEY = String(process.env.GEMINI_API_KEY || '').trim();
const GEMINI_MODEL = String(process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite').trim();
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent`;
// نموذج احتياطي للإجابة المباشرة عن الأسئلة العامة (أكثر ثباتاً من 3.5-flash-lite)
const GEMINI_DIRECT_MODEL = String(process.env.GEMINI_DIRECT_MODEL || 'gemini-3.1-flash-lite').trim();
const GEMINI_DIRECT_URL = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_DIRECT_MODEL)}:generateContent`;
// RouterPlus (بوابة متوافقة مع OpenAI) — تعمل مع عدة موديلات بمفتاح واحد
const ROUTERPLUS_API_KEY = String(process.env.ROUTERPLUS_API_KEY || '').trim();
const ROUTERPLUS_MODEL = String(process.env.ROUTERPLUS_MODEL || 'gpt-4o-mini').trim();
const ROUTERPLUS_URL = 'https://api.routerplus.com/v1/chat/completions';

// ============================================================
// أدوات مساعدة
// ============================================================

function clampRelay(value) {
  const n = Number.parseInt(value, 10);
  return Number.isInteger(n) && n >= 1 && n <= RELAY_COUNT ? n : 0;
}

function tokenMatches(candidate) {
  if (!TOKEN) return true; // الحماية معطلة إذا لم يضبط TOKEN
  if (!candidate) return false;
  const a = Buffer.from(String(candidate));
  const b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function requestToken(req) {
  const header = req.get('x-token');
  if (header) return header;
  const auth = req.get('authorization');
  if (auth && auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  return typeof req.query.token === 'string' ? req.query.token : '';
}

function requireAuth(req, res, next) {
  if (tokenMatches(requestToken(req))) return next();
  return res.status(401).json({ ok: false, error: 'رمز الدخول غير صحيح أو مفقود' });
}

// ============================================================
// الذكاء الاصطناعي: تحويل الأمر العربي إلى عملية + رد قصير
// ============================================================

const TOOL_DECLARATIONS = [
  {
    name: 'control_relay',
    description: 'تشغيل أو إطفاء أو قلب حالة الريليه (يوجد ريليه واحد برقم 1).',
    parameters: {
      type: 'OBJECT',
      properties: {
        relay: { type: 'INTEGER', description: 'رقم الريليه: 1 فقط' },
        action: {
          type: 'STRING',
          enum: ['on', 'off', 'toggle'],
          description: 'on تشغيل، off إطفاء، toggle قلب الحالة',
        },
      },
      required: ['relay', 'action'],
    },
  },
  {
    name: 'set_all_relays',
    description: 'تشغيل الريليه أو إطفاؤه (يوجد ريليه واحد).',
    parameters: {
      type: 'OBJECT',
      properties: {
        state: { type: 'BOOLEAN', description: 'true لتشغيل الكل، false لإطفاء الكل' },
      },
      required: ['state'],
    },
  },
  {
    name: 'get_status',
    description: 'استعلام عن حالة الريليه الحالية.',
  },
  {
    name: 'remember_preference',
    description:
      'حفظ تفضيل أو اسم أو غرض ذكره المستخدم عن أحد الريليهات أو عن منزله، ليتذكره المساعد في الطلبات القادمة.',
    parameters: {
      type: 'OBJECT',
      properties: {
        text: {
          type: 'STRING',
                      description: 'جملة قصيرة واضحة بالعربية تصف التفضيل، مثل: الريليه اسمه إضاءة المدخل',
        },
      },
      required: ['text'],
    },
  },
  {
    name: 'forget_preference',
    description: 'حذف تفضيل محفوظ سابقاً عندما يطلب المستخدم نسيانه أو حذفه.',
    parameters: {
      type: 'OBJECT',
      properties: {
        text: { type: 'STRING', description: 'نص التفضيل المطلوب حذفه كما هو محفوظ' },
      },
      required: ['text'],
    },
  },
  {
    name: 'get_weather',
    description: 'الحصول على الطقس الحالي لمدينة محددة (اسم مدينة) للإجابة عن أسئلة الطقس.',
    parameters: {
      type: 'OBJECT',
      properties: {
        city: { type: 'STRING', description: 'اسم المدينة (عربي أو إنجليزي)' },
      },
      required: ['city'],
    },
  },
];

function sanitizeHistory(raw, limit = 10) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (m) =>
        m &&
        (m.role === 'user' || m.role === 'assistant') &&
        typeof m.text === 'string' &&
        m.text.trim(),
    )
    .slice(-limit)
    .map((m) => ({ role: m.role, text: m.text.trim().slice(0, 600) }));
}

// عدد الرسائل السابقة التي تُرسل إلى الذكاء الاصطناعي لفهم السياق
const AI_HISTORY_LIMIT = 20;

function recordExchange(userText, replyText) {
  try {
    addExchange(userText, replyText);
  } catch (err) {
    console.warn('[history] تعذر حفظ المحادثة:', err.message);
  }
}

function sanitizeLabels(raw) {
  const byId = new Map();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const id = clampRelay(item?.id);
      if (!id || byId.has(id)) continue;
      const name = String(item?.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 40) || `ريليه ${id}`;
      const room = String(item?.room ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
      byId.set(id, { id, name, room });
    }
  }
  for (let i = 1; i <= RELAY_COUNT; i++) {
    if (!byId.has(i)) byId.set(i, { id: i, name: `ريليه ${i}`, room: '' });
  }
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

function sanitizePrefTexts(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((p) => String(typeof p === 'string' ? p : (p?.text ?? '')).replace(/\s+/g, ' ').trim().slice(0, 200))
    .filter(Boolean)
    .slice(0, 50);
}

function relayLabel(labels, relay, lang) {
  const item = labels.find((l) => l.id === relay);
  if (!item) return lang === 'en' ? `Relay ${relay}` : `الريليه ${relay}`;
  return item.name;
}

function stateReply(labels, board, lang) {
  const en = lang === 'en';
  const relays = getRelays(board);
  const parts = relays.map((on, i) => {
    const item = labels.find((l) => l.id === i + 1);
    const name = item ? item.name : en ? `Relay ${i + 1}` : `الريليه ${i + 1}`;
    if (en) return `${name} ${on ? 'on' : 'off'}`;
    return `${name} ${on ? 'قيد التشغيل' : 'متوقف'}`;
  });
  return en ? `Current state: ${parts.join(', ')}.` : `الحالة الحالية: ${parts.join('، ')}.`;
}

function fallbackReply(actions, labels, lang, board) {
  const en = lang === 'en';
  const action = actions[0];
  if (!action || action.type === 'none') {
    return en
      ? 'I did not understand. Try: turn on the light, or turn it off.'
      : 'لم أفهم الأمر. جرّب: شغّل الإضاءة، أو أطفئها.';
  }
  if (action.type === 'get') return stateReply(labels, board, lang);
  if (action.type === 'all') {
    if (en) return action.state ? 'All relays are on.' : 'All relays are off.';
    return action.state ? 'تم تشغيل جميع الريليهات.' : 'تم إطفاء جميع الريليهات.';
  }
  if (action.type === 'toggle') {
    return en
      ? `Toggled ${relayLabel(labels, action.relay, 'en')}.`
      : `تم قلب حالة ${relayLabel(labels, action.relay)}.`;
  }
  if (action.type === 'set') {
    if (en) return `${action.state ? 'Turned on' : 'Turned off'} ${relayLabel(labels, action.relay, 'en')}.`;
    return action.state
      ? `تم تشغيل ${relayLabel(labels, action.relay)}.`
      : `تم إطفاء ${relayLabel(labels, action.relay)}.`;
  }
  return en ? 'Done.' : 'تم.';
}

function buildSystemPrompt({ labels, prefs, board, lang }) {
  const relayLines = labels
    .map((l) => `- الريليه ${l.id}: ${l.name}${l.room ? ` — الغرفة: ${l.room}` : ''}`)
    .join('\n');
  const stateLine = getRelays(board)
    .map((on, i) => `الريليه ${i + 1}: ${on ? 'قيد التشغيل' : 'متوقف'}`)
    .join('، ');
  const prefsBlock = prefs.length
    ? prefs.map((p) => `- ${p.text}`).join('\n')
    : '- لا توجد تفضيلات محفوظة.';

  return [
    'أنت "المساعد الصوتي»، مساعد صوتي عربي ذكي. تتحكم في ريليه واحد عبر لوحة ESP32 ويمكنك الإجابة على أسئلة عامة (معلومات، وقت، حساب، نصائح) باختصار.',
    lang === 'en'
      ? 'The user is using English. Understand English commands and always reply in English, very short (one or two sentences), suitable for speech.'
      : 'أجب دائماً بالعربية، برد قصير جداً (جملة أو جملتان) مناسب للنطق الصوتي.',
    'أجب على السؤال فقط. لا تضف أسئلة متابعة (مثل "هل ترغب في التحكم بأي جهاز؟").',
    'نفّذ أوامر التحكم دائماً باستخدام الأدوات المتاحة، ولا تدّعِ تنفيذ أمر دون استدعاء الأداة المناسبة.',
    '',
    'الريليهات المعروفة:',
    relayLines,
    '',
    `الحالة الحالية للريليهات: ${stateLine}.`,
    '',
    'تفضيلات المستخدم المحفوظة (أسماء وأغراض ذكرها سابقاً — اعتمد عليها عند تفسير أوامره):',
    prefsBlock,
    '',
    'قواعد مهمة:',
    '1. إذا ذكر المستخدم اسماً أو غرضاً لريليه (مثل "الريليه الثاني اسمه سخان الحمام") فاستدعِ remember_preference واحفظ الجملة كما قالها.',
    '2. إذا طلب المستخدم حذف أو نسيان تفضيل محفوظ فاستدعِ forget_preference.',
    '3. إذا قال "أطفئه" أو "شغّله" أو "اقلبه" فافهم الضمير من آخر رسائل المحادثة.',
    '4. إذا قال "شغّل الكل" أو "أطفئ الكل" فاستخدم set_all_relays.',
    '5. إذا سأل عن الحالة فاستخدم get_status.',
    '6. إذا كان الطلب غير متعلق بالريليهات (سؤال عام، معلومة، وقت، حساب) فأجب عن السؤال مباشرة بمعلومة مفيدة باختصار دون استدعاء أدوات التحكم. لا ترد بترحيب أو "كيف يمكنني مساعدتك" أو "أنا مساعدك" بدل الجواب.',
    '7. إذا سأل المستخدم عن الطقس/الجو/الحرارة لمدينة فاستدعِ get_weather مع اسم المدينة (مثال: "ما الطقس في الرياض؟" → get_weather(city="الرياض")).',
    '8. يوجد ريليه واحد فقط برقم 1. لا تخترع أرقاماً أخرى.',
    '8. إذا عرف المستخدم ريليه باسم غرض (مثل "سخان الحمام") فهو الريليه الذي ورد في تفضيلاته.',
  ].join('\n');
}

function buildContents(history, text) {
  const turns = [];
  for (const item of history) {
    const role = item.role === 'assistant' ? 'model' : 'user';
    if (!turns.length && role === 'model') continue;
    const last = turns[turns.length - 1];
    if (last && last.role === role) last.parts[0].text += `\n${item.text}`;
    else turns.push({ role, parts: [{ text: item.text }] });
  }
  const last = turns[turns.length - 1];
  if (last && last.role === 'user') last.parts[0].text += `\n${text}`;
  else turns.push({ role: 'user', parts: [{ text }] });
  return turns;
}

function normalizeCall(call, labels, added, removed) {
  const name = call?.name;
  const args = call?.args || {};

  if (name === 'control_relay') {
    const relay = clampRelay(args.relay);
    if (!relay) return null;
    const action = String(args.action || '').toLowerCase();
    if (action === 'toggle') return { type: 'toggle', relay };
    if (action === 'on' || action === 'off') return { type: 'set', relay, state: action === 'on' };
    return null;
  }
  if (name === 'set_all_relays') {
    const raw = args.state;
    const state = raw === true || raw === 'true' || raw === 'on';
    return { type: 'all', state };
  }
  if (name === 'get_status') return { type: 'get' };
  if (name === 'remember_preference') {
    const item = addPreference(args.text ?? args.preference);
    if (item) added.push(item);
    return null;
  }
  if (name === 'forget_preference') {
    const text = String(args.text ?? args.preference ?? '').trim();
    if (text && removePreferenceByText(text)) removed.push(text);
    return null;
  }
  return null;
}

async function fetchWeather(city, lang) {
  const en = lang === 'en';
  try {
    const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=${en ? 'en' : 'ar'}&format=json`;
    const geoRes = await fetch(geoUrl, { signal: AbortSignal.timeout(10000) });
    const geoData = await geoRes.json().catch(() => ({}));
    const place = geoData?.results?.[0];
    if (!place) return en ? `I could not find a city named "${city}".` : `لم أجد مدينة باسم "${city}".`;
    const wUrl = `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&current=temperature_2m,weather_code,wind_speed_10m&timezone=auto`;
    const wRes = await fetch(wUrl, { signal: AbortSignal.timeout(10000) });
    const wData = await wRes.json().catch(() => ({}));
    const c = wData?.current;
    if (!c) return en ? `Could not get the weather for ${place.name}.` : `تعذر جلب الطقس لـ ${place.name}.`;
    const codeMapAr = {
      0: 'صافٍ', 1: 'صافٍ غالباً', 2: 'غائم جزئياً', 3: 'غائم',
      45: 'ضباب', 48: 'ضباب متجمد', 51: 'رذاذ خفيف', 53: 'رذاذ',
      55: 'رذاذ كثيف', 61: 'مطر خفيف', 63: 'مطر', 65: 'مطر غزير',
      71: 'ثلج خفيف', 73: 'ثلج', 75: 'ثلج غزير', 80: 'زخات مطر',
      95: 'عاصفة رعدية', 96: 'عاصفة مع برد', 99: 'عاصفة شديدة',
    };
    const codeMapEn = {
      0: 'clear', 1: 'mostly clear', 2: 'partly cloudy', 3: 'cloudy',
      45: 'fog', 48: 'freezing fog', 51: 'light drizzle', 53: 'drizzle',
      55: 'dense drizzle', 61: 'light rain', 63: 'rain', 65: 'heavy rain',
      71: 'light snow', 73: 'snow', 75: 'heavy snow', 80: 'rain showers',
      95: 'thunderstorm', 96: 'thunderstorm with hail', 99: 'severe storm',
    };
    const desc = (en ? codeMapEn : codeMapAr)[c.weather_code] || '—';
    if (en) {
      return `Weather in ${place.name}: ${Math.round(c.temperature_2m)}°C, ${desc}, wind ${Math.round(c.wind_speed_10m)} km/h.`;
    }
    return `الطقس في ${place.name}: ${Math.round(c.temperature_2m)}°C، ${desc}، رياح ${Math.round(c.wind_speed_10m)} كم/س.`;
  } catch (err) {
    return en ? 'Could not get weather data right now.' : 'تعذر جلب بيانات الطقس حالياً.';
  }
}

function buildChatMessages({ system, history, text }) {
  const messages = [{ role: 'system', content: system }];
  for (const item of history) {
    messages.push({ role: item.role === 'assistant' ? 'assistant' : 'user', content: item.text });
  }
  messages.push({ role: 'user', content: text });
  return messages;
}

function toOpenAITools() {
  const lower = (value) => String(value || '').toLowerCase();
  const convert = (schema) => {
    if (!schema || typeof schema !== 'object') return schema;
    const out = { ...schema };
    if (out.type) out.type = lower(out.type);
    if (out.properties) {
      out.properties = Object.fromEntries(
        Object.entries(out.properties).map(([key, value]) => [key, convert(value)]),
      );
    }
    if (out.items) out.items = convert(out.items);
    return out;
  };
  return TOOL_DECLARATIONS.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      ...(tool.parameters ? { parameters: convert(tool.parameters) } : {}),
    },
  }));
}

async function callRouterPlus(body) {
  const response = await fetch(ROUTERPLUS_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${ROUTERPLUS_API_KEY}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(25000),
  });
  const data = await response.json().catch(() => ({}));
  const requestId = response.headers.get('x-request-id') || '';
  if (!response.ok) {
    // التبديل على error_type كما توصي وثائق RouterPlus — لا على نص الرسالة
    const errorType =
      data?.error?.metadata?.error_type || response.headers.get('x-tm-error-code') || `http_${response.status}`;
    const detail = data?.error?.message || `HTTP ${response.status}`;
    const err = new Error(`RouterPlus ${errorType}: ${detail}`);
    err.errorType = errorType;
    err.requestId = requestId;
    throw err;
  }
  const cost = data?.usage?.cost;
  console.log(
    `[routerplus] model=${body.model} cost=${cost != null ? `$${cost}` : '—'} request-id=${requestId || '—'}`,
  );
  return data;
}

async function askRouterPlus({ text, history, labels, prefs, board, lang }) {
  const data = await callRouterPlus({
    model: ROUTERPLUS_MODEL,
    max_tokens: 512,
    temperature: 0.2,
    messages: buildChatMessages({
      system: buildSystemPrompt({ labels, prefs, board, lang }),
      history,
      text,
    }),
    tools: toOpenAITools(),
    tool_choice: 'auto',
  });
  const message = data?.choices?.[0]?.message || {};
  const calls = [];
  for (const toolCall of message.tool_calls || []) {
    const name = toolCall?.function?.name;
    if (!name) continue;
    let args = {};
    try {
      args = JSON.parse(toolCall.function.arguments || '{}');
    } catch {
      args = {};
    }
    calls.push({ name, args });
  }
  const reply = String(message.content || '').replace(/\s+/g, ' ').trim().slice(0, 400);
  return finalizeAiResult({
    source: 'routerplus',
    reply,
    calls,
    labels,
    board,
    lang,
    direct: () => askRouterPlusDirect({ text, history, lang }),
  });
}

async function askRouterPlusDirect({ text, history, lang }) {
  try {
    const data = await callRouterPlus({
      model: ROUTERPLUS_MODEL,
      max_tokens: 300,
      temperature: 0.2,
      messages: buildChatMessages({
        system:
          lang === 'en'
            ? 'You are a voice assistant. Answer the user question directly in English, in one or two short useful sentences. Do not just greet or ask how you can help. Do not add follow-up questions.'
            : 'أنت مساعد صوتي عربي. أجب عن سؤال المستخدم مباشرة بالعربية، بجملة أو جملتين قصيرتين ومفيدتين. لا تكتفِ بالترحيب أو السؤال عن كيف يمكنك المساعدة. لا تضف أسئلة متابعة.',
        history,
        text,
      }),
    });
    return String(data?.choices?.[0]?.message?.content || '').replace(/\s+/g, ' ').trim().slice(0, 400);
  } catch {
    return '';
  }
}

async function finalizeAiResult({ source, reply, calls, labels, board, lang, direct }) {
  const en = lang === 'en';
  const actions = [];
  const added = [];
  const removed = [];
  const weatherResults = [];
  for (const call of calls) {
    if (call?.name === 'get_weather') {
      const city = String(call?.args?.city || '').trim();
      if (city) weatherResults.push(await fetchWeather(city, lang));
      continue;
    }
    const action = normalizeCall(call, labels, added, removed);
    if (action) actions.push(action);
  }
  const finalActions = actions.slice(0, 3);
  let finalReply = reply;

  if (weatherResults.length) {
    finalReply = weatherResults.join(' ');
  } else if (finalActions.some((a) => a.type === 'get')) {
    // نجيب بالحالة الفعلية من الذاكرة حتى لا يذكر الموديل حالة غير دقيقة
    finalReply = stateReply(labels, board, lang);
  } else if (!finalReply && added.length) {
    const saved = added.map((item) => item.text).join(en ? '; ' : '؛ ');
    finalReply = en ? `Okay, saved: ${saved}.` : `تمام، حفظت: ${saved}.`;
  } else if (!finalReply && removed.length) {
    finalReply = en ? 'Removed the preference from memory.' : 'تم حذف التفضيل من الذاكرة.';
  } else if (!finalActions.length && isGenericGreeting(finalReply)) {
    // النموذج رد بترحيب بدل الجواب → أعد السؤال بدون أدوات للحصول على إجابة مباشرة
    const directReply = direct ? await direct().catch(() => '') : '';
    finalReply = directReply && !isGenericGreeting(directReply) ? directReply : finalReply || fallbackReply(finalActions, labels, lang, board);
  } else if (!finalReply) {
    finalReply = fallbackReply(finalActions, labels, lang, board);
  }

  const action = finalActions[0] || { type: 'none' };
  return {
    source,
    action,
    actions: finalActions,
    reply: cleanReply(finalReply),
    addedPreferences: added,
    removedPreferences: removed,
  };
}

async function askGemini({ text, history, labels, prefs, board, lang }) {
  const body = {
    systemInstruction: { parts: [{ text: buildSystemPrompt({ labels, prefs, board, lang }) }] },
    contents: buildContents(history, text),
    tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
    toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
    generationConfig: { temperature: 0.2, maxOutputTokens: 500 },
  };

  const response = await fetch(GEMINI_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': GEMINI_API_KEY,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(25000),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = data?.error?.message || `HTTP ${response.status}`;
    throw new Error(`Gemini: ${detail}`);
  }

  const parts = (data?.candidates?.[0]?.content?.parts || []).filter((p) => p && !p.thought);
  const reply = parts
    .filter((p) => typeof p.text === 'string')
    .map((p) => p.text)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400);

  const calls = parts.filter((p) => p.functionCall).map((p) => p.functionCall);
  return finalizeAiResult({
    source: 'gemini',
    reply,
    calls,
    labels,
    board,
    lang,
    direct: () => askGeminiDirect({ text, history, lang }),
  });
}

// ============================================================
// احتياطي محلي بسيط عندما لا يوجد GEMINI_API_KEY (للتجربة)
// ============================================================

function cleanReply(value) {
  return String(value || '')
    // احذف جملة السؤال فقط إذا بدأت بكلمة "هل" مستقلة (وليس داخل كلمة مثل "أهلاً")
    .replace(/(^|[\s،.!؛:])(?:هل\s[^؟]*؟)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

// هل الرد مجرد ترحيب أو اعتذار عن الفهم بدل الإجابة عن السؤال؟
function isGenericGreeting(reply) {
  const t = String(reply || '').trim();
  if (!t) return true;
  if (t.length > 160) return false;
  if (/(?:غير واضح|لم أفهم|لم افهم|يرجى توضيح|يرجى كتابة سؤالك|لم أتمكن من فهم|لم يتم فهم)/.test(t)) return true;
  return /^(?:أهلا|أهلاً|مرحبا|مرحباً|السلام عليكم|وعليكم السلام|حياك|يا هلا)/.test(t) &&
    /(?:كيف يمكنني مساعدتك|كيف أساعدك|كيف أقدر أساعدك|أنا مساعدك|جاهز لمساعدتك|تحت أمرك|بماذا أساعدك|جاهز للإجابة)/.test(t);
}

// إجابة مباشرة عن سؤال عام بدون أدوات (احتياطي إذا رد النموذج بترحيب)
async function askGeminiDirect({ text, history, lang }) {
  const body = {
    systemInstruction: {
      parts: [
        {
          text:
            lang === 'en'
              ? 'You are a voice assistant. Answer the user question directly in English, in one or two short useful sentences. Do not just greet or ask how you can help. Do not add follow-up questions.'
              : 'أنت مساعد صوتي عربي. أجب عن سؤال المستخدم مباشرة بالعربية، بجملة أو جملتين قصيرتين ومفيدتين. لا تكتفِ بالترحيب أو السؤال عن كيف يمكنك المساعدة. لا تضف أسئلة متابعة.',
        },
      ],
    },
    contents: buildContents(history, text),
    generationConfig: { temperature: 0.2, maxOutputTokens: 300 },
  };
  const response = await fetch(GEMINI_DIRECT_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': GEMINI_API_KEY,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(25000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) return '';
  const parts = (data?.candidates?.[0]?.content?.parts || []).filter((p) => p && !p.thought);
  return parts
    .filter((p) => typeof p.text === 'string')
    .map((p) => p.text)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400);
}

function normalizeArabic(value) {
  return String(value)
    .toLowerCase()
    .replace(/[\u064B-\u0652\u0670]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function detectRelay(norm) {
  let n = 0;
  let match = norm.match(/(?:ريليه|ريلاي|relay|رقم|number)\s*([1-4])/);
  if (match) n = Number(match[1]);
  if (!n) {
    const enWord = norm.match(/\b(one|two|three|four|first|second|third|fourth|1st|2nd|3rd|4th)\b/);
    if (/(?:ريليه|ريلاي|relay|number)\b/.test(norm) && enWord) {
      const map = { one: 1, two: 2, three: 3, four: 4, first: 1, second: 2, third: 3, fourth: 4, '1st': 1, '2nd': 2, '3rd': 3, '4th': 4 };
      n = map[enWord[1]] || 0;
    }
  }
  if (!n && /الاول|اول|واحد/.test(norm)) n = 1;
  if (!n && /الثاني|ثاني|اثنين|اثنان/.test(norm)) n = 2;
  if (!n && /الثالث|ثالث|ثلاثه|ثلاث/.test(norm)) n = 3;
  if (!n && /الرابع|رابع|اربعه|اربع/.test(norm)) n = 4;
  if (!n && /\bfirst\b|\b1st\b/.test(norm)) n = 1;
  if (!n && /\bsecond\b|\b2nd\b/.test(norm)) n = 2;
  if (!n && /\bthird\b|\b3rd\b/.test(norm)) n = 3;
  if (!n && /\bfourth\b|\b4th\b/.test(norm)) n = 4;
  if (!n) {
    match = norm.match(/\b([1-4])\b/);
    if (match) n = Number(match[1]);
  }
  return n >= 1 && n <= RELAY_COUNT ? n : 0;
}

function localFallback({ text, labels, board, lang }) {
  const en = lang === 'en';
  const norm = normalizeArabic(text);
  const added = [];
  const removed = [];
  const result = (action, reply) => ({
    source: 'local',
    action: action || { type: 'none' },
    actions: action ? [action] : [],
    reply: cleanReply(reply),
    addedPreferences: added,
    removedPreferences: removed,
  });

  // تفضيل: "الريليه الثاني اسمه سخان الحمام" / "relay 2 is the bathroom heater"
  const prefMatch =
    norm.match(/الريليه\s+(?:(?:الاول|الثاني|الثالث|الرابع|[1-4])\s+)?(?:اسمه|اسمها|اسم|هو|هي)\s+(.+)/) ||
    norm.match(/\brelay\s+([1-4]|one|two|three|four)\s+(?:is\s+)?(?:named|called|is)\s+(.+)/);
  if (prefMatch) {
    const item = addPreference(text.trim());
    if (item) added.push(item);
    if (!item) return result(null, en ? 'I could not save the preference.' : 'لم أتمكن من حفظ التفضيل.');
    return result(null, en ? `Okay, saved: ${item.text}.` : `تمام، حفظت: ${item.text}.`);
  }

  // حذف تفضيل: "انسَ أن الريليه الثاني اسمه سخان الحمام" / "forget that relay 2 is ..."
  if (
    (/انس|انسي|احذف|امسح|شيل/.test(norm) && /تفضيل|ذاكره|اسمه|اسمها/.test(norm)) ||
    (/\b(forget|delete|remove)\b/.test(norm) && /\b(preference|memory|remember)\b/.test(norm))
  ) {
    const withoutVerb = text.replace(/انس[َيى]?|احذف|امسح|شيل/g, '').trim();
    if (removePreferenceByText(withoutVerb) || removePreferenceByText(text)) {
      removed.push(withoutVerb || text.trim());
      return result(null, en ? 'Removed the preference from memory.' : 'تم حذف التفضيل من الذاكرة.');
    }
    return result(null, en ? 'I did not find this preference in memory.' : 'لم أجد هذا التفضيل في الذاكرة.');
  }

  // استعلام عن الحالة
  if (/الحاله|الوضع|شو شغال|ايش شغال|وين وصلنا|\bstatus\b|\bstate\b|what.*\bon\b/.test(norm)) {
    return result({ type: 'get' }, stateReply(labels, board, lang));
  }

  const wantsAll = /الكل|جميع|كلهم|كل الريليهات|كل الريلايات|\ball\b|everything|every relay/.test(norm);
  const wantsOff = /اطف|طفي|طف|اغلق|اقفل|قفل|سكر|اوقف|\boff\b|\bshut\b|\bstop\b|turn off|switch off/.test(norm);
  const wantsOn = /شغل|افتح|فعل|شعل|ضو|\bon\b|enable|\bstart\b|turn on|switch on/.test(norm);
  const wantsToggle = /اقلب|قلب|بدل|عكس|غير|\btoggle\b|\bflip\b/.test(norm);

  if (wantsAll) {
    if (wantsOff) return result({ type: 'all', state: false }, en ? 'All relays are off.' : 'تم إطفاء جميع الريليهات.');
    if (wantsOn) return result({ type: 'all', state: true }, en ? 'All relays are on.' : 'تم تشغيل جميع الريليهات.');
    return result(null, en ? 'Do you want to turn all on or all off?' : 'هل تريد تشغيل الكل أم إطفاء الكل؟');
  }

  // مع ريليه واحد: الأوامر بلا رقم (مثل "شغّل الإضاءة") تخص الريليه 1،
  // لكن إن ذُكر رقم آخر صريحاً (مثل "شغّل الريليه الثاني") فلا ننفذ شيئاً.
  const mentionsOtherRelay = /(?:ريليه|ريلاي|relay)\s*(?:رقم\s*)?(?:[0-9١-٤]|one|two|three|four|first|second|third|fourth|الاول|الثاني|الثالث|الرابع|اول|ثاني|ثالث|رابع)/.test(norm);
  const relay = detectRelay(norm) || (RELAY_COUNT === 1 && !mentionsOtherRelay ? 1 : 0);
  if (relay) {
    if (wantsToggle) {
      return result({ type: 'toggle', relay }, en ? `Toggled ${relayLabel(labels, relay, 'en')}.` : `تم قلب حالة ${relayLabel(labels, relay)}.`);
    }
    if (wantsOff) {
      return result({ type: 'set', relay, state: false }, en ? `Turned off ${relayLabel(labels, relay, 'en')}.` : `تم إطفاء ${relayLabel(labels, relay)}.`);
    }
    if (wantsOn) {
      return result({ type: 'set', relay, state: true }, en ? `Turned on ${relayLabel(labels, relay, 'en')}.` : `تم تشغيل ${relayLabel(labels, relay)}.`);
    }
  }

  // أسئلة عامة بسيطة (وقت/تاريخ) — لبقية الأسئلة استخدم Gemini
  if (/الوقت|الساعه|الساعة|كم الوقت|\btime\b/.test(norm)) {
    const now = new Date();
    return result(
      null,
      en
        ? `The time is ${now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}.`
        : `الوقت الآن ${now.toLocaleTimeString('ar-SA', { hour: '2-digit', minute: '2-digit' })}.`,
    );
  }
  if (/التاريخ|اي يوم|أي يوم|كم تاريخ|\bdate\b|what day|today/.test(norm)) {
    const now = new Date();
    return result(
      null,
      en
        ? `Today is ${now.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}.`
        : `اليوم ${now.toLocaleDateString('ar-SA', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}.`,
    );
  }
  return result(
    null,
    en
      ? 'I am a home assistant. Ask me about the relays, or about general information.'
      : 'أنا مساعد منزلي. اسألني عن الريليهات، أو عن معلومة عامة (مع Gemini).',
  );
}

// ============================================================
// تطبيق Express
// ============================================================

const app = express();
app.disable('x-powered-by');

// CORS: يسمح لتطبيق أندرويد (Capacitor) بالاتصال بالسيرفر من أصل مختلف.
// الحماية تبقى عبر رمز TOKEN وليس عبر الكوكيز.
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type, x-token, authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  return next();
});

app.use(express.json({ limit: '100kb' }));

app.use(
  express.static(path.join(__dirname, 'public'), {
    etag: true,
    maxAge: 0,
    setHeaders(res, filePath) {
      if (filePath.endsWith('sw.js')) res.setHeader('Cache-Control', 'no-cache');
    },
  }),
);

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    service: 'voice-relay-assistant',
    gemini: Boolean(GEMINI_API_KEY),
    routerplus: Boolean(ROUTERPLUS_API_KEY),
    provider: ROUTERPLUS_API_KEY ? 'routerplus' : GEMINI_API_KEY ? 'gemini' : 'local',
    model: ROUTERPLUS_API_KEY ? ROUTERPLUS_MODEL : GEMINI_MODEL,
    tokenRequired: Boolean(TOKEN),
    relays: getRelays(),
    updatedAt: getState().updatedAt,
    devices: getAllStates(),
  });
});

// ---------- التفضيلات ----------
app.get('/api/preferences', requireAuth, (req, res) => {
  res.json({ ok: true, preferences: listPreferences() });
});

app.post('/api/preferences', requireAuth, (req, res) => {
  const item = addPreference(req.body?.text);
  if (!item) return res.status(400).json({ ok: false, error: 'نص التفضيل مطلوب' });
  return res.json({ ok: true, item, preferences: listPreferences() });
});

app.delete('/api/preferences/:id', requireAuth, (req, res) => {
  const removed = removePreference(req.params.id);
  if (!removed) return res.status(404).json({ ok: false, error: 'التفضيل غير موجود' });
  return res.json({ ok: true, preferences: listPreferences() });
});

app.delete('/api/preferences', requireAuth, (req, res) => {
  clearPreferences();
  res.json({ ok: true, preferences: [] });
});

// ---------- ذاكرة المحادثة (آخر الرسائل على السيرفر) ----------
app.get('/api/history', requireAuth, (req, res) => {
  res.json({ ok: true, messages: listHistory() });
});

app.delete('/api/history', requireAuth, (req, res) => {
  clearHistory();
  res.json({ ok: true, messages: [] });
});

// ---------- المساعد الذكي ----------
// يُستخدم من الهاتف (/api/ai) ومن الجهاز الصوتي المستقل (/ws/esp32 رسائل voice)
async function runAssistant({ text, history: historyIn, labels: rawLabels, board: rawBoard, lang: rawLang, clientPrefs: rawPrefs }) {
  // السيرفر هو المرجع: يستخدم آخر رسائله المحفوظة، وإن لم توجد بعد يستخدم ما أرسله الهاتف
  const storedHistory = sanitizeHistory(listHistory(), AI_HISTORY_LIMIT);
  const history = storedHistory.length ? storedHistory : sanitizeHistory(historyIn, AI_HISTORY_LIMIT);
  const labels = sanitizeLabels(rawLabels);
  const board = sanitizeDevice(rawBoard);
  const lang = rawLang === 'en' ? 'en' : 'ar';

  // دمج تفضيلات الهاتف مع تفضيلات السيرفر حتى لا يضيع شيء
  const clientPrefs = sanitizePrefTexts(rawPrefs);
  const existing = new Set(listPreferences().map((item) => item.text));
  for (const p of clientPrefs) {
    if (!existing.has(p)) {
      addPreference(p);
      existing.add(p);
    }
  }
  const prefs = listPreferences();

  // اختصار: طقس (لا نعتمد على استدعاء أداة Gemini)
  const weatherMatch = text.match(/(?:الطقس|الجو|الحرارة|طقس)\s*(?:في|بـ|ب)?\s*(.+)/);
  if (weatherMatch && /طقس|جو|حرارة/.test(text)) {
    const city = weatherMatch[1].trim().replace(/[؟?!.]/g, '').trim();
    if (city) {
      const reply = await fetchWeather(city, lang);
      recordExchange(text, reply);
      return { status: 200, body: { ok: true, source: 'weather', action: { type: 'none' }, actions: [], reply, addedPreferences: [], removedPreferences: [] } };
    }
  }

  try {
    const result = ROUTERPLUS_API_KEY
      ? await askRouterPlus({ text, history, labels, prefs, board, lang })
      : GEMINI_API_KEY
        ? await askGemini({ text, history, labels, prefs, board, lang })
        : localFallback({ text, labels, board, lang });
    recordExchange(text, result?.reply);
    return { status: 200, body: { ok: true, ...result } };
  } catch (err) {
    if (err?.errorType === 'insufficient_quota') {
      // لا نعيد المحاولة: الرصيد أو حد الإنفاق يحتاج تدخل الإنسان
      console.error(`[ai] رصيد RouterPlus غير كافٍ (request-id: ${err.requestId || '—'}):`, err.message);
      return {
        status: 402,
        body: {
          ok: false,
          code: 'insufficient_quota',
          error: 'رصيد RouterPlus غير كافٍ. أضف رصيداً من https://app.routerplus.com/console/billing ثم أعد المحاولة.',
        },
      };
    }
    console.error('[ai] فشل طلب الذكاء الاصطناعي:', err.message);
    return {
      status: 502,
      body: {
        ok: false,
        error: 'تعذر الاتصال بخدمة الذكاء الاصطناعي. تحقق من مفتاح ROUTERPLUS_API_KEY أو GEMINI_API_KEY أو حاول مرة أخرى.',
      },
    };
  }
}

app.post('/api/ai', requireAuth, async (req, res) => {
  const text = String(req.body?.text ?? '').trim().slice(0, 500);
  if (!text) return res.status(400).json({ ok: false, error: 'النص مطلوب' });
  const out = await runAssistant({
    text,
    history: req.body?.history,
    labels: req.body?.labels,
    board: req.body?.board,
    lang: req.body?.lang,
    clientPrefs: req.body?.preferences,
  });
  return res.status(out.status).json(out.body);
});

// ---------- مساعد: Microsoft Edge TTS (مجاني) ----------
const ttsCache = new Map(); // key → Buffer (نصوص قصيرة متكررة)
const TTS_CACHE_MAX = 150;

function cacheTts(key, buf) {
  if (ttsCache.size >= TTS_CACHE_MAX) ttsCache.delete(ttsCache.keys().next().value);
  ttsCache.set(key, buf);
}

const TTS_VOICE_AR = String(process.env.TTS_VOICE_AR || 'ar-DZ-AminaNeural').trim();
const TTS_VOICE_EN = String(process.env.TTS_VOICE_EN || 'en-US-JennyNeural').trim();

async function synthesizeEdgeTTS(text, pitch, rate, lang = 'ar') {
  const { MsEdgeTTS, OUTPUT_FORMAT } = await import('msedge-tts');
  const voice = lang === 'en' ? TTS_VOICE_EN : TTS_VOICE_AR;
  let lastErr;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const tts = new MsEdgeTTS();
    try {
      await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3);
      const hz = Math.round((pitch - 1) * 50);
      const pitchStr = `${hz >= 0 ? '+' : ''}${hz}Hz`;
      const { audioStream } = tts.toStream(text, { pitch: pitchStr, rate });
      const chunks = [];
      await new Promise((resolve, reject) => {
        audioStream.on('data', (c) => chunks.push(c));
        audioStream.on('end', resolve);
        audioStream.on('error', reject);
      });
      const buf = Buffer.concat(chunks);
      if (!buf.length) throw new Error('empty audio');
      try {
        tts.close();
      } catch {
        // تجاهل
      }
      return buf;
    } catch (err) {
      lastErr = err;
      try {
        tts.close();
      } catch {
        // تجاهل
      }
      if (attempt < 2) await new Promise((r) => setTimeout(r, 250));
    }
  }
  throw lastErr || new Error('edge tts failed');
}

// ---------- TTS للجهاز الصوتي المستقل: صوت PCM خام 24kHz 16-bit mono ----------
// الجهاز (ESP32 + MAX98357A) يشغل PCM مباشرة بلا فك ترميز MP3.
const ttsPcmCache = new Map();
const TTS_PCM_SAMPLE_RATE = 24000;
const TTS_PCM_CACHE_MAX = 80;

// يجلب MP3 من أول محرّك متاح: Google Cloud TTS ثم Edge TTS ثم Google Translate
async function fetchTtsMp3(text, pitch, rate, lang) {
  const googleKey = String(process.env.GOOGLE_TTS_API_KEY || '').trim();
  if (googleKey) {
    try {
      const body = {
        input: { text },
        voice: { languageCode: lang === 'en' ? 'en-US' : 'ar-XA' },
        audioConfig: {
          audioEncoding: 'MP3',
          speakingRate: Math.min(4, Math.max(0.25, rate)),
          pitch: Math.min(20, Math.max(-20, (pitch - 1) * 12)),
        },
      };
      const r = await fetch(
        `https://texttospeech.googleapis.com/v1/text:synthesize?key=${encodeURIComponent(googleKey)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(20000),
        },
      );
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data?.error?.message || `HTTP ${r.status}`);
      const audio = Buffer.from(String(data?.audioContent || ''), 'base64');
      if (!audio.length) throw new Error('empty audio');
      return { buf: audio, engine: 'google' };
    } catch (err) {
      console.error('[tts:pcm:google] فشل:', err.message);
    }
  }
  try {
    const buf = await synthesizeEdgeTTS(text, pitch, rate, lang);
    return { buf, engine: 'edge' };
  } catch (err) {
    console.error('[tts:pcm:edge] فشل:', err.message);
  }
  const url = `https://translate.google.com/translate_tts?ie=UTF-8&tl=${lang}&client=tw-ob&q=${encodeURIComponent(text)}`;
  const r = await fetch(url, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      Referer: 'https://translate.google.com/',
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (!buf.length) throw new Error('empty audio');
  return { buf, engine: 'translate' };
}

// يفك ترميز MP3 ويحوّله إلى PCM خام: 16-bit LE mono بتردد 24000Hz
async function decodeMp3ToPcm24(mp3) {
  const { MPEGDecoder } = await import('mpg123-decoder');
  const decoder = new MPEGDecoder();
  await decoder.ready;
  try {
    const { channelData, samplesDecoded, sampleRate } = decoder.decode(new Uint8Array(mp3));
    if (!samplesDecoded || !channelData?.length) throw new Error('empty decode');
    const channels = channelData.length;
    const mono = new Float32Array(samplesDecoded);
    for (const data of channelData) {
      for (let i = 0; i < samplesDecoded; i++) mono[i] += data[i] / channels;
    }
    let samples = mono;
    if (sampleRate && sampleRate !== TTS_PCM_SAMPLE_RATE) {
      const ratio = sampleRate / TTS_PCM_SAMPLE_RATE;
      const outLen = Math.max(1, Math.floor(samplesDecoded / ratio));
      const res = new Float32Array(outLen);
      for (let i = 0; i < outLen; i++) {
        const pos = i * ratio;
        const i0 = Math.floor(pos);
        const frac = pos - i0;
        const a = mono[i0] ?? 0;
        const b = mono[i0 + 1] ?? a;
        res[i] = a + (b - a) * frac;
      }
      samples = res;
    }
    const pcm = Buffer.alloc(samples.length * 2);
    for (let i = 0; i < samples.length; i++) {
      const v = Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767)));
      pcm.writeInt16LE(v, i * 2);
    }
    return pcm;
  } finally {
    try {
      decoder.free();
    } catch {
      // تجاهل
    }
  }
}

// تشخيص الصوت: يفحص محرّكي النطق بنص قصير ثابت (بدون نص من المستخدم)
let lastTtsDiag = 0;
app.get('/api/tts/diag', async (req, res) => {
  const now = Date.now();
  if (now - lastTtsDiag < 5000) return res.status(429).json({ ok: false, error: 'too soon' });
  lastTtsDiag = now;
  const out = { ok: false, edge: null, translate: null };
  try {
    const t0 = Date.now();
    const buf = await synthesizeEdgeTTS('مرحبا', 1, 1);
    out.edge = { ok: true, bytes: buf.length, ms: Date.now() - t0 };
  } catch (err) {
    out.edge = { ok: false, error: err.message };
  }
  try {
    const t0 = Date.now();
    const url = `https://translate.google.com/translate_tts?ie=UTF-8&tl=ar&client=tw-ob&q=${encodeURIComponent('مرحبا')}`;
    const r = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        Referer: 'https://translate.google.com/',
      },
      signal: AbortSignal.timeout(10000),
    });
    const b = Buffer.from(await r.arrayBuffer());
    out.translate = { ok: r.ok && b.length > 0, status: r.status, bytes: b.length, ms: Date.now() - t0 };
  } catch (err) {
    out.translate = { ok: false, error: err.message };
  }
  out.ok = Boolean(out.edge?.ok || out.translate?.ok);
  return res.json(out);
});

// ---------- نطق احتياطي (TTS) ----------
// 1) Google Cloud TTS (إذا ضُبط GOOGLE_TTS_API_KEY): عواطف/نبرة حقيقية.
// 2) Google Translate TTS (fallback): غير رسمي، قد يتغير.
app.get('/api/tts', requireAuth, async (req, res) => {
  const text = String(req.query.text || '').trim().slice(0, 200);
  if (!text) return res.status(400).json({ ok: false, error: 'النص مطلوب' });
  const pitch = Number.parseFloat(req.query.pitch) || 1;
  const rate = Number.parseFloat(req.query.rate) || 1;
  const lang = req.query.lang === 'en' ? 'en' : 'ar';

  // صوت خام للجهاز الصوتي المستقل: format=pcm → PCM 16-bit mono 24kHz
  if (req.query.format === 'pcm') {
    const pcmKey = `pcm|${lang === 'en' ? TTS_VOICE_EN : TTS_VOICE_AR}|${lang}|${text}|${pitch.toFixed(2)}|${rate.toFixed(2)}`;
    const cachedPcm = ttsPcmCache.get(pcmKey);
    let pcm = cachedPcm;
    let engine = 'cache';
    if (!pcm) {
      try {
        const { buf, engine: used } = await fetchTtsMp3(text, pitch, rate, lang);
        pcm = await decodeMp3ToPcm24(buf);
        engine = used;
      } catch (err) {
        console.error('[tts:pcm] فشل:', err.message);
        return res.status(502).json({ ok: false, error: 'تعذر توليد الصوت' });
      }
      if (ttsPcmCache.size >= TTS_PCM_CACHE_MAX) ttsPcmCache.delete(ttsPcmCache.keys().next().value);
      ttsPcmCache.set(pcmKey, pcm);
    }
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-TTS-Engine', engine);
    res.setHeader('X-Sample-Rate', String(TTS_PCM_SAMPLE_RATE));
    res.setHeader('X-Format', 's16le-mono');
    return res.send(pcm);
  }

  const cacheKey = `${lang === 'en' ? TTS_VOICE_EN : TTS_VOICE_AR}|${lang}|${text}|${pitch.toFixed(2)}|${rate.toFixed(2)}`;
  const cached = ttsCache.get(cacheKey);
  if (cached) {
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-TTS-Engine', 'cache');
    return res.send(cached);
  }

  const googleKey = String(process.env.GOOGLE_TTS_API_KEY || '').trim();
  if (googleKey) {
    try {
      const body = {
        input: { text },
        voice: { languageCode: lang === 'en' ? 'en-US' : 'ar-XA' },
        audioConfig: {
          audioEncoding: 'MP3',
          speakingRate: Math.min(4, Math.max(0.25, rate)),
          pitch: Math.min(20, Math.max(-20, (pitch - 1) * 12)),
        },
      };
      const r = await fetch(
        `https://texttospeech.googleapis.com/v1/text:synthesize?key=${encodeURIComponent(googleKey)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(20000),
        },
      );
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data?.error?.message || `HTTP ${r.status}`);
      const audio = Buffer.from(String(data?.audioContent || ''), 'base64');
      if (!audio.length) throw new Error('empty audio');
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-TTS-Engine', 'google');
      return res.send(audio);
    } catch (err) {
      console.error('[tts:google] فشل:', err.message);
      // fall through to Google Translate TTS
    }
  }

  // Fallback 1: Microsoft Edge TTS (مجاني، يدعم النبرة/العواطف)
  try {
    const buf = await synthesizeEdgeTTS(text, pitch, rate, lang);
    cacheTts(cacheKey, buf);
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-TTS-Engine', 'edge');
    return res.send(buf);
  } catch (err) {
    console.error('[tts:edge] فشل:', err.message);
    // fall through to Google Translate TTS
  }

  // Fallback 2: Google Translate TTS
  const url = `https://translate.google.com/translate_tts?ie=UTF-8&tl=${lang}&client=tw-ob&q=${encodeURIComponent(text)}`;
  try {
    const r = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        Referer: 'https://translate.google.com/',
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const buf = Buffer.from(await r.arrayBuffer());
    res.setHeader('Content-Type', r.headers.get('content-type') || 'audio/mpeg');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-TTS-Engine', 'translate');
    return res.send(buf);
  } catch (err) {
    console.error('[tts] فشل:', err.message);
    return res.status(502).json({ ok: false, error: 'تعذر توليد الصوت' });
  }
});

// ============================================================
// الجهاز الصوتي المستقل: التعرف على الكلام (Gemini) + تنفيذ الأمر
// ============================================================
const VOICE_MAX_PCM_BYTES = 6 * 16000 * 2; // 6 ثوانٍ كحد أقصى للتسجيل

function pcmToWav(pcm, sampleRate = 16000) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

// تحويل الكلام في ملف WAV إلى نص عبر Gemini
async function transcribeAudio(wav) {
  if (!GEMINI_API_KEY) throw new Error('مفتاح GEMINI_API_KEY غير مضبوط');
  const body = {
    contents: [
      {
        parts: [
          { inline_data: { mime_type: 'audio/wav', data: wav.toString('base64') } },
          {
            text: 'انسخ الكلام المفهوم في هذا التسجيل الصوتي حرفياً كما قيل (عربية أو إنجليزية). أعد النص فقط بدون شرح أو علامات اقتباس. إذا لم يوجد كلام مفهوم أعد كلمة: فراغ',
          },
        ],
      },
    ],
    generationConfig: { temperature: 0, maxOutputTokens: 200 },
  };
  const response = await fetch(GEMINI_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(45000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Gemini: ${data?.error?.message || `HTTP ${response.status}`}`);
  const parts = (data?.candidates?.[0]?.content?.parts || []).filter((p) => p && !p.thought);
  let text = parts
    .filter((p) => typeof p.text === 'string')
    .map((p) => p.text)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["'«»\s]+|["'«»\s]+$/g, '');
  if (/^(?:فراغ|\(فراغ\)|لا يوجد|none|empty)$/i.test(text)) return '';
  return text.slice(0, 300);
}

// تنفيذ أوامر الريليه على لوحة الريليه المنفصلة (نفس مسار أوامر الهاتف)
function applyBoardActions(actions, board) {
  let changed = false;
  for (const action of actions || []) {
    if (!action || !action.type) continue;
    if (action.type === 'set') {
      const relay = clampRelay(action.relay);
      if (!relay) continue;
      const state = Boolean(action.state);
      setRelay(relay, state, board);
      sendToBoards({ type: 'set', relay, state }, board);
      changed = true;
    } else if (action.type === 'toggle') {
      const relay = clampRelay(action.relay);
      if (!relay) continue;
      const state = toggleRelay(relay, board);
      sendToBoards({ type: 'set', relay, state }, board);
      changed = true;
    } else if (action.type === 'all') {
      const state = Boolean(action.state);
      setAll(state, board);
      sendToBoards({ type: 'all', state }, board);
      changed = true;
    }
  }
  if (changed) broadcastState();
}

async function handleVoiceUtterance(wav, { device, lang }) {
  let heard = '';
  try {
    heard = await transcribeAudio(wav);
  } catch (err) {
    console.warn('[voice] فشل التعرف على الصوت:', err.message);
    return { ok: false, error: 'تعذر التعرف على الصوت الآن' };
  }
  const command = heard.trim();
  if (!command) return { ok: true, ignored: true, heard: '' };

  const out = await runAssistant({ text: command, board: device, lang });
  if (out.status !== 200 || !out.body?.ok) {
    return { ok: false, heard, command, error: out.body?.error || 'تعذر تنفيذ الأمر' };
  }
  const actions = Array.isArray(out.body.actions) ? out.body.actions : out.body.action ? [out.body.action] : [];
  applyBoardActions(actions, device);
  return { ok: true, heard, command, reply: out.body.reply || '', actions };
}

// ---------- صوت من المتصفح (الموقع كجهاز صوتي) ----------
app.post('/api/voice', requireAuth, express.raw({ type: 'audio/wav', limit: '2mb' }), async (req, res) => {
  try {
    const wav = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '');
    if (!wav.length) return res.status(400).json({ ok: false, error: 'لا يوجد صوت' });
    const lang = req.query.lang === 'en' ? 'en' : 'ar';
    const board = String(req.query.board || '').replace(/[^\w.-]/g, '').slice(0, 40);
    const device = board || DEFAULT_DEVICE;
    const result = await handleVoiceUtterance(wav, { device, lang });
    return res.json(result);
  } catch (err) {
    console.error('[voice:web] خطأ:', err.message);
    return res.status(500).json({ ok: false, error: 'تعذر معالجة الصوت' });
  }
});

app.use('/api', (req, res) => {
  res.status(404).json({ ok: false, error: 'المسار غير موجود' });
});

// معالج أخطاء عام (JSON غير صالح، حجم كبير، أخطاء غير متوقعة)
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ ok: false, error: 'صيغة JSON غير صالحة' });
  }
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ ok: false, error: 'حجم الطلب كبير جداً' });
  }
  console.error('[server] خطأ غير متوقع:', err);
  return res.status(500).json({ ok: false, error: 'خطأ داخلي في السيرفر' });
});

// ============================================================
// WebSocket: الهاتف + ESP32
// ============================================================

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });

const phones = new Map(); // ws -> { device }
const boards = new Map(); // ws -> { device, lastSeen }

server.on('upgrade', (req, socket, head) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    socket.destroy();
    return;
  }

  const role = url.pathname === '/ws/esp32' ? 'esp32' : url.pathname === '/ws/phone' ? 'phone' : null;
  if (!role) {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }
  if (!tokenMatches(url.searchParams.get('token'))) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }

  const rawDevice = url.searchParams.get('device') || (role === 'esp32' ? 'esp32' : 'phone');
  const device = rawDevice.replace(/[^\w.-]/g, '').slice(0, 40) || 'device';
  // role=voice: جهاز صوتي فقط (ميكروفون + سماعة) بلا ريليه — ليس لوحة ريليه
  const isVoice = role === 'esp32' && url.searchParams.get('role') === 'voice';
  // target: لوحة الريليه التي تنفّذ أوامر هذا الجهاز الصوتي (اختياري)
  const target = (url.searchParams.get('target') || '').replace(/[^\w.-]/g, '').slice(0, 40);

  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.role = isVoice ? 'voice' : role;
    ws.device = device;
    ws.voiceTarget = target || null;
    ws.isAlive = true;
    ws.on('error', () => {});
    wss.emit('connection', ws);
  });
});

function statePayload() {
  const devices = getAllStates();
  // أضف الجهاز الافتراضي فقط إن لم تكن هناك أي لوحة معروفة بعد
  if (!Object.keys(devices).length) {
    devices[DEFAULT_DEVICE] = { relays: Array(RELAY_COUNT).fill(false), updatedAt: null };
  }
  const online = [...new Set([...boards.values()].map((b) => b.device))];
  const known = [...new Set([...Object.keys(devices), ...online, ...listDevices()])].sort();
  const base = devices[DEFAULT_DEVICE] || devices[known[0]];
  return JSON.stringify({
    type: 'state',
    relays: base.relays,
    updatedAt: base.updatedAt,
    devices,
    esp32Online: online.length > 0,
    esp32Devices: online,
    knownDevices: known,
  });
}

function broadcastState() {
  const payload = statePayload();
  for (const ws of phones.keys()) {
    if (ws.readyState === WebSocket.OPEN) ws.send(payload);
  }
}

// لوحة الريليه التي تنفّذ أوامر الجهاز الصوتي:
// target إن حُدد، ثم اللوحة الافتراضية إن كانت متصلة، ثم أول لوحة ريليه متصلة
function resolveVoiceBoard(ws) {
  const online = [...new Set([...boards.values()].map((b) => b.device))];
  if (ws.voiceTarget) return ws.voiceTarget;
  if (online.includes(DEFAULT_DEVICE)) return DEFAULT_DEVICE;
  if (online.length) return online[0];
  return DEFAULT_DEVICE;
}

// إرسال أمر إلى لوحات جهاز واحد فقط (كل ESP32 له حالة مستقلة)
function sendToBoards(payload, board) {
  const target = sanitizeDevice(board);
  const text = JSON.stringify(payload);
  for (const [ws, info] of boards) {
    if (info.device === target && ws.readyState === WebSocket.OPEN) ws.send(text);
  }
}

// دفع حالة السيرفر المحفوظة إلى ESP32 بعد اتصاله
function syncBoard(ws) {
  if (ws.readyState !== WebSocket.OPEN) return;
  const relays = getRelays(ws.device);
  for (let i = 0; i < RELAY_COUNT; i++) {
    ws.send(JSON.stringify({ type: 'set', relay: i + 1, state: relays[i] }));
  }
}

// تنفيذ أمر من الهاتف: تحديث الذاكرة + الحفظ + البث + إرسال الأمر إلى ESP32
function applyPhoneAction(msg, ws) {
  const type = msg?.type;
  const board = sanitizeDevice(msg?.board);

  // تغيير شبكة الواي فاي للوحة من الموقع (لا تُحفظ على السيرفر، تُمرّر فقط)
  if (type === 'wifi') {
    const reply = (ok, message) => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'wifi_result', ok, board, message }));
      }
    };
    const ssid = typeof msg.ssid === 'string' ? msg.ssid.trim() : '';
    const password = typeof msg.password === 'string' ? msg.password : '';
    if (!ssid || ssid.length > 32 || /[\r\n]/.test(ssid)) {
      return reply(false, 'اسم الشبكة غير صالح');
    }
    if (password.length > 63 || /[\r\n]/.test(password)) {
      return reply(false, 'كلمة مرور الشبكة غير صالحة');
    }
    const online = [...boards.values()].some((b) => b.device === board);
    if (!online) {
      return reply(false, `اللوحة ${board} غير متصلة. لا يمكن تغيير الواي فاي الآن.`);
    }
    sendToBoards({ type: 'wifi', ssid, password }, board);
    console.log(`[wifi] طلب تغيير شبكة اللوحة ${board} إلى: ${ssid}`);
    return reply(true, 'أُرسل الأمر إلى اللوحة. قد تنقطع لحظات ثم تتصل بالشبكة الجديدة.');
  }

  if (type === 'set') {
    const relay = clampRelay(msg.relay);
    if (!relay) return;
    const state = Boolean(msg.state);
    setRelay(relay, state, board);
    sendToBoards({ type: 'set', relay, state }, board);
    broadcastState();
    return;
  }

  if (type === 'toggle') {
    const relay = clampRelay(msg.relay);
    if (!relay) return;
    const state = toggleRelay(relay, board);
    sendToBoards({ type: 'set', relay, state }, board);
    broadcastState();
    return;
  }

  if (type === 'all') {
    const state = Boolean(msg.state);
    setAll(state, board);
    sendToBoards({ type: 'all', state }, board);
    broadcastState();
    return;
  }

  if (type === 'get') {
    broadcastState();
  }
}

// استقبال حالة فعلية من ESP32
function handleBoardState(msg, ws) {
  if (!Array.isArray(msg?.relays)) return;
  const relays = msg.relays.slice(0, RELAY_COUNT).map((v) => Boolean(v));
  if (relays.length !== RELAY_COUNT) return;
  const changed = adoptRelays(relays, ws.device);
  if (changed) broadcastState();
}

wss.on('connection', (ws) => {
  if (ws.role === 'phone') {
    phones.set(ws, { device: ws.device });
    ws.send(statePayload());
  } else if (ws.role === 'voice') {
    // الجهاز الصوتي: لا يظهر كلوحة ريليه ولا يستقبل أوامر الريليه
    ws.voice = null;
    ws.voiceBusy = false;
    console.log(`[ws] جهاز صوتي متصل: ${ws.device} (بلا ريليه)`);
  } else {
    boards.set(ws, { device: ws.device, lastSeen: Date.now() });
    ws.voice = null;
    ws.voiceBusy = false;
    console.log(`[ws] ESP32 متصل: ${ws.device} (المتصلون: ${boards.size})`);
    broadcastState(); // إبلاغ الهواتف أن ESP32 متصل
    if (hasSavedState(ws.device)) {
      // حالة السيرفر محفوظة وموثوقة → ادفعها إلى ESP32
      syncBoard(ws);
    } else {
      // لا توجد حالة محفوظة على السيرفر (أول تشغيل أو إعادة نشر Render)
      // → اطلب من ESP32 حالته المحفوظة في الفلاش واعتمدها
      ws.send(JSON.stringify({ type: 'get' }));
    }
  }

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (raw, isBinary) => {
    ws.isAlive = true;

    // الجهاز الصوتي: قطع صوت PCM خام (16kHz 16-bit mono) بين voice_start و voice_end
    if (ws.role !== 'phone' && isBinary) {
      if (ws.voice && Array.isArray(ws.voice.chunks)) {
        if (ws.voice.bytes + raw.length <= VOICE_MAX_PCM_BYTES) {
          ws.voice.chunks.push(raw);
          ws.voice.bytes += raw.length;
        }
      }
      return;
    }

    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (ws.role === 'phone') {
      applyPhoneAction(msg, ws);
      return;
    }

    // رسائل ESP32
    if (msg.type === 'ping') {
      const board = boards.get(ws);
      if (board) board.lastSeen = Date.now();
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'pong' }));
      return;
    }
    if (msg.type === 'pong') return;
    if (msg.type === 'voice_start') {
      ws.voice = { chunks: [], bytes: 0, startedAt: Date.now() };
      return;
    }
    if (msg.type === 'voice_cancel') {
      ws.voice = null;
      return;
    }
    if (msg.type === 'voice_end') {
      const session = ws.voice;
      ws.voice = null;
      const lang = msg.lang === 'en' ? 'en' : 'ar';
      const pcm = session ? Buffer.concat(session.chunks) : Buffer.alloc(0);
      const reply = (payload) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'voice_result', ...payload }));
      };
      if (pcm.length < 1600) return reply({ ok: true, ignored: true, reason: 'too_short' });
      if (ws.voiceBusy) return reply({ ok: false, error: 'الجهاز مشغول بطلب سابق' });
      ws.voiceBusy = true;
      const targetBoard = resolveVoiceBoard(ws);
      handleVoiceUtterance(pcmToWav(pcm), { device: targetBoard, lang })
        .then(reply)
        .catch((err) => {
          console.warn('[voice] خطأ في معالجة الصوت:', err.message);
          reply({ ok: false, error: 'تعذر معالجة الصوت' });
        })
        .finally(() => {
          ws.voiceBusy = false;
        });
      return;
    }
    if (msg.type === 'wifi_ack') {
      // اللوحة استلمت بيانات الشبكة الجديدة — أعلم الهواتف
      const ok = Boolean(msg.ok);
      const payload = JSON.stringify({
        type: 'wifi_result',
        ok,
        board: ws.device,
        message: ok
          ? 'استلمت اللوحة البيانات وتنتقل إلى الشبكة الجديدة الآن.'
          : 'رفضت اللوحة بيانات الشبكة الجديدة.',
      });
      for (const phone of phones.keys()) {
        if (phone.readyState === WebSocket.OPEN) phone.send(payload);
      }
      return;
    }
    if (msg.type === 'state') {
      handleBoardState(msg, ws);
    }
  });

  ws.on('close', () => {
    if (ws.role === 'phone') {
      phones.delete(ws);
    } else if (ws.role === 'voice') {
      console.log(`[ws] انقطع الجهاز الصوتي: ${ws.device}`);
    } else {
      boards.delete(ws);
      console.log(`[ws] انقطع ESP32: ${ws.device} (المتصلون: ${boards.size})`);
      broadcastState();
    }
  });
});

// فحص دوري للاتصالات الميتة (ping/pong على مستوى WebSocket)
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch {
      // تجاهل
    }
  }
}, 30000);
heartbeat.unref?.();

server.listen(PORT, HOST, () => {
  console.log(`✅ المساعد الصوتي يعمل على http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  console.log(`   الذكاء الاصطناعي: ${ROUTERPLUS_API_KEY ? `RouterPlus (${ROUTERPLUS_MODEL})` : GEMINI_API_KEY ? `Gemini (${GEMINI_MODEL})` : 'غير مضبوط — وضع احتياطي محلي'}`);
  console.log(`   رمز الدخول TOKEN: ${TOKEN ? 'مفعّل' : 'غير مضبوط (الحماية معطلة)'}`);
});

function shutdown() {
  clearInterval(heartbeat);
  for (const ws of wss.clients) {
    try {
      ws.close(1001, 'server shutdown');
    } catch {
      // تجاهل
    }
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
