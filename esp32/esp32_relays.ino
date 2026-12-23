/*
 * ============================================================
 *  المساعد الصوتي — ESP32 + ريليه واحد
 * ============================================================
 *  المكتبات المطلوبة (من Arduino Library Manager):
 *    - WebSockets        (links2004/arduinoWebSockets)
 *    - ArduinoJson       (bblanchon/ArduinoJson الإصدار 7.x)
 *    - WiFiManager       (tzapu/WiFiManager الإصدار 2.0.x) — لإعداد الواي فاي من الهاتف
 *    - ESP32 board package (Espressif) من Boards Manager
 *
 *  كيف يعمل:
 *    - يتصل بالواي فاي المحفوظة، وإن لم توجد أو فشل الاتصال يفتح شبكة إعداد
 *      يتصل بها الهاتف ويختار منها شبكة المكان الجديد دون رفع الكود من جديد.
 *    - ثم يتصل بسيرفر Render عبر WebSocket آمن (wss).
 *    - يستقبل أوامر JSON مثل: {"type":"set","relay":1,"state":true}
 *      والأنواع المدعومة: set / toggle / all / get / ping / pong / wifi
 *    - أمر wifi ({"type":"wifi","ssid":"...","password":"..."}) يأتي من الموقع
 *      لتغيير شبكة الواي فاي عن بعد دون رفع الكود. تُحفظ الشبكة الجديدة في الفلاش.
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
#include <esp_wifi.h>
#include <esp_mac.h>
#include <WiFiManager.h>
#include <WebSocketsClient.h>
#include <ArduinoJson.h>
#include <Preferences.h>
#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLEUtils.h>
#include <BLE2902.h>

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
// إعداد الواي فاي من الموقع عبر البلوتوث (Web Bluetooth)
// ============================================================
// الموقع (Chrome على أندرويد أو الكمبيوتر) يتصل باللوحة بالبلوتوث
// ويرسل اسم الشبكة وكلمة مرورها حتى قبل أن تعرف اللوحة أي واي فاي.
// الاسم الذي يظهر في قائمة الموقع: RelaySetup-<معرّف اللوحة>
#define BLE_PROVISIONING 1
#define BLE_WAIT_MS 180000UL       // كم تنتظر اللوحة إعداد الواي فاي من الموقع قبل فتح شبكة الإعداد
#define BLE_SERVICE_UUID "6e400001-b5a3-f393-e0a9-e50e24dcca9e"
#define BLE_RX_UUID      "6e400002-b5a3-f393-e0a9-e50e24dcca9e"  // الموقع يكتب هنا
#define BLE_TX_UUID      "6e400003-b5a3-f393-e0a9-e50e24dcca9e"  // اللوحة ترسل النتيجة هنا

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

// ============================================================
// 3) إعدادات الريليهات — عدّل هنا
// ============================================================
#define RELAY_COUNT 1
const uint8_t RELAY_PINS[RELAY_COUNT] = {13};
#define RELAY_ACTIVE_LOW false   // true إذا كانت وحدتك تعمل بمستوى منخفض (LOW = تشغيل)

#define PING_INTERVAL_MS 60000UL // نبضة إبقاء السيرفر مستيقظاً كل 60 ثانية
#define WIFI_RETRY_MS 10000UL    // إعادة محاولة الواي فاي كل 10 ثوانٍ
#define WIFI_PORTAL_AFTER_RETRIES 30UL // بعد 30 محاولة (~5 دقائق) بلا اتصال تُفتح شبكة الإعداد
#define WS_RETRY_MS 5000UL       // إعادة محاولة WebSocket كل 5 ثوانٍ

// ============================================================
// معرّف اللوحة (تلقائي من MAC إن كان DEVICE_ID = "auto")
// ============================================================
String deviceId = "esp32";
String apName = "RelaySetup-esp32";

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
Preferences prefs;

bool relayState[RELAY_COUNT] = {false};
unsigned long lastPing = 0;
unsigned long lastWifiTry = 0;
uint16_t wifiRetries = 0;
bool wsStarted = false;

// تغيير الواي فاي القادم من الموقع (يُطبق في loop بعد إرسال الإقرار)
String newWifiSsid = "";
String newWifiPass = "";
bool wifiChangePending = false;
unsigned long wifiChangeAt = 0;

// حالة البلوتوث (إعداد الواي فاي من الموقع قبل وجود شبكة)
BLECharacteristic *bleRx = nullptr;
BLECharacteristic *bleTx = nullptr;
bool bleConnected = false;
bool bleBusy = false;
bool bleWifiPending = false;
String bleRxBuffer = "";
char bleSsid[33] = {0};
char blePass[64] = {0};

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
  doc["device"] = deviceId;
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
  doc["device"] = deviceId;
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
  path += deviceId;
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

  String h = String(SERVER_HOST);
  if (h.startsWith("https://")) h = h.substring(8);
  else if (h.startsWith("http://")) h = h.substring(7);
  else if (h.startsWith("wss://")) h = h.substring(6);
  else if (h.startsWith("ws://")) h = h.substring(5);
  while (h.endsWith("/")) h = h.substring(0, h.length() - 1);
  int _c = h.indexOf(':');
  if (_c > 0) h = h.substring(0, _c);

  if (SERVER_SSL) {
    // بلا شهادة CA: المكتبة تتجاوز التحقق من الشهادة تلقائياً
    wsClient.beginSSL(h.c_str(), SERVER_PORT, path.c_str());
  } else {
    wsClient.begin(h.c_str(), SERVER_PORT, path.c_str());
  }

  wsClient.onEvent(onWsEvent);
  wsClient.setReconnectInterval(WS_RETRY_MS);
  // نبضات WebSocket على مستوى المكتبة لاكتشاف الاتصال الميت بسرعة
  wsClient.enableHeartbeat(15000, 3000, 2);

  Serial.printf("[WS] connecting to %s%s:%d%s\n", SERVER_SSL ? "wss://" : "ws://", h.c_str(), SERVER_PORT, path.c_str());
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
  WiFi.setHostname("esp32-relay");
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
// إعداد الواي فاي من الموقع عبر البلوتوث (BLE)
// ============================================================
#if BLE_PROVISIONING
void bleNotify(const char *status) {
  if (!bleTx || !bleConnected) return;
  bleTx->setValue((uint8_t *)status, strlen(status));
  bleTx->notify();
  Serial.printf("[BLE] -> %s\n", status);
}

void bleRestartAdvertising() {
#if defined(ESP_ARDUINO_VERSION_MAJOR) && (ESP_ARDUINO_VERSION_MAJOR >= 3)
  BLEDevice::startAdvertising();
#else
  BLEAdvertising *adv = BLEDevice::getAdvertising();
  if (adv) adv->start();
#endif
}

void bleOnConnect() {
  bleConnected = true;
  bleRxBuffer = "";
  Serial.println("[BLE] website connected");
  bleNotify("ready");
}

void bleOnDisconnect() {
  bleConnected = false;
  bleRxBuffer = "";
  Serial.println("[BLE] website disconnected");
  bleRestartAdvertising();
}

class BleServerCallbacks : public BLEServerCallbacks {
#if defined(ESP_ARDUINO_VERSION_MAJOR) && (ESP_ARDUINO_VERSION_MAJOR >= 3)
  void onConnect(BLEServer *srv, esp_ble_gatts_cb_param_t *param) { bleOnConnect(); }
  void onDisconnect(BLEServer *srv, esp_ble_gatts_cb_param_t *param) { bleOnDisconnect(); }
#else
  void onConnect(BLEServer *srv) { bleOnConnect(); }
  void onDisconnect(BLEServer *srv) { bleOnDisconnect(); }
#endif
};

// يستقبل بيانات الشبكة من الموقع (JSON على أجزاء صغيرة) ثم يتصل بها
void bleOnWrite() {
  if (!bleRx) return;
  std::string value = bleRx->getValue();
  bleRxBuffer += value.c_str();
  if (bleRxBuffer.length() > 400) bleRxBuffer = "";
  JsonDocument doc;
  DeserializationError err = deserializeJson(doc, bleRxBuffer);
  if (err) return;  // لم يكتمل JSON بعد — انتظر الجزء التالي
  bleRxBuffer = "";
  const char *ssid = doc["ssid"] | "";
  const char *pass = doc["password"] | "";
  if (strlen(ssid) == 0 || strlen(ssid) > 32 || strlen(pass) > 63) {
    Serial.println("[BLE] invalid wifi data");
    bleNotify("error");
    return;
  }
  if (bleBusy) {
    bleNotify("busy");
    return;
  }
  strlcpy(bleSsid, ssid, sizeof(bleSsid));
  strlcpy(blePass, pass, sizeof(blePass));
  bleWifiPending = true;
  Serial.printf("[BLE] wifi received: ssid=\"%s\"\n", bleSsid);
}

class BleRxCallbacks : public BLECharacteristicCallbacks {
#if defined(ESP_ARDUINO_VERSION_MAJOR) && (ESP_ARDUINO_VERSION_MAJOR >= 3)
  void onWrite(BLECharacteristic *c, esp_ble_gatts_cb_param_t *param) { bleOnWrite(); }
#else
  void onWrite(BLECharacteristic *c) { bleOnWrite(); }
#endif
};

void startBleProvisioning() {
  BLEDevice::init(apName.c_str());
  BLEServer *srv = BLEDevice::createServer();
  srv->setCallbacks(new BleServerCallbacks());
  BLEService *svc = srv->createService(BLE_SERVICE_UUID);

  bleRx = svc->createCharacteristic(BLE_RX_UUID, BLECharacteristic::PROPERTY_WRITE | BLECharacteristic::PROPERTY_WRITE_NR);
  bleRx->setCallbacks(new BleRxCallbacks());

  bleTx = svc->createCharacteristic(BLE_TX_UUID, BLECharacteristic::PROPERTY_NOTIFY | BLECharacteristic::PROPERTY_READ);
  bleTx->addDescriptor(new BLE2902());

  svc->start();

#if defined(ESP_ARDUINO_VERSION_MAJOR) && (ESP_ARDUINO_VERSION_MAJOR >= 3)
  BLEAdvertisementData adv;
  adv.setCompleteServices(BLEUUID(BLE_SERVICE_UUID));
  BLEAdvertisementData scan;
  scan.setName(apName.c_str());
  BLEDevice::setAdvertisementData(adv);
  BLEDevice::setScanResponseData(scan);
  BLEDevice::startAdvertising();
#else
  BLEAdvertising *adv = BLEDevice::getAdvertising();
  adv->addServiceUUID(BLE_SERVICE_UUID);
  adv->setScanResponse(true);
  adv->start();
#endif
  Serial.printf("[BLE] ready — name in website list: %s\n", apName.c_str());
}

// يتصل بالشبكة التي أرسلها الموقع عبر البلوتوث ويخبر الموقع بالنتيجة
bool bleConnectWifi(const String &ssid, const String &pass) {
  bleBusy = true;
  bleNotify("connecting");
  Serial.printf("[WiFi] switching to \"%s\" (from Bluetooth) ...\n", ssid.c_str());
  wsClient.disconnect();
  wsStarted = false;
  wifiRetries = 0;
  WiFi.setAutoReconnect(false);
  WiFi.disconnect(true, false);
  delay(200);
  WiFi.mode(WIFI_STA);
  delay(100);
  WiFi.begin(ssid.c_str(), pass.c_str());
  unsigned long t0 = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - t0 < 20000UL) {
    int st = (int)WiFi.status();
    if (st == (int)WL_CONNECT_FAILED || st == (int)WL_NO_SSID_AVAIL) break;
    delay(250);
  }
  bool ok = (WiFi.status() == WL_CONNECTED);
  WiFi.setAutoReconnect(true);
  bleBusy = false;
  lastWifiTry = millis();
  if (ok) {
    Serial.printf("[WiFi] connected to %s, IP: %s\n", WiFi.SSID().c_str(), WiFi.localIP().toString().c_str());
    bleNotify("connected");
  } else {
    Serial.printf("[WiFi] Bluetooth connect failed, status=%d (%s)\n", (int)WiFi.status(), wifiStatusText((int)WiFi.status()));
    bleNotify("failed");
  }
  return ok;
}

// ينتظر الشبكة من الموقع عبر البلوتوث، وإن لم تصل يفتح شبكة الإعداد للهاتف
void wifiProvisioningWait() {
  Serial.printf("[WiFi] waiting for Wi-Fi from the website via Bluetooth (%lu s), or join \"%s\" ...\n", BLE_WAIT_MS / 1000UL, apName.c_str());
  unsigned long t0 = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - t0 < BLE_WAIT_MS) {
    if (bleWifiPending) {
      bleWifiPending = false;
      String ssid = bleSsid;
      String pass = blePass;
      bleSsid[0] = 0;
      blePass[0] = 0;
      bleConnectWifi(ssid, pass);
      t0 = millis();
    }
    delay(20);
  }
  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("[WiFi] no Wi-Fi received via Bluetooth — opening setup portal");
    openConfigPortal();
    if (WiFi.status() != WL_CONNECTED) {
      delay(1000);
      ESP.restart();
    }
  }
}
#endif

// ============================================================
// setup
// ============================================================
void setup() {
  Serial.begin(115200);
  delay(200);
  Serial.println();
  Serial.println("=== Voice Relay Assistant — ESP32 ===");

  // معرّف اللوحة: تلقائي من MAC أو ثابت حسب DEVICE_ID
  initDeviceId();
  Serial.printf("[device] id=%s, setup AP=%s\n", deviceId.c_str(), apName.c_str());

  // اضبط كل الريليهات على الإطفاء أولاً (حالة آمنة)
  for (uint8_t i = 0; i < RELAY_COUNT; i++) {
    pinMode(RELAY_PINS[i], OUTPUT);
    applyRelay(i, false);
  }

  // استعد آخر حالة من الفلاش الداخلي (NVS)
  bool restored = loadState();
  Serial.printf("[NVS] previous state found: %s\n", restored ? "yes" : "no (default OFF)");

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
#if BLE_PROVISIONING
  startBleProvisioning();
#endif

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
    // بلا اسم شبكة في الكود:
    // 1) جرّب الشبكة المحفوظة في الفلاش
    // 2) انتظر إعداد الواي فاي من الموقع عبر البلوتوث
    // 3) إن لم يصل شيء افتح شبكة الإعداد للهاتف
    Serial.printf("[WiFi] trying saved network, else Bluetooth setup from website \"%s\" ...\n", apName.c_str());
    WiFi.begin();
    unsigned long t0 = millis();
    while (WiFi.status() != WL_CONNECTED && millis() - t0 < 15000UL) delay(250);
    if (WiFi.status() != WL_CONNECTED) {
#if BLE_PROVISIONING
      wifiProvisioningWait();
#else
      if (!wm.autoConnect(apName.c_str(), WIFI_AP_PASSWORD)) {
        Serial.println("[WiFi] setup portal timed out with no connection — restarting");
        delay(1000);
        ESP.restart();
      }
#endif
    }
  }
  Serial.printf("[WiFi] connected to %s, IP: %s\n", WiFi.SSID().c_str(), WiFi.localIP().toString().c_str());
  lastWifiTry = millis();
}

// ============================================================
// loop
// ============================================================
void loop() {
#if BLE_PROVISIONING
  // تغيير الواي فاي من الموقع عبر البلوتوث
  if (bleWifiPending) {
    bleWifiPending = false;
    String bleS = bleSsid;
    String bleP = blePass;
    bleSsid[0] = 0;
    blePass[0] = 0;
    bleConnectWifi(bleS, bleP);
  }
#endif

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

  delay(5);
}
