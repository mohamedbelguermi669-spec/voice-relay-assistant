/*
 * ============================================================
 *  المساعد الصوتي — ESP32 + 4 ريليهات
 * ============================================================
 *  المكتبات المطلوبة (من Arduino Library Manager):
 *    - WebSockets        (links2004/arduinoWebSockets)
 *    - ArduinoJson       (bblanchon/ArduinoJson الإصدار 7.x)
 *    - ESP32 board package (Espressif) من Boards Manager
 *
 *  كيف يعمل:
 *    - يتصل بالواي فاي ثم بسيرفر Render عبر WebSocket آمن (wss).
 *    - يستقبل أوامر JSON مثل: {"type":"set","relay":1,"state":true}
 *      والأنواع المدعومة: set / toggle / all / get / ping / pong
 *    - يرد بحالة الريليهات: {"type":"state","relays":[true,false,false,false]}
 *    - يرسل ping كل 60 ثانية لإبقاء سيرفر Render المجاني مستيقظاً.
 *    - يحفظ آخر حالة في الفلاش الداخلي (NVS عبر Preferences.h)
 *      ويعيد تشغيل الريليهات على آخر حالة بعد انقطاع الكهرباء.
 *    - يعيد الاتصال تلقائياً بالواي فاي وبالسيرفر.
 *
 *  تنبيه كهربائي مهم:
 *    لا تشغّل ملفات الريليه مباشرة من دبابيس ESP32 (3.3V والتيار محدود).
 *    استخدم وحدة ريليه (Relay Module) بترانزستور وديود حماية وتغذية 5V مناسبة،
 *    واربط GND المشترك بين ESP32 والوحدة. راجع datasheet الريليه لديك.
 * ============================================================
 */

#include <WiFi.h>
#include <WebSocketsClient.h>
#include <ArduinoJson.h>
#include <Preferences.h>

// ============================================================
// 1) إعدادات الواي فاي — عدّل هنا
// ============================================================
#define WIFI_SSID "اسم_شبكة_الواي_فاي"
#define WIFI_PASSWORD "كلمة_مرور_الواي_فاي"

// ============================================================
// 2) إعدادات السيرفر — عدّل هنا
// ============================================================
// عنوان سيرفر Render بدون https:// وبدون مسار
// مثال: "voice-relay-assistant.onrender.com"
#define SERVER_HOST "your-app.onrender.com"
#define SERVER_PORT 443          // 443 لـ wss على Render — أو 3000 لسيرفر محلي
#define SERVER_SSL true          // false عند الاتصال المحلي بدون TLS
#define SERVER_TOKEN "ضع_نفس_رمز_TOKEN_هنا"
#define DEVICE_ID "esp32-1"      // معرّف فريد لكل لوحة (مثال: esp32-1، esp32-2) — كل لوحة لها حالة مستقلة

// ============================================================
// 3) إعدادات الريليهات — عدّل هنا
// ============================================================
#define RELAY_COUNT 4
const uint8_t RELAY_PINS[RELAY_COUNT] = {26, 27, 32, 33};
#define RELAY_ACTIVE_LOW false   // true إذا كانت وحدتك تعمل بمستوى منخفض (LOW = تشغيل)

#define PING_INTERVAL_MS 60000UL // نبضة إبقاء السيرفر مستيقظاً كل 60 ثانية
#define WIFI_RETRY_MS 10000UL    // إعادة محاولة الواي فاي كل 10 ثوانٍ
#define WS_RETRY_MS 5000UL       // إعادة محاولة WebSocket كل 5 ثوانٍ

// ============================================================
// المتغيرات العامة
// ============================================================
WebSocketsClient wsClient;
Preferences prefs;

bool relayState[RELAY_COUNT] = {false, false, false, false};
unsigned long lastPing = 0;
unsigned long lastWifiTry = 0;
bool wsStarted = false;

// ============================================================
// التحكم في الريليهات والحفظ في الفلاش
// ============================================================
void applyRelay(uint8_t index, bool on) {
  if (index >= RELAY_COUNT) return;
  relayState[index] = on;
  uint8_t pin = RELAY_PINS[index];
  if (RELAY_ACTIVE_LOW) {
    digitalWrite(pin, on ? LOW : HIGH);
  } else {
    digitalWrite(pin, on ? HIGH : LOW);
  }
}

void saveState() {
  prefs.begin("relays", false);
  uint8_t mask = 0;
  for (uint8_t i = 0; i < RELAY_COUNT; i++) {
    if (relayState[i]) mask |= (1 << i);
  }
  prefs.putUChar("mask", mask);
  prefs.end();
  Serial.printf("[NVS] saved mask=%u\n", mask);
}

