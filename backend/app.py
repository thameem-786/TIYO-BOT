import os
from io import BytesIO
import re
import sqlite3
import time
import uuid
import tempfile
import subprocess
import shutil
import threading
from collections import deque
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

import requests
from flask import Flask, jsonify, request, send_file, send_from_directory
from flask_cors import CORS
from dotenv import load_dotenv

try:
    import serial as pyserial
    from serial.tools import list_ports as serial_list_ports
except ImportError:  # Backend can still run when USB serial support is not installed.
    pyserial = None
    serial_list_ports = None

try:
    import cv2
    import numpy as np
except ImportError:  # OpenCV assist is optional; browser expression inference still works.
    cv2 = None
    np = None

BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR / '.env')
DB_PATH = Path(os.getenv('TIYO_DB_PATH', os.getenv('EMOBOT_DB_PATH', BASE_DIR / 'tiyo.db')))
OLLAMA_URL = os.getenv('OLLAMA_URL', 'http://127.0.0.1:11434').rstrip('/')
OLLAMA_MODEL = os.getenv('OLLAMA_MODEL', 'llama3.2:3b')

FRONTEND_DIST = BASE_DIR.parent / 'frontend' / 'dist'
app = Flask(__name__, static_folder=str(FRONTEND_DIST), static_url_path='')
app.config['MAX_CONTENT_LENGTH'] = 18 * 1024 * 1024
CORS(app, resources={r'/api/*': {'origins': '*'}})

ROBOT_STATE = {
    'enabled': True,
    'emotion': 'happy',
    'face_style': 'twinEye',
    'theme': 'cyberNeon',
    'animation': 'idle',
    'emotion_mode': 'auto',
    'brightness': 80,
    'display_test_until': 0,
    'gaze': 'center',
    'emotion_source': 'manual',
    'camera_confidence': 0.0,
    'weather': {'valid': False, 'temperature': None, 'humidity': None, 'city': 'Waiting for location'},
    'location': {'enabled': False, 'label': 'Location not set'},
    # Monotonically increasing state revision: ESP32 acknowledges only after OLED redraw.
    'revision': 1,
    'updated_at': None,
}
DEVICE_STATUS = {
    'connected': False, 'ip': None, 'rssi': None, 'last_seen': 0,
    'applied_revision': 0, 'last_applied_at': 0,
}
VALID_EMOTIONS = {'happy', 'sad', 'angry', 'neutral', 'love'}
VALID_FACES = {'twinEye', 'circularDigital', 'visor', 'pixelBot', 'minimalGeo'}
VALID_ANIMATIONS = {'idle', 'listening', 'thinking', 'speaking'}
VALID_GAZES = {'left', 'right', 'up', 'down', 'center'}
# Changes whenever Flask restarts, so an ESP32 from a previous session cannot
# accidentally acknowledge a new server's lower revision number.
STATE_EPOCH = uuid.uuid4().hex[:12]
def backend_path(env_name, default_path):
    configured = os.getenv(env_name)
    path = Path(configured) if configured else Path(default_path)
    return path if path.is_absolute() else BASE_DIR / path


WHISPER_MODEL_PATH = backend_path('TIYO_WHISPER_MODEL_PATH', BASE_DIR / 'whisper.cpp' / 'models' / 'ggml-base.bin')
WHISPER_CPP_BIN = backend_path('TIYO_WHISPER_CPP_BIN', BASE_DIR / 'whisper.cpp' / 'build' / 'bin' / 'whisper-cli')
FFMPEG_BIN = os.getenv('TIYO_FFMPEG_BIN', 'ffmpeg')


@contextmanager
def db_connection():
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(DB_PATH, timeout=10)
    connection.row_factory = sqlite3.Row
    try:
        yield connection
        connection.commit()
    except Exception:
        connection.rollback()
        raise
    finally:
        connection.close()


def init_db():
    with db_connection() as db:
        db.execute('''CREATE TABLE IF NOT EXISTS messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            role TEXT NOT NULL,
            content TEXT NOT NULL,
            emotion TEXT,
            created_at TEXT NOT NULL
        )''')
        db.execute('''CREATE TABLE IF NOT EXISTS memories (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            fact TEXT NOT NULL,
            created_at TEXT NOT NULL
        )''')
        db.execute('''CREATE TABLE IF NOT EXISTS app_state (
            key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL
        )''')
        saved = db.execute('SELECT value FROM app_state WHERE key = ?', ('weather',)).fetchone()
        if saved:
            try:
                import json
                cached_weather = json.loads(saved['value'])
                if isinstance(cached_weather, dict) and cached_weather.get('temperature') is not None and cached_weather.get('humidity') is not None:
                    ROBOT_STATE['weather'] = cached_weather
            except (ValueError, TypeError):
                pass
        saved_location = db.execute('SELECT value FROM app_state WHERE key = ?', ('location',)).fetchone()
        if saved_location:
            try:
                import json
                ROBOT_STATE['location'] = json.loads(saved_location['value'])
            except (ValueError, TypeError):
                pass
        db.commit()


def now_iso():
    return datetime.now(timezone.utc).astimezone().isoformat(timespec='seconds')




