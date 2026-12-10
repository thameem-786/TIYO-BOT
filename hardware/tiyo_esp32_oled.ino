/*
 * TIYO Bot - ESP32 DevKit V1 + SSD1306 128x64 I2C OLED
 * The browser sends face/emotion state to Flask. This ESP32 polls Flask
 * and redraws a monochrome expression on the OLED.
 *
 * Wiring:
 * OLED GND -> ESP32 GND
 * OLED VCC -> ESP32 3V3
 * OLED SCL -> GPIO 22
 * OLED SDA -> GPIO 21
 *
 * Arduino libraries: Adafruit GFX, Adafruit SSD1306, ArduinoJson 7.x
 */
#include <WiFi.h>
#include <WiFiClient.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>

const char* WIFI_SSID = "YOUR_WIFI_NAME";
const char* WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";
// Use the LAN IPv4 address of the computer running Flask, not 127.0.0.1.
const char* FLASK_HOST = "192.168.1.10";
const uint16_t FLASK_PORT = 5000;
const char* STATE_PATH = "/api/robot/state";

#define SCREEN_WIDTH 128
#define SCREEN_HEIGHT 64
#define OLED_RESET -1
#define OLED_ADDRESS 0x3C
#define OLED_SDA 21
#define OLED_SCL 22

Adafruit_SSD1306 display(SCREEN_WIDTH, SCREEN_HEIGHT, &Wire, OLED_RESET);
WiFiClient wifiClient;
unsigned long lastPoll = 0;
// Fast local-network polling: typical dashboard-to-OLED latency is one poll interval + redraw.
const unsigned long POLL_INTERVAL_MS = 220;
uint32_t lastAppliedRevision = 0;
String lastAppliedEpoch = "";
String previousSignature = "";
String serialCommandBuffer = "";
bool cachedWeatherValid = false;
float cachedTemperature = NAN;
int cachedHumidity = -1;

String jsonString(JsonDocument& doc, const char* key, const char* fallback) {
  const char* value = doc[key] | fallback;
  return String(value);
}

void drawEyes(bool angry, bool sad, bool listening, bool thinking, const String& faceStyle, int gazeX, int gazeY) {
  gazeX = constrain(gazeX, -5, 5);
  gazeY = constrain(gazeY, -4, 4);
  if (faceStyle == "visor") {
    display.fillRoundRect(23 + gazeX, 19 + gazeY, 29, 8, 3, SSD1306_WHITE);
    display.fillRoundRect(76 + gazeX, 19 + gazeY, 29, 8, 3, SSD1306_WHITE);
  } else if (faceStyle == "pixelBot") {
    display.fillRect(30 + gazeX, 16 + gazeY, 8, 8, SSD1306_WHITE);
    display.fillRect(39 + gazeX, 16 + gazeY, 8, 8, SSD1306_WHITE);
    display.fillRect(81 + gazeX, 16 + gazeY, 8, 8, SSD1306_WHITE);
    display.fillRect(90 + gazeX, 16 + gazeY, 8, 8, SSD1306_WHITE);
  } else if (faceStyle == "minimalGeo") {
    display.fillCircle(43 + gazeX, 23 + gazeY, 4, SSD1306_WHITE);
    display.fillCircle(85 + gazeX, 23 + gazeY, 4, SSD1306_WHITE);
  } else if (faceStyle == "circularDigital") {
    display.drawCircle(43, 23, 9, SSD1306_WHITE);
    display.drawCircle(85, 23, 9, SSD1306_WHITE);
    display.fillCircle((thinking ? 45 : 43) + gazeX, (thinking ? 20 : 23) + gazeY, 3, SSD1306_WHITE);
    display.fillCircle((thinking ? 87 : 85) + gazeX, (thinking ? 20 : 23) + gazeY, 3, SSD1306_WHITE);
  } else {
    display.fillRoundRect(30 + gazeX, 17 + gazeY, 20, 13, 6, SSD1306_WHITE);
    display.fillRoundRect(78 + gazeX, 17 + gazeY, 20, 13, 6, SSD1306_WHITE);
  }
  if (angry) {
    // Angry expression: inward-sloping eyebrows.
    display.drawLine(27, 11, 49, 16, SSD1306_WHITE);
    display.drawLine(101, 11, 79, 16, SSD1306_WHITE);
  } else if (sad) {
    // Sad expression: raised inner eyebrows.
    display.drawLine(27, 16, 49, 10, SSD1306_WHITE);
    display.drawLine(101, 10, 79, 16, SSD1306_WHITE);
  }
  if (listening) {
    display.drawLine(15, 17, 11, 23, SSD1306_WHITE);
    display.drawLine(113, 17, 117, 23, SSD1306_WHITE);
  }
}

