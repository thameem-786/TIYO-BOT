# TIYO Bot — Local AI Companion & ESP32 OLED

Production-oriented local-first companion dashboard built from the supplied reference design. The central TIYO character is the main robot interface; dashboard emotion, theme, face, animation and weather state are sent to Flask and mirrored by the ESP32 SSD1306 OLED.

## Included stack

- **Frontend:** React + Vite, accessible responsive dashboard, five visual themes and five face architectures.
- **Backend:** Python Flask REST API.
- **Local AI:** Ollama with `llama3.2:3b`.
- **Local memory:** SQLite for chat history, saved facts and weather/location state.
- **Voice input:** push-to-talk MediaRecorder in the browser, then local `whisper.cpp` transcription in Flask (English or Tamil).
- **Voice output:** Flask generates WAV audio locally with eSpeak NG; the dashboard plays it through a user-gesture-unlocked Web Audio output context. Speaker ON/OFF cancels the current audio source and blocks new TIYO speech while OFF. This avoids depending on Brave/Chromium installed SpeechSynthesis voices.
- **Live camera:** local `@vladmandic/face-api` detects facial expressions in the browser; a downscaled frame is also sent only to the local Flask OpenCV Haar helper for face-count verification. No camera frames are sent to a cloud service.
- **Weather/location:** user-consented browser geolocation or manual city search; current temperature and relative humidity from Open-Meteo. Last successful values are stored in SQLite and remain available to the OLED during temporary network outages.
- **Hardware:** ESP32 DevKit V1 + SSD1306 128×64 monochrome I²C OLED; optional Arduino Uno + SSD1306 serial-only sketch.
- **USB serial:** pySerial enumerates and controls a connected board from the dashboard; OpenCV headless runs the local face-verification endpoint.

No Supabase, cloud database, paid AI API or cloud AI model is used. Geolocation is requested only when the user presses **Use my location**. When enabled, coordinates are sent to the local Flask API for a weather lookup against Open-Meteo. Microphone audio is sent only to the local Flask backend and transcribed locally; it is not sent to an external speech API.

## 1. Requirements

- Ubuntu 22.04+ (or another Linux distribution)
- Python 3.10 or newer (including Python 3.14; speech recognition is built natively with whisper.cpp, not Python audio wheels)
- Node.js 20.19+ and npm
- Ollama installed locally
- Internet connection for initial package/model downloads and Open-Meteo weather refreshes
- Optional hardware: ESP32 DevKit V1 or Arduino Uno and SSD1306 0.96-inch 128×64 OLED; USB data cable

## 2. One-time setup

Extract the ZIP and open a terminal in the `TIYO-Bot` folder:

```bash
chmod +x setup-ubuntu.sh
./setup-ubuntu.sh
```

The setup script installs the Ubuntu build tools, FFmpeg, eSpeak NG and ALSA utilities, creates `backend/.venv`, installs Flask dependencies, builds the official `whisper.cpp` CPU executable, downloads its multilingual base model, installs frontend dependencies, downloads local face-detection/expression weights, and creates `backend/.env` from the example.

The multilingual Whisper `base` model (about 142 MiB) downloads during setup. The initial download requires internet. Later transcription runs locally through `whisper.cpp`. To use a different model, download another compatible `ggml` model and change `TIYO_WHISPER_MODEL_PATH` in `backend/.env`.

If setup is interrupted during npm/model downloads, resume manually:

```bash
cd frontend
npm install
npm run download:camera-models
cd ../backend
source .venv/bin/activate
pip install -r requirements.txt
```

## 3. Start TIYO Bot

Start Ollama and ensure its local model is present:

```bash
sudo systemctl start ollama
ollama pull llama3.2:3b
```

Open two terminals at the project root.

**Terminal 1 — Flask backend:**

```bash
./start-backend.sh
```

**Terminal 2 — React dashboard:**

```bash
./start-frontend.sh
```

Open `http://localhost:5173`. Keep both terminals running. The dashboard talks to Flask on port 5000 through the Vite `/api` proxy.