# Local USB serial monitor. Only explicit, whitelisted TIYO commands are sent to
# the attached board; the browser never receives arbitrary filesystem/OS access.
SERIAL_LOCK = threading.RLock()
SERIAL_HANDLE = None
SERIAL_ENABLED = False
SERIAL_PORT = ''
SERIAL_BAUD = 115200
SERIAL_LOG = deque(maxlen=300)
SERIAL_SEQ = 0
SERIAL_RX_PARTIAL = ''
SERIAL_COMMANDS = {
    '1': ('happy', 'Happy'),
    '2': ('happy', 'Happy'),
    '3': ('neutral', 'Neutral'),
    '4': ('love', 'Love'),
    '5': ('sad', 'Sad'),
    '6': ('angry', 'Angry'),
}


def serial_log(direction, message):
    global SERIAL_SEQ
    with SERIAL_LOCK:
        SERIAL_SEQ += 1
        SERIAL_LOG.append({
            'seq': SERIAL_SEQ,
            'direction': direction,
            'text': str(message).rstrip('\r\n')[:1200],
            'time': now_iso(),
        })


def serial_close_locked(reason='Serial monitor disconnected'):
    global SERIAL_HANDLE, SERIAL_PORT
    if SERIAL_HANDLE is not None:
        try:
            SERIAL_HANDLE.close()
        except Exception:
            pass
    SERIAL_HANDLE = None
    SERIAL_PORT = ''
    serial_log('SYSTEM', reason)


def serial_drain_locked():
    global SERIAL_RX_PARTIAL
    if SERIAL_HANDLE is None or not getattr(SERIAL_HANDLE, 'is_open', False):
        return
    try:
        available = int(SERIAL_HANDLE.in_waiting or 0)
        if not available:
            return
        data = SERIAL_HANDLE.read(min(available, 8192)).decode('utf-8', errors='replace')
        if not data:
            return
        SERIAL_RX_PARTIAL += data
        lines = SERIAL_RX_PARTIAL.split('\n')
        SERIAL_RX_PARTIAL = lines.pop()[-1200:]
        for line in lines:
            if line.strip():
                serial_log('RX', line)
        # Show partial output promptly for boards that don't terminate every line.
        if len(SERIAL_RX_PARTIAL) > 1000:
            serial_log('RX', SERIAL_RX_PARTIAL)
            SERIAL_RX_PARTIAL = ''
    except Exception as error:
        serial_close_locked(f'Serial read error: {error}')


def detect_emotion(text):
    value = (text or '').lower()
    if re.search(r'\b(angry|furious|annoyed|hate|frustrated|mad)\b|கோபம்|எரிச்சல்|வெறுப்பு', value):
        return 'angry'
    if re.search(r'\b(sad|tired|lonely|upset|sorry|worried|anxious|failed)\b|சோகம்|கவலை|சோர்வு|வருத்தம்', value):
        return 'sad'
    if re.search(r'\b(love|in love|adorable|heart)\b|காதல்|அன்பு', value):
        return 'love'
    if re.search(r'\b(happy|great|excellent|awesome|thank you|thanks|wonderful|good job)\b|மகிழ்ச்சி|சந்தோஷம்|நன்றி|அருமை', value):
        return 'happy'
    return 'neutral'


def ollama_is_ready():
    try:
        response = requests.get(f'{OLLAMA_URL}/api/tags', timeout=2)
        return response.ok
    except requests.RequestException:
        return False


def device_is_connected():
    connected = (time.time() - DEVICE_STATUS['last_seen']) < 12 if DEVICE_STATUS['last_seen'] else False
    DEVICE_STATUS['connected'] = connected
    return connected


@app.get('/api/tts/health')
def tts_health():
    """Report whether the local eSpeak NG speech engine is available."""
    engine_name = os.getenv('TIYO_TTS_ENGINE', 'espeak-ng')
    engine_path = shutil.which(engine_name)
    if not engine_path:
        return jsonify({
            'ok': False,
            'engine': engine_name,
            'error': 'eSpeak NG is not installed. Run: sudo apt install espeak-ng',
        }), 503
    return jsonify({
        'ok': True,
        'engine': engine_path,
        'english': True,
        'tamil': True,
        'output': 'WAV audio generated locally by Flask and played by the dashboard',
    })


@app.post('/api/tts')
def generate_tts():
    """Generate a WAV reply locally with eSpeak NG; no browser voice dependency."""
    payload = request.get_json(silent=True) or {}
    text = str(payload.get('text') or '').strip()
    if not text:
        return jsonify({'error': 'Speech text is empty.'}), 400
    if len(text) > 4000:
        return jsonify({'error': 'Speech text is too long (maximum 4000 characters).'}), 413

    engine_name = os.getenv('TIYO_TTS_ENGINE', 'espeak-ng')
    engine_path = shutil.which(engine_name)
    if not engine_path:
        return jsonify({'error': 'eSpeak NG was not found. Run: sudo apt install espeak-ng'}), 503

    language = str(payload.get('language') or 'en').lower()
    voice = os.getenv('TIYO_ESPEAK_TAMIL_VOICE', 'ta') if language.startswith('ta') else os.getenv('TIYO_ESPEAK_ENGLISH_VOICE', 'en-us')
    try:
        rate_factor = float(payload.get('rate', 1.0))
        volume_factor = float(payload.get('volume', 0.9))
    except (TypeError, ValueError):
        return jsonify({'error': 'Speech rate and volume must be numeric.'}), 400
    words_per_minute = max(90, min(280, int(175 * max(0.65, min(1.4, rate_factor)))))
    amplitude = max(0, min(200, int(200 * max(0.0, min(1.0, volume_factor)))))

    temp_path = None
    try:
        with tempfile.NamedTemporaryFile(prefix='tiyo_tts_', suffix='.wav', delete=False) as temp_file:
            temp_path = Path(temp_file.name)
        result = subprocess.run(
            [engine_path, '-v', voice, '-s', str(words_per_minute), '-a', str(amplitude), '-w', str(temp_path), text],
            capture_output=True,
            text=True,
            timeout=35,
            check=False,
        )
        if result.returncode != 0 or not temp_path.exists() or temp_path.stat().st_size < 44:
            detail = (result.stderr or result.stdout or 'eSpeak NG did not create a WAV file.')[-1000:]
            return jsonify({'error': f'Local speech generation failed: {detail}'}), 500
        audio_bytes = temp_path.read_bytes()
        return send_file(BytesIO(audio_bytes), mimetype='audio/wav', as_attachment=False,
                         download_name='tiyo-speech.wav', conditional=False, max_age=0)
    except subprocess.TimeoutExpired:
        return jsonify({'error': 'Speech generation timed out. Try a shorter answer.'}), 504
    except OSError as error:
        return jsonify({'error': f'Could not generate speech audio: {error}'}), 500
    finally:
        if temp_path:
            try:
                temp_path.unlink(missing_ok=True)
            except OSError:
                pass