void drawMouth(const String& emotion, const String& animation) {
  if (animation == "speaking") {
    display.fillRoundRect(55, 39, 18, 12, 5, SSD1306_WHITE);
  } else if (emotion == "happy") {
    display.drawLine(48, 40, 55, 46, SSD1306_WHITE);
    display.drawLine(55, 46, 64, 49, SSD1306_WHITE);
    display.drawLine(64, 49, 73, 46, SSD1306_WHITE);
    display.drawLine(73, 46, 80, 40, SSD1306_WHITE);
  } else if (emotion == "sad") {
    display.drawLine(49, 48, 56, 43, SSD1306_WHITE);
    display.drawLine(56, 43, 64, 41, SSD1306_WHITE);
    display.drawLine(64, 41, 72, 43, SSD1306_WHITE);
    display.drawLine(72, 43, 79, 48, SSD1306_WHITE);
  } else if (emotion == "love") {
    // Pixel-heart mouth for the Love expression.
    display.drawCircle(58, 42, 5, SSD1306_WHITE);
    display.drawCircle(70, 42, 5, SSD1306_WHITE);
    display.drawLine(54, 44, 64, 53, SSD1306_WHITE);
    display.drawLine(74, 44, 64, 53, SSD1306_WHITE);
  } else if (emotion == "angry") {
    display.drawLine(48, 45, 57, 40, SSD1306_WHITE);
    display.drawLine(57, 40, 64, 45, SSD1306_WHITE);
    display.drawLine(64, 45, 71, 40, SSD1306_WHITE);
    display.drawLine(71, 40, 80, 45, SSD1306_WHITE);
  } else {
    display.drawLine(52, 44, 76, 44, SSD1306_WHITE);
  }
}

void drawTestScreen() {
  display.clearDisplay();
  display.drawRoundRect(2, 2, 124, 60, 5, SSD1306_WHITE);
  display.setTextColor(SSD1306_WHITE);
  display.setTextSize(1);
  display.setCursor(30, 11); display.println("TIYO OLED TEST");
  display.drawLine(13, 25, 115, 25, SSD1306_WHITE);
  display.drawCircle(64, 42, 10, SSD1306_WHITE);
  display.fillCircle(60, 40, 2, SSD1306_WHITE);
  display.fillCircle(68, 40, 2, SSD1306_WHITE);
  display.drawLine(60, 48, 68, 48, SSD1306_WHITE);
  display.display();
}

String makeWeatherFooter(JsonDocument& doc, const String& emotion) {
  String label = emotion;
  label.toUpperCase();
  JsonObject weather = doc["weather"].as<JsonObject>();
  if (!weather.isNull() && (weather["valid"] | false)) {
    cachedTemperature = weather["temperature"] | NAN;
    cachedHumidity = weather["humidity"] | -1;
    cachedWeatherValid = !isnan(cachedTemperature) && cachedHumidity >= 0;
  }
  if (cachedWeatherValid) {
    label += " " + String((int)round(cachedTemperature)) + "C " + String(cachedHumidity) + "%";
  } else {
    label += " --C --%";
  }
  return label;
}

