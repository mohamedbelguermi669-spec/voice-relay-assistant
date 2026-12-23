/*
 * ============================================================
 *  المساعد الصوتي — لوحة صوت فقط: ميكروفون + سماعة (بلا ريليه)
 * ============================================================
 *  المكتبات المطلوبة (من Arduino Library Manager):
 *    - WebSockets        (links2004/arduinoWebSockets)
 *    - ArduinoJson       (bblanchon/ArduinoJson الإصدار 7.x)
 *    - WiFiManager       (tzapu/WiFiManager الإصدار 2.0.x) — لإعداد الواي فاي من الهاتف
 *    - ESP32 board package (Espressif) من Boards Manager
 *    مكتبة I2S و HTTPClient مدمجتان مع حزمة ESP32 (لا تحتاج تثبيتاً).
 *
 *  كيف يعمل الجهاز الصوتي:
 *    - يسمع باستمرار عبر ميكروفون I2S (INMP441). عند اكتشاف كلام (مستوى الصوت فوق
 *      ضجيج الغرفة) يرسل الصوت عبر WebSocket إلى السيرفر (16kHz، 16-bit، mono).
 *    - السيرفر يحوّل الكلام إلى نص عبر Gemini، ثم ينفّذ الأمر مباشرة ويرد بصوت.
 *      لا توجد كلمة تنبيه: كل كلام مفهوم يُعتبر أمراً.
 *    - الرد الصوتي: يجلب الجهاز PCM خام من /api/tts?format=pcm ويشغّله عبر
 *      مضخم MAX98357A وسماعة.
 *
 *  لوحتان منفصلتان:
 *    - هذه اللوحة: جهاز صوتي فقط (ميكروفون INMP441 + مضخم MAX98357A + سماعة). لا ريليه عليها.
 *    - لوحة ESP32 أخرى: تعمل بكود esp32/esp32_relays.ino ومتصلة بوحدة الريليه.
 *      السيرفر يرسل أمر الريليه إلى تلك اللوحة بعد فهم الأمر الصوتي.
 *
 *  التوصيلات (كلها على الجهة اليسرى من لوحة ESP32 ذات 38 دبوساً):
 *    INMP441 (ميكروفون I2S):  VDD→3V3  GND→GND  L/R→GND  SCK→GPIO32  WS→GPIO33  SD→GPIO25
 *    MAX98357A (مضخم I2S):    VIN→5V   GND→GND  BCLK→GPIO26  LRC→GPIO27  DIN→GPIO14
 *    ملاحظة: L/R في INMP441 يجب أن يكون على GND (القناة اليسرى).
 *
 *  كيف يعمل الاتصال بالسيرفر:
 *    - يتصل بالواي فاي المحفوظة، وإن لم توجد أو فشل الاتصال يفتح شبكة إعداد
 *      يتصل بها الهاتف ويختار منها شبكة المكان الجديد دون رفع الكود من جديد.
 *    - ثم يتصل بسيرفر Render عبر WebSocket آمن (wss) بمسار يحمل role=voice
 *      حتى يعرف السيرفر أنه جهاز صوتي بلا ريليه.
 *    - يستقبل رسائل: voice_result / ping / pong / wifi.
 *    - يرسل ping كل 60 ثانية لإبقاء سيرفر Render المجاني مستيقظاً.
 *    - يعيد الاتصال تلقائياً بالواي فاي وبالسيرفر.
 *
 *  كود لوحة الريليه المنفصلة: esp32/esp32_relays.ino
 * ============================================================
 */

#include <WiFi.h>
#include <esp_wifi.h>
#include <esp_mac.h>
#include <WiFiManager.h>
#include <WebSocketsClient.h>
#include <ArduinoJson.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <driver/i2s.h>

// ============================================================
// 1) إعدادات الواي فاي — عبر الهاتف (WiFiManager)
// ============================================================
// الطريقة الأسهل: اكتب اسم شبكة الواي فاي وكلمة مرورها مباشرة في WIFI_SSID و WIFI_PASS أدناه
// (يجب أن تكون الشبكة 2.4GHz). يتصل بها الجهاز مباشرة بلا شبكة إعداد ولا متصفح.
// إذا تركتهما فارغين ""، يعمل الجهاز بطريقة WiFiManager: يتصل بالشبكة المحفوظة،
// وإن فشل يفتح شبكة إعداد:
// 1) اتصل من الهاتف بالشبكة: RelaySetup-<معرّف اللوحة> (مثال: RelaySetup-esp32-a1b2c3)
//   2) بكلمة المرور: WIFI_AP_PASSWORD (8 أحرف على الأقل، أو "" لشبكة مفتوحة)
//   3) افتح المتصفح على 192.168.4.1 واختر شبكة المكان الجديد وأدخل كلمة مرورها
//   4) تُحفظ الشبكة في فلاش ESP32 وتبقى بعد إعادة التشغيل
#define WIFI_SSID ""                // اسم شبكة الواي فاي (2.4GHz) — الطريقة الأسهل
#define WIFI_PASS ""                // كلمة مرور الواي فاي
#define WIFI_AP_PASSWORD "relay1234"
#define WIFI_PORTAL_TIMEOUT_S 0     // 0 = شبكة الإعداد تبقى مفتوحة دائماً حتى يتم ضبط الواي فاي
#define WIFI_BOOT_PIN 0             // زر BOOT على اللوحة
#define WIFI_BOOT_HOLD_MS 3000UL    // أمسك زر BOOT عند التشغيل 3 ثوانٍ لمسح شبكة الواي فاي المحفوظة