For a single-origin production-style local run, build React and let Flask serve both the dashboard and `/api` routes:

```bash
./start-production.sh
```

Then open `http://localhost:5000`. For development, continue using the separate Vite and Flask terminals described above. For a public deployment, add authentication, HTTPS, CORS restrictions and proper secret management before exposing the backend; this project is intended for a trusted local network.

## 4. Current location, temperature and humidity

1. Open the dashboard and press **Use my location** in the weather strip.
2. Allow location permission in the browser prompt. Location permission is separate from camera and microphone permission.
3. TIYO sends latitude/longitude to its local Flask backend. Flask requests current temperature and relative humidity from Open-Meteo and returns the result to the dashboard.
4. Temperature and humidity remain visible on the dashboard. The backend caches the successful weather response in `backend/tiyo.db`.
5. The ESP32 polls the Flask robot-state endpoint. Its OLED footer displays the emotion plus current values, for example `HAPPY 29C 67%`. Before the first successful weather response, it displays placeholders `--C --%`.
6. Location/weather refresh runs every 15 minutes while location access remains enabled. Press **Use my location** for a fresh fix at any time. A city search is also available as a manual alternative.

If weather services are temporarily unreachable, the dashboard shows the last successful values and Flask retains them for the OLED instead of clearing them. The browser permission can be managed from the site controls next to the address bar. Geolocation works on `localhost` or HTTPS; it is normally blocked on insecure remote HTTP pages.

## 5. Ask TIYO using the laptop microphone

1. Allow **Microphone** permission for the TIYO dashboard origin (`http://localhost:5173` in development or `http://localhost:5000` in production) in browser site settings.
2. Select English or Tamil in Voice Settings.
3. Press **Ask TIYO** once to begin recording. The button changes to a red recording state.
4. Press it again to stop. The audio is uploaded only to the local Flask server and transcribed with the local `whisper.cpp` executable on the computer.
5. The transcript is placed in the chat composer and submitted to local Ollama. TIYO's answer is shown as text in the chat.
6. With **Speaker ON**, the answer is spoken through the laptop's current system/browser speech voice. The dashboard robot changes expression and shows a speaking mouth while audio is playing; Flask mirrors the `speaking` state to ESP32. When audio ends, the robot returns to idle.
7. With **Speaker OFF**, TIYO audio is cancelled and no new TIYO replies are spoken. Chat text and OLED emotion updates still work. This switch controls TIYO's speech only; it does not mute unrelated laptop applications or change the operating-system master volume.

The first transcription may take longer because the Whisper model is initialized. Subsequent requests reuse the local model files. Use a recent Chrome/Brave browser on localhost for MediaRecorder support.

## 6. Live camera expression detection

1. Open **Live Camera** from the sidebar or dashboard quick actions.
2. Press **Start live camera** and allow camera permission.
3. Wait for the local detector and expression model to load.
4. Enable **Camera emotion follow** and select AUTO mode. TIYO applies stable Happy, Sad, Angry or Neutral estimates to the dashboard and OLED.
5. MANUAL mode preserves the selected expression. Pause/stop detection when finished.

If permission was previously denied: click the site-controls icon beside the current `localhost` address → Site settings → Camera → Allow, reload, then press Start live camera. The browser expression model runs locally; a downscaled frame is sent only to the local Flask OpenCV helper for face-count verification, never to a cloud service. Expression recognition is an estimate of visible facial patterns, not a reliable measure of a person's actual internal feelings.

## 7. ESP32 + SSD1306 OLED wiring

| SSD1306 OLED | ESP32 DevKit V1 |
|---|---|
| GND | GND |
| VCC / VDD | 3V3 |
| SCL | GPIO 22 |
| SDA | GPIO 21 |

In Arduino IDE open `hardware/tiyo_esp32_oled.ino` and install:

- Adafruit GFX Library
- Adafruit SSD1306
- ArduinoJson 7.x

Edit the Wi-Fi and Flask settings in the sketch:

```cpp
const char* WIFI_SSID = "YOUR_WIFI_NAME";
const char* WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";
const char* FLASK_HOST = "192.168.1.10"; // Ubuntu computer LAN IPv4, not localhost
const uint16_t FLASK_PORT = 5000;
```

The ESP32 and Ubuntu computer must be on the same Wi-Fi network. Allow local inbound TCP port 5000 if Ubuntu firewall blocks the ESP32. Upload the sketch and open **OLED Control** in the dashboard. ESP32 status becomes connected when its polls reach Flask.

The OLED is monochrome. It displays simplified eyes/mouth and a compact weather footer, not the dashboard's full-colour gradients. The temperature/humidity footer remains visible even when face synchronization is paused; before the first weather fix it displays `--C --%`. Sad and Angry have distinct brows and mouth patterns; Listening and Speaking also have separate display markers/animations.

## 8. Dashboard controls

- **Face Studio:** five themes × five distinct face designs.
- **Emotion Control:** Happy, Sad, Angry and Neutral; AUTO and MANUAL modes.
- **Speaker:** persistent ON/OFF setting; OFF cancels any active utterance.
- **Voice Assistant:** English/Tamil, speech rate/volume, local push-to-talk, test and stop voice.
- **Live Camera:** start/stop, snapshot, mirror, detection pause and camera emotion follow.
- **OLED Control:** device heartbeat, monochrome preview, sync, brightness, test and gaze.
- **Weather:** current location, city search, temperature, humidity, feels-like temperature and wind.
- **Settings:** profile, personality, theme, colour mode, language, speaker, OLED sync, camera follow, brightness and local data controls.
- **Memory and reminders:** SQLite saved facts; reminders stored in browser localStorage.
- **User Manual:** in-dashboard setup and troubleshooting instructions.

## 9. State synchronization and priority

The React dashboard is the main TIYO control surface. Its canonical robot state contains emotion, face style, theme, gaze, animation, AUTO/MANUAL mode, emotion source, OLED brightness/sync and current weather. React posts changes to Flask `POST /api/robot/state`. The ESP32 polls `GET /api/robot/state` and redraws only when state changes.

- Manual emotion selection turns AUTO off and is held until the user returns to AUTO.
- AI response emotion updates the face in AUTO mode.
- Stable camera expression updates the face in AUTO + Camera Follow mode.
- Listening/thinking/speaking animation state takes priority visually during those active states; after speech playback ends TIYO returns to idle.
- Weather is stored independently of momentary UI state and remains cached in Flask SQLite for the OLED.

## 10. Troubleshooting

- **Dashboard does not load:** make sure you ran `npm install` inside `frontend`, not from `/home/a` or `backend`.
- **Chat fails:** start Ollama, run `ollama pull llama3.2:3b`, and keep Flask running.
- **Mic permission denied:** use site controls beside the current `localhost` address → Microphone → Allow; reload the page. This is separate from speaker output permission/settings.
- **Local voice endpoint says whisper.cpp is missing:** rerun `./setup-ubuntu.sh` from the project root. Check that `backend/whisper.cpp/build/bin/whisper-cli`, `backend/whisper.cpp/models/ggml-base.bin` and `ffmpeg` exist, then restart Flask.
- **No system voice:** check Ubuntu output device and master volume, then open Voice Settings and use Test voice. Installed OS voices and language availability vary.
- **Camera error:** use `localhost` or HTTPS; allow Camera in site settings. Close other apps using the webcam. Run `npm run download:camera-models` in `frontend` and press Retry detection model.
- **Location denied:** site controls beside the current `localhost` address → Location → Allow, then press Use my location. Manual city search remains available.
- **Weather does not update:** verify internet access. The last successful temperature/humidity remain cached and are still sent to the ESP32.
- **ESP32 offline:** set `FLASK_HOST` to the Ubuntu computer's LAN IPv4; do not enter `localhost` or `127.0.0.1` in the sketch. Check same Wi-Fi network and firewall.
- **OLED blank:** check 3V3/GND/SDA/SCL, I²C address `0x3C`, and Arduino library versions. Select the correct ESP32 DevKit board and COM/USB port.