void drawWeatherFooter(JsonDocument& doc, const String& emotion) {
  const String label = makeWeatherFooter(doc, emotion);
  display.fillRect(0, 54, SCREEN_WIDTH, 10, SSD1306_BLACK);
  display.setTextColor(SSD1306_WHITE);
  display.setTextSize(1);
  int16_t x1, y1; uint16_t w, h;
  display.getTextBounds(label, 0, 0, &x1, &y1, &w, &h);
  display.setCursor(max(0, (SCREEN_WIDTH - (int)w) / 2), 56);
  display.print(label);
}

void drawExpression(JsonDocument& doc) {
  const bool enabled = doc["enabled"] | true;
  const bool testMode = doc["display_test"] | false;
  const String emotion = jsonString(doc, "emotion", "neutral");
  const String faceStyle = jsonString(doc, "face_style", "twinEye");
  const String animation = jsonString(doc, "animation", "idle");
  int brightness = doc["brightness"] | 80;
  brightness = constrain(brightness, 0, 100);
  display.ssd1306_command(SSD1306_SETCONTRAST);
  display.ssd1306_command(map(brightness, 0, 100, 0, 255));

  if (testMode) {
    drawTestScreen();
    return;
  }
  display.clearDisplay();
  if (!enabled) {
    display.setTextColor(SSD1306_WHITE);
    display.setTextSize(1);
    display.setCursor(35, 21); display.println("TIYO");
    display.setCursor(27, 36); display.println("FACE SYNC OFF");
    // Keep weather visible even when face mirroring is paused.
    drawWeatherFooter(doc, emotion);
    display.display();
    return;
  }
  const bool angry = emotion == "angry";
  const bool listening = animation == "listening";
  const bool thinking = animation == "thinking";
  const String gaze = jsonString(doc, "gaze", "center");
  int gazeX = 0, gazeY = 0;
  if (gaze == "left") gazeX = -4;
  else if (gaze == "right") gazeX = 4;
  else if (gaze == "up") gazeY = -3;
  else if (gaze == "down") gazeY = 3;
  if (faceStyle == "circularDigital") display.drawCircle(64, 29, 29, SSD1306_WHITE);
  else if (faceStyle == "minimalGeo") display.drawTriangle(64, 3, 113, 58, 15, 58, SSD1306_WHITE);
  else if (faceStyle == "pixelBot") display.drawRect(17, 5, 94, 52, SSD1306_WHITE);
  else if (faceStyle == "visor") display.drawRoundRect(12, 9, 104, 46, 8, SSD1306_WHITE);
  else display.drawRoundRect(15, 5, 98, 53, 14, SSD1306_WHITE);

  drawEyes(angry, emotion == "sad", listening, thinking, faceStyle, gazeX, gazeY);
  drawMouth(emotion, animation);
  // Reserve a clean footer row so emotion + weather text never collides with the face outline.
  drawWeatherFooter(doc, emotion);
  display.display();
}


String emotionForSerialCommand(const String& command) {
  if (command == "1" || command == "2") return "happy";
  if (command == "3") return "neutral";
  if (command == "4") return "love";
  if (command == "5") return "sad";
  if (command == "6") return "angry";
  return "";
}

void processSerialCommand(String command) {
  command.trim();
  if (command.length() == 0) return;
  if (command.equalsIgnoreCase("HELP")) {
    Serial.println("TIYO OLED commands: 1=HAPPY, 2=HAPPY, 3=NEUTRAL, 4=LOVE, 5=SAD, 6=ANGRY");
    return;
  }
  const String emotion = emotionForSerialCommand(command);
  if (emotion.length() == 0) {
    Serial.println("ERR: Use command 1, 2, 3, 4, 5 or 6. Type HELP for the map.");
    return;
  }
  StaticJsonDocument<512> doc;
  doc["enabled"] = true;
  doc["display_test"] = false;
  doc["emotion"] = emotion;
  doc["face_style"] = "twinEye";
  doc["animation"] = "idle";
  doc["brightness"] = 85;
  doc["gaze"] = "center";
  JsonObject weather = doc.createNestedObject("weather");
  weather["valid"] = false;
  drawExpression(doc);
  Serial.printf("[OLED] CMD %s APPLIED: %s\n", command.c_str(), emotion.c_str());
}