// ============================================================
// 2) إعدادات السيرفر — عدّل هنا
// ============================================================
// عنوان سيرفر Render بدون https:// وبدون مسار
// مثال: "voice-relay-assistant.onrender.com"
#define SERVER_HOST "your-app.onrender.com"
#define SERVER_PORT 443          // 443 لـ wss على Render — أو 3000 لسيرفر محلي
#define SERVER_SSL true          // false عند الاتصال المحلي بدون TLS
#define SERVER_TOKEN "ضع_نفس_رمز_TOKEN_هنا"
#define DEVICE_ID "auto"         // "auto" = معرّف فريد تلقائي من عنوان MAC لكل لوحة (مثل esp32-a1b2c3) — ارفع نفس الكود على أي عدد من اللوحات. أو اكتب اسماً ثابتاً مثل "esp32-1".
#define VOICE_LANG "ar"          // لغة الجهاز الصوتي: "ar" أو "en"

// ============================================================
// 3) لوحة الريليه — لوحة ESP32 أخرى منفصلة
// ============================================================
// هذه اللوحة لا ريليه عليها. الريليه متصل بلوحة ESP32 أخرى بكود esp32/esp32_relays.ino.
// اتركه "" ليختار السيرفر أول لوحة ريليه متصلة تلقائياً،
// أو اكتب معرّف لوحة الريليه مثل "esp32-1" (أو esp32-a1b2c3 من Serial Monitor).
#define RELAY_BOARD ""

#define PING_INTERVAL_MS 60000UL // نبضة إبقاء السيرفر مستيقظاً كل 60 ثانية
#define WIFI_RETRY_MS 10000UL    // إعادة محاولة الواي فاي كل 10 ثوانٍ
#define WIFI_PORTAL_AFTER_RETRIES 30UL // بعد 30 محاولة (~5 دقائق) بلا اتصال تُفتح شبكة الإعداد
#define WS_RETRY_MS 5000UL       // إعادة محاولة WebSocket كل 5 ثوانٍ

// ============================================================
// 4) إعدادات الصوت — الميكروفون والمضخم والكشف عن الكلام
// ============================================================
// كل المنافذ على الجهة اليسرى من لوحة ESP32 (38 دبوساً) لتسهيل التوصيل
#define MIC_SCK 32               // INMP441 SCK
#define MIC_WS 33                // INMP441 WS
#define MIC_SD 25                // INMP441 SD
#define AMP_BCLK 26              // MAX98357A BCLK
#define AMP_LRC 27               // MAX98357A LRC
#define AMP_DIN 14               // MAX98357A DIN
#define MIC_SAMPLE_RATE 16000    // تردد التسجيل المرسل للسيرفر
#define AMP_SAMPLE_RATE 24000    // تردد صوت الرد القادم من السيرفر (PCM 24kHz)
#define MIC_GAIN 4              // تضخيم الميكروفون (ارفعها إذا كان صوتك لا يُلتقط، أو خفّضها إذا كان هناك تشويش)
#define VAD_START_FACTOR 3.0f    // بدء التسجيل: أعلى من ضجيج الغرفة بهذا المضاعف
#define VAD_START_MIN 70.0f      // أدنى مستوى لبدء التسجيل (بعد التضخيم)
#define VAD_SILENCE_FACTOR 2.0f  // اعتبار الصوت صمتاً: أقل من ضجيج الغرفة بهذا المضاعف
#define VAD_SILENCE_MIN 45.0f    // أدنى مستوى لاعتبار الصوت صمتاً
#define VAD_SILENCE_MS 850UL     // مدة الصمت التي تُنهي التسجيل
#define VAD_MIN_MS 350UL         // أقصر تسجيل يُرسل للسيرفر
#define VAD_MAX_MS 5500UL        // أطول تسجيل (يُقطع تلقائياً)
#define VOICE_RESULT_TIMEOUT_MS 50000UL // أقصى انتظار لرد السيرفر بعد إرسال الصوت

// ============================================================
// معرّف اللوحة (تلقائي من MAC إن كان DEVICE_ID = "auto")
// ============================================================
String deviceId = "esp32";
String apName = "RelaySetup-esp32";

// تعريف مسبق: تُستخدم في playVoiceReply قبل تعريفها
String serverHost();

String makeAutoDeviceId() {
  uint8_t mac[6] = {0};
  esp_read_mac(mac, ESP_MAC_WIFI_STA);
  char buf[24];
  snprintf(buf, sizeof(buf), "esp32-%02x%02x%02x", mac[3], mac[4], mac[5]);
  return String(buf);
}

void initDeviceId() {
  deviceId = (strcmp(DEVICE_ID, "auto") == 0) ? makeAutoDeviceId() : String(DEVICE_ID);
  apName = "RelaySetup-" + deviceId;
}

// ============================================================
// المتغيرات العامة
// ============================================================
WebSocketsClient wsClient;
WiFiManager wm;

unsigned long lastPing = 0;
unsigned long lastWifiTry = 0;
uint16_t wifiRetries = 0;
bool wsStarted = false;

// تغيير الواي فاي القادم من الموقع (يُطبق في loop بعد إرسال الإقرار)
String newWifiSsid = "";
String newWifiPass = "";
bool wifiChangePending = false;
unsigned long wifiChangeAt = 0;

