# المساعد الصوتي — تحكّم في 4 ريليهات عبر ESP32

مساعد صوتي عربي يشبه أليكسا: تتكلم بالأمر في تطبيق الهاتف (PWA)، يفهم الأمر عبر Google Gemini، ثم يُرسل الأمر إلى ESP32 عبر WebSocket لتشغيل الريليهات.

```
الهاتف (PWA) ──HTTP /api/ai──► السيرفر (Node.js) ──► Google Gemini
     │                                │
     └──────── WebSocket /ws/phone ───┤
                                      └── WebSocket /ws/esp32 ──► ESP32 + 4 ريليهات
```

## هيكل المشروع

| الملف | الوظيفة |
| --- | --- |
| `server.js` | سيرفر Express + WebSocket + نقطة `/api/ai` مع أدوات Gemini |
| `memory.js` | ذاكرة حالة الريليهات على السيرفر (`data/relay-state.json`) |
| `preferences.js` | ذاكرة التفضيلات على السيرفر (`data/preferences.json`) |
| `public/index.html` | واجهة الهاتف العربية RTL |
| `public/style.css` | التصميم الداكن الزجاجي |
| `public/app.js` | الصوت + WebSocket + الذاكرة المحلية (وفيه إعدادات أسماء الريليهات) |
| `public/manifest.webmanifest` | ملف تثبيت PWA |
| `public/sw.js` | Service Worker (الشبكة أولاً ثم الذاكرة) |
| `resources/logo-source.jpg` | صورة اللوغو الأصلية (البيت + ome) وتُشتق منها كل الأيقونات |
| `public/logo.png` و `public/icons/logo-mark.png` | اللوغو الكامل ورمز البيت للترويسة (خلفية شفافة) |
| `public/icons/` | أيقونات PNG للـ PWA (192 و512 وmaskable وapple-touch) |
| `scripts/generate-icons.mjs` | توليد اللوغو وكل الأيقونات من `resources/logo-source.jpg` عبر `npm run icons` |
| `capacitor.config.json` و `android/` | مشروع تطبيق أندرويد (Capacitor) مع إضافة الصوت الأصلية |
| `esp32/esp32_relays.ino` | كود ESP32 |
| `.env.example` | نموذج متغيرات البيئة |

---

## 1) التشغيل المحلي

المتطلبات: Node.js 18 أو أحدث، وحساب Google AI Studio للحصول على مفتاح Gemini المجاني.

```bash
cp .env.example .env
# عدّل .env وضع فيه TOKEN و GEMINI_API_KEY
npm install
HOST=127.0.0.1 npm start
```

على Windows (Git Bash) يعمل السطر الأخير كما هو. افتح المتصفح على:

```
http://localhost:3000
```

- الصفحة تطلب رمز `TOKEN` مرة واحدة إذا ضبطته في `.env` (زر الترس في الأعلى).
- الميكروفون يعمل على `localhost` أو على HTTPS. إذا فتحت الصفحة من هاتف عبر IP الشبكة المحلية بدون HTTPS فقد يعمل الصوت أو يُمنع حسب المتصفح — الأزرار تعمل دائماً.
- بدون `GEMINI_API_KEY` يعمل السيرفر بوضع احتياطي محلي بسيط (أوامر عربية أساسية) للتجربة.

### متغيرات البيئة

| المتغير | مطلوب | الوصف |
| --- | --- | --- |
| `PORT` | لا | منفذ السيرفر. Render يضبطه تلقائياً. محلياً 3000. |
| `HOST` | لا | العنوان الذي يستمع عليه السيرفر. اتركه `0.0.0.0` على Render، واستخدم `127.0.0.1` محلياً. |
| `TOKEN` | نعم للنشر | رمز سري واحد للهاتف والـ ESP32. اجعله طويلاً وعشوائياً (حروف وأرقام بدون رموز خاصة). إذا تُرك فارغاً تُعطَّل الحماية. |
| `GEMINI_API_KEY` | نعم للذكاء الاصطناعي | مفتاح Google Gemini المجاني. |
| `GEMINI_MODEL` | لا | افتراضياً `gemini-3.1-flash-lite`. يمكن تغييره إلى `gemini-3.1-flash-lite` أو `gemini-flash-lite-latest`. |
| `DATA_DIR` | لا | مجلد ملفات الحالة، افتراضياً `./data`. |

### الحصول على مفتاح Gemini المجاني