void pollSerialCommands() {
  while (Serial.available() > 0) {
    const char incoming = (char)Serial.read();
    if (incoming == '\n' || incoming == '\r') {
      if (serialCommandBuffer.length() > 0) {
        processSerialCommand(serialCommandBuffer);
        serialCommandBuffer = "";
      }
    } else if (serialCommandBuffer.length() < 24) {
      serialCommandBuffer += incoming;
    } else {
      serialCommandBuffer = "";
      Serial.println("ERR: serial command too long");
    }
  }
}

bool connectWiFi() {
  if (WiFi.status() == WL_CONNECTED) return true;
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  unsigned long started = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - started < 18000) {
    delay(300);
  }
  return WiFi.status() == WL_CONNECTED;
}

void pollFlask() {
  if (!connectWiFi()) return;
  const String url = String("http://") + FLASK_HOST + ":" + String(FLASK_PORT) + STATE_PATH;
  HTTPClient http;
  http.setTimeout(950);
  http.setReuse(true);
  if (!http.begin(wifiClient, url)) return;
  http.addHeader("X-TIYO-Device", "ESP32");
  http.addHeader("X-WiFi-RSSI", String(WiFi.RSSI()));
  // Acknowledge only the revision that was actually drawn on the OLED in the prior loop.
  http.addHeader("X-TIYO-Applied-Revision", String(lastAppliedRevision));
  http.addHeader("X-TIYO-Applied-Epoch", lastAppliedEpoch);
  const int code = http.GET();
  if (code == HTTP_CODE_OK) {
    String body = http.getString();
    StaticJsonDocument<2048> doc;
    DeserializationError error = deserializeJson(doc, body);
    if (!error) {
      const uint32_t serverRevision = doc["revision"] | 1;
      const char* epochValue = doc["epoch"] | "";
      const String serverEpoch(epochValue);
      String signature = serverEpoch + "|" + String(serverRevision) + "|" + jsonString(doc, "emotion", "neutral") + "|" +
        jsonString(doc, "face_style", "twinEye") + "|" +
        jsonString(doc, "animation", "idle") + "|" +
        jsonString(doc, "gaze", "center") + "|" +
        String((int)(doc["enabled"] | true)) + "|" +
        String((int)(doc["brightness"] | 80)) + "|" +
        String((int)(doc["display_test"] | false));
      JsonObject weather = doc["weather"].as<JsonObject>();
      if (!weather.isNull() && (weather["valid"] | false)) {
        signature += "|" + String((int)(weather["temperature"] | 0)) + "|" + String((int)(weather["humidity"] | 0));
      }
      if (signature != previousSignature || serverRevision != lastAppliedRevision || serverEpoch != lastAppliedEpoch) {
        drawExpression(doc);
        // display.display() is called by drawExpression/drawTestScreen before this ACK.
        lastAppliedRevision = serverRevision;
        lastAppliedEpoch = serverEpoch;
        previousSignature = signature;
        Serial.printf("OLED applied epoch %s revision %lu\n", lastAppliedEpoch.c_str(), (unsigned long)lastAppliedRevision);
      }
    }
  }
  http.end();
}

void setup() {
  Serial.begin(115200);
  Wire.begin(OLED_SDA, OLED_SCL);
  if (!display.begin(SSD1306_SWITCHCAPVCC, OLED_ADDRESS)) {
    Serial.println("SSD1306 initialization failed. Check address and wiring.");
    while (true) delay(1000);
  }
  display.clearDisplay(); display.setTextColor(SSD1306_WHITE); display.setTextSize(1);
  display.setCursor(12, 24); display.println("TIYO STARTING"); display.display();
  connectWiFi();
  Serial.print("ESP32 IP: "); Serial.println(WiFi.localIP());
  Serial.println("USB serial commands ready. Type HELP for command map.");
}

void loop() {
  pollSerialCommands();
  if (millis() - lastPoll >= POLL_INTERVAL_MS) {
    lastPoll = millis();
    pollFlask();
  }
  delay(10);
}