// ============================================================
// حالة الجهاز الصوتي
// ============================================================
enum VoiceState { VOICE_IDLE, VOICE_RECORDING, VOICE_WAIT_RESULT };
VoiceState voiceState = VOICE_IDLE;
bool voiceReady = false;
unsigned long voiceRecStart = 0;
unsigned long voiceLastLoud = 0;
unsigned long voiceWaitStart = 0;
unsigned long nextWaitPrintAt = 0;
unsigned long nextMicPrintAt = 0;
uint8_t voiceLoudChunks = 0;
float micNoiseFloor = 40.0f;
float micDc = 0.0f;
String pendingReply = "";
bool pendingErrorBeep = false;

#define MIC_CHUNK_SAMPLES 512    // 32ms عند 16kHz
int16_t micChunk[MIC_CHUNK_SAMPLES];

// ============================================================
// إرسال الرسائل إلى السيرفر
// ============================================================
void sendPing() {
  JsonDocument doc;
  doc["type"] = "ping";
  doc["device"] = deviceId;
  String out;
  serializeJson(doc, out);
  wsClient.sendTXT(out);
}

void sendJsonControl(const char *type) {
  JsonDocument doc;
  doc["type"] = type;
  String out;
  serializeJson(doc, out);
  wsClient.sendTXT(out);
}

// ============================================================
// التعرّف على الصوت: I2S + كشف الكلام + إرسال PCM عبر WebSocket
// ============================================================
void initVoice() {
  // --- الميكروفون: INMP441 على منفذ I2S 0 (استقبال 32-bit، القناة اليسرى فقط) ---
  i2s_config_t micCfg;
  memset(&micCfg, 0, sizeof(micCfg));
  micCfg.mode = (i2s_mode_t)(I2S_MODE_MASTER | I2S_MODE_RX);
  micCfg.sample_rate = MIC_SAMPLE_RATE;
  micCfg.bits_per_sample = I2S_BITS_PER_SAMPLE_32BIT;
  micCfg.channel_format = I2S_CHANNEL_FMT_ONLY_LEFT;
  micCfg.communication_format = I2S_COMM_FORMAT_STAND_I2S;
  micCfg.intr_alloc_flags = ESP_INTR_FLAG_LEVEL1;
  micCfg.dma_buf_count = 4;
  micCfg.dma_buf_len = 256;
  micCfg.use_apll = false;
  micCfg.tx_desc_auto_clear = false;
  micCfg.fixed_mclk = 0;

  i2s_pin_config_t micPins;
  memset(&micPins, 0, sizeof(micPins));
  micPins.mck_io_num = I2S_PIN_NO_CHANGE;
  micPins.bck_io_num = MIC_SCK;
  micPins.ws_io_num = MIC_WS;
  micPins.data_out_num = I2S_PIN_NO_CHANGE;
  micPins.data_in_num = MIC_SD;

  esp_err_t e1 = i2s_driver_install(I2S_NUM_0, &micCfg, 0, NULL);
  esp_err_t e2 = (e1 == ESP_OK) ? i2s_set_pin(I2S_NUM_0, &micPins) : e1;
  if (e2 != ESP_OK) {
    Serial.printf("[voice] mic init failed: %d\n", (int)e2);
    return;
  }
  i2s_zero_dma_buffer(I2S_NUM_0);

  // --- السماعة: MAX98357A على منفذ I2S 1 (إرسال 16-bit، ستيريو بنفس العيّنة) ---
  i2s_config_t ampCfg;
  memset(&ampCfg, 0, sizeof(ampCfg));
  ampCfg.mode = (i2s_mode_t)(I2S_MODE_MASTER | I2S_MODE_TX);
  ampCfg.sample_rate = AMP_SAMPLE_RATE;
  ampCfg.bits_per_sample = I2S_BITS_PER_SAMPLE_16BIT;
  ampCfg.channel_format = I2S_CHANNEL_FMT_RIGHT_LEFT;
  ampCfg.communication_format = I2S_COMM_FORMAT_STAND_I2S;
  ampCfg.intr_alloc_flags = ESP_INTR_FLAG_LEVEL1;
  ampCfg.dma_buf_count = 8;
  ampCfg.dma_buf_len = 256;
  ampCfg.use_apll = false;
  ampCfg.tx_desc_auto_clear = true;
  ampCfg.fixed_mclk = 0;

  i2s_pin_config_t ampPins;
  memset(&ampPins, 0, sizeof(ampPins));
  ampPins.mck_io_num = I2S_PIN_NO_CHANGE;
  ampPins.bck_io_num = AMP_BCLK;
  ampPins.ws_io_num = AMP_LRC;
  ampPins.data_out_num = AMP_DIN;
  ampPins.data_in_num = I2S_PIN_NO_CHANGE;

  esp_err_t e3 = i2s_driver_install(I2S_NUM_1, &ampCfg, 0, NULL);
  esp_err_t e4 = (e3 == ESP_OK) ? i2s_set_pin(I2S_NUM_1, &ampPins) : e3;
  if (e4 != ESP_OK) {
    Serial.printf("[voice] amp init failed: %d\n", (int)e4);
    return;
  }
  i2s_zero_dma_buffer(I2S_NUM_1);

  voiceReady = true;
  Serial.println("[voice] mic + speaker ready");
}