1. ادخل إلى <https://aistudio.google.com/apikey>.
2. اضغط **Create API key** وأنشئ مفتاحاً.
3. ضع المفتاح في `GEMINI_API_KEY` داخل `.env` (أو في متغيرات Render).

### واجهات السيرفر

| الطريقة | المسار | الوصف |
| --- | --- | --- |
| GET | `/api/health` | فحص جاهزية السيرفر |
| POST | `/api/ai` | فهم أمر عربي وإرجاع العملية والرد |
| GET | `/api/preferences` | قائمة التفضيلات |
| POST | `/api/preferences` | إضافة تفضيل: `{ "text": "..." }` |
| DELETE | `/api/preferences/:id` | حذف تفضيل واحد |
| DELETE | `/api/preferences` | حذف كل التفضيلات |
| WS | `/ws/phone?device=...&token=...` | اتصال الهاتف |
| WS | `/ws/esp32?device=...&token=...` | اتصال ESP32 |

طلبات REST المحمية تحتاج الترويسة `x-token: <TOKEN>` (أو `Authorization: Bearer <TOKEN>`).

**مثال `/api/ai`:**

```json
// الطلب
{
  "text": "أطفئه",
  "history": [
    { "role": "user", "text": "شغّل ريليه المطبخ" },
    { "role": "assistant", "text": "تم تشغيل إضاءة المطبخ." }
  ],
  "labels": [{ "id": 2, "name": "إضاءة المطبخ", "room": "المطبخ" }],
  "preferences": ["الريليه الثاني اسمه سخان الحمام"]
}

// الرد
{
  "ok": true,
  "source": "gemini",
  "action": { "type": "set", "relay": 2, "state": false },
  "actions": [{ "type": "set", "relay": 2, "state": false }],
  "reply": "تم إطفاء إضاءة المطبخ.",
  "addedPreferences": [],
  "removedPreferences": []
}
```

أنواع العملية `action.type`: `set` (مع `relay` و`state`)، `toggle` (مع `relay`)، `all` (مع `state`)، `get`، `none`.

**رسائل WebSocket:**

- الهاتف → السيرفر: `{"type":"set","relay":1,"state":true,"board":"esp32-1"}`، `{"type":"toggle","relay":2,"board":"esp32-1"}`، `{"type":"all","state":false,"board":"esp32-1"}`، `{"type":"get","board":"esp32-1"}`. حقل `board` اختياري وافتراضيه `esp32-1`.
- السيرفر → الهاتف (عند كل تغيير وعند الاتصال): `{"type":"state","relays":[false,true,false,false],"updatedAt":"...","devices":{"esp32-1":{"relays":[...],"updatedAt":"..."}},"esp32Online":true,"esp32Devices":["esp32-1"],"knownDevices":["esp32-1"]}`.
- السيرفر → ESP32: `set` و`toggle` و`all` و`get` و`ping` (تُرسل فقط إلى لوحات الجهاز المحدد في `board`).
- ESP32 → السيرفر: `{"type":"state","relays":[...],"device":"esp32-1"}` و`{"type":"ping"}` (كل 60 ثانية).

### عدة لوحات ESP32 مستقلة

يمكن توصيل أكثر من لوحة ESP32 بالسيرفر، وكل لوحة تتحكم بها بشكل مستقل:

1. في كل لوحة ارفع كود `esp32/esp32_relays.ino` مع `DEVICE_ID` مختلف: `esp32-1`، `esp32-2`، `esp32-3`...
2. في التطبيق اختر اللوحة من القائمة في الشريط السفلي (بجانب مؤشر الاتصال).
3. الأوامر الصوتية والأزرار والريليهات المعروضة تخص اللوحة المختارة فقط، وحالة كل لوحة تُحفظ منفصلة في `data/relay-state.json` تحت `devices`.
4. أسماء الريليهات في `RELAYS` داخل `public/app.js` والتفضيلات المحفوظة مشتركة بين كل اللوحات حالياً.

---

## 2) النشر المجاني على Render

1. أنشئ مستودعاً على GitHub وارفع إليه ملفات المشروع (بدون `node_modules` وبدون `.env`، فهما في `.gitignore`).
   ```bash
   git init
   git add .
   git commit -m "Voice relay assistant"
   git branch -M main
   git remote add origin https://github.com/<اسمك>/<المستودع>.git
   git push -u origin main
   ```
2. من لوحة Render: **New → Web Service** ثم اختر المستودع.
3. املأ الإعدادات:
   - **Runtime**: Node
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
   - **Instance Type**: Free
   - **Health Check Path**: `/api/health`