## Local data and privacy

SQLite data is stored in `backend/tiyo.db` by default. Browser settings and reminders are stored in localStorage. Webcam video is processed in the browser and not uploaded to Flask. Microphone audio recording is sent only to the local Flask server for local transcription. Location coordinates are sent to the local Flask server for weather lookup. The public Open-Meteo service receives weather coordinates; no API key is required. No Supabase, paid AI API or hosted AI model is configured.

The dashboard is the main control surface. When the emotion, face, theme, gaze, animation or weather changes, React renders the dashboard immediately and sends the newest complete state to Flask. Rapid consecutive changes are coalesced into one latest-state request; unchanged state is not repeatedly posted.

The ESP32 polls the local Flask state endpoint every **220 ms**. Each state has a monotonically increasing revision and a Flask-session epoch. After the firmware redraws the OLED buffer and calls `display.display()`, it reports that exact revision and epoch on its next poll. The dashboard reads `/api/robot/status` every 500 ms and displays **OLED Pending**, **OLED Updated**, or **OLED Offline**. Green/Updated means the ESP32 firmware acknowledged that revision after the display write; Pending means Flask received the change but the hardware has not yet acknowledged it. This is a real device acknowledgement, not a simulated browser preview. Expected local response is usually a few hundred milliseconds, depending on Wi-Fi and ESP32 request time; no hard real-time guarantee is made.

**Important after updating this package:** re-upload `hardware/tiyo_esp32_oled.ino` to the ESP32. Older firmware does not send the revision/epoch acknowledgement, so the dashboard cannot verify that the physical OLED applied a change. Use the firmware Serial Monitor at 115200 baud to see `OLED applied epoch ... revision ...` messages.


## 8. Verify dashboard-to-OLED synchronization

After installing backend requirements, run the regression tests from `backend`:

```bash
source .venv/bin/activate
python -m unittest -v test_serial_commands test_oled_sync
```

The tests verify that a dashboard change remains **Pending** until the ESP32 reports the exact server epoch and revision, that a stale acknowledgement from a previous Flask run is rejected, and that duplicate unchanged state does not create unnecessary new revisions.

On the physical hardware, open Arduino IDE Serial Monitor at **115200 baud**. Change an emotion or face in the dashboard. You should see `OLED applied epoch ... revision ...` in Serial Monitor, and the dashboard's OLED indicator should change from amber **OLED Pending** to green **OLED Updated**. If it remains pending, check that the newly updated firmware is uploaded, Wi-Fi and Flask host IP match, and the ESP32 can reach port 5000 on the computer.


## USB Serial Monitor (Arduino Uno / ESP32 DevKit)

The dashboard has a dedicated **Serial Monitor** sidebar entry and an Enable USB Serial Monitor switch in Settings. Switch it ON, open Serial Monitor or Robot Control, refresh ports, select `/dev/ttyUSB0` or `/dev/ttyACM0`, set `115200` baud, then Connect USB. Switch it OFF to release the port. Close Arduino IDE Serial Monitor before connecting because only one application can own a serial port at a time. The switch enables/disables the TIYO serial service; a USB port still needs to be selected and connected explicitly.

Command map (sent as one ASCII digit plus newline):

- `1` = Happy
- `2` = Happy (as requested)
- `3` = Neutral
- `4` = Love
- `5` = Sad
- `6` = Angry

Firmware files:

- ESP32 DevKit V1 + Wi-Fi/OLED + serial console: `hardware/tiyo_esp32_oled.ino`
- Arduino Uno + OLED + serial console: `hardware/tiyo_arduino_uno_oled.ino`

Arduino Uno wiring for SSD1306 I2C: SDA -> A4, SCL -> A5, GND -> GND, VCC -> module-rated supply. The Uno firmware is serial-only; it cannot poll Flask over Wi-Fi without an added network module. ESP32 firmware retains its Wi-Fi dashboard synchronization and also accepts USB serial commands.