@app.get('/api/health')
def health():
    ready = ollama_is_ready()
    model_available = False
    if ready:
        try:
            tags = requests.get(f'{OLLAMA_URL}/api/tags', timeout=2).json().get('models', [])
            model_available = any(model.get('name', '').split(':')[0] == OLLAMA_MODEL.split(':')[0] for model in tags)
        except (requests.RequestException, ValueError):
            model_available = False
    connected = device_is_connected()
    return jsonify({
        'status': 'ok',
        'backend': True,
        'ollama_connected': ready and model_available,
        'ollama_service': ready,
        'model': OLLAMA_MODEL,
        'esp32': {
            'connected': connected,
            'ip': DEVICE_STATUS['ip'] or 'Not detected',
            'rssi': DEVICE_STATUS['rssi'],
        },
        'oled': {
            'connected': connected, 'brightness': ROBOT_STATE['brightness'],
            'state_revision': int(ROBOT_STATE.get('revision', 1)),
            'applied_revision': int(DEVICE_STATUS.get('applied_revision', 0)),
            'epoch': STATE_EPOCH,
            'sync_pending': int(DEVICE_STATUS.get('applied_revision', 0)) < int(ROBOT_STATE.get('revision', 1)),
        },
        'timestamp': now_iso(),
    })


WEATHER_DESCRIPTIONS = {
    0: ('Clear sky', 'sunny'), 1: ('Mainly clear', 'partly_cloudy_day'),
    2: ('Partly cloudy', 'partly_cloudy_day'), 3: ('Overcast', 'cloud'),
    45: ('Fog', 'foggy'), 48: ('Depositing rime fog', 'foggy'),
    51: ('Light drizzle', 'rainy'), 53: ('Drizzle', 'rainy'), 55: ('Heavy drizzle', 'rainy'),
    61: ('Light rain', 'rainy'), 63: ('Rain', 'rainy'), 65: ('Heavy rain', 'rainy'),
    71: ('Light snow', 'weather_snowy'), 73: ('Snow', 'weather_snowy'), 75: ('Heavy snow', 'weather_snowy'),
    80: ('Rain showers', 'rainy'), 81: ('Rain showers', 'rainy'), 82: ('Heavy rain showers', 'rainy'),
    95: ('Thunderstorm', 'thunderstorm'), 96: ('Thunderstorm with hail', 'thunderstorm'),
    99: ('Heavy thunderstorm with hail', 'thunderstorm'),
}