// يقرأ قطعة من الميكروفون (512 عيّنة = 32ms) ويحوّلها إلى 16-bit mono
// يرجع متوسط المستوى المطلق للصوت (0..32767)
float readMicChunk() {
  int32_t raw[MIC_CHUNK_SAMPLES];
  size_t bytesRead = 0;
  esp_err_t err = i2s_read(I2S_NUM_0, raw, sizeof(raw), &bytesRead, pdMS_TO_TICKS(200));
  if (err != ESP_OK || bytesRead == 0) {
    for (int i = 0; i < MIC_CHUNK_SAMPLES; i++) micChunk[i] = 0;
    return 0;
  }
  int n = (int)(bytesRead / sizeof(int32_t));
  if (n > MIC_CHUNK_SAMPLES) n = MIC_CHUNK_SAMPLES;
  long sumAbs = 0;
  for (int i = 0; i < n; i++) {
    int32_t s24 = raw[i] >> 8;         // INMP441: 24-bit في أعلى 32-bit
    int32_t s16 = s24 >> 8;            // تحويل إلى مدى 16-bit
    micDc += ((float)s16 - micDc) * 0.002f; // إزالة الانحياز المستمر (DC)
    int32_t v = (int32_t)(((float)s16 - micDc) * MIC_GAIN);
    if (v > 32767) v = 32767;
    if (v < -32768) v = -32768;
    micChunk[i] = (int16_t)v;
    sumAbs += (v >= 0 ? v : -v);
  }
  for (int i = n; i < MIC_CHUNK_SAMPLES; i++) micChunk[i] = 0;
  return n > 0 ? (float)sumAbs / (float)n : 0;
}

void sendVoiceChunk(int samples) {
  if (!wsClient.isConnected()) return;
  wsClient.sendBIN((uint8_t *)micChunk, (size_t)samples * sizeof(int16_t));
}

// إفراغ ما في ذاكرة الميكروفون المؤقتة (أثناء تشغيل الصوت حتى لا يسمع الجهاز نفسه)
void drainMic() {
  int32_t tmp[128];
  size_t dummy = 0;
  while (i2s_read(I2S_NUM_0, tmp, sizeof(tmp), &dummy, 0) == ESP_OK && dummy > 0) {
    // تجاهل
  }
}

String urlEncode(const String &s) {
  static const char hex[] = "0123456789ABCDEF";
  String out;
  out.reserve(s.length() * 3);
  for (size_t i = 0; i < s.length(); i++) {
    uint8_t c = (uint8_t)s[i];
    if (c == ' ') out += '+';
    else if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' || c == '~') out += (char)c;
    else {
      out += '%';
      out += hex[c >> 4];
      out += hex[c & 15];
    }
  }
  return out;
}

// نغمة قصيرة للتنبيه (خطأ مثلاً) عبر السماعة
void playTone(uint16_t freq, uint16_t ms) {
  if (!voiceReady) return;
  const int rate = AMP_SAMPLE_RATE;
  int16_t buf[512];
  int total = (int)((long)rate * ms / 1000);
  int done = 0;
  while (done < total) {
    int n = total - done;
    if (n > 256) n = 256;
    for (int i = 0; i < n; i++) {
      float t = (float)(done + i) / (float)rate;
      int16_t v = (int16_t)(sinf(2.0f * 3.14159265f * freq * t) * 8000.0f);
      buf[i * 2] = v;
      buf[i * 2 + 1] = v;
    }
    size_t written = 0;
    i2s_write(I2S_NUM_1, buf, (size_t)n * 4, &written, pdMS_TO_TICKS(200));
    done += n;
  }
  i2s_zero_dma_buffer(I2S_NUM_1);
}

// جلب الرد الصوتي من السيرفر (PCM 24kHz mono) وتشغيله على السماعة
void playVoiceReply(const String &text) {
  Serial.printf("[voice] reply: %s\n", text.c_str());
  if (!voiceReady || !wsClient.isConnected()) return;

  String path = "/api/tts?format=pcm&text=" + urlEncode(text) + "&lang=" + String(VOICE_LANG);
  if (strlen(SERVER_TOKEN) > 0) path += "&token=" + urlEncode(String(SERVER_TOKEN));
  String url = (SERVER_SSL ? "https://" : "http://") + serverHost() + ":" + String(SERVER_PORT) + path;

  WiFiClientSecure tls;
  WiFiClient plain;
  HTTPClient http;
  if (SERVER_SSL) tls.setInsecure();
  bool started = SERVER_SSL ? http.begin(tls, url) : http.begin(plain, url);
  if (!started) {
    Serial.println("[voice] tts http begin failed");
    return;
  }
  http.setTimeout(20000);
  int code = http.GET();
  if (code != HTTP_CODE_OK) {
    Serial.printf("[voice] tts HTTP %d\n", code);
    http.end();
    return;
  }

  WiFiClient *stream = http.getStreamPtr();
  int remaining = http.getSize();
  uint8_t buf[512];        // 256 عيّنة mono 16-bit
  int16_t stereo[512];     // 256 عيّنة × قناتين
  while (http.connected() && (remaining > 0 || remaining == -1)) {
    int avail = stream->available();
    if (avail > 0) {
      int toRead = avail > (int)sizeof(buf) ? (int)sizeof(buf) : avail;
      toRead -= toRead % 2;
      if (toRead <= 0) {
        delay(1);
        wsClient.loop();
        continue;
      }
      int got = stream->readBytes(buf, toRead);
      if (remaining > 0) remaining -= got;
      int n = got / 2;
      int16_t *mono = (int16_t *)buf;
      for (int i = 0; i < n; i++) {
        stereo[i * 2] = mono[i];
        stereo[i * 2 + 1] = mono[i];
      }
      size_t written = 0;
      i2s_write(I2S_NUM_1, stereo, (size_t)n * 4, &written, pdMS_TO_TICKS(300));
    }
    drainMic();        // لا تسجل صوت السماعة
    wsClient.loop();   // أبقِ اتصال WebSocket حياً (أوامر الريليه تصل أثناء الرد)
    delay(1);
  }
  http.end();
  i2s_zero_dma_buffer(I2S_NUM_1);
  delay(120);
  drainMic();
  i2s_zero_dma_buffer(I2S_NUM_0);
  micNoiseFloor = 40.0f;
  voiceLoudChunks = 0;
}