Ubuntu serial permissions: `sudo usermod -aG dialout $USER`, then log out and back in. Use `ls /dev/ttyUSB* /dev/ttyACM*` to identify the device. The dashboard connects through Flask using pySerial.

## OpenCV camera assist

The browser continues to estimate expressions locally using the bundled face-expression model. A smaller webcam frame is additionally posted only to the local Flask service for OpenCV Haar face-count verification, with a 2.2-second rate limit. This is a face detector, not an emotion classifier; the browser expression model remains responsible for Happy/Sad/Angry/Neutral estimates. No camera frame is sent to a cloud service.


### Test the serial monitor API without hardware

```bash
cd backend
source .venv/bin/activate
python -m unittest -v test_serial_commands test_oled_sync
```

If opening `/dev/ttyUSB0` or `/dev/ttyACM0` returns Permission denied, run `sudo usermod -aG dialout $USER` and log out/in. Close Arduino IDE Serial Monitor before using the dashboard, because the USB serial port cannot be opened by both applications simultaneously.


## Speaker output (local eSpeak NG)

The current dashboard uses the Flask `/api/tts` endpoint to generate a WAV file with eSpeak NG. It does not rely on the browser's built-in SpeechSynthesis voice list. Check the service with:

```bash
curl -i http://localhost:5000/api/tts/health
```

Generate and play a test WAV independently of the browser:

```bash
curl -f -X POST http://localhost:5000/api/tts \
  -H "Content-Type: application/json" \
  -d '{"text":"Hello, this is TIYO Bot speaker test.","language":"en","rate":1,"volume":0.9}' \
  -o /tmp/tiyo-test.wav
file /tmp/tiyo-test.wav
aplay /tmp/tiyo-test.wav
```

Open **Voice Assistant**, enable Speaker, then click **Test voice**. The dashboard displays the TTS service and playback state; generation or browser output errors are shown instead of being silently ignored. The first dashboard click unlocks the Web Audio context to satisfy browser autoplay policies.


## 8. Phone hotspot network: laptop and ESP32 must share the same hotspot LAN

The ESP32 Serial Monitor's `[CONNECTED] <IP>` line proves only that the ESP32 joined Wi-Fi. The dashboard reports OLED Offline until the **full** `hardware/tiyo_esp32_oled.ino` firmware sends `GET /api/robot/state` with `X-TIYO-Device: ESP32`. A Wi-Fi-only test sketch does not send that request and will always appear Offline in the dashboard.

When using a phone hotspot, connect the Ubuntu laptop itself to the same hotspot over Wi-Fi (not a separate USB-tether subnet). On Ubuntu run:

```bash
ip -4 -br addr
```

Find the IPv4 address on the Wi-Fi interface (often `wlp...`) that belongs to the phone hotspot. Use **that laptop address** as `FLASK_HOST` in `hardware/tiyo_esp32_oled.ino`. Do not use the ESP32 address, Docker address (`172.17.x.x`), or an address from a separate USB-tether/network interface. Then open the dashboard using the same laptop hotspot address, for example `http://<LAPTOP_HOTSPOT_IP>:5000`. Flask is configured to listen on `0.0.0.0:5000`.

Check Flask from the laptop:

```bash
curl -i http://127.0.0.1:5000/api/tts/health
curl -i http://<LAPTOP_HOTSPOT_IP>:5000/api/tts/health
curl -i http://<LAPTOP_HOTSPOT_IP>:5000/api/robot/status
```

If the first request succeeds and the second fails, check the laptop interface/IP and Ubuntu firewall. If both succeed, the browser should show `Flask Online`; the TTS badge should show the local eSpeak engine.

After Wi-Fi testing, upload the full `hardware/tiyo_esp32_oled.ino` integration firmware. A successful hotspot test sketch alone is not enough for dashboard/OLED sync. In Serial Monitor, the full firmware should print `OLED applied epoch ... revision ...` after it polls Flask and redraws the display.