@app.get('/api/weather')
def current_weather():
    """Get current conditions using either explicit coordinates or a city search."""
    city = str(request.args.get('city', '')).strip()[:80]
    label = str(request.args.get('label', '')).strip()[:100]
    lat_raw = request.args.get('latitude')
    lon_raw = request.args.get('longitude')
    try:
        if lat_raw is not None and lon_raw is not None:
            latitude, longitude = float(lat_raw), float(lon_raw)
            if not (-90 <= latitude <= 90 and -180 <= longitude <= 180):
                return jsonify({'error': 'Invalid location coordinates.'}), 400
            display_city = label or f'Current location ({latitude:.3f}, {longitude:.3f})'
            country = ''
        else:
            if not city:
                return jsonify({'error': 'Enter a city or enable current location.'}), 400
            geo_response = requests.get(
                'https://geocoding-api.open-meteo.com/v1/search',
                params={'name': city, 'count': 1, 'language': 'en', 'format': 'json'},
                timeout=12,
            )
            geo_response.raise_for_status()
            results = geo_response.json().get('results') or []
            if not results:
                return jsonify({'error': f'No matching city found for "{city}".'}), 404
            place = results[0]
            latitude, longitude = float(place['latitude']), float(place['longitude'])
            display_city = place.get('name', city)
            country = place.get('country', '')

        forecast_response = requests.get(
            'https://api.open-meteo.com/v1/forecast',
            params={
                'latitude': latitude, 'longitude': longitude,
                'current': 'temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m',
                'timezone': 'auto',
            },
            timeout=12,
        )
        forecast_response.raise_for_status()
        current = forecast_response.json().get('current') or {}
        code = int(current.get('weather_code', 3))
        condition, icon = WEATHER_DESCRIPTIONS.get(code, ('Current conditions', 'partly_cloudy_day'))
        weather = {
            'valid': True, 'city': display_city, 'country': country,
            'latitude': latitude, 'longitude': longitude,
            'temperature': float(current['temperature_2m']),
            'humidity': int(current['relative_humidity_2m']),
            'feels_like': float(current.get('apparent_temperature', current['temperature_2m'])),
            'weather_code': code, 'condition': condition, 'icon': icon,
            'wind_speed': float(current.get('wind_speed_10m', 0)), 'updated_at': current.get('time'),
            'source': 'Open-Meteo',
        }
        weather_changed = ROBOT_STATE.get('weather') != weather
        ROBOT_STATE['weather'] = weather
        if lat_raw is not None and lon_raw is not None:
            ROBOT_STATE['location'] = {'enabled': True, 'label': display_city, 'latitude': latitude, 'longitude': longitude}
        else:
            ROBOT_STATE['location'] = {'enabled': False, 'label': 'City search'}
        if weather_changed:
            ROBOT_STATE['revision'] = int(ROBOT_STATE.get('revision', 0)) + 1
            ROBOT_STATE['updated_at'] = now_iso()
        with db_connection() as db:
            import json
            db.execute('INSERT INTO app_state(key, value, updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at',
                       ('weather', json.dumps(weather), now_iso()))
            db.execute('INSERT INTO app_state(key, value, updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at',
                       ('location', json.dumps(ROBOT_STATE['location']), now_iso()))
        return jsonify(weather)
    except (requests.RequestException, ValueError, KeyError) as error:
        # Retain last-known good weather so the ESP32 OLED does not suddenly lose
        # its temperature/humidity footer during a temporary internet outage.
        return jsonify({'error': f'Weather service unavailable: {error}', 'cached': ROBOT_STATE.get('weather', {})}), 502


@app.get('/api/robot/state')
def get_robot_state():
    """ESP32 polling endpoint. OLED acknowledgement is sent on the next poll."""
    if request.headers.get('X-TIYO-Device', request.headers.get('X-EmoBot-Device', '')).upper() == 'ESP32':
        now = time.time()
        DEVICE_STATUS.update({
            'connected': True,
            'ip': request.remote_addr,
            'rssi': request.headers.get('X-WiFi-RSSI', type=int),
            'last_seen': now,
        })
        # The ESP32 sends this only after display.display() completed for that revision.
        try:
            reported_epoch = request.headers.get('X-TIYO-Applied-Epoch', '')
            applied = int(request.headers.get('X-TIYO-Applied-Revision', '0'))
            # Accept ACKs only from an OLED that has already received this Flask session.
            if reported_epoch == STATE_EPOCH and 0 <= applied <= int(ROBOT_STATE.get('revision', 1)):
                if applied > int(DEVICE_STATUS.get('applied_revision', 0)):
                    DEVICE_STATUS['applied_revision'] = applied
                    DEVICE_STATUS['last_applied_at'] = now
        except (TypeError, ValueError):
            pass
    state = dict(ROBOT_STATE)
    state['epoch'] = STATE_EPOCH
    state['display_test'] = time.time() < state['display_test_until']
    state['device_applied_revision'] = int(DEVICE_STATUS.get('applied_revision', 0))
    state['sync_pending'] = state['device_applied_revision'] < int(state.get('revision', 1))
    response = jsonify(state)
    response.headers['Cache-Control'] = 'no-store, no-cache, must-revalidate, max-age=0'
    response.headers['Pragma'] = 'no-cache'
    return response