// يرجع true إذا وُجدت حالة محفوظة في الفلاش
bool loadState() {
  prefs.begin("relays", true);
  bool hasKey = prefs.isKey("mask");
  uint8_t mask = prefs.getUChar("mask", 0);
  prefs.end();

  if (!hasKey) return false;

  for (uint8_t i = 0; i < RELAY_COUNT; i++) {
    applyRelay(i, (mask & (1 << i)) != 0);
  }
  Serial.printf("[NVS] restored mask=%u\n", mask);
  return true;
}

// ============================================================
// إرسال الرسائل إلى السيرفر
// ============================================================
void sendState() {
  JsonDocument doc;
  doc["type"] = "state";
  doc["device"] = DEVICE_ID;
  JsonArray relays = doc["relays"].to<JsonArray>();
  for (uint8_t i = 0; i < RELAY_COUNT; i++) {
    relays.add(relayState[i]);
  }
  String out;
  serializeJson(doc, out);
  wsClient.sendTXT(out);
  Serial.printf("[WS] state -> %s\n", out.c_str());
}

void sendPing() {
  JsonDocument doc;
  doc["type"] = "ping";
  doc["device"] = DEVICE_ID;
  String out;
  serializeJson(doc, out);
  wsClient.sendTXT(out);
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
  bool changed = false;

  if (strcmp(type, "set") == 0) {
    int relay = doc["relay"] | 0;
    bool on = doc["state"] | false;
    if (relay >= 1 && relay <= RELAY_COUNT) {
      applyRelay(relay - 1, on);
      changed = true;
    }
  } else if (strcmp(type, "toggle") == 0) {
    int relay = doc["relay"] | 0;
    if (relay >= 1 && relay <= RELAY_COUNT) {
      applyRelay(relay - 1, !relayState[relay - 1]);
      changed = true;
    }
  } else if (strcmp(type, "all") == 0) {
    bool on = doc["state"] | false;
    for (uint8_t i = 0; i < RELAY_COUNT; i++) {
      applyRelay(i, on);
    }
    changed = true;
  } else if (strcmp(type, "get") == 0) {
    sendState();
  } else if (strcmp(type, "ping") == 0) {
    // السيرفر يرسل ping أحياناً — نرد بـ pong
    JsonDocument pong;
    pong["type"] = "pong";
    String out;
    serializeJson(pong, out);
    wsClient.sendTXT(out);
  } else if (strcmp(type, "pong") == 0) {
    // رد على نبضتنا الدورية
  }

  if (changed) {
    saveState();
    sendState();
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
  String path = "/ws/esp32?device=";
  path += DEVICE_ID;
  if (strlen(SERVER_TOKEN) > 0) {
    path += "&token=";
    path += SERVER_TOKEN;
  }
  return path;
}

void startWebSocket() {
  if (wsStarted) return;
  wsStarted = true;

  String path = buildWsPath();

  if (SERVER_SSL) {
    wsClient.beginSSL(SERVER_HOST, SERVER_PORT, path.c_str());
    // Render يستخدم شهادة موثوقة؛ setInsecure يتجاوز التحقق من الشهادة على ESP32
    wsClient.setInsecure();
  } else {
    wsClient.begin(SERVER_HOST, SERVER_PORT, path.c_str());
  }

  wsClient.onEvent(onWsEvent);
  wsClient.setReconnectInterval(WS_RETRY_MS);
  // نبضات WebSocket على مستوى المكتبة لاكتشاف الاتصال الميت بسرعة
  wsClient.enableHeartbeat(15000, 3000, 2);

  Serial.printf("[WS] connecting to %s%s:%d%s\n", SERVER_SSL ? "wss://" : "ws://", SERVER_HOST, SERVER_PORT, path.c_str());
}

// ============================================================
// setup
// ============================================================
void setup() {
  Serial.begin(115200);
  delay(200);
  Serial.println();
  Serial.println("=== Voice Relay Assistant — ESP32 ===");

  // اضبط كل الريليهات على الإطفاء أولاً (حالة آمنة)
  for (uint8_t i = 0; i < RELAY_COUNT; i++) {
    pinMode(RELAY_PINS[i], OUTPUT);
    applyRelay(i, false);
  }

  // استعد آخر حالة من الفلاش الداخلي (NVS)
  bool restored = loadState();
  Serial.printf("[NVS] previous state found: %s\n", restored ? "yes" : "no (default OFF)");

  // الواي فاي
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  lastWifiTry = millis();
  Serial.printf("[WiFi] connecting to %s ...\n", WIFI_SSID);
}

// ============================================================
// loop
// ============================================================
void loop() {
  // إعادة اتصال الواي فاي تلقائياً
  if (WiFi.status() != WL_CONNECTED) {
    if (millis() - lastWifiTry >= WIFI_RETRY_MS) {
      lastWifiTry = millis();
      Serial.printf("[WiFi] reconnecting to %s ...\n", WIFI_SSID);
      WiFi.disconnect();
      WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
    }
    delay(20);
    return;
  }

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

  delay(5);
}