// حلقة الجهاز الصوتي: تُستدعى من loop بعد wsClient.loop()
void voiceLoop() {
  if (!voiceReady || !wsStarted || !wsClient.isConnected()) {
    if (voiceState != VOICE_IDLE) voiceState = VOICE_IDLE;
    return;
  }

  // تشغيل الرد الصوتي القادم من السيرفر (يُخزَّن ثم يُشغَّل هنا حتى لا نعطّل wsClient.loop)
  if (voiceState == VOICE_IDLE && pendingReply.length()) {
    String text = pendingReply;
    pendingReply = "";
    playVoiceReply(text);
    return;
  }
  if (voiceState == VOICE_IDLE && pendingErrorBeep) {
    pendingErrorBeep = false;
    playTone(440, 220);
  }

  // في انتظار نتيجة السيرفر: لا تسجّل صوتاً جديداً
  if (voiceState == VOICE_WAIT_RESULT) {
    if (millis() - voiceWaitStart >= VOICE_RESULT_TIMEOUT_MS) {
      voiceState = VOICE_IDLE;
      Serial.println("[voice] timeout waiting for server");
      pendingErrorBeep = true;
    } else if ((long)(millis() - nextWaitPrintAt) >= 0) {
      nextWaitPrintAt = millis() + 5000UL;
      Serial.printf("[voice] still waiting %lu s, heap=%lu\n", (millis() - voiceWaitStart) / 1000UL, (unsigned long)ESP.getFreeHeap());
    }
    return;
  }

  float level = readMicChunk();
  float startThresh = micNoiseFloor * VAD_START_FACTOR;
  if (startThresh < VAD_START_MIN) startThresh = VAD_START_MIN;
  float silenceThresh = micNoiseFloor * VAD_SILENCE_FACTOR;
  if (silenceThresh < VAD_SILENCE_MIN) silenceThresh = VAD_SILENCE_MIN;

  if (voiceState == VOICE_IDLE) {
    if (level > startThresh) {
      voiceLoudChunks++;
    } else {
      voiceLoudChunks = 0;
      micNoiseFloor = micNoiseFloor * 0.95f + level * 0.05f; // تعلّم ضجيج الغرفة
      if (micNoiseFloor < 8.0f) micNoiseFloor = 8.0f;
      if (micNoiseFloor > 600.0f) micNoiseFloor = 600.0f;
    }
    if (level > startThresh && voiceLoudChunks >= 2) {
      // بدء تسجيل كلام جديد
      voiceLoudChunks = 0;
      sendJsonControl("voice_start");
      voiceState = VOICE_RECORDING;
      voiceRecStart = millis();
      voiceLastLoud = voiceRecStart;
      sendVoiceChunk(MIC_CHUNK_SAMPLES);
      Serial.println("[voice] speech detected — recording");
    }
    if ((long)(millis() - nextMicPrintAt) >= 0) {
      nextMicPrintAt = millis() + 2000UL;
      Serial.printf("[mic] level=%.0f floor=%.0f start=%.0f\n", level, micNoiseFloor, startThresh);
    }
    return;
  }

  // voiceState == VOICE_RECORDING
  sendVoiceChunk(MIC_CHUNK_SAMPLES);
  if (level > silenceThresh) voiceLastLoud = millis();
  unsigned long recDur = millis() - voiceRecStart;
  unsigned long silence = millis() - voiceLastLoud;

  if (recDur >= VAD_MAX_MS || (silence >= VAD_SILENCE_MS && recDur >= VAD_MIN_MS)) {
    if (recDur < VAD_MIN_MS) {
      sendJsonControl("voice_cancel");
      voiceState = VOICE_IDLE;
      Serial.println("[voice] too short — cancelled");
      return;
    }
    JsonDocument doc;
    doc["type"] = "voice_end";
    doc["lang"] = VOICE_LANG;
    String out;
    serializeJson(doc, out);
    wsClient.sendTXT(out);
    voiceState = VOICE_WAIT_RESULT;
    voiceWaitStart = millis();
    nextWaitPrintAt = millis() + 5000UL;
    Serial.printf("[voice] sent %lu ms — waiting result\n", recDur);
  }
}