@app.post('/api/robot/state')
def set_robot_state():
    """Accept dashboard changes and issue a new revision only when visible state changes."""
    incoming = request.get_json(silent=True) or {}
    tracked_before = {
        key: ROBOT_STATE.get(key) for key in (
            'emotion', 'face_style', 'theme', 'animation', 'emotion_mode',
            'brightness', 'enabled', 'gaze', 'emotion_source', 'camera_confidence', 'weather'
        )
    }
    emotion = incoming.get('emotion')
    face_style = incoming.get('face_style')
    animation = incoming.get('animation')
    if emotion in VALID_EMOTIONS:
        ROBOT_STATE['emotion'] = emotion
    if face_style in VALID_FACES:
        ROBOT_STATE['face_style'] = face_style
    if animation in VALID_ANIMATIONS:
        ROBOT_STATE['animation'] = animation
    gaze = incoming.get('gaze')
    if gaze in VALID_GAZES:
        ROBOT_STATE['gaze'] = gaze
    if isinstance(incoming.get('theme'), str):
        ROBOT_STATE['theme'] = incoming['theme'][:40]
    if isinstance(incoming.get('emotion_mode'), str):
        ROBOT_STATE['emotion_mode'] = incoming['emotion_mode'][:12]
    if incoming.get('emotion_source') in {'manual', 'ai', 'camera'}:
        ROBOT_STATE['emotion_source'] = incoming['emotion_source']
    try:
        ROBOT_STATE['camera_confidence'] = max(0.0, min(1.0, float(incoming.get('camera_confidence', 0.0))))
    except (ValueError, TypeError):
        pass
    weather = incoming.get('weather')
    if isinstance(weather, dict):
        try:
            if weather.get('valid') is True:
                temperature = float(weather.get('temperature'))
                humidity = float(weather.get('humidity'))
                if -80 <= temperature <= 70 and 0 <= humidity <= 100:
                    normalized_weather = {
                        'valid': True,
                        'city': str(weather.get('city', ''))[:80],
                        'temperature': round(temperature, 1),
                        'humidity': round(humidity),
                    }
                    for key in ('country', 'condition', 'icon', 'source', 'updated_at'):
                        value = weather.get(key)
                        if isinstance(value, str):
                            normalized_weather[key] = value[:120]
                    for key in ('feels_like', 'wind_speed', 'latitude', 'longitude'):
                        try:
                            if weather.get(key) is not None:
                                normalized_weather[key] = float(weather[key])
                        except (TypeError, ValueError):
                            pass
                    if weather.get('weather_code') is not None:
                        try:
                            normalized_weather['weather_code'] = int(weather['weather_code'])
                        except (TypeError, ValueError):
                            pass
                    ROBOT_STATE['weather'] = normalized_weather
                    import json
                    with db_connection() as db:
                        db.execute(
                            'INSERT INTO app_state(key, value, updated_at) VALUES(?,?,?) '
                            'ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at',
                            ('weather', json.dumps(normalized_weather), now_iso()),
                        )
        except (TypeError, ValueError):
            pass
    if isinstance(incoming.get('enabled'), bool):
        ROBOT_STATE['enabled'] = incoming['enabled']
    try:
        ROBOT_STATE['brightness'] = max(0, min(100, int(incoming.get('brightness', ROBOT_STATE['brightness']))))
    except (ValueError, TypeError):
        pass

    tracked_after = {
        key: ROBOT_STATE.get(key) for key in tracked_before
    }
    if tracked_after != tracked_before:
        ROBOT_STATE['revision'] = int(ROBOT_STATE.get('revision', 0)) + 1
        ROBOT_STATE['updated_at'] = now_iso()

    applied = int(DEVICE_STATUS.get('applied_revision', 0))
    result = jsonify({
        'ok': True,
        'revision': int(ROBOT_STATE['revision']),
        'epoch': STATE_EPOCH,
        'device_applied_revision': applied,
        'sync_pending': applied < int(ROBOT_STATE['revision']),
        'state': ROBOT_STATE,
    })
    result.headers['Cache-Control'] = 'no-store'
    return result


@app.post('/api/robot/test')
def test_robot_display():
    payload = request.get_json(silent=True) or {}
    try:
        duration = max(1000, min(10000, int(payload.get('duration_ms', 3500))))
    except (TypeError, ValueError):
        duration = 3500
    ROBOT_STATE['display_test_until'] = time.time() + duration / 1000
    ROBOT_STATE['revision'] = int(ROBOT_STATE.get('revision', 0)) + 1
    ROBOT_STATE['updated_at'] = now_iso()
    return jsonify({'ok': True, 'revision': ROBOT_STATE['revision'], 'duration_ms': duration})


@app.get('/api/robot/status')
def robot_status():
    connected = device_is_connected()
    revision = int(ROBOT_STATE.get('revision', 1))
    applied = int(DEVICE_STATUS.get('applied_revision', 0))
    response = jsonify({
        'esp32': {**DEVICE_STATUS, 'connected': connected},
        'oled': {
            'connected': connected, 'brightness': ROBOT_STATE['brightness'],
            'state_revision': revision, 'applied_revision': applied,
            'epoch': STATE_EPOCH,
            'sync_pending': applied < revision,
            'last_applied_at': DEVICE_STATUS.get('last_applied_at', 0),
        },
    })
    response.headers['Cache-Control'] = 'no-store, no-cache, must-revalidate, max-age=0'
    return response




@app.get('/api/serial/ports')
def serial_ports():
    if serial_list_ports is None:
        return jsonify({'error': 'pySerial is not installed. Run ./setup-ubuntu.sh or pip install pyserial.'}), 503
    try:
        ports = [
            {'device': item.device, 'description': item.description or 'USB serial device', 'manufacturer': item.manufacturer or ''}
            for item in serial_list_ports.comports()
        ]
        return jsonify({'ports': ports, 'enabled': SERIAL_ENABLED, 'connected': SERIAL_HANDLE is not None and SERIAL_HANDLE.is_open})
    except Exception as error:
        return jsonify({'error': f'Could not enumerate serial ports: {error}'}), 500


@app.get('/api/serial/status')
def serial_status():
    with SERIAL_LOCK:
        connected = SERIAL_HANDLE is not None and bool(getattr(SERIAL_HANDLE, 'is_open', False))
        return jsonify({'enabled': SERIAL_ENABLED, 'connected': connected, 'port': SERIAL_PORT, 'baud': SERIAL_BAUD,
                        'error': None, 'latest_seq': SERIAL_SEQ})


@app.post('/api/serial/enable')
def serial_enable():
    global SERIAL_ENABLED
    payload = request.get_json(silent=True) or {}
    enabled = bool(payload.get('enabled', False))
    with SERIAL_LOCK:
        SERIAL_ENABLED = enabled
        if not enabled:
            serial_close_locked('Serial monitor switched OFF from TIYO dashboard')
        else:
            serial_log('SYSTEM', 'Serial monitor switched ON. Select a USB port and connect.')
    return jsonify({'ok': True, 'enabled': SERIAL_ENABLED,
                    'connected': SERIAL_HANDLE is not None and bool(getattr(SERIAL_HANDLE, 'is_open', False))})