4. في قسم **Environment Variables** أضف:
   - `TOKEN` = رمز سري طويل من اختيارك
   - `GEMINI_API_KEY` = مفتاح Gemini
   - `GEMINI_MODEL` = `gemini-3.1-flash-lite` (اختياري)
   - لا تضف `PORT`، فـ Render يضبطه تلقائياً.
5. اضغط **Create Web Service** وانتظر انتهاء النشر. ستحصل على رابط مثل:
   ```
   https://your-app.onrender.com
   ```
6. افتح الرابط من الهاتف. عند أول فتح اضغط زر الترس ⚙️ وأدخل رمز `TOKEN`.

ملاحظات Render:

- الخطة المجانية تدخل في سكون بعد حوالي 15 دقيقة بدون حركة. نبضة `ping` من ESP32 كل 60 ثانية تُبقيه مستيقظاً. أول اتصال بعد السكون قد يتأخر حتى 50 ثانية.
- **HTTPS متوفر تلقائياً** على Render، وهو مطلوب لتثبيت التطبيق على الشاشة الرئيسية ولعمل الميكروفون وService Worker.
- **نظام الملفات مؤقت على الخطة المجانية**: قد تفقد ملفات `data/relay-state.json` و`data/preferences.json` عند إعادة النشر أو إعادة تشغيل الخدمة. لذلك آخر حالة موثوقة للريليهات تبقى على ESP32 (في الفلاش) وعلى الهاتف (آخر حالة معروضة وتفضيلات محلية). عند اتصال ESP32 بسيرفر بلا ملف حالة، يعتمد السيرفر حالة ESP32 ويحفظها من جديد.

---

## 3) رفع الكود إلى ESP32

### المتطلبات

1. ثبّت **Arduino IDE 2**.
2. أضف حزمة لوحة ESP32: **File → Preferences → Additional boards manager URLs** ثم:
   ```
   https://espressif.github.io/arduino-esp32/package_esp32_index.json
   ```
   ومن **Boards Manager** ثبّت `esp32` by Espressif Systems.
3. من **Library Manager** ثبّت:
   - `WebSockets` by Markus Sattler (links2004/arduinoWebSockets)
   - `ArduinoJson` by Benoit Blanchon (الإصدار 7.x)

### تعديل الإعدادات في أعلى `esp32/esp32_relays.ino`

```cpp
#define WIFI_SSID "اسم_شبكة_الواي_فاي"
#define WIFI_PASSWORD "كلمة_مرور_الواي_فاي"

#define SERVER_HOST "your-app.onrender.com"   // من Render بدون https://
#define SERVER_PORT 443
#define SERVER_SSL true
#define SERVER_TOKEN "نفس_رمز_TOKEN_في_Render"
#define DEVICE_ID "esp32-1"   // معرّف فريد لكل لوحة (esp32-1، esp32-2...)

const uint8_t RELAY_PINS[RELAY_COUNT] = {26, 27, 32, 33};
#define RELAY_ACTIVE_LOW false
```

- دبابيس 26 و27 و32 و33 هي الافتراضية ويمكن تغييرها.
- إذا كانت وحدة الريليه تعمل بـ LOW (شائعة في الوحدات الصينية) اجعل `RELAY_ACTIVE_LOW true`.
-ESP32 يدعم 2.4GHz فقط في الواي فاي.

### خطوات الرفع

1. افتح `esp32/esp32_relays.ino` في Arduino IDE.
2. اختر اللوحة **Tools → Board → ESP32 Arduino → ESP32 Dev Module** (أو لوحتك).
3. اختر المنفذ **Tools → Port → COMx** (على Windows) أو `/dev/ttyUSB0` (على Linux).
4. اضغط **Upload** (سهم الرفع). إذا فشل الرفع اضغط زر **BOOT** على اللوحة أثناء بدء الرفع.
5. افتح **Serial Monitor** بسرعة `115200` لمشاهدة رسائل الاتصال:
   ```
   [WiFi] connected, IP: 192.168.1.50
   [WS] connected to server
   ```
6. افتح تطبيق الهاتف: سيتحول مؤشر ESP32 في الشريط السفلي إلى «ESP32 متصل».

### توصيل الريليهات (تنبيه)

لا تشغّل ملفات الريليه مباشرة من دبابيس ESP32. استخدم **وحدة ريليه جاهزة** (Relay Module) بها ترانزستور وديود حماية:

- `VCC` للوحدة من 5V مناسب (حسب الوحدة)، و`GND` مشترك مع ESP32.
- `IN1..IN4` إلى الدبابيس 26، 27، 32، 33.
- أحمال 220V تمر عبر نقاط `COM` و`NO` في الريليه فقط، مع فصل الكهرباء قبل التوصيل.

---

## 4) الذاكرة (ثلاث طبقات)

| الطبقة | المكان | الملف/المفتاح | ماذا تحفظ | متى تُمسح |
| --- | --- | --- | --- | --- |
| المحادثة | الهاتف فقط | `localStorage` بالمفتاح `sami.history` | آخر 10 رسائل (كلامك وردود المساعد) وتُرسل مع كل طلب إلى `/api/ai` لفهم السياق مثل «أطفئه» بعد «شغّل ريليه المطبخ» | زر **مسح المحادثة** في بطاقة المساعد، أو مسح بيانات المتصفح |
| التفضيلات | الهاتف + السيرفر | `localStorage` بالمفتاح `sami.prefs` + `data/preferences.json` عبر `preferences.js` | الأسماء والأغراض التي ذكرتها (مثل «الريليه الثاني اسمه سخان الحمام»). تُرسل ضمن تعليمات النظام إلى Gemini مع كل طلب | زر **حذف** أو **حذف الكل** في نافذة التفضيلات (أيقونة الشرائح أعلى الصفحة)، أو أمر «انسَ…» |
| حالة الريليهات | السيرفر + ESP32 + الهاتف | `data/relay-state.json` عبر `memory.js` + فلاش ESP32 (NVS عبر `Preferences.h` باسم `relays`) | آخر حالة تشغيل/إطفاء للريليهات الأربعة | السيرفر: يفقد الملف عند إعادة نشر Render المجانية (وحينها تُعتمد حالة ESP32). ESP32: تبقى بعد انقطاع الكهرباء، وتُمسح فقط بمسح الفلاش أو أمر Erase Flash. |

كيف تعمل المزامنة:

- كل تغيير من الهاتف يُحفظ فوراً في `memory.js` (كتابة آمنة: ملف مؤقت ثم إعادة تسمية) ويُبثّ لكل الهواتف المتصلة ويُرسل إلى ESP32.
- ESP32 يحفظ الحالة في NVS عند كل تغيير، ويعيد تشغيل الريليهات على آخر حالة فور الإقلاع.
- عند اتصال ESP32: إذا كان لدى السيرفر ملف حالة محفوظ يدفعه إلى ESP32، وإذا لم يوجد (أول تشغيل أو بعد إعادة نشر Render) يطلب السيرفر من ESP32 حالته ويعتمدها.
- الهاتف يعرض الحالة الواردة من السيرفر فور الاتصال، ويخزن نسخته المحلية من التفضيلات والمحادثة.

---

## 5) تطبيق الهاتف (PWA)

- **التثبيت على أندرويد (Chrome)**: افتح رابط Render ثم القائمة ⋮ → **تثبيت التطبيق / إضافة إلى الشاشة الرئيسية**.
- **التثبيت على آيفون (Safari)**: زر المشاركة → **إضافة إلى الشاشة الرئيسية**.
- التثبيت يحتاج **HTTPS**، وهو متوفر تلقائياً على Render (وليس على `http://IP` محلي).
- الصفحة تُجلب من الشبكة أولاً ثم من الذاكرة (network-first)، لذلك تصلك التحديثات فوراً وتفتح الواجهة أيضاً بدون إنترنت. التحكم في الريليهات يحتاج اتصالاً بالسيرفر.
- أسماء الريليهات والغرف تُعدّل من مكان واحد: المصفوفة `RELAYS` في أعلى `public/app.js`.
- التعرف على الصوت يحتاج متصفحاً يدعم `SpeechRecognition` (Chrome على أندرويد وسطح المكتب، Safari على iOS حديثاً). عند عدم الدعم تظهر رسالة واضحة وتبقى الأزرار تعمل.
- زر **مسح المحادثة** يمسح ذاكرة المحادثة فقط. زر الترس ⚙️ لإدخال رمز `TOKEN`. أيقونة الشرائح لعرض التفضيلات وحذفها.

---

## 6) استكشاف الأخطاء