// ============================================================
// معالجة الأوامر القادمة من السيرفر
// ============================================================
void handleMessage(const String &payload) {
  JsonDocument doc;
  DeserializationError error = deserializeJson(doc, payload);
  if (error) {
    Serial.printf("[WS] JSON error: %s\n", error.c_str());
    return;
  }

  const char *type = doc["type"] | "";

  if (strcmp(type, "ping") == 0) {
    // السيرفر يرسل ping أحياناً — نرد بـ pong
    JsonDocument pong;
    pong["type"] = "pong";
    String out;
    serializeJson(pong, out);
    wsClient.sendTXT(out);
  } else if (strcmp(type, "pong") == 0) {
    // رد على نبضتنا الدورية
  } else if (strcmp(type, "voice_result") == 0) {
    // نتيجة الجهاز الصوتي من السيرفر
    bool ok = doc["ok"] | false;
    const char *heard = doc["heard"] | "";
    const char *reply = doc["reply"] | "";
    const char *errText = doc["error"] | "";
    if (voiceState == VOICE_WAIT_RESULT) voiceState = VOICE_IDLE;
    Serial.printf("[voice] result ok=%d heard=%s reply=%s error=%s\n", ok ? 1 : 0, heard, reply, errText);
    if (ok && reply[0]) {
      pendingReply = String(reply);
    } else if (!ok) {
      pendingErrorBeep = true;
    }
  } else if (strcmp(type, "wifi") == 0) {
    // تغيير شبكة الواي فاي من الموقع
    const char *ssid = doc["ssid"] | "";
    const char *pass = doc["password"] | "";
    bool ok = strlen(ssid) > 0 && strlen(ssid) <= 32 && strlen(pass) <= 63;

    JsonDocument ack;
    ack["type"] = "wifi_ack";
    ack["ok"] = ok;
    ack["device"] = deviceId;
    String out;
    serializeJson(ack, out);
    wsClient.sendTXT(out);

    if (ok) {
      newWifiSsid = ssid;
      newWifiPass = pass;
      wifiChangePending = true;
      wifiChangeAt = millis() + 300;  // مهلة قصيرة ليصل الإقرار للسيرفر
      Serial.printf("[WiFi] new network from website: %s — switching ...\n", ssid);
    } else {
      Serial.println("[WiFi] invalid wifi command");
    }
  }
}

// ============================================================
// أحداث WebSocket
// ============================================================
void onWsEvent(WStype_t type, uint8_t *payload, size_t length) {
  switch (type) {
    case WStype_CONNECTED:
      Serial.println("[WS] connected to server");
      sendPing();
      lastPing = millis();
      break;

    case WStype_DISCONNECTED:
      Serial.println("[WS] disconnected — will reconnect");
      if (voiceState != VOICE_IDLE) voiceState = VOICE_IDLE;
      break;

    case WStype_ERROR:
      Serial.println("[WS] error");
      break;

    case WStype_TEXT: {
      String msg;
      msg.reserve(length + 1);
      for (size_t i = 0; i < length; i++) {
        msg += (char)payload[i];
      }
      Serial.printf("[WS] recv <- %s\n", msg.c_str());
      handleMessage(msg);
      break;
    }

    default:
      break;
  }
}

// ============================================================
// بناء مسار الاتصال: /ws/esp32?device=esp32-1&token=...
// ============================================================
String buildWsPath() {
  String path = "/ws/esp32?role=voice&device=";
  path += deviceId;
  if (strlen(RELAY_BOARD) > 0) {
    path += "&target=";
    path += RELAY_BOARD;
  }
  if (strlen(SERVER_TOKEN) > 0) {
    path += "&token=";
    path += SERVER_TOKEN;
  }
  return path;
}

String serverHost() {
  String h = String(SERVER_HOST);
  // تجاهل أي بادئة بروتوكول أدخلها المستخدم بالخطأ (https://، wss:// ...)
  if (h.startsWith("https://")) h = h.substring(8);
  else if (h.startsWith("http://")) h = h.substring(7);
  else if (h.startsWith("wss://")) h = h.substring(6);
  else if (h.startsWith("ws://")) h = h.substring(5);
  // إزالة «/» في النهاية
  while (h.endsWith("/")) h = h.substring(0, h.length() - 1);
  // إزالة المنفذ إن أُدخل مع المضيف
  int colon = h.indexOf(':');
  if (colon > 0) h = h.substring(0, colon);
  return h;
}

void startWebSocket() {
  if (wsStarted) return;
  wsStarted = true;

  String path = buildWsPath();

  if (SERVER_SSL) {
    // بلا شهادة CA: المكتبة تتجاوز التحقق من الشهادة تلقائياً
    wsClient.beginSSL(serverHost().c_str(), SERVER_PORT, path.c_str());
  } else {
    wsClient.begin(serverHost().c_str(), SERVER_PORT, path.c_str());
  }

  wsClient.onEvent(onWsEvent);
  wsClient.setReconnectInterval(WS_RETRY_MS);
  // نبضات WebSocket على مستوى المكتبة لاكتشاف الاتصال الميت بسرعة
  wsClient.enableHeartbeat(15000, 3000, 2);

  Serial.printf("[WS] connecting to %s%s:%d%s\n", SERVER_SSL ? "wss://" : "ws://", serverHost().c_str(), SERVER_PORT, path.c_str());
}

// ============================================================
// تشخيص الواي فاي: سبب الفشل + قائمة الشبكات المرئية (2.4GHz فقط)
// ============================================================
const char *wifiReasonText(uint8_t reason) {
  switch (reason) {
    case 2:   return "auth expire";
    case 3:   return "deauth";
    case 8:   return "assoc leave";
    case 15:  return "wrong password (4-way handshake timeout)";
    case 201: return "no AP found (wrong name, out of range, or 5GHz only)";
    case 202: return "auth expire";
    case 203: return "auth fail";
    case 204: return "handshake timeout";
    default:  return "other";
  }
}