@app.post('/api/serial/connect')
def serial_connect():
    global SERIAL_HANDLE, SERIAL_ENABLED, SERIAL_PORT, SERIAL_BAUD, SERIAL_RX_PARTIAL
    if pyserial is None or serial_list_ports is None:
        return jsonify({'error': 'pySerial is unavailable. Install pyserial in the TIYO backend virtual environment.'}), 503
    payload = request.get_json(silent=True) or {}
    port = str(payload.get('port', '')).strip()
    try:
        baud = int(payload.get('baud', 115200))
    except (TypeError, ValueError):
        baud = 115200
    if baud not in {9600, 19200, 38400, 57600, 115200, 230400}:
        return jsonify({'error': 'Unsupported baud rate. Choose 9600, 19200, 38400, 57600, 115200 or 230400.'}), 400
    if not port:
        return jsonify({'error': 'Select a USB serial port first.'}), 400
    available = {item.device for item in serial_list_ports.comports()}
    if port not in available:
        return jsonify({'error': f'{port} is not currently available. Refresh the port list.'}), 404
    with SERIAL_LOCK:
        serial_close_locked('Opening serial port…')
        try:
            SERIAL_HANDLE = pyserial.Serial(port=port, baudrate=baud, timeout=0, write_timeout=1)
            SERIAL_PORT = port
            SERIAL_BAUD = baud
            SERIAL_ENABLED = True
            SERIAL_RX_PARTIAL = ''
            serial_log('SYSTEM', f'Connected to {port} at {baud} baud. The board may reset when USB serial opens.')
            return jsonify({'ok': True, 'enabled': True, 'connected': True, 'port': port, 'baud': baud})
        except Exception as error:
            SERIAL_HANDLE = None
            SERIAL_PORT = ''
            serial_log('SYSTEM', f'Could not open {port}: {error}')
            return jsonify({'error': f'Could not open {port}: {error}. Check dialout permission and close Arduino IDE Serial Monitor.'}), 500


@app.post('/api/serial/disconnect')
def serial_disconnect():
    global SERIAL_ENABLED
    payload = request.get_json(silent=True) or {}
    disable = bool(payload.get('disable', False))
    with SERIAL_LOCK:
        serial_close_locked('Serial port disconnected from TIYO dashboard')
        if disable:
            SERIAL_ENABLED = False
    return jsonify({'ok': True, 'enabled': SERIAL_ENABLED, 'connected': False})


@app.post('/api/serial/write')
def serial_write():
    payload = request.get_json(silent=True) or {}
    command = str(payload.get('command', '')).strip().upper()
    if command != 'HELP' and command not in SERIAL_COMMANDS:
        return jsonify({'error': 'Allowed commands: 1 Happy, 2 Happy, 3 Neutral, 4 Love, 5 Sad, 6 Angry, or HELP.'}), 400
    with SERIAL_LOCK:
        if not SERIAL_ENABLED or SERIAL_HANDLE is None or not getattr(SERIAL_HANDLE, 'is_open', False):
            return jsonify({'error': 'Serial monitor is OFF or disconnected. Enable it and connect a board first.'}), 409
        if command == 'HELP':
            emotion, label = None, 'Help'
        else:
            emotion, label = SERIAL_COMMANDS[command]
        try:
            SERIAL_HANDLE.write((command + '\n').encode('ascii'))
            SERIAL_HANDLE.flush()
            serial_log('TX', f'{command}  →  {label}')
        except Exception as error:
            serial_close_locked(f'Serial write failed: {error}')
            return jsonify({'error': f'Could not send command: {error}'}), 500

    # HELP only requests a firmware command summary; emotion commands also
    # update the common Wi-Fi/dashboard state and always issue a new revision.
    if emotion is not None:
        ROBOT_STATE['emotion'] = emotion
        ROBOT_STATE['emotion_source'] = 'manual'
        ROBOT_STATE['animation'] = 'idle'
        ROBOT_STATE['revision'] = int(ROBOT_STATE.get('revision', 0)) + 1
        ROBOT_STATE['updated_at'] = now_iso()
    return jsonify({'ok': True, 'command': command, 'label': label, 'emotion': emotion,
                    'revision': ROBOT_STATE['revision'], 'state': ROBOT_STATE})


@app.get('/api/serial/read')
def serial_read():
    after = request.args.get('after', 0, type=int)
    with SERIAL_LOCK:
        serial_drain_locked()
        entries = [dict(item) for item in SERIAL_LOG if item['seq'] > after]
        latest = SERIAL_SEQ
        connected = SERIAL_HANDLE is not None and bool(getattr(SERIAL_HANDLE, 'is_open', False))
        return jsonify({'items': entries, 'latest_seq': latest, 'enabled': SERIAL_ENABLED,
                        'connected': connected, 'port': SERIAL_PORT, 'baud': SERIAL_BAUD})


