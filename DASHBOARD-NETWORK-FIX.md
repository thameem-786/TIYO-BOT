# TIYO Bot - Corrected Dashboard API & Hotspot Integration

## What changed

- Frontend API requests now use the exact same origin that served the dashboard (`window.location.origin`). This works with `http://localhost:5000`, `http://<laptop-hotspot-ip>:5000`, and Vite development proxy mode.
- API requests use `cache: no-store`, same-origin credentials, and explicit timeouts.
- The top bar now displays Flask Online / Flask Offline and the origin being used.
- Voice Assistant includes Retry audio. TTS health is retried automatically while unavailable.
- TTS errors now identify the Flask URL that could not be reached.
- OLED Offline status tells the user to upload the full ESP32 integration firmware, not the Wi-Fi-only test sketch.
- Health checks are less frequent to reduce unnecessary polling.

## Why the current screenshot showed OLED Offline

The ESP32 Serial Monitor output shown by the user was:

```text
[CONNECTED] 10.190.91.63
```

This proves that the ESP32 joined the phone hotspot. It does **not** prove that it contacted Flask. The Wi-Fi-only test sketch does not poll `/api/robot/state` and does not send the `X-TIYO-Device: ESP32` header, so Flask cannot mark the OLED device online.

Also, the dashboard was opened at `192.168.0.32:5000` while the ESP32 has `10.190.91.63`. These addresses are on different IPv4 subnets. The laptop and ESP32 must be connected to the same hotspot LAN, or a route between the two networks must exist. For this setup, connect the Ubuntu laptop to the phone hotspot over Wi-Fi (not a separate USB-tether network), find the laptop's hotspot-side IP, and use that as `FLASK_HOST`.

## Find the laptop's hotspot-side IP

With both laptop Wi-Fi and ESP32 connected to the same phone hotspot, run:

```bash
ip -4 -br addr
ip -4 route get 10.190.91.63
```

Use the laptop's IPv4 address on the interface that is directly connected to the phone hotspot. Do not use the ESP32 address `10.190.91.63`, Docker bridge `172.17.x.x`, or a separate USB-tether address.

## Configure the ESP32 integration firmware

Edit `hardware/tiyo_esp32_oled.ino`:

```cpp
const char* WIFI_SSID = "YOUR_PHONE_HOTSPOT_NAME";
const char* WIFI_PASSWORD = "YOUR_PHONE_HOTSPOT_PASSWORD";
const char* FLASK_HOST = "YOUR_LAPTOP_HOTSPOT_IP";
const uint16_t FLASK_PORT = 5000;
```

Upload this **full integration firmware**, not the temporary Wi-Fi connection test sketch. It must poll `/api/robot/state` with:

- `X-TIYO-Device: ESP32`
- `X-TIYO-Applied-Revision`
- `X-TIYO-Applied-Epoch`

The firmware prints `OLED applied epoch ... revision ...` after drawing the new OLED state.

## Verify Flask from Ubuntu

```bash
curl -i http://127.0.0.1:5000/api/tts/health
curl -i http://YOUR_LAPTOP_HOTSPOT_IP:5000/api/tts/health
curl -i http://YOUR_LAPTOP_HOTSPOT_IP:5000/api/robot/status
```

The TTS endpoint should return HTTP 200 and JSON with `"ok": true`. The robot status should show the ESP32 connected only after the full integration firmware polls Flask.

## Start production dashboard

```bash
cd ~/Downloads/TIYO-Bot
chmod +x *.sh
./start-production.sh
```

Open the dashboard using the same laptop hotspot-side IP:

```text
http://YOUR_LAPTOP_HOTSPOT_IP:5000
```

## Source files

- `frontend/src/App.jsx`: React mount component.
- `frontend/src/appController.js`: dashboard actions, chat, voice, weather, camera, serial and robot synchronization.
- `frontend/src/companion-template.html`: dashboard visual layout.
- `frontend/src/reference-theme.css` and `frontend/src/index.css`: visual styling.
- `backend/app.py`: Flask API, TTS, chat, weather, ESP32 state and acknowledgement endpoints.
- `hardware/tiyo_esp32_oled.ino`: full ESP32 dashboard-to-OLED integration firmware.