void onWifiEvent(WiFiEvent_t event, WiFiEventInfo_t info) {
  if (event == ARDUINO_EVENT_WIFI_STA_DISCONNECTED) {
    uint8_t r = info.wifi_sta_disconnected.reason;
    Serial.printf("[WiFi] disconnected, reason=%u (%s)\n", (unsigned)r, wifiReasonText(r));
  }
}

const char *wifiStatusText(int st) {
  switch (st) {
    case WL_IDLE_STATUS:     return "idle";
    case WL_NO_SSID_AVAIL:   return "SSID not found";
    case WL_SCAN_COMPLETED:  return "scan done";
    case WL_CONNECTED:       return "connected";
    case WL_CONNECT_FAILED:  return "connect failed (wrong password?)";
    case WL_CONNECTION_LOST: return "connection lost";
    case WL_DISCONNECTED:    return "disconnected";
    default:                 return "unknown";
  }
}

// جهّز الراديو: قنوات 1-13، بلا نوم، إعادة اتصال تلقائية
void wifiSetupRadio() {
  WiFi.persistent(true);
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  WiFi.setAutoReconnect(true);
  WiFi.setHostname("esp32-voice");
  // إعداد الدولة يفعّل القنوات 12 و13. بدون ذلك قد لا يرى ESP32 راوتراً على قناة 12/13
  esp_err_t err = esp_wifi_set_country_code("FR", true);
  Serial.printf("[WiFi] radio ready, country set=%d (channels 1-13)\n", (int)err);
  delay(100);
}

void scanVisibleNetworks() {
  Serial.println("[WiFi] scanning visible 2.4GHz networks ...");
  // أوقف إعادة الاتصال التلقائية مؤقتاً حتى لا يفشل المسح
  WiFi.setAutoReconnect(false);
  WiFi.disconnect(true, false);
  delay(250);
  WiFi.mode(WIFI_STA);
  delay(150);

  int n = -1;
  for (int t = 1; t <= 3; t++) {
    n = (int)WiFi.scanNetworks(false, true, false, 300);
    if (n >= 0) break;
    Serial.printf("[WiFi] scan try %d failed (result=%d), retry ...\n", t, n);
    delay(600);
  }

  if (n <= 0) {
    Serial.printf("[WiFi] scan: no 2.4GHz network found (result=%d)\n", n);
    WiFi.setAutoReconnect(true);
    return;
  }

  for (int i = 0; i < n; i++) {
    Serial.printf("[WiFi] scan %d) %s  RSSI=%d  ch=%d  %s\n", i + 1, WiFi.SSID(i).c_str(), (int)WiFi.RSSI(i), (int)WiFi.channel(i), WiFi.encryptionType(i) == WIFI_AUTH_OPEN ? "open" : "locked");
  }
  if (strlen(WIFI_SSID) > 0) {
    bool targetSeen = false;
    for (int i = 0; i < n; i++) {
      if (WiFi.SSID(i).equalsIgnoreCase(WIFI_SSID)) { targetSeen = true; break; }
    }
    if (targetSeen) Serial.printf("[WiFi] target \"%s\" IS visible\n", WIFI_SSID);
    else Serial.printf("[WiFi] target \"%s\" is NOT visible — check exact name, router 2.4GHz, distance\n", WIFI_SSID);
  }
  WiFi.scanDelete();
  WiFi.setAutoReconnect(true);
}

// ============================================================
// شبكة إعداد الواي فاي عبر الهاتف (WiFiManager)
// ============================================================
void openConfigPortal() {
  Serial.printf("[WiFi] opening setup portal \"%s\" — connect from phone and open 192.168.4.1\n", apName.c_str());
  wsClient.disconnect();
  wsStarted = false;
  wifiRetries = 0;

  bool connected = wm.startConfigPortal(apName.c_str(), WIFI_AP_PASSWORD);
  lastWifiTry = millis();

  if (connected) {
    Serial.printf("[WiFi] connected to %s, IP: %s\n", WiFi.SSID().c_str(), WiFi.localIP().toString().c_str());
  } else {
    Serial.println("[WiFi] setup portal closed without connection — will retry");
  }
}