@app.post('/api/vision/opencv-face')
def opencv_face_detection():
    """Run a lightweight OpenCV Haar face-detection pass on one local webcam frame."""
    if cv2 is None or np is None:
        return jsonify({'available': False, 'error': 'OpenCV is not installed; browser expression detection remains active.'}), 503
    frame = request.files.get('frame')
    if frame is None:
        return jsonify({'error': 'No camera frame was uploaded to the local OpenCV helper.'}), 400
    raw = frame.read(2 * 1024 * 1024)
    if not raw:
        return jsonify({'error': 'Empty camera frame.'}), 400
    try:
        image = cv2.imdecode(np.frombuffer(raw, dtype=np.uint8), cv2.IMREAD_COLOR)
        if image is None:
            return jsonify({'error': 'OpenCV could not decode this camera frame.'}), 400
        height, width = image.shape[:2]
        scale = min(1.0, 480.0 / max(width, height))
        if scale < 1:
            image = cv2.resize(image, (int(width * scale), int(height * scale)), interpolation=cv2.INTER_AREA)
        gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
        cascade_path = str(Path(cv2.data.haarcascades) / 'haarcascade_frontalface_default.xml')
        classifier = cv2.CascadeClassifier(cascade_path)
        if classifier.empty():
            return jsonify({'available': False, 'error': 'OpenCV Haar face model could not be loaded.'}), 503
        faces = classifier.detectMultiScale(gray, scaleFactor=1.12, minNeighbors=5, minSize=(32, 32))
        boxes = []
        inv = 1.0 / scale
        for x, y, w, h in faces[:12]:
            boxes.append({'x': int(x * inv), 'y': int(y * inv), 'width': int(w * inv), 'height': int(h * inv)})
        return jsonify({'available': True, 'faces': len(boxes), 'boxes': boxes, 'frame_width': width, 'frame_height': height,
                        'engine': 'OpenCV Haar cascade'})
    except Exception as error:
        return jsonify({'available': False, 'error': f'OpenCV detection failed: {error}'}), 500


@app.post('/api/voice/transcribe')
def transcribe_voice():
    """Transcribe browser microphone audio locally with the whisper.cpp CLI."""
    audio = request.files.get('audio')
    if audio is None:
        return jsonify({'error': 'No microphone recording was received.'}), 400
    if audio.content_length and audio.content_length > 18 * 1024 * 1024:
        return jsonify({'error': 'Recording is too large. Keep voice questions under 2 minutes.'}), 413

    language = str(request.form.get('language', 'auto')).lower()
    if language not in {'en', 'ta', 'auto'}:
        language = 'auto'

    whisper_cli = backend_path('TIYO_WHISPER_CPP_BIN', WHISPER_CPP_BIN)
    model_path = backend_path('TIYO_WHISPER_MODEL_PATH', WHISPER_MODEL_PATH)
    ffmpeg_path = shutil.which(FFMPEG_BIN)
    if not whisper_cli.is_file() or not model_path.is_file() or not ffmpeg_path:
        return jsonify({
            'error': 'Local voice engine is not installed. Run ./setup-ubuntu.sh from the TIYO-Bot project folder, then restart Flask.'
        }), 503

    audio_suffix = '.webm'
    mime_type = (audio.mimetype or '').lower()
    if 'mp4' in mime_type:
        audio_suffix = '.mp4'
    elif 'ogg' in mime_type:
        audio_suffix = '.ogg'
    elif 'wav' in mime_type:
        audio_suffix = '.wav'

    temp_audio = None
    wav_path = None
    output_prefix = None
    try:
        with tempfile.NamedTemporaryFile(prefix='tiyo_voice_', suffix=audio_suffix, delete=False) as source_file:
            audio.save(source_file)
            temp_audio = Path(source_file.name)
        wav_path = temp_audio.with_suffix('.wav')
        convert = subprocess.run(
            [ffmpeg_path, '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
             '-i', str(temp_audio), '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', str(wav_path)],
            capture_output=True, text=True, timeout=40,
        )
        if convert.returncode != 0 or not wav_path.exists():
            detail = (convert.stderr or 'Could not decode the microphone recording.')[-600:]
            return jsonify({'error': f'Audio conversion failed: {detail}'}), 422

        output_prefix = str(tempfile.gettempdir() + os.sep + f'tiyo_transcript_{os.getpid()}_{time.time_ns()}')
        command = [str(whisper_cli), '-m', str(model_path), '-f', str(wav_path),
                   '-otxt', '-of', output_prefix, '-nt', '-np', '-t', str(max(2, min(6, os.cpu_count() or 2)))]
        if language in {'en', 'ta'}:
            command.extend(['-l', language])
        else:
            command.extend(['-l', 'auto'])
        result = subprocess.run(command, capture_output=True, text=True, timeout=180)
        transcript_file = Path(output_prefix + '.txt')
        transcript = transcript_file.read_text(encoding='utf-8').strip() if transcript_file.exists() else ''
        if result.returncode != 0:
            detail = (result.stderr or result.stdout or 'whisper.cpp failed to transcribe audio.')[-800:]
            return jsonify({'error': f'Local transcription failed: {detail}'}), 500
        if not transcript:
            return jsonify({'error': 'No speech was detected. Try speaking closer to the microphone.'}), 422
        return jsonify({'text': transcript, 'language': language, 'provider': 'whisper.cpp-local'})
    except subprocess.TimeoutExpired:
        return jsonify({'error': 'Local transcription took too long. Try a shorter voice question.'}), 504
    except (OSError, UnicodeError) as error:
        app.logger.exception('Local voice transcription failed')
        return jsonify({'error': f'Could not run local transcription: {error}'}), 500
    finally:
        for path in (temp_audio, wav_path, Path(output_prefix + '.txt') if output_prefix else None):
            if path:
                try:
                    path.unlink(missing_ok=True)
                except OSError:
                    pass