| المشكلة | الحل |
| --- | --- |
| «رمز الدخول غير صحيح» | افتح الترس ⚙️ وأدخل نفس `TOKEN` الموجود في `.env` أو في Render. |
| الميكروفون لا يعمل | استخدم HTTPS أو `localhost`، واسمح للمتصفح بالميكروفون. جرّب Chrome. |
| ESP32 لا يتصل | تحقق من `SERVER_HOST` (بدون `https://`)، `SERVER_PORT 443`، `SERVER_SSL true`، تطابق `TOKEN`، وأن الواي فاي 2.4GHz. راقب Serial Monitor. |
| رد Gemini بطيء أو خطأ 502 | تحقق من `GEMINI_API_KEY` وحصة الخطة المجانية، أو جرّب `GEMINI_MODEL=gemini-3.1-flash-lite`. |
| السيرفر يستيقظ متأخراً | طبيعي في خطة Render المجانية بعد السكون؛ نبضة ESP32 كل 60 ثانية تمنعه أثناء تشغيل الجهاز. |
| الريليه يعمل بالعكس | اجعل `RELAY_ACTIVE_LOW true` في كود ESP32. |

---

## 7) تطبيق أندرويد (APK) — مشروع Capacitor جاهز

المشروع يحتوي على مشروع أندرويد كامل في مجلد `android/` (Capacitor 9) مع إضافة أصلية للصوت:

- `android/app/src/main/java/com/voicerelay/assistant/SpeechPlugin.java`: تحويل الكلام العربي إلى نص عبر `SpeechRecognizer`، والنطق عبر `TextToSpeech`.
- `MainActivity.java`: تسجيل الإضافة `Speech` تلقائياً.
- `AndroidManifest.xml`: إذن `RECORD_AUDIO` وتعريف خدمات التعرّف على الصوت والنطق.
- `public/app.js`: يكتشف التطبيق الأصلي (`window.Capacitor`) ويستخدم الإضافة الأصلية بدلاً من Web Speech API.

### خطوات بناء APK

لم أبنِ ملف APK في هذه البيئة لعدم توفر Java وAndroid SDK، لذلك نفّذ الخطوات التالية على جهاز فيه Android Studio:

1. ثبّت **Android Studio** (يتضمن JDK وأدوات Android SDK).
2. من مجلد المشروع:
   ```bash
   npm install
   npx cap sync android    # انسخ public/ المحدّثة إلى المشروع (أو npm run cap:sync)
   npx cap open android
   ```
3. في Android Studio: **Build → Build Bundle(s) / APK(s) → Build APK(s)**.
   أو من الطرفية:
   ```bash
   cd android
   ./gradlew assembleDebug        # Linux / macOS
   gradlew.bat assembleDebug      # Windows
   ```
   يظهر الملف في:
   ```
   android/app/build/outputs/apk/debug/app-debug.apk
   ```
   انسخه إلى الهاتف وثبّته (فعّل «تثبيت من مصادر غير معروفة»).

### إعداد التطبيق على الهاتف

1. عند أول تشغيل تظهر نافذة الإعدادات تلقائياً.
2. أدخل **عنوان السيرفر**: رابط Render مثل `https://your-app.onrender.com` (بدون مسار إضافي).
3. أدخل **رمز الدخول** `TOKEN` نفسه المضبوط في Render.
4. اضغط **حفظ وإعادة الاتصال**. يُحفظ العنوان والرمز على الهاتف فقط.

ملاحظات مهمة:

- عند أول ضغط على الميكروفون يطلب التطبيق إذن الميكروفون.
- التعرّف على الصوت في الإضافة الأصلية يحتاج إنترنت (خدمة Google على الهاتف) وخدمة تعرّف عربية مثبتة على الجهاز.
- السيرفر يسمح بطلبات التطبيق من أصل مختلف (CORS)، والحماية تبقى عبر `TOKEN`.
- بعد أي تعديل على `public/` نفّذ `npx cap sync android` قبل البناء.
- الأيقونات: `npm run icons` يولّد اللوغو وأيقونات PWA وأيقونات أندرويد وشاشة البداية من `resources/logo-source.jpg`.

### بديل بدون Capacitor: PWABuilder (TWA)

1. انشر السيرفر على Render أولاً (HTTPS).
2. ادخل إلى <https://www.pwabuilder.com> وضع رابط Render.
3. اضغط **Package for stores → Android** واستخدم أيقونة `resources/icon.png` (1024) عند الطلب.
4. نزّل ملف APK / AAB وثبّته.

تطبيق TWA يعمل بمحرك Chrome على الهاتف، لذلك يدعم `SpeechRecognition` في المتصفح مباشرة. اختر Capacitor إن أردت تطبيقاً مستقلاً بلا شريط متصفح، أو PWABuilder إن أردت أقل خطوات بناء.
