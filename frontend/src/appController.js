const STORAGE_KEY = 'tiyo_bot_settings_v1';
const LEGACY_STORAGE_KEY = 'emobot_companion_settings_v2';
const REMINDER_KEY = 'tiyo_bot_reminders_v1';
const FACE_STYLES = ['twinEye', 'circularDigital', 'visor', 'pixelBot', 'minimalGeo'];
const EMOTIONS = ['happy', 'sad', 'angry', 'neutral', 'love'];
const DEFAULTS = {
  theme: 'cyber-neon', polarity: 'dark', faceIndex: 0, emotion: 'happy',
  autoMood: true, speechState: 'idle', gaze: 'center', lang: 'en',
  autoSpeak: true, speakerEnabled: true, personality: 'Friendly', oledSync: true, oledBrightness: 85,
  speakingAmplitude: 0, isBlinking: false, collapsed: false,
  userName: 'Thameem', voiceRate: 1, voiceVolume: 0.9,
  cameraAutoFollow: true, cameraDetectionEnabled: true, cameraFlip: false,
  serialMonitorEnabled: false, serialPort: '', serialBaud: 115200,
  emotionSource: 'manual', cameraConfidence: 0, weatherCity: 'Pollachi', weather: null,
  location: { enabled: false, latitude: null, longitude: null, label: 'Location not enabled' },
};

function readSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || localStorage.getItem(LEGACY_STORAGE_KEY) || '{}');
    const merged = { ...DEFAULTS, ...saved, speechState: 'idle', speakingAmplitude: 0, isBlinking: false };
    merged.speakerEnabled = saved.speakerEnabled ?? saved.autoSpeak ?? true;
    merged.autoSpeak = merged.speakerEnabled;
    return merged;
  } catch {
    return { ...DEFAULTS };
  }
}