@app.post('/api/chat')
def chat():
    payload = request.get_json(silent=True) or {}
    message = str(payload.get('message', '')).strip()
    personality = str(payload.get('personality', 'Friendly'))[:40]
    language = str(payload.get('language', 'en'))[:8]
    user_name = str(payload.get('user_name', ''))[:48]
    if not message:
        return jsonify({'error': 'Message cannot be empty.'}), 400
    if len(message) > 12000:
        return jsonify({'error': 'Message is too long (maximum 12,000 characters).'}), 400

    timestamp = now_iso()
    with db_connection() as db:
        db.execute('INSERT INTO messages(role, content, emotion, created_at) VALUES(?,?,?,?)', ('user', message, None, timestamp))
        history = db.execute('SELECT role, content FROM messages ORDER BY id DESC LIMIT 12').fetchall()
        saved_memories = db.execute('SELECT fact FROM memories ORDER BY id DESC LIMIT 30').fetchall()

    history_messages = [{'role': row['role'], 'content': row['content']} for row in reversed(history)]
    memory_context = '\n'.join(f'- {row["fact"]}' for row in saved_memories)
    language_instruction = 'Reply in Tamil.' if language == 'ta' else 'Reply in English.'
    system_prompt = (
        f'You are TIYO, a helpful local desktop companion robot for {user_name or "the user"}. '
        f'Your personality is {personality}. {language_instruction} '
        'Be concise, friendly, and useful. For technical instructions, use clear numbered steps. '
        'Do not claim to control physical hardware unless a tool/API confirms the action. '
        'You run locally and should not ask the user to provide passwords or API keys.'
        + (f'\nSaved user memories that may help: \n{memory_context}' if memory_context else '')
    )
    messages = [{'role': 'system', 'content': system_prompt}] + history_messages
    try:
        response = requests.post(
            f'{OLLAMA_URL}/api/chat',
            json={'model': OLLAMA_MODEL, 'messages': messages, 'stream': False},
            timeout=(4, 150),
        )
        response.raise_for_status()
        reply = response.json().get('message', {}).get('content', '').strip()
        if not reply:
            raise RuntimeError('Ollama returned an empty response.')
    except requests.RequestException as error:
        return jsonify({'error': f'Could not reach Ollama at {OLLAMA_URL}: {error}'}), 503
    except (ValueError, RuntimeError) as error:
        return jsonify({'error': str(error)}), 502

    emotion = detect_emotion(reply)
    with db_connection() as db:
        db.execute('INSERT INTO messages(role, content, emotion, created_at) VALUES(?,?,?,?)', ('assistant', reply, emotion, now_iso()))
        db.commit()
    return jsonify({'reply': reply, 'emotion': emotion, 'model': OLLAMA_MODEL})


@app.get('/api/chat/history')
def chat_history():
    with db_connection() as db:
        rows = db.execute('SELECT id, role, content, emotion, created_at FROM messages ORDER BY id ASC LIMIT 300').fetchall()
    return jsonify({'items': [dict(row) for row in rows]})


@app.delete('/api/chat/history')
def clear_chat_history():
    with db_connection() as db:
        db.execute('DELETE FROM messages')
        db.commit()
    return jsonify({'ok': True})


@app.get('/api/memory')
def list_memory():
    with db_connection() as db:
        rows = db.execute('SELECT id, fact, created_at FROM memories ORDER BY id DESC').fetchall()
    return jsonify({'items': [dict(row) for row in rows]})


@app.post('/api/memory')
def add_memory():
    payload = request.get_json(silent=True) or {}
    fact = str(payload.get('fact', '')).strip()
    if not fact:
        return jsonify({'error': 'Memory text cannot be empty.'}), 400
    if len(fact) > 2000:
        return jsonify({'error': 'Memory text is too long.'}), 400
    with db_connection() as db:
        cursor = db.execute('INSERT INTO memories(fact, created_at) VALUES(?,?)', (fact, now_iso()))
        db.commit()
        memory_id = cursor.lastrowid
    return jsonify({'ok': True, 'id': memory_id})


@app.delete('/api/memory/<int:memory_id>')
def delete_memory(memory_id):
    with db_connection() as db:
        cursor = db.execute('DELETE FROM memories WHERE id = ?', (memory_id,))
        db.commit()
    if cursor.rowcount == 0:
        return jsonify({'error': 'Memory item not found.'}), 404
    return jsonify({'ok': True})


@app.errorhandler(413)
def request_too_large(_error):
    return jsonify({'error': 'Upload is too large. Keep voice recordings shorter than two minutes.'}), 413


@app.get('/')
def root():
    # Serve the production React build from the same Flask origin when present.
    # During development, Vite serves the UI and Flask remains API-only on port 5000.
    index_file = FRONTEND_DIST / 'index.html'
    if index_file.is_file():
        return send_from_directory(FRONTEND_DIST, 'index.html')
    return jsonify({'service': 'TIYO Bot local backend', 'api': '/api/health', 'frontend_built': False})


init_db()

if __name__ == '__main__':
    print(f'TIYO Bot Flask API listening on 0.0.0.0:5000; Ollama model: {OLLAMA_MODEL}')
    print(f'SQLite database: {DB_PATH}')
    app.run(host='0.0.0.0', port=int(os.getenv('PORT', '5000')), debug=False, threaded=True)
