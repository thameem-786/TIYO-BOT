/*
 * TIYO Bot - Arduino UNO + SSD1306 128x64 OLED Serial Expression Console
 * Wiring: OLED GND->GND, VCC->5V (or 3.3V module supply), SDA->A4, SCL->A5.
 * Libraries: Adafruit GFX Library, Adafruit SSD1306, ArduinoJson not required.
 * Serial Monitor: 115200 baud, send command with Newline.
 * 1=Happy, 2=Happy, 3=Neutral, 4=Love, 5=Sad, 6=Angry.
 */
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>

#define SCREEN_WIDTH 128
#define SCREEN_HEIGHT 64
#define OLED_RESET -1
#define OLED_ADDRESS 0x3C
Adafruit_SSD1306 display(SCREEN_WIDTH, SCREEN_HEIGHT, &Wire, OLED_RESET);
String serialLine;

void drawEmotion(const String& emotion) {
  display.clearDisplay();
  display.drawRoundRect(13, 4, 102, 53, 12, SSD1306_WHITE);
  if (emotion == "happy") {
    display.fillRoundRect(30, 17, 20, 14, 6, SSD1306_WHITE);
    display.fillRoundRect(78, 17, 20, 14, 6, SSD1306_WHITE);
    display.drawLine(48, 39, 56, 46, SSD1306_WHITE);
    display.drawLine(56, 46, 64, 49, SSD1306_WHITE);
    display.drawLine(64, 49, 72, 46, SSD1306_WHITE);
    display.drawLine(72, 46, 80, 39, SSD1306_WHITE);
  } else if (emotion == "neutral") {
    display.fillRoundRect(30, 19, 20, 10, 3, SSD1306_WHITE);
    display.fillRoundRect(78, 19, 20, 10, 3, SSD1306_WHITE);
    display.drawLine(51, 44, 77, 44, SSD1306_WHITE);
  } else if (emotion == "love") {
    display.drawCircle(42, 23, 9, SSD1306_WHITE);
    display.drawCircle(86, 23, 9, SSD1306_WHITE);
    display.drawLine(38, 27, 42, 31, SSD1306_WHITE);
    display.drawLine(90, 27, 86, 31, SSD1306_WHITE);
    display.drawCircle(58, 42, 5, SSD1306_WHITE);
    display.drawCircle(70, 42, 5, SSD1306_WHITE);
    display.drawLine(54, 44, 64, 53, SSD1306_WHITE);
    display.drawLine(74, 44, 64, 53, SSD1306_WHITE);
  } else if (emotion == "sad") {
    display.fillRoundRect(30, 20, 20, 10, 3, SSD1306_WHITE);
    display.fillRoundRect(78, 20, 20, 10, 3, SSD1306_WHITE);
    display.drawLine(48, 48, 56, 42, SSD1306_WHITE);
    display.drawLine(56, 42, 64, 40, SSD1306_WHITE);
    display.drawLine(64, 40, 72, 42, SSD1306_WHITE);
    display.drawLine(72, 42, 80, 48, SSD1306_WHITE);
  } else if (emotion == "angry") {
    display.fillRoundRect(30, 18, 20, 11, 3, SSD1306_WHITE);
    display.fillRoundRect(78, 18, 20, 11, 3, SSD1306_WHITE);
    display.drawLine(27, 11, 50, 17, SSD1306_WHITE);
    display.drawLine(101, 11, 78, 17, SSD1306_WHITE);
    display.drawLine(48, 45, 57, 40, SSD1306_WHITE);
    display.drawLine(57, 40, 64, 45, SSD1306_WHITE);
    display.drawLine(64, 45, 71, 40, SSD1306_WHITE);
    display.drawLine(71, 40, 80, 45, SSD1306_WHITE);
  }
  display.setTextSize(1);
  display.setTextColor(SSD1306_WHITE);
  display.setCursor(2, 58);
  display.print("TIYO "); display.print(emotion);
  display.display();
}

void processCommand(String command) {
  command.trim();
  String emotion;
  if (command == "1" || command == "2") emotion = "happy";
  else if (command == "3") emotion = "neutral";
  else if (command == "4") emotion = "love";
  else if (command == "5") emotion = "sad";
  else if (command == "6") emotion = "angry";
  else if (command.equalsIgnoreCase("HELP")) {
    Serial.println("TIYO commands: 1=HAPPY, 2=HAPPY, 3=NEUTRAL, 4=LOVE, 5=SAD, 6=ANGRY");
    return;
  } else {
    Serial.println("ERR: send 1, 2, 3, 4, 5 or 6");
    return;
  }
  drawEmotion(emotion);
  Serial.print("[OLED] CMD "); Serial.print(command); Serial.print(" APPLIED: "); Serial.println(emotion);
}

void setup() {
  Serial.begin(115200);
  Wire.begin();
  if (!display.begin(SSD1306_SWITCHCAPVCC, OLED_ADDRESS)) {
    Serial.println("SSD1306 init failed. Check wiring/address 0x3C.");
    while (true) delay(1000);
  }
  display.clearDisplay();
  display.setTextColor(SSD1306_WHITE);
  display.setTextSize(1);
  display.setCursor(24, 25); display.println("TIYO UNO READY");
  display.display();
  Serial.println("TIYO Arduino UNO OLED ready at 115200 baud. Type HELP.");
}

void loop() {
  while (Serial.available()) {
    char ch = (char)Serial.read();
    if (ch == '\n' || ch == '\r') {
      if (serialLine.length()) { processCommand(serialLine); serialLine = ""; }
    } else if (serialLine.length() < 24) serialLine += ch;
    else serialLine = "";
  }
}