// ============================================================
// setup
// ============================================================
void setup() {
  Serial.begin(115200);
  delay(200);
  Serial.println();
  Serial.println("=== Voice Relay Assistant — ESP32 (voice) ===");

  // معرّف اللوحة: تلقائي من MAC أو ثابت حسب DEVICE_ID
  initDeviceId();
  Serial.printf("[device] id=%s, setup AP=%s\n", deviceId.c_str(), apName.c_str());

  // إمساك زر BOOT عند التشغيل 3 ثوانٍ يمسح شبكة الواي فاي المحفوظة (إن كانت كلمة المرور خاطئة)
  pinMode(WIFI_BOOT_PIN, INPUT_PULLUP);
  if (digitalRead(WIFI_BOOT_PIN) == LOW) {
    Serial.println("[WiFi] BOOT pressed — hold 3 s to clear saved WiFi ...");
    unsigned long bootT0 = millis();
    while (digitalRead(WIFI_BOOT_PIN) == LOW && millis() - bootT0 < WIFI_BOOT_HOLD_MS) delay(50);
    if (digitalRead(WIFI_BOOT_PIN) == LOW) {
      wm.resetSettings();
      Serial.println("[WiFi] saved WiFi cleared — restarting into setup portal");
      delay(500);
      ESP.restart();
    }
  }

  wifiSetupRadio();
  WiFi.onEvent(onWifiEvent);

  wm.setDarkMode(true);
  wm.setTitle("Relay Setup");
  wm.setShowInfoErase(true);   // زر مسح الشبكات المحفوظة في صفحة الإعداد
  wm.setConnectTimeout(30);    // 30 ثانية قبل اعتبار الاتصال فاشلاً
  wm.setConnectRetries(3);     // 3 محاولات قبل فتح شبكة الإعداد
  wm.setConfigPortalTimeout(WIFI_PORTAL_TIMEOUT_S);

  // الطريقة الأسهل: إذا كتبت اسم الشبكة وكلمة مرورها في WIFI_SSID و WIFI_PASS، يتصل مباشرة
  if (strlen(WIFI_SSID) > 0) {
    bool connected = false;
    for (int attempt = 1; attempt <= 2 && !connected; attempt++) {
      Serial.printf("[WiFi] connecting to \"%s\" (attempt %d/2) ...\n", WIFI_SSID, attempt);
      WiFi.setAutoReconnect(false);
      WiFi.disconnect(true, false);   // ابدأ نظيفاً بلا مسح الشبكات المحفوظة
      delay(200);
      WiFi.mode(WIFI_STA);
      delay(100);
      WiFi.begin(WIFI_SSID, WIFI_PASS);
      int lastStatus = -1;
      unsigned long t0 = millis();
      while (WiFi.status() != WL_CONNECTED && millis() - t0 < 15000UL) {
        int st = (int)WiFi.status();
        if (st != lastStatus) {
          lastStatus = st;
          Serial.printf("[WiFi] status=%d (%s)\n", st, wifiStatusText(st));
          if (st == (int)WL_CONNECT_FAILED || st == (int)WL_NO_SSID_AVAIL) break;
        }
        delay(250);
        Serial.print(".");
      }
      Serial.println();
      connected = (WiFi.status() == WL_CONNECTED);
      if (!connected) Serial.printf("[WiFi] attempt %d failed, status=%d (%s)\n", attempt, (int)WiFi.status(), wifiStatusText((int)WiFi.status()));
      WiFi.setAutoReconnect(true);
    }
    if (!connected) {
      scanVisibleNetworks();
      Serial.println("[WiFi] opening setup portal");
      openConfigPortal();
      if (WiFi.status() != WL_CONNECTED) {
        delay(1000);
        ESP.restart();
      }
    }
  } else {
    // بلا اسم شبكة في الكود: WiFiManager (الشبكة المحفوظة أو شبكة الإعداد للهاتف)
    Serial.printf("[WiFi] connecting to saved network, or opening setup AP \"%s\" ...\n", apName.c_str());
    if (!wm.autoConnect(apName.c_str(), WIFI_AP_PASSWORD)) {
      Serial.println("[WiFi] setup portal timed out with no connection — restarting");
      delay(1000);
      ESP.restart();
    }
  }
  Serial.printf("[WiFi] connected to %s, IP: %s\n", WiFi.SSID().c_str(), WiFi.localIP().toString().c_str());
  lastWifiTry = millis();

  // جهّز الميكروفون والسماعة بعد نجاح الواي فاي (تغذية أنظف عند بدء الراديو)
  initVoice();
}

// ============================================================
// loop
// ============================================================
void loop() {
  // تطبيق تغيير الشبكة القادم من الموقع
  if (wifiChangePending && (long)(millis() - wifiChangeAt) >= 0) {
    wifiChangePending = false;
    Serial.printf("[WiFi] switching to %s ...\n", newWifiSsid.c_str());
    wsClient.disconnect();
    wsStarted = false;
    wifiRetries = 0;
    WiFi.disconnect();
    delay(100);
    WiFi.begin(newWifiSsid.c_str(), newWifiPass.c_str());
    lastWifiTry = millis();
    newWifiSsid = "";
    newWifiPass = "";  // لا نُبقي كلمة المرور في الذاكرة
  }

  // إعادة اتصال الواي فاي تلقائياً
  if (WiFi.status() != WL_CONNECTED) {
    if (millis() - lastWifiTry >= WIFI_RETRY_MS) {
      lastWifiTry = millis();
      wifiRetries++;
      if (wifiRetries >= WIFI_PORTAL_AFTER_RETRIES) {
        // فشل الاتصال بالشبكة المحفوظة طويلاً (مثلاً نُقلت اللوحة لمكان جديد)
        openConfigPortal();
      } else {
        Serial.printf("[WiFi] reconnecting (attempt %u) ...\n", wifiRetries);
        WiFi.reconnect();
      }
    }
    delay(20);
    return;
  }
  wifiRetries = 0;

  if (!wsStarted) {
    Serial.printf("[WiFi] connected, IP: %s\n", WiFi.localIP().toString().c_str());
    startWebSocket();
  }

  wsClient.loop();

  // نبضة ping كل 60 ثانية لإبقاء سيرفر Render المجاني مستيقظاً
  if (wsClient.isConnected() && millis() - lastPing >= PING_INTERVAL_MS) {
    lastPing = millis();
    sendPing();
  }

  // استمع واعرض الردود الصوتية (لا يعمل أثناء انقطاع الاتصال)
  voiceLoop();

  delay(2);
}