function escapeHTML(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

// Always call Flask on the same host/port that served this dashboard.
// This also works when the laptop is reached through a mobile-hotspot IP.
const TIYO_API_ROOT = new URL('/api/', window.location.origin);

function tiyoApiURL(path) {
  return new URL(String(path || '').replace(/^\/+/, ''), TIYO_API_ROOT).toString();
}

async function tiyoFetch(path, options = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(tiyoApiURL(path), {
      ...options,
      credentials: 'same-origin',
      cache: 'no-store',
      signal: options.signal || controller.signal,
      headers: { ...(options.headers || {}) },
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error(`Request timed out: ${tiyoApiURL(path)}`);
    if (error instanceof TypeError) {
      throw new Error(`Cannot reach TIYO Flask API at ${tiyoApiURL(path)}. Keep Flask running and open the dashboard using the laptop IP on the same hotspot.`);
    }
    throw error;
  } finally {
    window.clearTimeout(timeout);
  }
}

async function requestJSON(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body && !(options.body instanceof FormData) && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  const response = await tiyoFetch(path, { ...options, headers });
  let payload;
  try { payload = await response.json(); } catch { payload = {}; }
  if (!response.ok) throw new Error(payload.error || `TIYO API returned HTTP ${response.status} for ${path}`);
  return payload;
}

export function mountTIYO(root) {
  const state = readSettings();
  let blinkTimer = null;
  let healthTimer = null;
  let ttsHealthTimer = null;
  let weatherTimer = null;
  let robotStatusTimer = null;
  let robotSyncTimer = null;
  let robotSyncInFlight = false;
  let robotSyncQueuedPayload = null;
  let lastRobotPayloadSignature = '';
  let lastRobotRevision = 0;
  let lastServerEpoch = '';
  let recognition = null;
  let speechAmplitudeTimer = null;
  let speakerAudioContext = null;
  let speechAudioSource = null;
  let speechGainNode = null;
  let speechRequestToken = 0;
  let ttsEngineReady = false;
  let chatBusy = false;
  let currentPanel = 'dashboard';
  let lastRobotSyncAt = 0;
  let cameraStream = null;
  let cameraDetectionTimer = null;
  let faceApi = null;
  let cameraModelsReady = false;
  let cameraBusy = false;
  let emotionCandidate = '';
  let emotionCandidateCount = 0;
  let lastCameraEmotion = '';
  let cameraPanelOpen = false;
  let microphoneStream = null;
  let mediaRecorder = null;
  let microphoneChunks = [];
  let voiceTranscribing = false;
  let locationRequestBusy = false;
  let serialPollingTimer = null;
  let serialLogSequence = 0;
  let serialPollBusy = false;
  let openCVBusy = false;
  let lastOpenCVAt = 0;

  const byId = (id) => root.querySelector(`#${id}`);
  const drawer = byId('studioDrawer');
  const drawerTitle = byId('drawerTitle');
  const drawerBody = byId('drawerBody');
  const thread = byId('chatThread');

  const persistSettings = () => {
    const persistable = {
      theme: state.theme, polarity: state.polarity, faceIndex: state.faceIndex,
      emotion: state.emotion, autoMood: state.autoMood, lang: state.lang,
      autoSpeak: state.speakerEnabled, speakerEnabled: state.speakerEnabled, personality: state.personality,
      oledSync: state.oledSync, oledBrightness: state.oledBrightness,
      userName: state.userName, voiceRate: state.voiceRate, voiceVolume: state.voiceVolume,
      cameraAutoFollow: state.cameraAutoFollow, cameraDetectionEnabled: state.cameraDetectionEnabled,
      cameraFlip: state.cameraFlip, weatherCity: state.weatherCity, weather: state.weather, location: state.location,
      serialMonitorEnabled: state.serialMonitorEnabled, serialPort: state.serialPort, serialBaud: state.serialBaud,
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(persistable));
  };

  function renderWeather(data, message = '') {
    const current = data || state.weather;
    if (current?.valid) {
      state.weather = current;
      state.weatherCity = current.city || state.weatherCity;
      if (byId('weatherCityLabel')) byId('weatherCityLabel').textContent = current.city || state.weatherCity;
      if (byId('weatherLocationStatus')) byId('weatherLocationStatus').textContent = current.latitude != null ? `Location enabled · ${Number(current.latitude).toFixed(3)}, ${Number(current.longitude).toFixed(3)}` : 'City search';
      if (byId('weatherTemp')) byId('weatherTemp').textContent = `${Math.round(current.temperature)}°C`;
      if (byId('weatherHumidity')) byId('weatherHumidity').textContent = `${Math.round(current.humidity)}%`;
      if (byId('weatherCondition')) byId('weatherCondition').textContent = `${current.condition || 'Current conditions'} · Feels like ${Math.round(current.feels_like ?? current.temperature)}°C`;
      if (byId('weatherIcon')) byId('weatherIcon').textContent = current.icon || 'partly_cloudy_day';
      if (byId('weatherSyncStatus')) byId('weatherSyncStatus').textContent = `${current.city || state.weatherCity} · Wind ${Math.round(current.wind_speed || 0)} km/h · Updated ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · ${state.oledSync ? 'OLED sync enabled' : 'OLED sync disabled'}`;
      const weatherResult = byId('weatherResult');
      if (weatherResult) weatherResult.innerHTML = `<div class="text-label-sm opacity-60">${escapeHTML(current.city || state.weatherCity)}</div><div class="text-3xl font-bold my-2">${Math.round(current.temperature)}°C</div><div class="text-body-sm">${escapeHTML(current.condition || 'Current weather')} · Feels like ${Math.round(current.feels_like ?? current.temperature)}°C · Humidity ${Math.round(current.humidity)}% · Wind ${Math.round(current.wind_speed || 0)} km/h</div><p class="text-label-sm opacity-60 mt-2">OLED sync: ${state.oledSync ? 'enabled' : 'disabled'}</p>`;
      syncRobot();
    } else if (message) {
      if (byId('weatherCondition')) byId('weatherCondition').textContent = state.weather?.valid ? `${state.weather.condition || 'Last known conditions'} · cached while offline` : message;
      if (byId('weatherSyncStatus')) byId('weatherSyncStatus').textContent = state.weather?.valid ? `${message} · Last valid weather is retained and remains on the OLED.` : message;
      const weatherResult = byId('weatherResult');
      if (weatherResult) weatherResult.textContent = message;
    }
  }

  async function loadWeather(city = state.weatherCity || 'Pollachi') {
    const place = String(city || '').trim();
    if (!place) return;
    state.location = { enabled: false, latitude: null, longitude: null, label: 'Using searched city' };
    persistSettings();
    if (byId('weatherCondition')) byId('weatherCondition').textContent = 'Loading current conditions…';
    if (byId('weatherSyncStatus')) byId('weatherSyncStatus').textContent = 'Fetching current weather…';
    try {
      const result = await requestJSON(`/weather?city=${encodeURIComponent(place)}`);
      state.weatherCity = result.city || place;
      state.weather = result;
      if (byId('dashboardWeatherCity')) byId('dashboardWeatherCity').value = state.weatherCity;
      if (byId('weatherCity')) byId('weatherCity').value = state.weatherCity;
      persistSettings();
      renderWeather(result);
    } catch (error) {
      // Keep the last successful weather values visible and on the OLED.
      renderWeather(null, `Weather refresh failed: ${error.message}`);
    }
  }

  async function loadWeatherAtCoordinates(latitude, longitude, label = 'My current location') {
    state.location = { enabled: true, latitude: Number(latitude), longitude: Number(longitude), label };
    persistSettings();
    if (byId('weatherCondition')) byId('weatherCondition').textContent = 'Loading weather for your current location…';
    if (byId('weatherSyncStatus')) byId('weatherSyncStatus').textContent = 'Fetching weather from your shared location…';
    try {
      const query = new URLSearchParams({ latitude: String(latitude), longitude: String(longitude), label });
      const result = await requestJSON(`/weather?${query.toString()}`);
      state.location = { enabled: true, latitude: Number(latitude), longitude: Number(longitude), label: result.city || label };
      state.weatherCity = result.city || label;
      state.weather = result;
      if (byId('dashboardWeatherCity')) byId('dashboardWeatherCity').value = state.weatherCity;
      if (byId('weatherCity')) byId('weatherCity').value = state.weatherCity;
      persistSettings();
      renderWeather(result);
    } catch (error) {
      renderWeather(null, `Could not update location weather: ${error.message}`);
    }
  }

  function useCurrentLocation(silent = false) {
    if (locationRequestBusy) return;
    if (!navigator.geolocation) {
      renderWeather(null, 'Location is not supported by this browser. Search for a city instead.');
      return;
    }
    locationRequestBusy = true;
    const button = byId('useLocationBtn');
    if (button) { button.disabled = true; button.textContent = 'Finding location…'; }
    if (!silent && byId('weatherLocationStatus')) byId('weatherLocationStatus').textContent = 'Waiting for browser location permission…';
    navigator.geolocation.getCurrentPosition(
      async (position) => {
        const { latitude, longitude } = position.coords;
        await loadWeatherAtCoordinates(latitude, longitude, 'My current location');
        locationRequestBusy = false;
        if (button) { button.disabled = false; button.textContent = 'Use my location'; }
      },
      (error) => {
        locationRequestBusy = false;
        if (button) { button.disabled = false; button.textContent = 'Use my location'; }
        const message = error.code === 1
          ? 'Location permission denied. Use the site controls next to the address bar → Location → Allow, then press Use my location again.'
          : error.code === 2 ? 'Current location is unavailable. Enable system location services or search for a city.'
          : 'Location request timed out. Try again or search for a city.';
        if (error.code === 1) { state.location = { enabled: false, latitude: null, longitude: null, label: 'Location permission denied' }; persistSettings(); }
        if (!silent) renderWeather(null, message);
        if (byId('weatherLocationStatus')) byId('weatherLocationStatus').textContent = 'Location unavailable · city search remains available';
      },
      { enableHighAccuracy: false, timeout: 15000, maximumAge: 5 * 60 * 1000 },
    );
  }

  function setSpeakerEnabled(enabled) {
    state.speakerEnabled = Boolean(enabled);
    state.autoSpeak = state.speakerEnabled;
    if (!state.speakerEnabled) speechBridge.stop();
    persistSettings();
    const button = byId('speakerToggleBtn');
    if (button) {
      button.setAttribute('aria-pressed', String(state.speakerEnabled));
      button.classList.toggle('is-on', state.speakerEnabled);
      button.classList.toggle('is-off', !state.speakerEnabled);
      if (byId('speakerToggleLabel')) byId('speakerToggleLabel').textContent = `Speaker ${state.speakerEnabled ? 'ON' : 'OFF'}`;
      if (byId('speakerIcon')) byId('speakerIcon').textContent = state.speakerEnabled ? 'volume_up' : 'volume_off';
    }
    const drawerSpeaker = byId('drawerAutoSpeak');
    if (drawerSpeaker) drawerSpeaker.textContent = state.speakerEnabled ? 'ON' : 'OFF';
    const settingsSpeaker = byId('settingsSpeakerEnabled');
    if (settingsSpeaker) settingsSpeaker.checked = state.speakerEnabled;
    const autoSpeakLabel = drawerBody?.querySelector('#drawerAutoSpeak');
    if (autoSpeakLabel) autoSpeakLabel.textContent = state.speakerEnabled ? 'ON' : 'OFF';
    if (!state.speakerEnabled) setVoicePlaybackStatus('Speaker OFF · audio muted');
    else if (ttsEngineReady) setVoicePlaybackStatus('Audio ready · local eSpeak NG');
  }

  function setMicUi(recording, label = '') {
    const button = byId('micBtn');
    if (button) { button.classList.toggle('mic-recording', recording); button.setAttribute('aria-pressed', String(recording)); button.title = label || (recording ? 'Stop recording and send question' : 'Start voice question'); }
    if (byId('micIcon')) byId('micIcon').textContent = recording ? 'stop_circle' : 'mic';
    if (byId('micStatusLabel')) byId('micStatusLabel').textContent = label || (recording ? 'Recording · tap to send' : 'Ask TIYO');
  }

  const themes = [
  { id: 'cyber-neon', name: 'Cyber Neon', color: '#38BDF8' },
  { id: 'aurora-glass', name: 'Aurora Glass', color: '#2DD4BF' },
  { id: 'soft-studio', name: 'Soft Studio', color: '#E05A47' },
  { id: 'retro-pixel', name: 'Retro Pixel', color: '#FACC15' },
  { id: 'midnight-terminal', name: 'Midnight Terminal', color: '#22C55E' }
];

  const faceNames = ['Twin-Eye Core', 'Circular Digital', 'Futuristic Visor', 'Pixel Matrix', 'Minimal Geometric'];
  const personalities = ['Friendly', 'Funny', 'Curious', 'Teacher', 'Calm', 'Professional', 'Playful'];

const palettes = {
  'cyber-neon': {
    shellLight: '#F8FAFF', shellMid: '#C7D7F5', shellDark: '#6E85B7',
    visorTop: '#060D1F', visorBot: '#0B1836',
    stroke: '#38BDF8', eye: '#00D8FF', eyeCore: '#BAE6FD',
    glow: '#00D8FF', mouth: '#38BDF8', coreRing: '#2563EB'
  },
  'aurora-glass': {
    shellLight: '#F0FDFA', shellMid: '#B8EAE2', shellDark: '#5B9A94',
    visorTop: '#051A24', visorBot: '#0A2E3D',
    stroke: '#2DD4BF', eye: '#2DD4BF', eyeCore: '#CCFBF1',
    glow: '#2DD4BF', mouth: '#5EEAD4', coreRing: '#0D9488'
  },
  'soft-studio': {
    shellLight: '#FFFFFF', shellMid: '#F3ECE1', shellDark: '#C9B9A6',
    visorTop: '#1E293B', visorBot: '#0F172A',
    stroke: '#E05A47', eye: '#FB923C', eyeCore: '#FFEDD5',
    glow: '#FB923C', mouth: '#FB923C', coreRing: '#E05A47'
  },
  'retro-pixel': {
    shellLight: '#312E59', shellMid: '#232042', shellDark: '#141229',
    visorTop: '#0B0A18', visorBot: '#15132B',
    stroke: '#FACC15', eye: '#4ADE80', eyeCore: '#DCFCE7',
    glow: '#FACC15', mouth: '#FACC15', coreRing: '#FACC15'
  },
  'midnight-terminal': {
    shellLight: '#1E2924', shellMid: '#141C18', shellDark: '#0A0F0D',
    visorTop: '#040806', visorBot: '#09120E',
    stroke: '#22C55E', eye: '#22C55E', eyeCore: '#BBF7D0',
    glow: '#22C55E', mouth: '#4ADE80', coreRing: '#16A34A'
  }
};

function getGaze() {
  switch (state.gaze) {
    case 'left': return { x: -10, y: 0 };
    case 'right': return { x: 10, y: 0 };
    case 'up': return { x: 0, y: -8 };
    case 'down': return { x: 0, y: 8 };
    default: return { x: 0, y: 0 };
  }
}

// Render 3D-Style Floating TIYO Character (25 variations: 5 themes x 5 faces)
function renderBot() {
  const svg = document.getElementById('botSvg');
  const p = palettes[state.theme];
  const g = getGaze();
  const emo = state.emotion;
  const eyeCol = emo === 'angry' ? '#EF4444' : p.eye;
  const eyeCore = emo === 'angry' ? '#FCA5A5' : p.eyeCore;
  const mouthCol = emo === 'angry' ? '#EF4444' : p.mouth;
  const blinkY = state.isBlinking ? 0.08 : 1;

  const defs = `
    <defs>
      <radialGradient id="ebHelmetGrad" cx="38%" cy="24%" r="72%">
        <stop offset="0%" stop-color="${p.shellLight}"/>
        <stop offset="55%" stop-color="${p.shellMid}"/>
        <stop offset="100%" stop-color="${p.shellDark}"/>
      </radialGradient>
      <linearGradient id="ebVisorGrad" x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stop-color="${p.visorTop}"/>
        <stop offset="100%" stop-color="${p.visorBot}"/>
      </linearGradient>
      <radialGradient id="ebTorsoGrad" cx="40%" cy="22%" r="75%">
        <stop offset="0%" stop-color="${p.shellLight}"/>
        <stop offset="58%" stop-color="${p.shellMid}"/>
        <stop offset="100%" stop-color="${p.shellDark}"/>
      </radialGradient>
      <linearGradient id="ebEarGrad" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="${p.shellLight}"/>
        <stop offset="100%" stop-color="${p.shellDark}"/>
      </linearGradient>
      <radialGradient id="ebEyeGrad" cx="50%" cy="45%" r="55%">
        <stop offset="0%" stop-color="${eyeCore}"/>
        <stop offset="55%" stop-color="${eyeCol}"/>
        <stop offset="100%" stop-color="${p.coreRing}"/>
      </radialGradient>
      <radialGradient id="ebCoreGlow" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="${eyeCore}"/>
        <stop offset="45%" stop-color="${p.eye}"/>
        <stop offset="100%" stop-color="${p.coreRing}"/>
      </radialGradient>
      <linearGradient id="ebSpecGrad" x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stop-color="rgba(255,255,255,0.42)"/>
        <stop offset="100%" stop-color="rgba(255,255,255,0)"/>
      </linearGradient>
      <filter id="ebGlow" x="-40%" y="-40%" width="180%" height="180%">
        <feGaussianBlur stdDeviation="4.5" result="blur"/>
        <feMerge>
          <feMergeNode in="blur"/>
          <feMergeNode in="SourceGraphic"/>
        </feMerge>
      </filter>
      <filter id="ebSoftShadow" x="-20%" y="-20%" width="140%" height="140%">
        <feDropShadow dx="0" dy="8" stdDeviation="8" flood-color="#020617" flood-opacity="0.55"/>
      </filter>
    </defs>
  `;

  // 3D Glossy Shoulders, Neck & Glowing Chest Core
  const bodyMarkup = `
    <ellipse cx="160" cy="304" rx="54" ry="9" fill="rgba(0,0,0,0.42)"/>
    <!-- Neck collar -->
    <rect x="132" y="198" width="56" height="18" rx="8" fill="#1E293B" stroke="#0F172A" stroke-width="2"/>
    <!-- Left & Right 3D Arms/Shoulders -->
    <path d="M 86 232 Q 72 256 82 284 Q 94 294 108 282 L 112 240 Z" fill="url(#ebTorsoGrad)" filter="url(#ebSoftShadow)"/>
    <path d="M 234 232 Q 248 256 238 284 Q 226 294 212 282 L 208 240 Z" fill="url(#ebTorsoGrad)" filter="url(#ebSoftShadow)"/>
    <!-- 3D Rounded Torso -->
    <path d="M 102 216 Q 160 206 218 216 Q 226 256 212 288 Q 160 300 108 288 Q 94 256 102 216 Z" fill="url(#ebTorsoGrad)" filter="url(#ebSoftShadow)"/>
    <path d="M 114 220 Q 160 212 206 220 Q 198 238 160 238 Q 122 238 114 220 Z" fill="url(#ebSpecGrad)" opacity="0.7"/>
    <!-- Glowing Chest Core Emblem -->
    <circle cx="160" cy="256" r="22" fill="#07122B" stroke="${p.stroke}" stroke-width="2" filter="url(#ebGlow)"/>
    <circle cx="160" cy="256" r="16" fill="url(#ebCoreGlow)" opacity="0.92" filter="url(#ebGlow)"/>
    <circle cx="160" cy="256" r="11" fill="#07122B" opacity="0.65"/>
    <path d="M 160 247 L 160 264 M 153 255 Q 160 262 167 255 M 156 250 L 160 246 L 164 250" fill="none" stroke="${eyeCore}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" filter="url(#ebGlow)"/>
  `;

  // 3D Ear-Cups / Side Pods
  const earsMarkup = `
    <rect x="34" y="96" width="22" height="58" rx="11" fill="url(#ebEarGrad)" filter="url(#ebSoftShadow)"/>
    <rect x="38" y="106" width="6" height="38" rx="3" fill="${p.eye}" opacity="0.75" filter="url(#ebGlow)"/>
    <rect x="264" y="96" width="22" height="58" rx="11" fill="url(#ebEarGrad)" filter="url(#ebSoftShadow)"/>
    <rect x="276" y="106" width="6" height="38" rx="3" fill="${p.eye}" opacity="0.75" filter="url(#ebGlow)"/>
  `;

  // Mouth (amplitude-ready for Piper TTS)
  const openH = state.speechState === 'speaking' ? (7 + state.speakingAmplitude * 13) : 0;
  let mouth = '';
  if (state.speechState === 'speaking') {
    mouth = `<rect x="138" y="${164 - openH / 2}" width="44" height="${Math.max(7, openH)}" rx="${state.theme === 'retro-pixel' ? 0 : 8}" fill="${mouthCol}" filter="url(#ebGlow)"/>`;
  } else if (emo === 'love') {
    mouth = `<path d="M 160 176 C 145 162 137 153 145 146 C 152 139 158 146 160 151 C 164 144 173 141 178 148 C 185 157 173 167 160 176 Z" fill="${mouthCol}" filter="url(#ebGlow)"/>`;
  } else if (emo === 'happy') {
    mouth = `<path d="M 142 158 Q 160 174 178 158" fill="none" stroke="${mouthCol}" stroke-width="4.5" stroke-linecap="round" filter="url(#ebGlow)"/>`;
  } else if (emo === 'sad') {
    mouth = `<path d="M 142 169 Q 160 154 178 169" fill="none" stroke="${mouthCol}" stroke-width="4.5" stroke-linecap="round" filter="url(#ebGlow)"/>`;
  } else if (emo === 'angry') {
    mouth = `<path d="M 138 165 L 149 158 L 160 165 L 171 158 L 182 165" fill="none" stroke="#EF4444" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round" filter="url(#ebGlow)"/>`;
  } else {
    mouth = `<line x1="144" y1="162" x2="176" y2="162" stroke="${mouthCol}" stroke-width="4.5" stroke-linecap="round" filter="url(#ebGlow)"/>`;
  }

  // Eyebrows
  let brows = '';
  if (emo === 'angry') {
    brows = `<line x1="98" y1="90" x2="134" y2="102" stroke="#EF4444" stroke-width="5" stroke-linecap="round" filter="url(#ebGlow)"/>
             <line x1="222" y1="90" x2="186" y2="102" stroke="#EF4444" stroke-width="5" stroke-linecap="round" filter="url(#ebGlow)"/>`;
  } else if (emo === 'sad') {
    brows = `<line x1="100" y1="102" x2="134" y2="90" stroke="${p.stroke}" stroke-width="4" stroke-linecap="round" filter="url(#ebGlow)"/>
             <line x1="220" y1="102" x2="186" y2="90" stroke="${p.stroke}" stroke-width="4" stroke-linecap="round" filter="url(#ebGlow)"/>`;
  }

  // Head & Eyes across 5 face designs
  let head = '';
  let eyes = '';
  const lx = 120 + g.x;
  const rx = 200 + g.x;
  const ey = 122 + g.y;

  if (state.faceIndex === 0) {
    head = `
      ${earsMarkup}
      <rect x="52" y="34" width="216" height="172" rx="68" fill="url(#ebHelmetGrad)" filter="url(#ebSoftShadow)"/>
      <ellipse cx="160" cy="54" rx="74" ry="16" fill="url(#ebSpecGrad)"/>
      <rect x="74" y="64" width="172" height="122" rx="46" fill="url(#ebVisorGrad)" stroke="${emo === 'angry' ? '#EF4444' : p.stroke}" stroke-width="2"/>
      <path d="M 92 72 Q 160 66 228 72 Q 220 88 160 88 Q 100 88 92 72 Z" fill="url(#ebSpecGrad)" opacity="0.35"/>
    `;
    eyes = `
      <g style="transform-box: fill-box; transform-origin: center; transform: scaleY(${blinkY});" filter="url(#ebGlow)">
        <ellipse cx="${lx}" cy="${ey}" rx="17" ry="${emo === 'angry' ? 9 : 16}" fill="url(#ebEyeGrad)"/>
        <ellipse cx="${lx - 4}" cy="${ey - 5}" rx="5" ry="4" fill="#FFFFFF" opacity="0.65"/>
        <ellipse cx="${rx}" cy="${ey}" rx="17" ry="${emo === 'angry' ? 9 : 16}" fill="url(#ebEyeGrad)"/>
        <ellipse cx="${rx - 4}" cy="${ey - 5}" rx="5" ry="4" fill="#FFFFFF" opacity="0.65"/>
      </g>
    `;
  } else if (state.faceIndex === 1) {
    head = `
      ${earsMarkup}
      <circle cx="160" cy="120" r="96" fill="url(#ebHelmetGrad)" filter="url(#ebSoftShadow)"/>
      <circle cx="160" cy="122" r="76" fill="url(#ebVisorGrad)" stroke="${emo === 'angry' ? '#EF4444' : p.stroke}" stroke-width="2"/>
    `;
    eyes = `<g style="transform-box: fill-box; transform-origin: center; transform: scaleY(${blinkY});" filter="url(#ebGlow)">
              <circle cx="${lx}" cy="${ey}" r="18" fill="none" stroke="${eyeCol}" stroke-width="4"/>
              <circle cx="${lx + g.x * 0.3}" cy="${ey + g.y * 0.3}" r="8" fill="url(#ebEyeGrad)"/>
              <circle cx="${rx}" cy="${ey}" r="18" fill="none" stroke="${eyeCol}" stroke-width="4"/>
              <circle cx="${rx + g.x * 0.3}" cy="${ey + g.y * 0.3}" r="8" fill="url(#ebEyeGrad)"/>
            </g>`;
  } else if (state.faceIndex === 2) {
    head = `
      ${earsMarkup}
      <rect x="48" y="40" width="224" height="164" rx="44" fill="url(#ebHelmetGrad)" filter="url(#ebSoftShadow)"/>
      <rect x="68" y="80" width="184" height="72" rx="22" fill="url(#ebVisorGrad)" stroke="${p.stroke}" stroke-width="2"/>
    `;
    eyes = `<g style="transform-box: fill-box; transform-origin: center; transform: scaleY(${blinkY});" filter="url(#ebGlow)">
              <rect x="${lx - 22}" y="${ey - 9}" width="44" height="18" rx="9" fill="url(#ebEyeGrad)"/>
              <rect x="${rx - 22}" y="${ey - 9}" width="44" height="18" rx="9" fill="url(#ebEyeGrad)"/>
            </g>`;
  } else if (state.faceIndex === 3) {
    head = `
      ${earsMarkup}
      <rect x="56" y="38" width="208" height="166" rx="18" fill="url(#ebHelmetGrad)" filter="url(#ebSoftShadow)"/>
      <rect x="74" y="62" width="172" height="122" rx="10" fill="url(#ebVisorGrad)" stroke="${emo === 'angry' ? '#EF4444' : p.stroke}" stroke-width="2.5"/>
    `;
    eyes = `<g style="transform-box: fill-box; transform-origin: center; transform: scaleY(${blinkY});" filter="url(#ebGlow)">
              <rect x="${lx - 14}" y="${ey - 14}" width="13" height="13" fill="${eyeCol}"/>
              <rect x="${lx}" y="${ey - 14}" width="13" height="13" fill="${eyeCol}"/>
              <rect x="${lx - 14}" y="${ey}" width="13" height="13" fill="${eyeCol}"/>
              <rect x="${lx}" y="${ey}" width="13" height="13" fill="${eyeCol}"/>
              <rect x="${rx - 14}" y="${ey - 14}" width="13" height="13" fill="${eyeCol}"/>
              <rect x="${rx}" y="${ey - 14}" width="13" height="13" fill="${eyeCol}"/>
              <rect x="${rx - 14}" y="${ey}" width="13" height="13" fill="${eyeCol}"/>
              <rect x="${rx}" y="${ey}" width="13" height="13" fill="${eyeCol}"/>
            </g>`;
  } else {
    head = `
      ${earsMarkup}
      <polygon points="160,26 258,78 258,168 160,214 62,168 62,78" fill="url(#ebHelmetGrad)" filter="url(#ebSoftShadow)"/>
      <polygon points="160,46 238,88 238,158 160,196 82,158 82,88" fill="url(#ebVisorGrad)" stroke="${emo === 'angry' ? '#EF4444' : p.stroke}" stroke-width="2"/>
    `;
    eyes = `<g style="transform-box: fill-box; transform-origin: center; transform: scaleY(${blinkY});" filter="url(#ebGlow)">
              <polygon points="${lx},104 ${lx + 17},122 ${lx},140 ${lx - 17},122" fill="url(#ebEyeGrad)"/>
              <polygon points="${rx},104 ${rx + 17},122 ${rx},140 ${rx - 17},122" fill="url(#ebEyeGrad)"/>
            </g>`;
  }

  svg.innerHTML = `${defs}${bodyMarkup}${head}${brows}${eyes}${mouth}`;

  const tName = themes.find(t => t.id === state.theme).name;
  document.getElementById('botStatusLine').textContent = `${tName} · ${faceNames[state.faceIndex]} · ${state.personality} Mode`;
  document.getElementById('sidebarThemeLabel').textContent = tName;

  const oledPreview = document.getElementById('drawerOledSvg');
  if (oledPreview) {
    const oledColor = state.oledSync ? '#D9F7FF' : '#64748B';
    const previewMouth = state.speechState === 'speaking'
      ? `<rect x="55" y="39" width="18" height="10" rx="4" fill="${oledColor}"/>`
      : state.emotion === 'happy' ? `<path d="M48 41 Q64 55 80 41" fill="none" stroke="${oledColor}" stroke-width="3" stroke-linecap="round"/>`
      : state.emotion === 'sad' ? `<path d="M48 49 Q64 35 80 49" fill="none" stroke="${oledColor}" stroke-width="3" stroke-linecap="round"/>`
      : state.emotion === 'angry' ? `<path d="M48 44 L57 39 L64 45 L71 39 L80 44" fill="none" stroke="${oledColor}" stroke-width="3" stroke-linecap="round"/>`
      : `<line x1="51" y1="45" x2="77" y2="45" stroke="${oledColor}" stroke-width="3" stroke-linecap="round"/>`;
    const weatherLabel = state.weather?.valid ? `${Math.round(state.weather.temperature)}C ${Math.round(state.weather.humidity)}%` : '--C --%';
    oledPreview.innerHTML = `
      <rect x="2" y="2" width="124" height="60" rx="4" fill="#04070A" stroke="${state.oledSync ? '#38BDF8' : '#475569'}" stroke-width="1.5"/>
      <circle cx="${42 + g.x * 0.6}" cy="${24 + g.y * 0.6}" r="${state.isBlinking ? 1 : 7}" fill="${oledColor}"/>
      <circle cx="${86 + g.x * 0.6}" cy="${24 + g.y * 0.6}" r="${state.isBlinking ? 1 : 7}" fill="${oledColor}"/>
      ${state.emotion === 'angry' ? `<path d="M27 12 L49 18 M101 12 L79 18" stroke="${oledColor}" stroke-width="3"/>` : state.emotion === 'sad' ? `<path d="M27 17 L49 11 M101 11 L79 17" stroke="${oledColor}" stroke-width="3"/>` : ''}
      ${previewMouth}
      <text x="64" y="59" fill="${oledColor}" text-anchor="middle" font-size="7" font-family="monospace">${escapeHTML(state.emotion.toUpperCase())} ${weatherLabel}</text>
    `;
  }
}


  function updateEmotionPill() {
    const pill = byId('topEmotionPill');
    const sourceTag = state.emotionSource === 'camera' ? ' · CAMERA' : (state.emotionSource === 'ai' ? ' · AI' : '');
    pill.textContent = `${state.emotion[0].toUpperCase()}${state.emotion.slice(1)} · ${state.autoMood ? 'AUTO' : 'MANUAL'}${sourceTag}`;
    pill.className = `px-3 py-1 rounded-full text-label-sm font-bold text-dark-on-primary bg-emotion-${state.emotion} transition-colors duration-200`;
  }

  function faceStyle() { return FACE_STYLES[state.faceIndex] || FACE_STYLES[0]; }

  function updateOLEDStatus(mode, detail = '') {
    const button = byId('openControlDrawerBtn');
    const dot = button?.querySelector('span:first-child');
    const label = button?.querySelector('span:last-child');
    if (dot) {
      dot.style.background = mode === 'applied' ? '#22C55E' : mode === 'pending' ? '#F59E0B' : '#EF4444';
      dot.style.boxShadow = mode === 'applied' ? '0 0 8px rgba(34,197,94,.5)' : 'none';
    }
    if (label) label.textContent = mode === 'applied' ? 'OLED Updated' : mode === 'pending' ? 'OLED Pending' : 'OLED Offline';
    if (button) {
      button.classList.toggle('oled-state-applied', mode === 'applied');
      button.classList.toggle('oled-state-pending', mode === 'pending');
      button.classList.toggle('oled-state-offline', mode === 'offline');
      button.setAttribute('aria-label', detail || `OLED ${mode}`);
    }
    drawerBody?.querySelectorAll('[data-sync-result]').forEach((node) => {
      if (detail) node.textContent = detail;
    });
  }

  function buildRobotPayload() {
    return {
      emotion: state.emotion,
      face_style: faceStyle(),
      theme: state.theme,
      animation: ['idle', 'listening', 'thinking', 'speaking'].includes(state.speechState) ? state.speechState : 'idle',
      emotion_mode: state.autoMood ? 'auto' : 'manual',
      brightness: Number(state.oledBrightness),
      enabled: Boolean(state.oledSync),
      gaze: state.gaze,
      emotion_source: state.emotionSource || 'manual',
      camera_confidence: Number(state.cameraConfidence || 0),
      weather: state.weather?.valid ? {
        ...state.weather, valid: true, city: state.weather.city || state.weatherCity,
        temperature: Number(state.weather.temperature), humidity: Number(state.weather.humidity),
      } : { valid: false },
    };
  }

  async function flushRobotState() {
    if (robotSyncInFlight || !robotSyncQueuedPayload) return;
    const payload = robotSyncQueuedPayload;
    robotSyncQueuedPayload = null;
    robotSyncInFlight = true;
    try {
      const result = await requestJSON('/robot/state', { method: 'POST', body: JSON.stringify(payload) });
      lastRobotRevision = Number(result.revision || lastRobotRevision);
      updateOLEDStatus('pending', `Flask accepted revision ${lastRobotRevision}. Waiting for the ESP32 to redraw the OLED…`);
      // Poll once immediately, then the short status timer confirms the physical device ACK.
      refreshRobotStatus();
    } catch (error) {
      // Permit a retry after Flask restarts or Wi-Fi becomes available again.
      lastRobotPayloadSignature = '';
      updateOLEDStatus('offline', `Dashboard change is visible locally, but Flask could not accept it: ${error.message}`);
    } finally {
      robotSyncInFlight = false;
      if (robotSyncQueuedPayload) {
        if (robotSyncTimer) clearTimeout(robotSyncTimer);
        robotSyncTimer = setTimeout(flushRobotState, 12);
      }
    }
  }

  function syncRobot() {
    const payload = buildRobotPayload();
    const signature = JSON.stringify(payload);
    if (signature === lastRobotPayloadSignature && !robotSyncQueuedPayload) return;
    lastRobotPayloadSignature = signature;
    robotSyncQueuedPayload = payload; // Coalesce rapid face/theme/audio changes to the newest complete state.
    updateOLEDStatus('pending', 'Sending the latest dashboard state to Flask…');
    if (robotSyncTimer) clearTimeout(robotSyncTimer);
    robotSyncTimer = setTimeout(flushRobotState, 35);
  }

  async function refreshRobotStatus() {
    try {
      const data = await requestJSON('/robot/status');
      const device = data.esp32 || {};
      const oled = data.oled || {};
      const connected = Boolean(device.connected);
      const serverEpoch = String(oled.epoch || '');
      if (serverEpoch && serverEpoch !== lastServerEpoch) {
        const firstServerContact = !lastServerEpoch;
        lastServerEpoch = serverEpoch;
        // Re-send the complete current dashboard state after Flask starts/restarts.
        if (!firstServerContact || lastRobotRevision === 0) {
          lastRobotPayloadSignature = '';
          syncRobot();
        }
      }
      drawerBody?.querySelectorAll('[data-device-status]').forEach((node) => node.textContent = connected ? 'ESP32 connected' : 'Waiting for ESP32');
      drawerBody?.querySelectorAll('[data-device-ip]').forEach((node) => node.textContent = device.ip || 'Not detected');
      const stateRevision = Number(oled.state_revision || 0);
      const appliedRevision = Number(oled.applied_revision || 0);
      if (!connected) {
        updateOLEDStatus('offline', 'No ESP32 heartbeat from Flask. Upload the full TIYO OLED firmware (not the Wi-Fi-only test sketch) and set FLASK_HOST to the laptop IP on the same hotspot.');
      } else if (appliedRevision >= stateRevision && stateRevision > 0) {
        const detail = state.oledSync
          ? `OLED confirmed updated · revision ${appliedRevision}. Dashboard and ESP32 are synchronized.`
          : `ESP32 confirmed revision ${appliedRevision}. Face mirroring is paused; the weather footer remains active.`;
        updateOLEDStatus('applied', detail);
      } else {
        updateOLEDStatus('pending', `ESP32 connected. OLED update pending · dashboard revision ${stateRevision}, device applied ${appliedRevision}.`);
      }
      return data;
    } catch (error) {
      updateOLEDStatus('offline', `Cannot verify OLED update: ${error.message}`);
      return null;
    }
  }


  function serialLogLine(direction, message, time = '') {
    const log = byId('serialConsoleLog');
    if (!log) return;
    const line = document.createElement('div');
    line.className = `serial-line serial-${String(direction).toLowerCase()}`;
    const stamp = time ? new Date(time).toLocaleTimeString() : new Date().toLocaleTimeString();
    line.textContent = `[${stamp}] ${direction}: ${message}`;
    log.appendChild(line);
    while (log.children.length > 220) log.removeChild(log.firstChild);
    log.scrollTop = log.scrollHeight;
  }

  function setSerialStatus(text, good = false) {
    const node = byId('serialStatusLabel');
    if (node) {
      node.textContent = text;
      node.classList.toggle('text-emerald-400', Boolean(good));
      node.classList.toggle('text-amber-400', !good);
    }
  }

  async function refreshSerialPorts() {
    const select = byId('serialPortSelect');
    if (!select) return;
    try {
      const data = await requestJSON('/serial/ports');
      select.innerHTML = '<option value="">Select USB serial port…</option>' + (data.ports || []).map((item) =>
        `<option value="${escapeHTML(item.device)}">${escapeHTML(item.device)} — ${escapeHTML(item.description)}</option>`
      ).join('');
      if (state.serialPort && [...select.options].some((option) => option.value === state.serialPort)) select.value = state.serialPort;
      if (!(data.ports || []).length) setSerialStatus('No USB serial device found. Connect the ESP32/Arduino and refresh.', false);
    } catch (error) {
      setSerialStatus(`Port scan failed: ${error.message}`, false);
    }
  }

  async function refreshSerialStatus() {
    try {
      const status = await requestJSON('/serial/status');
      state.serialMonitorEnabled = Boolean(status.enabled);
      state.serialPort = status.port || state.serialPort;
      state.serialBaud = Number(status.baud || state.serialBaud);
      const toggle = byId('serialMonitorToggle');
      if (toggle) toggle.textContent = state.serialMonitorEnabled ? 'Serial Monitor ON' : 'Serial Monitor OFF';
      if (byId('serialPortSelect') && status.port) byId('serialPortSelect').value = status.port;
      if (byId('serialBaudSelect')) byId('serialBaudSelect').value = String(state.serialBaud);
      setSerialStatus(status.connected ? `Connected · ${status.port} · ${status.baud} baud` : (status.enabled ? 'Enabled · select a port and connect' : 'Serial monitor disabled'), status.connected);
      return status;
    } catch (error) {
      setSerialStatus(`Serial API unavailable: ${error.message}`, false);
      return null;
    }
  }

  async function setSerialMonitorEnabled(enabled) {
    state.serialMonitorEnabled = Boolean(enabled);
    persistSettings();
    try {
      const result = await requestJSON('/serial/enable', { method: 'POST', body: JSON.stringify({ enabled: state.serialMonitorEnabled }) });
      if (!state.serialMonitorEnabled) {
        if (serialPollingTimer) clearInterval(serialPollingTimer);
        serialPollingTimer = null;
        setSerialStatus('Serial monitor OFF · USB port released', false);
      } else {
        setSerialStatus('Serial monitor ON · connect a USB board', true);
        await refreshSerialPorts();
        startSerialPolling();
      }
      if (byId('serialMonitorToggle')) byId('serialMonitorToggle').textContent = state.serialMonitorEnabled ? 'Serial Monitor ON' : 'Serial Monitor OFF';
      if (byId('settingsSerialEnabled')) byId('settingsSerialEnabled').checked = state.serialMonitorEnabled;
      return result;
    } catch (error) {
      setSerialStatus(error.message, false);
      alert(`Serial monitor setting failed: ${error.message}`);
      return null;
    }
  }

  async function connectSerialPort() {
    const port = byId('serialPortSelect')?.value || state.serialPort;
    const baud = Number(byId('serialBaudSelect')?.value || state.serialBaud || 115200);
    if (!port) { setSerialStatus('Select a USB serial port first.', false); return; }
    state.serialPort = port;
    state.serialBaud = baud;
    persistSettings();
    try {
      if (!state.serialMonitorEnabled) await requestJSON('/serial/enable', { method: 'POST', body: JSON.stringify({ enabled: true }) });
      const result = await requestJSON('/serial/connect', { method: 'POST', body: JSON.stringify({ port, baud }) });
      state.serialMonitorEnabled = true;
      serialLogSequence = 0;
      if (byId('serialConsoleLog')) byId('serialConsoleLog').textContent = '';
      serialLogLine('SYSTEM', `Connected ${result.port} at ${result.baud} baud. The board may reboot during USB connection.`);
      await refreshSerialStatus();
      startSerialPolling();
      if (byId('serialMonitorToggle')) byId('serialMonitorToggle').textContent = 'Serial Monitor ON';
      if (byId('settingsSerialEnabled')) byId('settingsSerialEnabled').checked = true;
      persistSettings();
    } catch (error) {
      setSerialStatus(error.message, false);
      serialLogLine('ERROR', error.message);
    }
  }

  async function disconnectSerialPort(disable = false) {
    try {
      await requestJSON('/serial/disconnect', { method: 'POST', body: JSON.stringify({ disable }) });
      if (disable) state.serialMonitorEnabled = false;
      if (serialPollingTimer) clearInterval(serialPollingTimer);
      serialPollingTimer = null;
      await refreshSerialStatus();
      persistSettings();
    } catch (error) { setSerialStatus(error.message, false); }
  }

  async function sendSerialCommand(command) {
    if (!state.serialMonitorEnabled) {
      setSerialStatus('Turn Serial Monitor ON before sending commands.', false);
      return;
    }
    try {
      const result = await requestJSON('/serial/write', { method: 'POST', body: JSON.stringify({ command: String(command).trim() }) });
      if (result.emotion) setEmotion(result.emotion, false, 'manual');
      serialLogLine('TX', `${result.command} → ${result.label}`);
      setSerialStatus(`Command ${result.command} sent · ${result.label}`, true);
      if (byId('serialCommandInput')) byId('serialCommandInput').value = '';
    } catch (error) {
      serialLogLine('ERROR', error.message);
      setSerialStatus(error.message, false);
    }
  }

  async function pollSerialMonitor() {
    if (serialPollBusy || !state.serialMonitorEnabled) return;
    serialPollBusy = true;
    try {
      const data = await requestJSON(`/serial/read?after=${serialLogSequence}`);
      for (const item of (data.items || [])) {
        serialLogSequence = Math.max(serialLogSequence, Number(item.seq || 0));
        // TX lines are logged at send-time, so show RX and SYSTEM messages from Flask here.
        if (item.direction !== 'TX') serialLogLine(item.direction, item.text, item.time);
      }
      if (!data.connected && data.enabled) setSerialStatus('Monitor ON · USB board not connected', false);
      else if (data.connected) setSerialStatus(`Connected · ${data.port} · ${data.baud} baud`, true);
    } catch (error) {
      setSerialStatus(`Serial read failed: ${error.message}`, false);
    } finally { serialPollBusy = false; }
  }

  function startSerialPolling() {
    if (serialPollingTimer) clearInterval(serialPollingTimer);
    serialPollingTimer = setInterval(pollSerialMonitor, 250);
    pollSerialMonitor();
  }


  function setEmotion(emotion, fromAuto = false, source = 'manual', confidence = 0) {
    if (!EMOTIONS.includes(emotion)) return;
    state.emotion = emotion;
    state.emotionSource = source;
    if (source !== 'camera') lastCameraEmotion = '';
    state.cameraConfidence = source === 'camera' ? Number(confidence || 0) : 0;
    if (!fromAuto) state.autoMood = false;
    updateEmotionPill();
    renderBot();
    persistSettings();
    syncRobot();
    refreshOpenPanelSelection();
  }

  function setFace(index) {
    const parsed = Number(index);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 4) return;
    state.faceIndex = parsed;
    renderBot();
    persistSettings();
    syncRobot();
    refreshOpenPanelSelection();
  }

  function applyTheme(themeId) {
    if (!themes.some((item) => item.id === themeId)) return;
    state.theme = themeId;
    document.documentElement.setAttribute('data-theme', themeId);
    document.documentElement.setAttribute('data-color-mode', state.polarity);
    renderBot();
    persistSettings();
    syncRobot();
    refreshOpenPanelSelection();
  }

  function applyPolarity() {
    document.documentElement.setAttribute('data-color-mode', state.polarity);
    const icon = byId('polarityIcon');
    if (icon) icon.textContent = state.polarity === 'dark' ? 'dark_mode' : 'light_mode';
    persistSettings();
  }

  function setSpeechState(next) {
    state.speechState = next;
    const wrap = byId('botWrapper');
    if (wrap) {
      wrap.classList.remove('bot-float', 'bot-happy', 'bot-think');
      if (next === 'thinking') wrap.classList.add('bot-think');
      else wrap.classList.add(state.emotion === 'happy' ? 'bot-happy' : 'bot-float');
    }
    const status = byId('topStatePill');
    if (status) status.textContent = next[0].toUpperCase() + next.slice(1);
    byId('waveformBox')?.classList.toggle('wave-on', next === 'speaking' || next === 'listening');
    const stop = byId('stopBtn');
    if (stop) {
      stop.classList.toggle('hidden', next !== 'speaking');
      stop.classList.toggle('flex', next === 'speaking');
    }
    renderBot();
    syncRobot();
  }

  function setVoicePlaybackStatus(message, isError = false) {
    const topStatus = byId('speakerOutputStatus');
    const panelStatus = drawerBody?.querySelector('#voicePlaybackStatus');
    [topStatus, panelStatus].filter(Boolean).forEach((node) => {
      node.textContent = message;
      node.classList.toggle('text-red-400', Boolean(isError));
      node.classList.toggle('text-emerald-400', !isError && /ready|speaking|completed|enabled/i.test(message));
    });
  }

  function unlockSpeakerAudio() {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return Promise.reject(new Error('This browser does not support Web Audio output. Update Brave/Chrome.'));
    if (!speakerAudioContext || speakerAudioContext.state === 'closed') {
      speakerAudioContext = new AudioContextClass();
    }
    if (speakerAudioContext.state === 'suspended') return speakerAudioContext.resume();
    return Promise.resolve();
  }

  // Resume the output context synchronously from the user's first pointer/key action.
  // This avoids autoplay restrictions after the asynchronous Ollama/TTS request.
  const unlockFromUserGesture = () => {
    if (state.speakerEnabled) unlockSpeakerAudio().catch(() => {});
  };
  document.addEventListener('pointerdown', unlockFromUserGesture, true);
  document.addEventListener('keydown', unlockFromUserGesture, true);

  async function checkTtsHealth() {
    try {
      const response = await tiyoFetch('tts/health', { method: 'GET' }, 6000);
      let result = {};
      try { result = await response.json(); } catch { /* HTTP status is reported below. */ }
      ttsEngineReady = response.ok && result.ok === true;
      if (!response.ok) throw new Error(result.error || `TTS health endpoint returned HTTP ${response.status}`);
      setVoicePlaybackStatus(
        ttsEngineReady ? `Audio ready · ${result.engine || 'local eSpeak NG'} · ${window.location.host}` : (result.error || 'Local speech engine unavailable'),
        !ttsEngineReady,
      );
      return ttsEngineReady;
    } catch (error) {
      ttsEngineReady = false;
      setVoicePlaybackStatus(`Audio API unreachable · ${error.message}`, true);
      return false;
    }
  }

  const speechBridge = {
    async play(text) {
      this.stop(false);
      const requestToken = speechRequestToken;
      if (!state.speakerEnabled) {
        setSpeechState('idle');
        setVoicePlaybackStatus('Speaker OFF · audio muted');
        return;
      }
      const message = String(text || '').trim();
      if (!message) {
        setSpeechState('idle');
        setVoicePlaybackStatus('No text to speak', true);
        return;
      }

      setVoicePlaybackStatus('Generating speech with local eSpeak NG…');
      setSpeechState('thinking');
      try {
        // Keep speaker playback independent from SpeechSynthesis voices installed in Brave.
        const response = await tiyoFetch('tts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: message, language: state.lang, rate: state.voiceRate, volume: state.voiceVolume }),
        }, 40000);
        if (!response.ok) {
          let detail = `TTS service returned HTTP ${response.status}`;
          try { const payload = await response.json(); detail = payload.error || detail; } catch { /* Keep HTTP detail. */ }
          throw new Error(detail);
        }
        const audioBytes = await response.arrayBuffer();
        if (requestToken !== speechRequestToken || !state.speakerEnabled) return;

        await unlockSpeakerAudio();
        if (!speakerAudioContext || speakerAudioContext.state !== 'running') {
          throw new Error('Browser audio output is blocked. Click the dashboard once, then press Test voice again.');
        }
        const audioBuffer = await speakerAudioContext.decodeAudioData(audioBytes.slice(0));
        if (requestToken !== speechRequestToken || !state.speakerEnabled) return;

        const source = speakerAudioContext.createBufferSource();
        const gain = speakerAudioContext.createGain();
        const analyser = speakerAudioContext.createAnalyser();
        const samples = new Uint8Array(analyser.fftSize);
        analyser.fftSize = 256;
        source.buffer = audioBuffer;
        source.playbackRate.value = Math.max(0.65, Math.min(1.4, Number(state.voiceRate) || 1));
        gain.gain.value = Math.max(0, Math.min(1, Number(state.voiceVolume)));
        source.connect(gain);
        gain.connect(analyser);
        analyser.connect(speakerAudioContext.destination);
        speechAudioSource = source;
        speechGainNode = gain;

        source.onended = () => {
          if (requestToken !== speechRequestToken) return;
          clearInterval(speechAmplitudeTimer);
          speechAmplitudeTimer = null;
          speechAudioSource = null;
          speechGainNode = null;
          state.speakingAmplitude = 0;
          setSpeechState('idle');
          setVoicePlaybackStatus('Speech completed · audio output ready');
        };

        source.start(0);
        setSpeechState('speaking');
        setVoicePlaybackStatus('Speaking through laptop speakers…');
        clearInterval(speechAmplitudeTimer);
        speechAmplitudeTimer = setInterval(() => {
          if (requestToken !== speechRequestToken || !speechAudioSource) return;
          analyser.getByteTimeDomainData(samples);
          let sum = 0;
          for (let index = 0; index < samples.length; index += 1) {
            const sample = (samples[index] - 128) / 128;
            sum += sample * sample;
          }
          state.speakingAmplitude = Math.min(1, Math.sqrt(sum / samples.length) * 2.8);
          renderBot();
        }, 65);
      } catch (error) {
        if (requestToken !== speechRequestToken) return;
        clearInterval(speechAmplitudeTimer);
        speechAmplitudeTimer = null;
        state.speakingAmplitude = 0;
        setSpeechState('idle');
        setVoicePlaybackStatus(`Speaker error: ${error.message}`, true);
        console.error('[TIYO TTS]', error);
      }
    },
    finish() {
      clearInterval(speechAmplitudeTimer);
      speechAmplitudeTimer = null;
      state.speakingAmplitude = 0;
      setSpeechState('idle');
      setVoicePlaybackStatus('Speech completed · audio output ready');
    },
    stop(update = true) {
      speechRequestToken += 1;
      clearInterval(speechAmplitudeTimer);
      speechAmplitudeTimer = null;
      if (speechAudioSource) {
        try { speechAudioSource.onended = null; speechAudioSource.stop(0); } catch { /* It may already have ended. */ }
      }
      speechAudioSource = null;
      speechGainNode = null;
      state.speakingAmplitude = 0;
      if (update) {
        setSpeechState('idle');
        setVoicePlaybackStatus(state.speakerEnabled ? 'Speech stopped' : 'Speaker OFF · audio muted');
      }
    },
  };
  window.PiperBridge = speechBridge;

  function appendMessage(role, content, timestamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })) {
    const item = document.createElement('div');
    item.className = role === 'user'
      ? 'msg-enter self-end max-w-[80%] eb-glass rounded-xl px-4 py-2 text-body-md'
      : 'msg-enter self-start max-w-[85%] eb-glass rounded-xl px-4 py-2.5 text-body-md flex items-start gap-2.5';
    if (role === 'user') item.style.borderColor = 'var(--eb-accent)';
    if (role === 'assistant') {
      const icon = document.createElement('span');
      icon.className = 'material-symbols-outlined text-body-md mt-0.5 shrink-0';
      icon.style.color = 'var(--eb-accent)';
      icon.textContent = 'smart_toy';
      item.appendChild(icon);
    }
    const textWrap = document.createElement('div');
    const paragraph = document.createElement('p');
    paragraph.textContent = content;
    textWrap.appendChild(paragraph);
    const time = document.createElement('small');
    time.className = 'block opacity-45 mt-1 text-[10px]';
    time.textContent = timestamp;
    textWrap.appendChild(time);
    item.appendChild(textWrap);
    thread.appendChild(item);
    thread.scrollTop = thread.scrollHeight;
    return paragraph;
  }

  async function loadChatHistory() {
    try {
      const data = await requestJSON('/chat/history');
      const items = data.items || [];
      if (items.length) {
        thread.innerHTML = '';
        items.slice(-30).forEach((item) => appendMessage(item.role, item.content, item.created_at ? new Date(item.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''));
      }
    } catch {
      // Keep the local welcome messages when the backend is not running.
    }
  }

  async function sendMessage(value) {
    const message = String(value || '').trim();
    if (!message || chatBusy) return;
    chatBusy = true;
    const submit = byId('composerForm')?.querySelector('button[type="submit"]');
    if (submit) { submit.disabled = true; submit.classList.add('is-loading'); }
    const micButton = byId('micBtn');
    if (micButton) micButton.disabled = true;
    appendMessage('user', message);
    setSpeechState('thinking');
    try {
      const response = await requestJSON('/chat', {
        method: 'POST',
        body: JSON.stringify({
          message,
          personality: state.personality,
          language: state.lang,
          user_name: state.userName,
        }),
      });
      if (state.autoMood && EMOTIONS.includes(response.emotion)) setEmotion(response.emotion, true, 'ai');
      const paragraph = appendMessage('assistant', '');
      const reply = response.reply || 'The local AI returned an empty response.';
      let cursor = 0;
      await new Promise((resolve) => {
        const interval = setInterval(() => {
          paragraph.textContent += reply.slice(cursor, cursor + 3);
          cursor += 3;
          thread.scrollTop = thread.scrollHeight;
          if (cursor >= reply.length) {
            clearInterval(interval);
            resolve();
          }
        }, 14);
      });
      if (state.speakerEnabled) speechBridge.play(reply);
      else setSpeechState('idle');
    } catch (error) {
      appendMessage('assistant', `I could not reach the local AI backend. ${error.message}. Check that Flask and Ollama are running.`);
      setSpeechState('idle');
    } finally {
      chatBusy = false;
      if (submit) { submit.disabled = false; submit.classList.remove('is-loading'); }
      if (micButton) micButton.disabled = false;
      byId('composerInput')?.focus();
    }
  }

  async function startVoiceInput() {
    // Click once to record; click again to stop, transcribe locally, and ask TIYO.
    if (voiceTranscribing) return;
    if (state.speechState === 'speaking') speechBridge.stop();
    if (mediaRecorder && mediaRecorder.state === 'recording') {
      setMicUi(false, 'Transcribing locally…');
      setSpeechState('thinking');
      mediaRecorder.stop();
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      appendMessage('assistant', 'Microphone recording is unavailable in this browser. Use localhost or HTTPS, then try a recent Chrome/Brave browser.');
      return;
    }
    try {
      microphoneStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      microphoneChunks = [];
      const mimeType = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'].find((type) => MediaRecorder.isTypeSupported?.(type)) || '';
      mediaRecorder = new MediaRecorder(microphoneStream, mimeType ? { mimeType } : undefined);
      mediaRecorder.ondataavailable = (event) => { if (event.data?.size) microphoneChunks.push(event.data); };
      mediaRecorder.onerror = (event) => {
        appendMessage('assistant', `Microphone recording error: ${event.error?.message || 'Unknown recording error'}`);
        setMicUi(false);
        setSpeechState('idle');
      };
      mediaRecorder.onstop = async () => {
        voiceTranscribing = true;
        const blob = new Blob(microphoneChunks, { type: mediaRecorder?.mimeType || 'audio/webm' });
        microphoneStream?.getTracks().forEach((track) => track.stop());
        microphoneStream = null;
        mediaRecorder = null;
        microphoneChunks = [];
        if (!blob.size) {
          voiceTranscribing = false;
          setMicUi(false);
          setSpeechState('idle');
          appendMessage('assistant', 'No audio was captured. Press the microphone and try again.');
          return;
        }
        try {
          const form = new FormData();
          form.append('audio', blob, 'tiyo-question.webm');
          form.append('language', state.lang === 'ta' ? 'ta' : 'en');
          const response = await tiyoFetch('voice/transcribe', { method: 'POST', body: form }, 90000);
          const result = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(result.error || `Local voice service error (${response.status})`);
          const transcript = String(result.text || '').trim();
          if (!transcript) throw new Error('No speech was detected. Try again closer to the microphone.');
          if (byId('composerInput')) byId('composerInput').value = transcript;
          setMicUi(false, `Heard: ${transcript.slice(0, 48)}${transcript.length > 48 ? '…' : ''}`);
          await sendMessage(transcript);
          setMicUi(false, 'Ask TIYO');
        } catch (error) {
          setMicUi(false);
          setSpeechState('idle');
          appendMessage('assistant', `Voice question could not be transcribed locally. ${error.message} Check the Flask terminal and install backend/requirements.txt.`);
        } finally {
          voiceTranscribing = false;
        }
      };
      mediaRecorder.start(250);
      setMicUi(true, 'Recording · tap to send');
      setSpeechState('listening');
    } catch (error) {
      microphoneStream?.getTracks().forEach((track) => track.stop());
      microphoneStream = null;
      setMicUi(false);
      const help = error.name === 'NotAllowedError' ? 'Microphone permission is denied. Use the site controls beside the current localhost address → Site settings → Microphone → Allow, then reload.'
        : error.name === 'NotFoundError' ? 'No microphone was found. Connect or enable your laptop microphone.'
        : `Could not start microphone: ${error.message}`;
      appendMessage('assistant', help);
      setSpeechState('idle');
    }
  }

  function setCameraStatus(label, message, online = false) {
    const badge = byId('cameraStatusBadge');
    const text = byId('cameraStatusText');
    if (badge) {
      badge.textContent = label;
      badge.classList.toggle('camera-status-online', online);
      badge.classList.toggle('camera-status-offline', !online);
    }
    if (text) text.textContent = message;
  }

  async function loadCameraModels() {
    if (cameraModelsReady) return;
    setCameraStatus('LOADING', 'Loading local face and expression models…', false);
    try {
      if (!faceApi) faceApi = await import('@vladmandic/face-api');
      await Promise.all([
        faceApi.nets.tinyFaceDetector.loadFromUri('/models'),
        faceApi.nets.faceExpressionNet.loadFromUri('/models'),
      ]);
      cameraModelsReady = true;
    } catch (error) {
      throw new Error(`Could not load local camera models. Run: npm run download:camera-models. Details: ${error.message}`);
    }
  }

  function drawCameraOverlay(detections) {
    const video = byId('cameraVideo');
    const canvas = byId('cameraOverlay');
    if (!video || !canvas || !video.videoWidth || !video.videoHeight) return;
    const width = video.videoWidth;
    const height = video.videoHeight;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const context = canvas.getContext('2d');
    context.clearRect(0, 0, width, height);
    detections.forEach((item) => {
      const box = item.detection?.box;
      if (!box) return;
      context.lineWidth = Math.max(2, width / 320);
      context.strokeStyle = '#38BDF8';
      context.fillStyle = '#38BDF8';
      context.strokeRect(box.x, box.y, box.width, box.height);
      const [label, score] = Object.entries(item.expressions || {}).sort((a, b) => b[1] - a[1])[0] || ['face', 0];
      const text = `${label} ${Math.round(score * 100)}%`;
      context.font = `${Math.max(13, width / 34)}px sans-serif`;
      const textWidth = context.measureText(text).width + 12;
      context.fillRect(box.x, Math.max(0, box.y - 25), textWidth, 23);
      context.fillStyle = '#06111f';
      context.fillText(text, box.x + 6, Math.max(16, box.y - 8));
    });
  }

  function cameraEmotionLabel(expressions) {
    const entries = Object.entries(expressions || {}).sort((a, b) => b[1] - a[1]);
    const [rawLabel, confidence] = entries[0] || ['neutral', 0];
    const mapped = rawLabel === 'surprised' ? 'happy' : rawLabel === 'fearful' ? 'sad' : rawLabel === 'disgusted' ? 'angry' : (['happy', 'sad', 'angry', 'neutral'].includes(rawLabel) ? rawLabel : 'neutral');
    return { emotion: mapped, confidence: Number(confidence || 0), rawLabel };
  }


  async function runOpenCVAssist(video) {
    const now = Date.now();
    if (openCVBusy || now - lastOpenCVAt < 2200 || !video?.videoWidth) return;
    openCVBusy = true;
    lastOpenCVAt = now;
    try {
      const canvas = document.createElement('canvas');
      const scale = Math.min(1, 480 / Math.max(video.videoWidth, video.videoHeight));
      canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
      canvas.getContext('2d', { alpha: false }).drawImage(video, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.62));
      if (!blob) return;
      const form = new FormData();
      form.append('frame', blob, 'tiyo-camera-frame.jpg');
      const response = await tiyoFetch('vision/opencv-face', { method: 'POST', body: form }, 15000);
      const result = await response.json().catch(() => ({}));
      const node = byId('cameraOpenCVStatus');
      if (response.ok && result.available) {
        if (node) node.textContent = `OpenCV assist: ${result.faces} face${result.faces === 1 ? '' : 's'} verified`;
      } else if (node) {
        node.textContent = `OpenCV assist unavailable: ${result.error || `HTTP ${response.status}`}. Browser expression detector remains active.`;
      }
    } catch (error) {
      const node = byId('cameraOpenCVStatus');
      if (node) node.textContent = `OpenCV assist error: ${error.message}`;
    } finally { openCVBusy = false; }
  }

  async function runCameraDetection() {
    const video = byId('cameraVideo');
    if (!cameraStream || !state.cameraDetectionEnabled || cameraBusy || !video || video.readyState < 2) return;
    // OpenCV face detection runs even if the browser expression model is unavailable.
    void runOpenCVAssist(video);
    if (!cameraModelsReady) {
      setCameraStatus('OPENCV LIVE', 'OpenCV face-count detection is active. Install local face-expression models for emotion labels.', true);
      return;
    }
    cameraBusy = true;
    try {
      const options = new faceApi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.34 });
      const detections = await faceApi.detectAllFaces(video, options).withFaceExpressions();
      drawCameraOverlay(detections);
      const countNode = byId('cameraFaceCount');
      if (countNode) countNode.textContent = `Faces found: ${detections.length}`;
      if (!detections.length) {
        if (byId('cameraEmotionValue')) byId('cameraEmotionValue').textContent = 'No face found';
        if (byId('cameraConfidence')) byId('cameraConfidence').textContent = 'Confidence: —';
        emotionCandidate = ''; emotionCandidateCount = 0;
        return;
      }
      const selected = detections.reduce((best, current) => {
        const a = best.detection.box.width * best.detection.box.height;
        const b = current.detection.box.width * current.detection.box.height;
        return b > a ? current : best;
      });
      const result = cameraEmotionLabel(selected.expressions);
      if (byId('cameraEmotionValue')) byId('cameraEmotionValue').textContent = result.emotion;
      if (byId('cameraConfidence')) byId('cameraConfidence').textContent = `Model confidence: ${Math.round(result.confidence * 100)}% · ${result.rawLabel}`;
      if (result.confidence >= 0.48 && state.speechState === 'idle') {
        if (emotionCandidate === result.emotion) emotionCandidateCount += 1;
        else { emotionCandidate = result.emotion; emotionCandidateCount = 1; }
        // Require a stable estimate across several frames to reduce flickering.
        if (emotionCandidateCount >= 3 && result.emotion !== lastCameraEmotion && state.cameraAutoFollow && state.autoMood) {
          lastCameraEmotion = result.emotion;
          setEmotion(result.emotion, true, 'camera', result.confidence);
        }
      }
      if (!state.cameraAutoFollow || !state.autoMood) {
        const help = byId('cameraFollowHelp');
        if (help) help.textContent = `Detected ${result.emotion}. Robot follow is paused by ${state.autoMood ? 'the camera follow switch' : 'MANUAL emotion mode'}.`;
      } else if (emotionCandidateCount >= 3) {
        const help = byId('cameraFollowHelp');
        if (help) help.textContent = `Robot follows stable camera estimates. Current dashboard/OLED emotion: ${state.emotion}.`;
      }
      setCameraStatus('LIVE', 'Camera stream active. Expression inference is running locally.', true);
    } catch (error) {
      setCameraStatus('DETECTION ERROR', error.message, false);
    } finally {
      cameraBusy = false;
    }
  }

  async function retryCameraModels() {
    try {
      await loadCameraModels();
      setCameraStatus('MODEL READY', 'Local face detector and expression model loaded. Starting live inference.', true);
      if (cameraStream) {
        if (cameraDetectionTimer) clearInterval(cameraDetectionTimer);
        cameraDetectionTimer = setInterval(runCameraDetection, 950);
        runCameraDetection();
      } else {
        await startCamera();
      }
    } catch (error) {
      setCameraStatus('MODEL ERROR', `${error.message} Run npm run download:camera-models inside frontend, then retry.`, false);
    }
  }

  async function startCamera() {
    if (cameraStream) {
      if (!cameraModelsReady) await retryCameraModels();
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setCameraStatus('UNAVAILABLE', 'This browser does not support camera access. Use localhost or HTTPS and allow camera permission.', false);
      return;
    }
    const video = byId('cameraVideo');
    try {
      setCameraStatus('REQUESTING', 'Requesting webcam permission…', false);
      cameraStream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
      });
      video.srcObject = cameraStream;
      await video.play();
      byId('cameraPlaceholder')?.classList.add('hidden');
      if (cameraDetectionTimer) clearInterval(cameraDetectionTimer);
      cameraDetectionTimer = setInterval(runCameraDetection, 1100);
      runCameraDetection();
      byId('startCameraBtn').disabled = true;
      byId('stopCameraBtn').disabled = false;
      byId('captureCameraBtn').disabled = false;
      try {
        await loadCameraModels();
        setCameraStatus('LIVE', 'Camera stream active. Expression detection is running locally.', true);
        if (cameraDetectionTimer) clearInterval(cameraDetectionTimer);
        cameraDetectionTimer = setInterval(runCameraDetection, 950);
        runCameraDetection();
      } catch (modelError) {
        // Keep OpenCV face detection running if expression weights fail to load.
        setCameraStatus('OPENCV LIVE', `${modelError.message} OpenCV face detection continues; install local expression models for emotion labels.`, true);
      }
    } catch (error) {
      stopCamera();
      const help = error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError'
        ? 'Browser camera permission is blocked. In Brave/Chrome, click the site-controls icon left of the current localhost address → Site settings → Camera → Allow, then reload and press Start live camera again.'
        : error.name === 'NotFoundError' ? 'No webcam was found. Connect or enable the laptop webcam, then retry.'
        : error.name === 'NotReadableError' ? 'The webcam is busy in another application. Close other camera apps and retry.'
        : `${error.name || 'Camera error'}: ${error.message}`;
      setCameraStatus('CAMERA ERROR', help, false);
    }
  }

  function stopCamera() {
    if (cameraDetectionTimer) clearInterval(cameraDetectionTimer);
    cameraDetectionTimer = null;
    if (cameraStream) cameraStream.getTracks().forEach((track) => track.stop());
    cameraStream = null;
    const video = byId('cameraVideo');
    if (video) video.srcObject = null;
    const canvas = byId('cameraOverlay');
    if (canvas) canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
    byId('cameraPlaceholder')?.classList.remove('hidden');
    if (byId('startCameraBtn')) byId('startCameraBtn').disabled = false;
    if (byId('stopCameraBtn')) byId('stopCameraBtn').disabled = true;
    if (byId('captureCameraBtn')) byId('captureCameraBtn').disabled = true;
    if (byId('cameraEmotionValue')) byId('cameraEmotionValue').textContent = 'Waiting';
    if (byId('cameraFaceCount')) byId('cameraFaceCount').textContent = 'Faces found: 0';
    if (byId('cameraConfidence')) byId('cameraConfidence').textContent = 'Confidence: —';
    emotionCandidate = ''; emotionCandidateCount = 0; lastCameraEmotion = '';
    setCameraStatus('OFFLINE', 'Camera is stopped. Your webcam is not in use.', false);
  }

  function toggleCameraPanel() {
    const panel = byId('cameraPanel');
    if (!panel) return;
    cameraPanelOpen = panel.classList.contains('hidden');
    panel.classList.toggle('hidden', !cameraPanelOpen);
    if (cameraPanelOpen) {
      panel.scrollIntoView({ behavior: 'smooth', block: 'center' });
      startCamera();
    } else stopCamera();
  }

  function captureCameraSnapshot() {
    const video = byId('cameraVideo');
    if (!video || !cameraStream || !video.videoWidth) return;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
    const imageUrl = canvas.toDataURL('image/png');
    byId('cameraSnapshot').src = imageUrl;
    byId('downloadSnapshotBtn').href = imageUrl;
    byId('snapshotWrap').classList.remove('hidden');
  }

  function toggleCameraDetection() {
    state.cameraDetectionEnabled = !state.cameraDetectionEnabled;
    persistSettings();
    const button = byId('cameraDetectionToggleBtn');
    if (button) button.textContent = state.cameraDetectionEnabled ? 'Pause detection' : 'Resume detection';
    if (!state.cameraDetectionEnabled) {
      const canvas = byId('cameraOverlay');
      if (canvas) canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
      setCameraStatus('STREAM ONLY', 'Live video continues, but expression detection is paused.', true);
    } else if (cameraStream) runCameraDetection();
  }

  function toggleCameraFollow() {
    state.cameraAutoFollow = !state.cameraAutoFollow;
    if (state.cameraAutoFollow) state.autoMood = true;
    persistSettings();
    updateEmotionPill();
    const button = byId('cameraFollowToggleBtn');
    if (button) button.textContent = `Camera emotion follow: ${state.cameraAutoFollow ? 'ON' : 'OFF'}`;
    const help = byId('cameraFollowHelp');
    if (help) help.textContent = state.cameraAutoFollow
      ? 'AUTO mode is enabled. Stable camera expression estimates will update the dashboard face and ESP32 OLED.'
      : 'Camera estimates remain visible, but they will not change the robot face or OLED.';
    syncRobot();
  }

  function toggleCameraMirror() {
    state.cameraFlip = !state.cameraFlip;
    persistSettings();
    byId('cameraStage')?.classList.toggle('camera-mirrored', state.cameraFlip);
    const button = byId('flipCameraBtn');
    if (button) button.textContent = state.cameraFlip ? 'Unmirror view' : 'Mirror view';
  }

  function refreshOpenPanelSelection() {
    if (!drawer || drawer.classList.contains('hidden')) return;
    drawerBody.querySelectorAll('[data-pick-theme]').forEach((button) => button.classList.toggle('is-selected', button.dataset.pickTheme === state.theme));
    drawerBody.querySelectorAll('[data-pick-face]').forEach((button) => button.classList.toggle('is-selected', Number(button.dataset.pickFace) === state.faceIndex));
    drawerBody.querySelectorAll('[data-pick-emo]').forEach((button) => button.classList.toggle('is-selected', button.dataset.pickEmo === state.emotion));
    const modeButton = drawerBody.querySelector('#drawerAutoBtn');
    if (modeButton) modeButton.textContent = state.autoMood ? 'AUTO' : 'MANUAL';
    const cameraFollow = byId('cameraFollowToggleBtn');
    if (cameraFollow) cameraFollow.textContent = `Camera emotion follow: ${state.cameraAutoFollow ? 'ON' : 'OFF'}`;
  }

  async function refreshHealth() {
    try {
      const data = await requestJSON('/health');
      const device = data.esp32 || {};
      const statusText = device.connected ? 'Connected' : 'Waiting for ESP32';
      drawerBody.querySelectorAll('[data-device-status]').forEach((node) => node.textContent = statusText);
      drawerBody.querySelectorAll('[data-device-ip]').forEach((node) => node.textContent = device.ip || 'Not detected');
      drawerBody.querySelectorAll('[data-ollama-status]').forEach((node) => node.textContent = data.ollama_connected ? `Ollama ready · ${data.model}` : 'Ollama not connected / model unavailable');
      drawerBody.querySelectorAll('[data-flask-status]').forEach((node) => node.textContent = `Flask API connected · ${window.location.host}`);
      const apiBadge = byId('backendApiStatus');
      if (apiBadge) {
        apiBadge.textContent = 'Flask Online';
        apiBadge.classList.remove('api-offline');
        apiBadge.classList.add('api-online');
        apiBadge.title = `API origin: ${window.location.origin}`;
      }
      const top = byId('openControlDrawerBtn')?.querySelector('span:first-child');
      if (top) top.style.background = device.connected ? '#22C55E' : '#F59E0B';
      return data;
    } catch (error) {
      drawerBody.querySelectorAll('[data-device-status]').forEach((node) => node.textContent = 'Flask offline');
      drawerBody.querySelectorAll('[data-flask-status]').forEach((node) => node.textContent = `Offline · ${error.message}`);
      const apiBadge = byId('backendApiStatus');
      if (apiBadge) {
        apiBadge.textContent = 'Flask Offline';
        apiBadge.classList.remove('api-online');
        apiBadge.classList.add('api-offline');
        apiBadge.title = `Could not reach ${window.location.origin}/api/health`;
      }
      return null;
    }
  }

  async function loadMemoryPanel() {
    const list = drawerBody.querySelector('#memoryList');
    if (!list) return;
    list.innerHTML = '<p class="text-body-sm opacity-70">Loading local memories…</p>';
    try {
      const data = await requestJSON('/memory');
      if (!data.items?.length) {
        list.innerHTML = '<p class="text-body-sm opacity-65">No saved memories yet. Add a fact you want TIYO to remember.</p>';
        return;
      }
      list.innerHTML = data.items.map((item) => `<div class="eb-pill p-3 flex items-start justify-between gap-2"><div class="min-w-0"><p class="text-body-sm break-words">${escapeHTML(item.fact)}</p><small class="opacity-50">${escapeHTML(item.created_at || '')}</small></div><button class="eb-pill px-2 py-1 text-label-sm" data-delete-memory="${Number(item.id)}">Delete</button></div>`).join('');
      list.querySelectorAll('[data-delete-memory]').forEach((button) => button.addEventListener('click', async () => {
        try { await requestJSON(`/memory/${button.dataset.deleteMemory}`, { method: 'DELETE' }); loadMemoryPanel(); }
        catch (error) { alert(error.message); }
      }));
    } catch (error) {
      list.innerHTML = `<p class="text-body-sm text-red-400">${escapeHTML(error.message)}</p>`;
    }
  }

  function getReminders() {
    try { return JSON.parse(localStorage.getItem(REMINDER_KEY) || '[]'); }
    catch { return []; }
  }

  function saveReminders(items) { localStorage.setItem(REMINDER_KEY, JSON.stringify(items)); }

  function renderReminders() {
    const list = drawerBody.querySelector('#reminderList');
    if (!list) return;
    const reminders = getReminders().sort((a, b) => a.when.localeCompare(b.when));
    if (!reminders.length) {
      list.innerHTML = '<p class="text-body-sm opacity-65">No reminders saved.</p>';
      return;
    }
    list.innerHTML = reminders.map((item) => `<div class="eb-pill p-3 flex justify-between items-center gap-2"><div><p class="text-body-sm font-semibold">${escapeHTML(item.text)}</p><small class="opacity-55">${escapeHTML(new Date(item.when).toLocaleString())}</small></div><button class="eb-pill px-2 py-1 text-label-sm" data-delete-reminder="${escapeHTML(item.id)}">Delete</button></div>`).join('');
    list.querySelectorAll('[data-delete-reminder]').forEach((button) => button.addEventListener('click', () => {
      saveReminders(getReminders().filter((item) => item.id !== button.dataset.deleteReminder));
      renderReminders();
    }));
  }

  function openDrawer(panel) {
    currentPanel = panel;
    drawer.classList.remove('hidden');
    const titles = {
      'face-studio': 'Face Studio · 25 Faces', emotion: 'Emotion Control', camera: 'Live Camera',
      'robot-control': 'Robot Control · ESP32 & OLED', 'serial-monitor': 'USB Serial Monitor · Arduino / ESP32', voice: 'Voice Assistant',
      memory: 'Conversation Memory · Local SQLite', reminders: 'Reminders',
      weather: 'Weather', settings: 'Settings', manual: 'User Manual',
    };
    drawerTitle.textContent = titles[panel] || panel.replace('-', ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());

    if (panel === 'face-studio') {
      drawerBody.innerHTML = `
        <p class="text-body-sm opacity-75">Choose one of five visual themes and one of five face architectures. The central character updates immediately, and the selected expression is sent to the ESP32 OLED.</p>
        <section class="flex flex-col gap-2"><div class="text-label-sm font-bold">SELECT THEME</div>
          <div class="grid grid-cols-1 gap-1.5">${themes.map((item) => `<button type="button" data-pick-theme="${item.id}" class="eb-pill px-3 py-2 text-left text-label-lg flex items-center justify-between"><span>${item.name}</span><span class="w-3 h-3 rounded-full" style="background:${item.color}"></span></button>`).join('')}</div>
        </section>
        <section class="flex flex-col gap-2"><div class="text-label-sm font-bold">SELECT FACE ARCHITECTURE</div>
          <div class="grid grid-cols-1 gap-1.5">${faceNames.map((name, index) => `<button type="button" data-pick-face="${index}" class="eb-pill px-3 py-2 text-left text-label-lg">${index + 1}. ${name}</button>`).join('')}</div>
        </section>
        <section class="eb-pill p-3 flex flex-col gap-2"><div class="text-label-sm font-bold">TEST ANIMATION</div><div class="grid grid-cols-2 gap-2"><button type="button" id="testSpeakBtn" class="eb-action px-3 py-2 text-label-lg">Test Speaking</button><button type="button" id="testBlinkBtn" class="eb-pill px-3 py-2 text-label-lg">Test Blink</button></div></section>`;
      drawerBody.querySelectorAll('[data-pick-theme]').forEach((button) => button.addEventListener('click', () => applyTheme(button.dataset.pickTheme)));
      drawerBody.querySelectorAll('[data-pick-face]').forEach((button) => button.addEventListener('click', () => setFace(button.dataset.pickFace)));
      byId('testSpeakBtn').addEventListener('click', () => speechBridge.play('Hello. I am TIYO. This is a system speaker test.'));
      byId('testBlinkBtn').addEventListener('click', () => { state.isBlinking = true; renderBot(); setTimeout(() => { state.isBlinking = false; renderBot(); }, 180); });
    } else if (panel === 'emotion') {
      drawerBody.innerHTML = `
        <div class="eb-pill p-3 flex items-center justify-between"><span class="text-label-lg font-medium">Emotion mode</span><button id="drawerAutoBtn" type="button" class="eb-action px-3 py-1 rounded-full text-label-sm">${state.autoMood ? 'AUTO' : 'MANUAL'}</button></div>
        <p class="text-body-sm opacity-65">AUTO changes the face using the emotion returned by local AI. MANUAL keeps your selected expression until you change it.</p>
        <div class="grid grid-cols-2 gap-2">${EMOTIONS.map((emotion) => `<button type="button" data-pick-emo="${emotion}" class="eb-pill p-3 text-label-lg font-bold capitalize">${emotion}</button>`).join('')}</div>`;
      byId('drawerAutoBtn').addEventListener('click', () => { state.autoMood = !state.autoMood; persistSettings(); updateEmotionPill(); refreshOpenPanelSelection(); syncRobot(); });
      drawerBody.querySelectorAll('[data-pick-emo]').forEach((button) => button.addEventListener('click', () => setEmotion(button.dataset.pickEmo)));
    } else if (panel === 'robot-control' || panel === 'serial-monitor') {
      drawerBody.innerHTML = `
        <div class="eb-pill p-3 flex items-center justify-between gap-3"><div><div class="text-label-lg font-semibold">ESP32 DevKit V1</div><div class="text-body-sm opacity-65">IP: <span data-device-ip>Checking…</span></div></div><span data-device-status class="text-label-sm font-bold">Checking…</span></div>
        <div class="eb-pill p-3 flex flex-col gap-2"><div class="flex justify-between text-label-sm font-bold"><span>128×64 MONOCHROME OLED PREVIEW</span><span>SSD1306</span></div><svg id="drawerOledSvg" viewBox="0 0 128 64" class="w-full h-32 rounded-sm bg-black"></svg><p class="text-body-sm opacity-60">The physical display is monochrome. It mirrors the selected face architecture and emotion using white pixels.</p></div>
        <div class="eb-pill p-3 flex flex-col gap-2"><div class="flex justify-between"><label for="oledBrightness" class="text-label-lg">OLED brightness</label><strong id="oledBrightnessValue">${state.oledBrightness}%</strong></div><input id="oledBrightness" type="range" min="0" max="100" value="${state.oledBrightness}"/><div class="flex items-center justify-between"><span class="text-label-lg">OLED synchronization</span><button id="oledSyncToggle" type="button" class="eb-action px-3 py-1 text-label-sm">${state.oledSync ? 'ON' : 'OFF'}</button></div></div>
        <div class="grid grid-cols-2 gap-2"><button id="testOledBtn" type="button" class="eb-action px-3 py-2 text-label-lg">Test OLED</button><button id="refreshRobotBtn" type="button" class="eb-pill px-3 py-2 text-label-lg">Refresh status</button></div>
        <div class="grid grid-cols-3 gap-1.5">${['left', 'up', 'center', 'down', 'right'].map((direction) => `<button type="button" data-pick-gaze="${direction}" class="eb-pill py-2 text-label-sm capitalize">${direction}</button>`).join('')}</div>
        <div class="text-body-sm opacity-70" data-flask-status>Checking Flask API…</div><div class="text-body-sm opacity-70" data-ollama-status>Checking Ollama…</div><div class="text-body-sm opacity-70" data-sync-result>Waiting for synchronization…</div>
        <section id="serialMonitorPanel" class="eb-pill p-3 flex flex-col gap-3">
          <div class="flex items-center justify-between gap-2"><div><div class="text-label-sm font-bold">USB SERIAL MONITOR</div><p class="text-body-sm opacity-65">Connect the ESP32 DevKit or Arduino Uno USB cable. Close Arduino IDE Serial Monitor before connecting here.</p></div><button id="serialMonitorToggle" type="button" class="eb-action px-3 py-2 text-label-sm">${state.serialMonitorEnabled ? 'Serial Monitor ON' : 'Serial Monitor OFF'}</button></div>
          <div class="grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-2"><select id="serialPortSelect" class="eb-pill p-2 text-label-sm"><option value="">Select USB serial port…</option></select><button id="serialRefreshPortsBtn" type="button" class="eb-pill px-3 py-2 text-label-sm">Refresh ports</button></div>
          <div class="grid grid-cols-2 gap-2"><select id="serialBaudSelect" class="eb-pill p-2 text-label-sm"><option>9600</option><option>19200</option><option>38400</option><option>57600</option><option selected>115200</option><option>230400</option></select><button id="serialConnectBtn" type="button" class="eb-action px-3 py-2 text-label-sm">Connect USB</button></div>
          <div class="flex items-center justify-between gap-2"><span id="serialStatusLabel" class="text-label-sm text-amber-400">Serial monitor disabled</span><button id="serialDisconnectBtn" type="button" class="eb-pill px-3 py-1.5 text-label-sm">Disconnect</button></div>
          <div class="grid grid-cols-3 gap-1.5">${[['1','Happy'],['2','Happy'],['3','Neutral'],['4','Love'],['5','Sad'],['6','Angry'],['HELP','Help']].map(([cmd,label]) => `<button type="button" data-serial-command="${cmd}" class="eb-pill py-2 text-label-sm">${cmd} · ${label}</button>`).join('')}</div>
          <form id="serialCommandForm" class="grid grid-cols-[1fr_auto] gap-2"><input id="serialCommandInput" class="eb-pill min-w-0 p-2 text-label-sm" inputmode="numeric" maxlength="4" placeholder="1–6 or HELP"/><button type="submit" class="eb-action px-3 py-2 text-label-sm">Send</button></form>
          <div class="flex items-center justify-between"><span class="text-label-sm font-bold">LIVE RX / TX LOG</span><button id="serialClearLogBtn" type="button" class="eb-pill px-2 py-1 text-label-sm">Clear log</button></div>
          <pre id="serialConsoleLog" class="serial-console-log rounded-lg p-3 text-xs overflow-auto" aria-live="polite">TIYO Serial Monitor ready. Enable it and connect a board.</pre>
          <p class="text-body-sm opacity-65">Command map: 1 = Happy, 2 = Happy, 3 = Neutral, 4 = Love, 5 = Sad, 6 = Angry. Commands are sent as ASCII text followed by newline. Type HELP for the firmware command list.</p>
        </section>`;
      renderBot();
      byId('oledBrightness').addEventListener('input', (event) => { state.oledBrightness = Number(event.target.value); byId('oledBrightnessValue').textContent = `${state.oledBrightness}%`; persistSettings(); syncRobot(); });
      byId('oledSyncToggle').addEventListener('click', () => { state.oledSync = !state.oledSync; byId('oledSyncToggle').textContent = state.oledSync ? 'ON' : 'OFF'; persistSettings(); syncRobot(); });
      byId('testOledBtn').addEventListener('click', async () => { try { await requestJSON('/robot/test', { method: 'POST', body: JSON.stringify({ duration_ms: 3500 }) }); const result = drawerBody.querySelector('[data-sync-result]'); if (result) result.textContent = 'OLED test command sent. Check the physical display.'; } catch (error) { alert(`OLED test failed: ${error.message}`); } });
      byId('refreshRobotBtn').addEventListener('click', refreshHealth);
      drawerBody.querySelectorAll('[data-pick-gaze]').forEach((button) => button.addEventListener('click', () => { state.gaze = button.dataset.pickGaze; renderBot(); syncRobot(); }));
      byId('serialMonitorToggle').addEventListener('click', () => setSerialMonitorEnabled(!state.serialMonitorEnabled));
      byId('serialRefreshPortsBtn').addEventListener('click', refreshSerialPorts);
      byId('serialConnectBtn').addEventListener('click', connectSerialPort);
      byId('serialDisconnectBtn').addEventListener('click', () => disconnectSerialPort(false));
      byId('serialClearLogBtn').addEventListener('click', () => { if (byId('serialConsoleLog')) byId('serialConsoleLog').textContent = ''; });
      byId('serialCommandForm').addEventListener('submit', (event) => { event.preventDefault(); sendSerialCommand(byId('serialCommandInput').value); });
      drawerBody.querySelectorAll('[data-serial-command]').forEach((button) => button.addEventListener('click', () => sendSerialCommand(button.dataset.serialCommand)));
      refreshSerialPorts();
      refreshSerialStatus().then((status) => { if (status?.connected) startSerialPolling(); });
      if (panel === 'serial-monitor') drawerBody.querySelector('#serialMonitorPanel')?.scrollIntoView({ block: 'start' });
      refreshHealth();
    } else if (panel === 'voice') {
      drawerBody.innerHTML = `
        <p class="text-body-sm opacity-70">Push-to-talk records from your laptop microphone and sends the recording only to this local Flask server. whisper.cpp transcribes locally (English or Tamil). TIYO generates WAV speech locally with Flask + eSpeak NG and plays it through the laptop audio output when Speaker is ON.</p>
        <div class="grid grid-cols-2 gap-2"><button id="langEnBtn" class="eb-pill p-3 text-label-lg">English</button><button id="langTaBtn" class="eb-pill p-3 text-label-lg">தமிழ்</button></div>
        <div class="eb-pill p-3 flex items-center justify-between"><span class="text-label-lg">System speaker output</span><button id="drawerAutoSpeak" type="button" class="eb-action px-3 py-1 text-label-sm">${state.speakerEnabled ? 'ON' : 'OFF'}</button></div>
        <div class="eb-pill p-3 flex flex-col gap-2"><div class="flex justify-between"><label for="voiceRate" class="text-label-lg">Speech speed</label><strong id="voiceRateValue">${Number(state.voiceRate).toFixed(1)}×</strong></div><input id="voiceRate" type="range" min="0.7" max="1.3" step="0.1" value="${state.voiceRate}"/><div class="flex justify-between"><label for="voiceVolume" class="text-label-lg">Volume</label><strong id="voiceVolumeValue">${Math.round(state.voiceVolume * 100)}%</strong></div><input id="voiceVolume" type="range" min="0" max="1" step="0.05" value="${state.voiceVolume}"/></div>
        <div class="grid grid-cols-3 gap-2"><button id="voiceTestBtn" type="button" class="eb-action px-3 py-2 text-label-lg">Test voice</button><button id="voiceStopBtn" type="button" class="eb-pill px-3 py-2 text-label-lg">Stop voice</button><button id="voiceRetryBtn" type="button" class="eb-pill px-3 py-2 text-label-lg">Retry audio</button></div><p id="voicePlaybackStatus" class="eb-pill p-2 text-body-sm" role="status" aria-live="polite">Checking local speech engine…</p>`;
      byId('langEnBtn').addEventListener('click', () => { state.lang = 'en'; persistSettings(); });
      byId('langTaBtn').addEventListener('click', () => { state.lang = 'ta'; persistSettings(); });
      byId('drawerAutoSpeak').addEventListener('click', () => setSpeakerEnabled(!state.speakerEnabled));
      byId('voiceRate').addEventListener('input', (event) => { state.voiceRate = Number(event.target.value); byId('voiceRateValue').textContent = `${state.voiceRate.toFixed(1)}×`; persistSettings(); });
      byId('voiceVolume').addEventListener('input', (event) => { state.voiceVolume = Number(event.target.value); byId('voiceVolumeValue').textContent = `${Math.round(state.voiceVolume * 100)}%`; persistSettings(); });
      byId('voiceTestBtn').addEventListener('click', () => speechBridge.play(state.lang === 'ta' ? 'வணக்கம்! நான் டியோ.' : 'Hello! I am TIYO Bot. Voice test is working.'));
      byId('voiceStopBtn').addEventListener('click', () => speechBridge.stop());
      byId('voiceRetryBtn').addEventListener('click', async () => {
        await checkTtsHealth();
        if (ttsEngineReady) setVoicePlaybackStatus('Audio service is ready. Press Test voice.');
      });
      checkTtsHealth();
    } else if (panel === 'memory') {
      drawerBody.innerHTML = `<p class="text-body-sm opacity-70">Memories are stored locally in the Flask SQLite database. No Supabase or cloud vector database is used.</p><form id="memoryForm" class="flex flex-col gap-2"><textarea id="memoryInput" rows="3" class="eb-pill p-3 w-full" placeholder="Example: I am building an ESP32-based TIYO…"></textarea><button class="eb-action px-3 py-2 text-label-lg" type="submit">Save memory</button></form><div id="memoryList" class="flex flex-col gap-2"></div>`;
      byId('memoryForm').addEventListener('submit', async (event) => { event.preventDefault(); const fact = byId('memoryInput').value.trim(); if (!fact) return; try { await requestJSON('/memory', { method: 'POST', body: JSON.stringify({ fact }) }); byId('memoryInput').value = ''; loadMemoryPanel(); } catch (error) { alert(error.message); } });
      loadMemoryPanel();
    } else if (panel === 'reminders') {
      drawerBody.innerHTML = `<p class="text-body-sm opacity-70">Reminders are stored in this browser on this computer.</p><form id="reminderForm" class="flex flex-col gap-2"><input id="reminderText" class="eb-pill p-3 w-full" placeholder="Reminder title" required/><input id="reminderWhen" type="datetime-local" class="eb-pill p-3 w-full" required/><button type="submit" class="eb-action px-3 py-2 text-label-lg">Add reminder</button></form><div id="reminderList" class="flex flex-col gap-2"></div>`;
      byId('reminderForm').addEventListener('submit', (event) => { event.preventDefault(); const text = byId('reminderText').value.trim(); const when = byId('reminderWhen').value; if (!text || !when) return; const items = getReminders(); items.push({ id: crypto.randomUUID?.() || String(Date.now()), text, when }); saveReminders(items); byId('reminderText').value = ''; renderReminders(); });
      renderReminders();
    } else if (panel === 'weather') {
      drawerBody.innerHTML = `<p class="text-body-sm opacity-70">Current weather uses Open-Meteo through the local Flask backend. The Use my location button asks for browser location permission and sends coordinates only to the local Flask server for weather lookup. Temperature and humidity are also sent to the ESP32 OLED footer. Internet access is required; no API key is needed.</p><form id="weatherForm" class="flex gap-2"><input id="weatherCity" class="eb-pill p-3 flex-1 min-w-0" value="${escapeHTML(state.weatherCity || 'Pollachi')}" placeholder="Enter city"/><button class="eb-action px-3 py-2 text-label-lg" type="submit">Search</button></form><div id="weatherResult" class="eb-pill p-4 text-body-md">${state.weather?.valid ? '' : 'Search for a city to view current weather.'}</div><div class="grid grid-cols-2 gap-2"><button id="weatherRefreshPanelBtn" type="button" class="eb-pill px-3 py-2 text-label-sm">Refresh weather</button><button id="weatherUseLocationPanelBtn" type="button" class="eb-action px-3 py-2 text-label-sm">Use my location</button></div>`;
      if (state.weather?.valid) renderWeather(state.weather);
      byId('weatherForm').addEventListener('submit', async (event) => { event.preventDefault(); await loadWeather(byId('weatherCity').value); });
      byId('weatherRefreshPanelBtn').addEventListener('click', () => state.location?.enabled ? useCurrentLocation() : loadWeather(state.weatherCity));
      byId('weatherUseLocationPanelBtn').addEventListener('click', () => useCurrentLocation());
    } else if (panel === 'settings') {
      drawerBody.innerHTML = `
        <form id="settingsForm" class="flex flex-col gap-3">
          <section class="eb-pill p-3 flex flex-col gap-2"><div class="text-label-sm font-bold">PROFILE</div><label class="text-label-lg" for="settingsName">Display name</label><input id="settingsName" class="eb-pill p-2 w-full" value="${escapeHTML(state.userName)}" maxlength="48"/><label class="text-label-lg" for="settingsPersonality">AI personality</label><select id="settingsPersonality" class="eb-pill p-2 w-full">${personalities.map((name) => `<option ${name === state.personality ? 'selected' : ''}>${name}</option>`).join('')}</select></section>
          <section class="eb-pill p-3 flex flex-col gap-2"><div class="text-label-sm font-bold">APPEARANCE</div><label class="text-label-lg" for="settingsTheme">Theme</label><select id="settingsTheme" class="eb-pill p-2 w-full">${themes.map((item) => `<option value="${item.id}" ${item.id === state.theme ? 'selected' : ''}>${item.name}</option>`).join('')}</select><label class="text-label-lg" for="settingsPolarity">Colour mode</label><select id="settingsPolarity" class="eb-pill p-2 w-full"><option value="dark" ${state.polarity === 'dark' ? 'selected' : ''}>Dark</option><option value="light" ${state.polarity === 'light' ? 'selected' : ''}>Light</option></select></section>
          <section class="eb-pill p-3 flex flex-col gap-2"><div class="text-label-sm font-bold">VOICE & LANGUAGE</div><select id="settingsLanguage" class="eb-pill p-2 w-full"><option value="en" ${state.lang === 'en' ? 'selected' : ''}>English</option><option value="ta" ${state.lang === 'ta' ? 'selected' : ''}>தமிழ்</option></select><label class="flex items-center justify-between text-label-lg"><span>System speaker ON/OFF</span><input id="settingsSpeakerEnabled" type="checkbox" ${state.speakerEnabled ? 'checked' : ''}/></label></section>
          <section class="eb-pill p-3 flex flex-col gap-2"><div class="text-label-sm font-bold">HARDWARE</div><label class="flex items-center justify-between text-label-lg"><span>Synchronize ESP32 OLED</span><input id="settingsOledSync" type="checkbox" ${state.oledSync ? 'checked' : ''}/></label><label class="flex items-center justify-between text-label-lg"><span>Let camera update robot emotion</span><input id="settingsCameraFollow" type="checkbox" ${state.cameraAutoFollow ? 'checked' : ''}/></label><label class="flex items-center justify-between text-label-lg"><span>Enable USB Serial Monitor</span><input id="settingsSerialEnabled" type="checkbox" ${state.serialMonitorEnabled ? 'checked' : ''}/></label><label for="settingsBrightness" class="text-label-lg">OLED brightness (${state.oledBrightness}%)</label><input id="settingsBrightness" type="range" min="0" max="100" value="${state.oledBrightness}"/></section>
          <button type="submit" class="eb-action px-3 py-3 text-label-lg">Save settings</button><p id="settingsSaved" class="text-body-sm opacity-70" aria-live="polite"></p>
        </form>
        <div class="eb-pill p-3 flex flex-col gap-2"><div class="text-label-sm font-bold">LOCAL DATA</div><button id="clearChatBtn" type="button" class="eb-pill p-2 text-label-lg">Clear conversation history</button><button id="resetSettingsBtn" type="button" class="eb-pill p-2 text-label-lg">Reset preferences</button></div>`;
      byId('settingsForm').addEventListener('submit', (event) => {
        event.preventDefault();
        state.userName = byId('settingsName').value.trim() || 'User';
        state.personality = byId('settingsPersonality').value;
        state.lang = byId('settingsLanguage').value;
        setSpeakerEnabled(byId('settingsSpeakerEnabled').checked);
        state.oledSync = byId('settingsOledSync').checked;
        const serialEnabledFromSettings = byId('settingsSerialEnabled').checked;
        state.cameraAutoFollow = byId('settingsCameraFollow').checked;
        if (state.cameraAutoFollow) state.autoMood = true;
        state.oledBrightness = Number(byId('settingsBrightness').value);
        state.polarity = byId('settingsPolarity').value;
        const selectedTheme = byId('settingsTheme').value;
        state.theme = selectedTheme;
        applyTheme(selectedTheme);
        applyPolarity();
        updateEmotionPill();
        persistSettings();
        setSerialMonitorEnabled(serialEnabledFromSettings);
        syncRobot();
        const greeting = root.querySelector('main h1 span');
        if (greeting) greeting.textContent = `${state.userName}!`;
        byId('settingsSaved').textContent = 'Settings saved on this device.';
      });
      byId('clearChatBtn').addEventListener('click', async () => { if (!confirm('Clear all local conversation history?')) return; try { await requestJSON('/chat/history', { method: 'DELETE' }); thread.innerHTML = ''; appendMessage('assistant', 'Conversation history cleared.'); } catch (error) { alert(error.message); } });
      byId('resetSettingsBtn').addEventListener('click', () => { if (!confirm('Reset TIYO preferences to defaults?')) return; localStorage.removeItem(STORAGE_KEY); localStorage.removeItem(LEGACY_STORAGE_KEY); location.reload(); });
    } else if (panel === 'manual') {
      drawerBody.innerHTML = `
        <div class="eb-pill p-3"><h3 class="eb-head text-title-md font-bold mb-2">1. Start TIYO</h3><p class="text-body-sm">Start Ollama, start the Flask backend, then start the React dashboard. Keep the Flask terminal running while using the dashboard.</p><pre class="text-label-sm mt-2 whitespace-pre-wrap">cd backend\nsource .venv/bin/activate\npython app.py\n\n# another terminal\ncd frontend\nnpm run dev -- --host 0.0.0.0</pre></div>
        <div class="eb-pill p-3"><h3 class="eb-head text-title-md font-bold mb-2">2. Change the robot face</h3><p class="text-body-sm">Open Face Studio. Select one of five themes and one of five face architectures. Use Emotion Control to select Happy, Sad, Angry or Neutral. AUTO lets local AI replies change the expression; MANUAL keeps your choice.</p></div>
        <div class="eb-pill p-3"><h3 class="eb-head text-title-md font-bold mb-2">3. Connect SSD1306 OLED</h3><p class="text-body-sm">OLED GND → ESP32 GND; VCC → 3V3; SCL → GPIO 22; SDA → GPIO 21. Upload hardware/tiyo_esp32_oled.ino after setting Wi-Fi credentials and the computer's LAN IP.</p></div>
        <div class="eb-pill p-3"><h3 class="eb-head text-title-md font-bold mb-2">4. OLED synchronization</h3><p class="text-body-sm">ESP32 and computer must use the same Wi-Fi network. Flask must listen on port 5000. In Robot Control, check the ESP32 status and send an OLED test. The ESP32 polls Flask and draws the selected monochrome face.</p></div>
        <div class="eb-pill p-3"><h3 class="eb-head text-title-md font-bold mb-2">5. Live camera expression detection</h3><p class="text-body-sm">Open Live Camera from the sidebar or dashboard quick actions. Allow webcam access, then wait for the local Tiny Face Detector and expression model to load. In AUTO mode with Camera emotion follow ON, a stable detected Happy, Sad, Angry or Neutral expression updates the dashboard and OLED. Stop the camera when finished. The face-expression model runs in the browser. A reduced-size frame is also sent only to the local Flask server for OpenCV face-count verification; no cloud upload occurs.</p><pre class="text-label-sm mt-2 whitespace-pre-wrap">cd frontend
npm install
npm run download:camera-models
npm run dev</pre></div>
        <div class="eb-pill p-3"><h3 class="eb-head text-title-md font-bold mb-2">6. Speaker and weather</h3><p class="text-body-sm">Use the Speaker ON/OFF switch in the top dashboard bar or Voice Settings. ON uses the laptop system speech engine; OFF cancels and mutes TIYO speech. Press Use my location and grant browser location access, or search a city. Temperature and humidity remain visible on the dashboard and are cached in Flask SQLite for the OLED weather footer.</p></div><div class="eb-pill p-3"><h3 class="eb-head text-title-md font-bold mb-2">7. USB Serial Monitor</h3><p class="text-body-sm">Open Robot Control or Serial Monitor. Enable the serial monitor, refresh ports, select the board port, choose 115200 baud and connect. Close Arduino IDE Serial Monitor first. Commands: 1 Happy, 2 Happy, 3 Neutral, 4 Love, 5 Sad, 6 Angry. The ESP32 firmware supports both USB commands and Wi-Fi dashboard synchronization. The Arduino Uno sketch is serial-only.</p></div><div class="eb-pill p-3"><h3 class="eb-head text-title-md font-bold mb-2">8. Local AI and memory</h3><p class="text-body-sm">Ollama provides local chat. Flask stores chat history and saved memory facts in backend/tiyo.db (SQLite). No Supabase account, paid AI API or cloud vector database is required.</p></div>
        <div class="eb-pill p-3"><h3 class="eb-head text-title-md font-bold mb-2">Troubleshooting</h3><ul class="list-disc pl-5 text-body-sm space-y-1"><li>Chat fails: check Ollama is running and the model llama3.2:3b is downloaded.</li><li>Dashboard cannot connect: keep Flask on port 5000 and use the Vite proxy.</li><li>ESP32 offline: check Wi-Fi credentials, computer LAN IP, firewall and shared network.</li><li>OLED blank: check 3V3/GND/SDA/SCL wiring and I²C address 0x3C.</li><li>Camera unavailable: use localhost or HTTPS, allow camera permission, then run npm run download:camera-models from frontend.</li><li>Camera shows video but no expression: install the local model files and restart Vite.</li><li>Voice unavailable: allow microphone permission in site settings; run ./setup-ubuntu.sh to build whisper.cpp and download its multilingual base model. The first setup needs internet.</li><li>Serial monitor cannot connect: enable it in Settings, select the USB port, close Arduino IDE Serial Monitor, and add your user to the dialout group.</li></ul></div>`;
    }
    refreshOpenPanelSelection();
  }

  // Apply the selected saved appearance before the first SVG render.
  document.documentElement.setAttribute('data-theme', state.theme);
  document.documentElement.setAttribute('data-color-mode', state.polarity);
  updateEmotionPill();
  applyPolarity();

  // Natural blinking and idle animation.
  blinkTimer = setInterval(() => {
    state.isBlinking = true;
    renderBot();
    setTimeout(() => { state.isBlinking = false; renderBot(); }, 140);
  }, 3600);

  // Primary chat composer and suggested prompts.
  byId('composerForm').addEventListener('submit', (event) => {
    event.preventDefault();
    const input = byId('composerInput');
    const message = input.value;
    input.value = '';
    sendMessage(message);
  });
  root.querySelectorAll('.suggestion-btn').forEach((button) => button.addEventListener('click', () => sendMessage(button.dataset.msg)));
  byId('micBtn').addEventListener('click', startVoiceInput);
  byId('stopBtn').addEventListener('click', () => speechBridge.stop());
  byId('speakerToggleBtn')?.addEventListener('click', () => setSpeakerEnabled(!state.speakerEnabled));
  setSpeakerEnabled(state.speakerEnabled);
  checkTtsHealth();
  byId('dashboardWeatherForm')?.addEventListener('submit', async (event) => { event.preventDefault(); await loadWeather(byId('dashboardWeatherCity').value); });
  byId('weatherRefreshBtn')?.addEventListener('click', () => state.location?.enabled ? useCurrentLocation() : loadWeather(state.weatherCity));
  byId('useLocationBtn')?.addEventListener('click', () => useCurrentLocation());
  [byId('cameraShortcutBtn'), byId('quickCameraBtn')].filter(Boolean).forEach((button) => button.addEventListener('click', () => {
    if (cameraPanelOpen) { byId('cameraPanel').classList.remove('hidden'); byId('cameraPanel').scrollIntoView({ behavior: 'smooth', block: 'center' }); }
    else toggleCameraPanel();
  }));
  byId('closeCameraPanelBtn')?.addEventListener('click', () => { cameraPanelOpen = true; toggleCameraPanel(); });
  byId('startCameraBtn')?.addEventListener('click', startCamera);
  byId('retryCameraModelsBtn')?.addEventListener('click', retryCameraModels);
  byId('stopCameraBtn')?.addEventListener('click', stopCamera);
  byId('cameraHelpBtn')?.addEventListener('click', () => {
    setCameraStatus('PERMISSION HELP', 'In Brave/Chrome: click the site controls icon immediately left of the current localhost address → Site settings → Camera → Allow. Then reload the page and press Start live camera. Close other apps using the webcam.', false);
  });
  byId('captureCameraBtn')?.addEventListener('click', captureCameraSnapshot);
  byId('flipCameraBtn')?.addEventListener('click', toggleCameraMirror);
  byId('cameraDetectionToggleBtn')?.addEventListener('click', toggleCameraDetection);
  byId('cameraFollowToggleBtn')?.addEventListener('click', toggleCameraFollow);
  if (byId('cameraDetectionToggleBtn')) byId('cameraDetectionToggleBtn').textContent = state.cameraDetectionEnabled ? 'Pause detection' : 'Resume detection';
  if (byId('cameraFollowToggleBtn')) byId('cameraFollowToggleBtn').textContent = `Camera emotion follow: ${state.cameraAutoFollow ? 'ON' : 'OFF'}`;
  byId('cameraStage')?.classList.toggle('camera-mirrored', state.cameraFlip);
  if (byId('flipCameraBtn')) byId('flipCameraBtn').textContent = state.cameraFlip ? 'Unmirror view' : 'Mirror view';
  byId('quickFaceBtn')?.addEventListener('click', () => openDrawer('face-studio'));
  byId('quickEmotionBtn')?.addEventListener('click', () => openDrawer('emotion'));
  byId('quickRobotBtn')?.addEventListener('click', () => openDrawer('robot-control'));
  byId('quickSettingsBtn')?.addEventListener('click', () => openDrawer('settings'));
  byId('quickManualBtn')?.addEventListener('click', () => openDrawer('manual'));

  // Drawer and navigation controls.
  byId('closeDrawerBtn').addEventListener('click', () => drawer.classList.add('hidden'));
  byId('openControlDrawerBtn').addEventListener('click', () => openDrawer('robot-control'));
  byId('themeShortcutBtn').addEventListener('click', () => openDrawer('face-studio'));
  byId('polarityToggleBtn').addEventListener('click', () => { state.polarity = state.polarity === 'dark' ? 'light' : 'dark'; applyPolarity(); });
  root.querySelectorAll('.toolbar-btn').forEach((button) => button.addEventListener('click', () => openDrawer(button.dataset.panel)));
  root.querySelectorAll('.nav-btn').forEach((button) => button.addEventListener('click', () => {
    root.querySelectorAll('.nav-btn').forEach((item) => { item.style.background = 'transparent'; item.style.color = 'var(--eb-text)'; });
    button.style.background = 'var(--eb-accent)';
    button.style.color = 'var(--eb-on-accent)';
    const view = button.dataset.view;
    if (view === 'chat' || view === 'dashboard') drawer.classList.add('hidden');
    else if (view === 'camera') { drawer.classList.add('hidden'); if (!cameraPanelOpen) toggleCameraPanel(); else byId('cameraPanel').scrollIntoView({ behavior: 'smooth', block: 'center' }); }
    else openDrawer(view);
    byId('sideNav').classList.add('hidden');
  }));
  byId('collapseBtn').addEventListener('click', () => {
    state.collapsed = !state.collapsed;
    const sidebar = byId('sidebar');
    sidebar.classList.toggle('lg:w-56', !state.collapsed);
    sidebar.classList.toggle('lg:w-16', state.collapsed);
    root.querySelectorAll('.side-text').forEach((element) => element.classList.toggle('hidden', state.collapsed));
    byId('collapseIcon').textContent = state.collapsed ? 'chevron_right' : 'chevron_left';
  });
  byId('mobileNavBtn').addEventListener('click', () => byId('sideNav').classList.toggle('hidden'));

  // Restore the last backend weather snapshot so the dashboard and OLED retain temp/humidity offline.
  async function restoreBackendState() {
    try {
      const remote = await requestJSON('/robot/state');
      if (remote.weather?.valid) { state.weather = remote.weather; renderWeather(remote.weather); }
      if (remote.location?.enabled && !state.location?.enabled) state.location = remote.location;
      syncRobot();
    } catch { /* backend not ready yet; the normal health retry will report this */ }
  }

  // Restore saved preferences and bring the OLED into sync after the backend starts.
  const greeting = root.querySelector('main h1 span');
  if (greeting) greeting.textContent = `${state.userName}!`;
  applyTheme(state.theme);
  setFace(state.faceIndex);
  setEmotion(state.emotion, true);
  syncRobot();
  if (state.serialMonitorEnabled) {
    requestJSON('/serial/enable', { method: 'POST', body: JSON.stringify({ enabled: true }) }).catch(() => {});
  }
  refreshHealth();
  refreshRobotStatus();
  loadChatHistory();
  (async () => {
    await restoreBackendState();
    // Render any device-local cached weather immediately, even before a network refresh.
    // This keeps the dashboard useful while Flask/Open-Meteo is temporarily unavailable.
    if (state.weather?.valid) renderWeather(state.weather);
    if (state.location?.enabled && Number.isFinite(Number(state.location.latitude)) && Number.isFinite(Number(state.location.longitude))) {
      // The user previously enabled location; ask the browser for a fresh fix without a new user-visible prompt.
      useCurrentLocation(true);
    } else {
      if (state.weather?.valid) renderWeather(state.weather);
      // Refresh the saved city in the background; a failure leaves cached values visible.
      loadWeather(state.weatherCity);
    }
  })();
  healthTimer = setInterval(refreshHealth, 10000);
  ttsHealthTimer = setInterval(() => { if (!ttsEngineReady) checkTtsHealth(); }, 10000);
  robotStatusTimer = setInterval(refreshRobotStatus, 700);
  weatherTimer = setInterval(() => {
    if (state.location?.enabled && Number.isFinite(Number(state.location.latitude)) && Number.isFinite(Number(state.location.longitude))) {
      useCurrentLocation(true);
    } else loadWeather(state.weatherCity);
  }, 15 * 60 * 1000);

  return () => {
    clearInterval(blinkTimer);
    clearInterval(healthTimer);
    clearInterval(ttsHealthTimer);
    clearInterval(weatherTimer);
    clearInterval(robotStatusTimer);
    if (serialPollingTimer) clearInterval(serialPollingTimer);
    if (robotSyncTimer) clearTimeout(robotSyncTimer);
    clearInterval(speechAmplitudeTimer);
    if (recognition) recognition.stop();
    if (mediaRecorder && mediaRecorder.state === 'recording') mediaRecorder.stop();
    microphoneStream?.getTracks().forEach((track) => track.stop());
    stopCamera();
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  };
}
