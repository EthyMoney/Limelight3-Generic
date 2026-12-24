'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');

const CONFIG_PATH = path.join(__dirname, 'config.json');
const PWM_CHIP = '/sys/class/pwm/pwmchip0';
const LED_BASE = '/sys/class/leds';

const VALID_RESOLUTIONS = new Set(['640x480', '1296x972', '1920x1080', '2592x1944']);
const MAX_FPS_BY_RES = {
  '640x480': 60,
  '1296x972': 46,
  '1920x1080': 30,
  '2592x1944': 15,
};
const VALID_AWB = new Set(['auto', 'incandescent', 'tungsten', 'fluorescent', 'indoor', 'daylight', 'cloudy', 'custom']);
const VALID_DENOISE = new Set(['auto', 'off', 'cdn_off', 'cdn_fast', 'cdn_hq']);
const VALID_METERING = new Set(['centre', 'spot', 'average']);
const VALID_FLICKER = new Set(['off', '50hz', '60hz']);
const VALID_STATUS_MODES = new Set(['off', 'on', 'slow', 'fast', 'heartbeat', 'mmc0', 'cpu', 'eth-link', 'eth-act', 'eth-link-act']);
const VALID_XHAIR_STYLES = new Set(['ring', 'cross', 'dot']);

const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

const DEFAULT_PROFILES = {
  'Driver Viewfinder': {
    camera: {
      resolution: '640x480', framerate: 30, quality: 80, exposureMode: 'auto', ev: 0,
      shutter: 10000, gain: 2, awb: 'auto', awbRed: 1.5, awbBlue: 1.5,
      brightness: 0, contrast: 1, saturation: 1, sharpness: 1,
      hflip: false, vflip: false, rotation: 0, denoise: 'auto',
      metering: 'centre', flicker: 'off', zoom: 1, panX: 0, panY: 0,
    },
    illumination: { mode: 'off', linked: true, brightness: 30, bank0: 30, bank1: 30, frequency: 1000, blinkMs: 250 },
    crosshair: { enabled: false, x: 0, y: 0, style: 'ring' },
  },
  'AprilTag (Low Exp)': {
    camera: {
      resolution: '1296x972', framerate: 30, quality: 80, exposureMode: 'manual', ev: 0,
      shutter: 3000, gain: 2, awb: 'auto', awbRed: 1.5, awbBlue: 1.5,
      brightness: 0, contrast: 1.15, saturation: 1, sharpness: 1.2,
      hflip: false, vflip: false, rotation: 0, denoise: 'cdn_off',
      metering: 'centre', flicker: 'off', zoom: 1, panX: 0, panY: 0,
    },
    illumination: { mode: 'off', linked: true, brightness: 30, bank0: 30, bank1: 30, frequency: 1000, blinkMs: 250 },
    crosshair: { enabled: true, x: 0, y: 0, style: 'ring' },
  },
  'Retroreflective (Green LED)': {
    camera: {
      resolution: '640x480', framerate: 60, quality: 75, exposureMode: 'manual', ev: 0,
      shutter: 800, gain: 1, awb: 'custom', awbRed: 1.0, awbBlue: 1.0,
      brightness: 0, contrast: 1.2, saturation: 1, sharpness: 1,
      hflip: false, vflip: false, rotation: 0, denoise: 'off',
      metering: 'centre', flicker: 'off', zoom: 1, panX: 0, panY: 0,
    },
    illumination: { mode: 'on', linked: true, brightness: 40, bank0: 40, bank1: 40, frequency: 1000, blinkMs: 250 },
    crosshair: { enabled: true, x: 0, y: 0, style: 'cross' },
  },
};

const DEFAULT_CONFIG = {
  illumination: {
    mode: 'off',       // off | on | blink | breathe
    linked: true,      // true = bank0 and bank1 mirror brightness
    brightness: 30,    // 0..100 master
    bank0: 30,         // GPIO 18 (PWM0)
    bank1: 30,         // GPIO 13 (PWM1)
    frequency: 1000,   // Hz (200..25000)
    blinkMs: 250,      // half-period ms (50..2000)
    breatheMs: 2500,   // full breath cycle ms (600..8000)
  },
  statusLeds: {
    green: 'off',      // GPIO 5 -> ll-green
    yellow: 'off',     // GPIO 4 -> ll-yellow
  },
  camera: {
    resolution: '640x480',
    framerate: 30,
    quality: 80,
    exposureMode: 'auto', // auto | manual
    shutter: 10000,       // us (100..200000)
    gain: 2,              // 1..16
    ev: 0,                // -4..4
    awb: 'auto',
    awbRed: 1.5,
    awbBlue: 1.5,
    brightness: 0,        // -1..1
    contrast: 1,          // 0..2
    saturation: 1,        // 0..2
    sharpness: 1,         // 0..2
    hflip: false,
    vflip: false,
    rotation: 0,          // 0 | 180
    denoise: 'auto',
    metering: 'centre',   // centre | spot | average
    flicker: 'off',       // off | 50hz | 60hz
    zoom: 1,              // 1..4
    panX: 0,              // -1..1
    panY: 0,              // -1..1
  },
  crosshair: {
    enabled: false,
    x: 0,                 // -50..50 (%)
    y: 0,                 // -50..50 (%)
    style: 'ring',        // ring | cross | dot
  },
  safety: {
    thermalCutoffC: 75,   // 0 = disabled, or 55..85 C
    autoOffMin: 15,       // 0 = disabled, or 1..120 min
  },
  auth: {
    enabled: false,
    username: 'admin',
    salt: '',
    hash: '',
  },
  profiles: structuredClone(DEFAULT_PROFILES),
};

function clamp(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function execAsync(cmd, args, timeout = 5000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 512 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: stdout || '', stderr: stderr || '', error: err ? err.message : null });
    });
  });
}

function readText(filePath, fallback = '') {
  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return fallback;
  }
}

function writeText(filePath, val) {
  fs.writeFileSync(filePath, String(val));
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 32).toString('hex');
}

function safeEqualStr(a, b) {
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

class LimelightHardware {
  constructor() {
    this.config = this.loadConfig();
    this.pwmReady = false;
    this.pwmError = null;
    this.illumBlinkTimer = null;
    this.illumBlinkHigh = false;
    this.breatheStartTs = null;
    this.pwmPeriodCache = [0, 0];
    this.pwmEnabledCache = [null, null];
    this.illumOnSince = null;
    this.thermalTripped = false;
    this.lastSafetyNotice = null;
    this.statusTimers = { green: null, yellow: null };
    this.ethLedTimer = null;
    this.ethPrevPkts = null;
    this.ethActPhase = false;
    this.ethLedLastVal = { green: null, yellow: null };
    this.identifyTimer = null;
    this.monitorTimer = null;

    // Camera streaming state
    this.camProc = null;
    this.camDesired = false;
    this.camStarting = false;
    this.camError = null;
    this.camClients = new Set();
    this.camIdleTimer = null;
    this.lastFrame = null;
    this.lastFrameTime = 0;
    this.frameTimestamps = [];
    this.camLock = Promise.resolve();
    this.cameraListCache = null;

    // Telemetry & rolling 2-minute history (60 samples @ 2s)
    this.prevCpu = this.readCpuSample();
    this.cpuPercent = 0;
    this.diskCache = { ts: 0, data: [] };
    this.history = [];
  }

  loadConfig() {
    const merged = structuredClone(DEFAULT_CONFIG);
    try {
      const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      if (raw && typeof raw === 'object') {
        if (raw.illumination) Object.assign(merged.illumination, raw.illumination);
        if (raw.statusLeds) Object.assign(merged.statusLeds, raw.statusLeds);
        if (raw.camera) Object.assign(merged.camera, raw.camera);
        if (raw.crosshair) Object.assign(merged.crosshair, raw.crosshair);
        if (raw.safety) Object.assign(merged.safety, raw.safety);
        if (raw.auth) Object.assign(merged.auth, raw.auth);
        if (raw.profiles && typeof raw.profiles === 'object' && Object.keys(raw.profiles).length > 0) {
          merged.profiles = raw.profiles;
        }
      }
    } catch {
      // First run or invalid config
    }
    return merged;
  }

  saveConfig() {
    try {
      const tmp = `${CONFIG_PATH}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.config, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, CONFIG_PATH);
    } catch (e) {
      console.error('Failed to save config:', e.message);
    }
  }

  async init() {
    await this.initPwm();
    this.applyIllumination();
    this.applyStatusLed('green', this.config.statusLeds.green);
    this.applyStatusLed('yellow', this.config.statusLeds.yellow);
    this.refreshCameraList().catch(() => {});
    this.sampleHistoryAndSafety();
    this.monitorTimer = setInterval(() => this.sampleHistoryAndSafety(), 2000);
  }

  // --- Background Safety & History Sampler (0 disk writes, 2s cadence) ---

  readTempC() {
    const m = parseInt(readText('/sys/class/thermal/thermal_zone0/temp', '0'), 10);
    return Number((m / 1000).toFixed(1));
  }

  sampleCpu() {
    const cur = this.readCpuSample();
    const dTotal = cur.total - this.prevCpu.total;
    const dIdle = cur.idle - this.prevCpu.idle;
    if (dTotal > 0) {
      this.cpuPercent = Number((((dTotal - dIdle) / dTotal) * 100).toFixed(1));
      this.prevCpu = cur;
    }
    return this.cpuPercent;
  }

  sampleHistoryAndSafety() {
    const tempC = this.readTempC();
    const cpu = this.sampleCpu();
    const fps = this.getMeasuredFps();
    this.history.push({ t: Math.floor(Date.now() / 1000), tempC, cpu, fps });
    if (this.history.length > 60) this.history.shift();

    const safety = this.config.safety;
    const ill = this.config.illumination;
    const active = ill.mode !== 'off';

    // Thermal cutoff with 5 C hysteresis
    if (safety.thermalCutoffC > 0) {
      if (!this.thermalTripped && tempC >= safety.thermalCutoffC) {
        this.thermalTripped = true;
        if (active) {
          ill.mode = 'off';
          this.lastSafetyNotice = `Thermal cutoff tripped at ${tempC}°C (limit ${safety.thermalCutoffC}°C)`;
          this.applyIllumination();
          this.saveConfig();
        }
      } else if (this.thermalTripped && tempC <= safety.thermalCutoffC - 5) {
        this.thermalTripped = false;
      }
    } else {
      this.thermalTripped = false;
    }

    // Auto-off bench timer
    if (active && safety.autoOffMin > 0 && this.illumOnSince) {
      const elapsedMs = Date.now() - this.illumOnSince;
      if (elapsedMs >= safety.autoOffMin * 60 * 1000) {
        ill.mode = 'off';
        this.lastSafetyNotice = `Auto-off turned illumination LEDs off after ${safety.autoOffMin} min`;
        this.applyIllumination();
        this.saveConfig();
      }
    }
  }

  getSafetyState() {
    const s = this.config.safety;
    let autoOffRemainingSec = null;
    if (s.autoOffMin > 0 && this.illumOnSince && this.config.illumination.mode !== 'off') {
      const rem = Math.ceil((s.autoOffMin * 60 * 1000 - (Date.now() - this.illumOnSince)) / 1000);
      autoOffRemainingSec = Math.max(0, rem);
    }
    return {
      thermalCutoffC: s.thermalCutoffC,
      autoOffMin: s.autoOffMin,
      thermalTripped: this.thermalTripped,
      autoOffRemainingSec,
      notice: this.lastSafetyNotice,
    };
  }

  updateSafety(patch) {
    const s = this.config.safety;
    if (patch.thermalCutoffC !== undefined) {
      const v = Math.round(Number(patch.thermalCutoffC));
      s.thermalCutoffC = v <= 0 ? 0 : clamp(v, 55, 85, s.thermalCutoffC);
      if (s.thermalCutoffC === 0 || this.readTempC() < s.thermalCutoffC) {
        this.thermalTripped = false;
      }
    }
    if (patch.autoOffMin !== undefined) {
      const v = Math.round(Number(patch.autoOffMin));
      s.autoOffMin = v <= 0 ? 0 : clamp(v, 1, 120, s.autoOffMin);
    }
    if (patch.clearNotice) this.lastSafetyNotice = null;
    this.saveConfig();
    return this.getSafetyState();
  }

  // --- Optional HTTP Basic Auth ---

  getEnvAuth() {
    const raw = process.env.PANEL_AUTH || '';
    const idx = raw.indexOf(':');
    if (idx > 0 && idx < raw.length - 1) {
      return { username: raw.slice(0, idx), password: raw.slice(idx + 1) };
    }
    return null;
  }

  getAuthPublicState() {
    const envAuth = this.getEnvAuth();
    if (envAuth) {
      return { enabled: true, username: envAuth.username, fromEnv: true };
    }
    const a = this.config.auth;
    return { enabled: Boolean(a.enabled && a.hash && a.salt), username: a.username || 'admin', fromEnv: false };
  }

  checkBasicAuth(authHeader) {
    const envAuth = this.getEnvAuth();
    const cfgAuth = this.config.auth;
    const enabled = Boolean(envAuth || (cfgAuth.enabled && cfgAuth.hash && cfgAuth.salt));
    if (!enabled) return true;
    if (!authHeader || !authHeader.startsWith('Basic ')) return false;
    let decoded = '';
    try {
      decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString('utf8');
    } catch {
      return false;
    }
    const idx = decoded.indexOf(':');
    if (idx < 0) return false;
    const user = decoded.slice(0, idx);
    const pass = decoded.slice(idx + 1);
    if (envAuth) {
      return safeEqualStr(user, envAuth.username) && safeEqualStr(pass, envAuth.password);
    }
    if (!safeEqualStr(user, cfgAuth.username)) return false;
    const candidate = hashPassword(pass, cfgAuth.salt);
    return safeEqualStr(candidate, cfgAuth.hash);
  }

  updateAuth(patch) {
    if (this.getEnvAuth()) {
      throw new Error('Auth is enforced by PANEL_AUTH environment variable');
    }
    const a = this.config.auth;
    if (patch.enabled === false) {
      a.enabled = false;
      this.saveConfig();
      return this.getAuthPublicState();
    }
    const username = String(patch.username || a.username || 'admin').trim();
    if (!/^[a-zA-Z0-9._-]{1,32}$/.test(username)) {
      throw new Error('Username must be 1–32 alphanumeric/._- characters');
    }
    const password = patch.password !== undefined ? String(patch.password) : '';
    if (password.length > 0) {
      if (password.length < 4 || password.length > 128) {
        throw new Error('Password must be 4–128 characters');
      }
      a.salt = crypto.randomBytes(16).toString('hex');
      a.hash = hashPassword(password, a.salt);
    } else if (!a.hash || !a.salt) {
      throw new Error('Password is required when enabling authentication');
    }
    a.username = username;
    a.enabled = true;
    this.saveConfig();
    return this.getAuthPublicState();
  }

  // --- Illumination LEDs (Hardware PWM) ---

  async initPwm() {
    if (!fs.existsSync(PWM_CHIP)) {
      this.pwmReady = false;
      this.pwmError = 'pwmchip0 not present (check dtoverlay=pwm-2chan in /boot/firmware/config.txt)';
      return;
    }
    try {
      for (const ch of [0, 1]) {
        const chDir = path.join(PWM_CHIP, `pwm${ch}`);
        if (!fs.existsSync(chDir)) {
          try {
            writeText(path.join(PWM_CHIP, 'export'), ch);
          } catch (e) {
            if (e.code !== 'EBUSY') throw e;
          }
        }
        let ok = false;
        for (let i = 0; i < 30; i++) {
          try {
            fs.accessSync(path.join(chDir, 'duty_cycle'), fs.constants.W_OK);
            ok = true;
            break;
          } catch {
            await sleep(50);
          }
        }
        if (!ok) throw new Error(`pwm${ch} not writable (udev permissions pending?)`);
      }
      this.pwmReady = true;
      this.pwmError = null;
    } catch (e) {
      this.pwmReady = false;
      this.pwmError = e.message;
    }
  }

  writePwmChannel(ch, percent, freqHz, keepEnabled = false) {
    if (!this.pwmReady) return;
    const base = path.join(PWM_CHIP, `pwm${ch}`);
    const periodNs = Math.round(1e9 / clamp(freqHz, 200, 25000, 1000));
    const pct = clamp(percent, 0, 100, 0);
    const dutyNs = Math.round((periodNs * pct) / 100);
    const wantEn = (keepEnabled || pct > 0) ? 1 : 0;

    try {
      if (this.pwmPeriodCache[ch] !== periodNs) {
        const curPeriod = parseInt(readText(path.join(base, 'period'), '0'), 10) || 0;
        if (curPeriod !== periodNs) {
          writeText(path.join(base, 'duty_cycle'), 0);
          writeText(path.join(base, 'period'), periodNs);
        }
        this.pwmPeriodCache[ch] = periodNs;
      }
      writeText(path.join(base, 'duty_cycle'), dutyNs);
      if (this.pwmEnabledCache[ch] !== wantEn) {
        writeText(path.join(base, 'enable'), wantEn);
        this.pwmEnabledCache[ch] = wantEn;
      }
      this.pwmError = null;
    } catch (e) {
      this.pwmPeriodCache[ch] = 0;
      this.pwmEnabledCache[ch] = null;
      this.pwmError = `pwm${ch}: ${e.message}`;
    }
  }

  setPwmOutputs(active, scale = 1, keepEnabled = false) {
    const ill = this.config.illumination;
    const b0 = active ? (ill.linked ? ill.brightness : ill.bank0) * scale : 0;
    const b1 = active ? (ill.linked ? ill.brightness : ill.bank1) * scale : 0;
    this.writePwmChannel(0, b0, ill.frequency, keepEnabled);
    this.writePwmChannel(1, b1, ill.frequency, keepEnabled);
  }

  applyIllumination() {
    if (this.illumBlinkTimer) {
      clearInterval(this.illumBlinkTimer);
      this.illumBlinkTimer = null;
    }
    const ill = this.config.illumination;
    if (ill.mode === 'on') {
      this.breatheStartTs = null;
      if (!this.illumOnSince) this.illumOnSince = Date.now();
      this.setPwmOutputs(true);
    } else if (ill.mode === 'blink') {
      this.breatheStartTs = null;
      if (!this.illumOnSince) this.illumOnSince = Date.now();
      this.illumBlinkHigh = true;
      this.setPwmOutputs(true);
      this.illumBlinkTimer = setInterval(() => {
        this.illumBlinkHigh = !this.illumBlinkHigh;
        this.setPwmOutputs(this.illumBlinkHigh);
      }, ill.blinkMs);
    } else if (ill.mode === 'breathe') {
      if (!this.illumOnSince) this.illumOnSince = Date.now();
      if (!this.breatheStartTs) this.breatheStartTs = Date.now();
      const tick = () => {
        const period = clamp(this.config.illumination.breatheMs, 600, 8000, 2500);
        const phase = ((Date.now() - this.breatheStartTs) % period) / period;
        // Gamma-corrected raised cosine (2.2) for perceptually linear breathing
        const wave = Math.pow((1 - Math.cos(2 * Math.PI * phase)) / 2, 2.2);
        this.setPwmOutputs(true, wave, true);
      };
      tick();
      this.illumBlinkTimer = setInterval(tick, 33);
    } else {
      this.breatheStartTs = null;
      this.illumOnSince = null;
      this.setPwmOutputs(false);
    }
  }

  updateIllumination(patch, save = true) {
    const ill = this.config.illumination;
    const prevMode = ill.mode;
    if (patch.mode && ['off', 'on', 'blink', 'breathe'].includes(patch.mode)) {
      if (patch.mode !== 'off' && this.thermalTripped) {
        throw new Error(`Thermal cutoff active (${this.readTempC()}°C >= limit ${this.config.safety.thermalCutoffC}°C)`);
      }
      ill.mode = patch.mode;
      if (patch.mode !== 'off' && prevMode === 'off') {
        this.illumOnSince = Date.now();
        this.lastSafetyNotice = null;
      }
      if (patch.mode === 'breathe' && prevMode !== 'breathe') {
        this.breatheStartTs = Date.now();
      }
    }
    if (typeof patch.linked === 'boolean') ill.linked = patch.linked;
    if (patch.brightness !== undefined) {
      ill.brightness = clamp(patch.brightness, 0, 100, ill.brightness);
      if (ill.linked) {
        ill.bank0 = ill.brightness;
        ill.bank1 = ill.brightness;
      }
    }
    if (patch.bank0 !== undefined) ill.bank0 = clamp(patch.bank0, 0, 100, ill.bank0);
    if (patch.bank1 !== undefined) ill.bank1 = clamp(patch.bank1, 0, 100, ill.bank1);
    if (patch.frequency !== undefined) ill.frequency = Math.round(clamp(patch.frequency, 200, 25000, ill.frequency));
    if (patch.blinkMs !== undefined) ill.blinkMs = Math.round(clamp(patch.blinkMs, 50, 2000, ill.blinkMs));
    if (patch.breatheMs !== undefined) ill.breatheMs = Math.round(clamp(patch.breatheMs, 600, 8000, ill.breatheMs));
    this.applyIllumination();
    if (save) this.saveConfig();
    return { ...ill, ready: this.pwmReady, error: this.pwmError };
  }

  // --- Status LEDs ---

  getLedPath(which) {
    return path.join(LED_BASE, which === 'green' ? 'll-green' : 'll-yellow');
  }

  writeLedSysfs(which, brightness, trigger = null) {
    const base = this.getLedPath(which);
    if (!fs.existsSync(base)) return false;
    try {
      if (trigger !== null) writeText(path.join(base, 'trigger'), trigger);
      if (brightness !== null) writeText(path.join(base, 'brightness'), brightness ? 1 : 0);
      return true;
    } catch {
      return false;
    }
  }

  syncEthLedPoller() {
    const need = !this.identifyTimer && ['green', 'yellow'].some((k) =>
      String(this.config.statusLeds[k] || '').startsWith('eth-')
    );
    if (!need) {
      if (this.ethLedTimer) {
        clearInterval(this.ethLedTimer);
        this.ethLedTimer = null;
      }
      this.ethPrevPkts = null;
      this.ethActPhase = false;
      return;
    }
    if (this.ethLedTimer) return;

    const tick = () => {
      const linkUp = readText('/sys/class/net/eth0/carrier', '0') === '1';
      let traffic = false;
      if (linkUp) {
        const rx = parseInt(readText('/sys/class/net/eth0/statistics/rx_packets', '0'), 10) || 0;
        const tx = parseInt(readText('/sys/class/net/eth0/statistics/tx_packets', '0'), 10) || 0;
        const pkts = rx + tx;
        if (this.ethPrevPkts !== null && pkts !== this.ethPrevPkts) traffic = true;
        this.ethPrevPkts = pkts;
      } else {
        this.ethPrevPkts = null;
      }
      // Alternate on sustained traffic so the LED visibly flickers like a hardware PHY LED
      this.ethActPhase = traffic ? !this.ethActPhase : false;

      for (const which of ['green', 'yellow']) {
        const mode = this.config.statusLeds[which];
        if (!mode || !mode.startsWith('eth-')) continue;
        let val = 0;
        if (mode === 'eth-link') val = linkUp ? 1 : 0;
        else if (mode === 'eth-act') val = (linkUp && this.ethActPhase) ? 1 : 0;
        else if (mode === 'eth-link-act') val = linkUp ? (this.ethActPhase ? 0 : 1) : 0;
        if (this.ethLedLastVal[which] !== val) {
          this.writeLedSysfs(which, val, null);
          this.ethLedLastVal[which] = val;
        }
      }
    };

    tick();
    this.ethLedTimer = setInterval(tick, 75);
  }

  applyStatusLed(which, mode) {
    if (this.statusTimers[which]) {
      clearInterval(this.statusTimers[which]);
      this.statusTimers[which] = null;
    }
    this.ethLedLastVal[which] = null;
    if (mode === 'off') {
      this.writeLedSysfs(which, 0, 'none');
    } else if (mode === 'on') {
      this.writeLedSysfs(which, 1, 'none');
    } else if (mode === 'slow' || mode === 'fast') {
      this.writeLedSysfs(which, 1, 'none');
      let high = true;
      const ms = mode === 'fast' ? 150 : 600;
      this.statusTimers[which] = setInterval(() => {
        high = !high;
        this.writeLedSysfs(which, high ? 1 : 0, null);
      }, ms);
    } else if (['heartbeat', 'mmc0', 'cpu'].includes(mode)) {
      this.writeLedSysfs(which, null, mode);
    } else if (mode.startsWith('eth-')) {
      this.writeLedSysfs(which, 0, 'none');
    }
    this.syncEthLedPoller();
  }

  updateStatusLeds(patch, save = true) {
    for (const which of ['green', 'yellow']) {
      if (patch[which] && VALID_STATUS_MODES.has(patch[which])) {
        this.config.statusLeds[which] = patch[which];
        this.applyStatusLed(which, patch[which]);
      }
    }
    if (save) this.saveConfig();
    return this.getStatusLedsState();
  }

  getStatusLedsState() {
    return {
      green: this.config.statusLeds.green,
      yellow: this.config.statusLeds.yellow,
      available: {
        green: fs.existsSync(this.getLedPath('green')),
        yellow: fs.existsSync(this.getLedPath('yellow')),
      },
    };
  }

  identifyUnit() {
    if (this.identifyTimer) clearInterval(this.identifyTimer);
    if (this.illumBlinkTimer) {
      clearInterval(this.illumBlinkTimer);
      this.illumBlinkTimer = null;
    }
    for (const k of ['green', 'yellow']) {
      if (this.statusTimers[k]) {
        clearInterval(this.statusTimers[k]);
        this.statusTimers[k] = null;
      }
    }
    if (this.ethLedTimer) {
      clearInterval(this.ethLedTimer);
      this.ethLedTimer = null;
    }
    let step = 0;
    this.identifyTimer = setInterval(() => {
      const on = step % 2 === 0;
      this.writeLedSysfs('green', on ? 1 : 0, 'none');
      this.writeLedSysfs('yellow', on ? 0 : 1, 'none');
      if (!this.thermalTripped) {
        this.writePwmChannel(0, on ? 15 : 0, 1000);
        this.writePwmChannel(1, on ? 15 : 0, 1000);
      }
      step++;
      if (step >= 12) {
        clearInterval(this.identifyTimer);
        this.identifyTimer = null;
        this.applyIllumination();
        this.applyStatusLed('green', this.config.statusLeds.green);
        this.applyStatusLed('yellow', this.config.statusLeds.yellow);
      }
    }, 150);
  }

  // --- Crosshair ---

  updateCrosshair(patch, save = true) {
    const xh = this.config.crosshair;
    if (typeof patch.enabled === 'boolean') xh.enabled = patch.enabled;
    if (patch.x !== undefined) xh.x = Number(clamp(patch.x, -50, 50, xh.x).toFixed(1));
    if (patch.y !== undefined) xh.y = Number(clamp(patch.y, -50, 50, xh.y).toFixed(1));
    if (patch.style && VALID_XHAIR_STYLES.has(patch.style)) xh.style = patch.style;
    if (save) this.saveConfig();
    return { ...xh };
  }

  // --- Profiles & Config Import/Export ---

  saveProfile(name) {
    const clean = String(name || '').trim().slice(0, 32);
    if (!clean) throw new Error('Profile name is required');
    if (!this.config.profiles[clean] && Object.keys(this.config.profiles).length >= 16) {
      throw new Error('Maximum of 16 profiles reached');
    }
    this.config.profiles[clean] = {
      camera: structuredClone(this.config.camera),
      illumination: structuredClone(this.config.illumination),
      crosshair: structuredClone(this.config.crosshair),
    };
    this.saveConfig();
    return Object.keys(this.config.profiles);
  }

  async applyProfile(name) {
    const prof = this.config.profiles[name];
    if (!prof) throw new Error(`Profile "${name}" not found`);
    if (prof.crosshair) this.updateCrosshair(prof.crosshair, false);
    if (prof.illumination) {
      try {
        this.updateIllumination(prof.illumination, false);
      } catch (e) {
        // Keep applying camera even if thermal cutoff blocked LEDs on
        this.lastSafetyNotice = e.message;
      }
    }
    if (prof.camera) await this.updateCameraConfig(prof.camera, false);
    this.saveConfig();
    return this.getFullState();
  }

  deleteProfile(name) {
    if (!this.config.profiles[name]) throw new Error(`Profile "${name}" not found`);
    delete this.config.profiles[name];
    this.saveConfig();
    return Object.keys(this.config.profiles);
  }

  exportConfig() {
    // Exclude auth hash/salt from exported config for safety
    const out = structuredClone(this.config);
    delete out.auth;
    return out;
  }

  async importConfig(data) {
    if (!data || typeof data !== 'object') throw new Error('Invalid config JSON');
    if (data.safety) this.updateSafety(data.safety);
    if (data.crosshair) this.updateCrosshair(data.crosshair, false);
    if (data.statusLeds) this.updateStatusLeds(data.statusLeds, false);
    if (data.illumination) {
      try { this.updateIllumination(data.illumination, false); } catch {}
    }
    if (data.profiles && typeof data.profiles === 'object') {
      const next = {};
      for (const [k, v] of Object.entries(data.profiles).slice(0, 16)) {
        const clean = String(k).trim().slice(0, 32);
        if (clean && v && typeof v === 'object') next[clean] = v;
      }
      if (Object.keys(next).length) this.config.profiles = next;
    }
    if (data.camera) await this.updateCameraConfig(data.camera, false);
    this.saveConfig();
    return this.getFullState();
  }

  // --- Camera Management ---

  computeRoiArg(cfg) {
    const zoom = clamp(cfg.zoom, 1, 4, 1);
    if (zoom <= 1.001) return null;
    const w = 1 / zoom;
    const h = 1 / zoom;
    const maxShift = (1 - w) / 2;
    const panX = clamp(cfg.panX, -1, 1, 0);
    const panY = clamp(cfg.panY, -1, 1, 0);
    const x = clamp((1 - w) / 2 + panX * maxShift, 0, 1 - w, (1 - w) / 2);
    const y = clamp((1 - h) / 2 + panY * maxShift, 0, 1 - h, (1 - h) / 2);
    return `${x.toFixed(4)},${y.toFixed(4)},${w.toFixed(4)},${h.toFixed(4)}`;
  }

  buildCameraArgs(cfg, forStill = false) {
    const [w, h] = cfg.resolution.split('x');
    const args = [
      '-n',
      '--width', w,
      '--height', h,
      '--quality', String(cfg.quality),
      '--brightness', String(cfg.brightness),
      '--contrast', String(cfg.contrast),
      '--saturation', String(cfg.saturation),
      '--sharpness', String(cfg.sharpness),
      '--denoise', cfg.denoise,
      '--metering', cfg.metering || 'centre',
    ];
    if (cfg.hflip) args.push('--hflip');
    if (cfg.vflip) args.push('--vflip');
    if (cfg.rotation === 180) args.push('--rotation', '180');

    const roi = this.computeRoiArg(cfg);
    if (roi) args.push('--roi', roi);

    if (cfg.flicker === '50hz') args.push('--flicker-period', '10000us');
    else if (cfg.flicker === '60hz') args.push('--flicker-period', '8333us');

    if (cfg.exposureMode === 'manual') {
      args.push('--shutter', String(cfg.shutter), '--gain', String(cfg.gain));
    } else if (cfg.ev !== 0) {
      args.push('--ev', String(cfg.ev));
    }

    if (cfg.awb === 'custom') {
      args.push('--awbgains', `${cfg.awbRed},${cfg.awbBlue}`);
    } else {
      args.push('--awb', cfg.awb);
    }

    if (forStill) {
      args.unshift('-t', '350');
      args.push('-o', '-');
    } else {
      args.unshift('-t', '0', '--codec', 'mjpeg', '--flush');
      args.push('--framerate', String(cfg.framerate), '-o', '-');
    }
    return args;
  }

  enqueueCamOp(fn) {
    const next = this.camLock.then(fn, fn);
    this.camLock = next.catch(() => {});
    return next;
  }

  startStream() {
    this.camDesired = true;
    this.clearIdleTimer();
    return this.enqueueCamOp(() => this._startStreamImpl());
  }

  stopStream() {
    this.camDesired = false;
    this.clearIdleTimer();
    return this.enqueueCamOp(() => this._stopStreamImpl());
  }

  _startStreamImpl() {
    if (this.camProc) return Promise.resolve(true);
    this.camError = null;
    this.camStarting = true;

    const args = this.buildCameraArgs(this.config.camera, false);
    const proc = spawn('rpicam-vid', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    this.camProc = proc;

    let buf = Buffer.alloc(0);
    let errTail = '';

    proc.stdout.on('data', (chunk) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      if (buf.length > 4 * 1024 * 1024) {
        buf = buf.subarray(buf.length - 1024 * 1024);
      }
      while (true) {
        const soi = buf.indexOf(Buffer.from([0xff, 0xd8]));
        if (soi === -1) {
          buf = Buffer.alloc(0);
          break;
        }
        const eoi = buf.indexOf(Buffer.from([0xff, 0xd9]), soi + 2);
        if (eoi === -1) {
          if (soi > 0) buf = buf.subarray(soi);
          break;
        }
        const frame = Buffer.from(buf.subarray(soi, eoi + 2));
        buf = buf.subarray(eoi + 2);
        this.onFrame(frame);
      }
    });

    proc.stderr.on('data', (d) => {
      errTail = (errTail + d.toString()).slice(-1000);
    });

    proc.on('error', (err) => {
      this.camError = err.message;
      this.camStarting = false;
      if (this.camProc === proc) this.camProc = null;
    });

    proc.on('close', (code, signal) => {
      this.camStarting = false;
      if (this.camProc === proc) {
        this.camProc = null;
        if (this.camDesired && code !== 0 && signal !== 'SIGTERM' && signal !== 'SIGINT') {
          const errLines = errTail.split('\n').filter((l) => /error|fail|no cameras/i.test(l));
          this.camError = errLines.slice(-2).join(' | ') || `rpicam-vid exited (${code || signal})`;
        }
      }
    });

    return Promise.resolve(true);
  }

  _stopStreamImpl() {
    return new Promise((resolve) => {
      const proc = this.camProc;
      if (!proc) return resolve(true);
      this.camProc = null;
      this.camStarting = false;
      let done = false;
      const finish = () => {
        if (!done) {
          done = true;
          resolve(true);
        }
      };
      const killTimer = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch {}
        finish();
      }, 2000);
      proc.once('close', () => {
        clearTimeout(killTimer);
        finish();
      });
      try {
        proc.kill('SIGTERM');
      } catch {
        clearTimeout(killTimer);
        finish();
      }
    });
  }

  onFrame(frame) {
    this.camStarting = false;
    this.lastFrame = frame;
    const now = Date.now();
    this.lastFrameTime = now;
    this.frameTimestamps.push(now);
    while (this.frameTimestamps.length && now - this.frameTimestamps[0] > 2000) {
      this.frameTimestamps.shift();
    }

    if (this.camClients.size === 0) return;
    const header = Buffer.from(
      `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.length}\r\n\r\n`
    );
    const footer = Buffer.from('\r\n');
    for (const res of this.camClients) {
      if (res.writableEnded || res.destroyed) {
        this.camClients.delete(res);
        continue;
      }
      if (res.writableLength > 512 * 1024) continue;
      try {
        res.write(header);
        res.write(frame);
        res.write(footer);
      } catch {
        this.camClients.delete(res);
      }
    }
  }

  getMeasuredFps() {
    if (!this.camProc || this.frameTimestamps.length < 2) return 0;
    const now = Date.now();
    if (now - this.lastFrameTime > 2000) return 0;
    const span = (this.frameTimestamps[this.frameTimestamps.length - 1] - this.frameTimestamps[0]) / 1000;
    if (span <= 0) return 0;
    return Number(((this.frameTimestamps.length - 1) / span).toFixed(1));
  }

  addStreamClient(res) {
    this.clearIdleTimer();
    this.camClients.add(res);
    if (!this.camProc) {
      this.startStream();
    }
  }

  removeStreamClient(res) {
    this.camClients.delete(res);
    if (this.camClients.size === 0 && this.camProc) {
      this.clearIdleTimer();
      this.camIdleTimer = setTimeout(() => {
        if (this.camClients.size === 0) {
          this.stopStream();
        }
      }, 15000);
    }
  }

  clearIdleTimer() {
    if (this.camIdleTimer) {
      clearTimeout(this.camIdleTimer);
      this.camIdleTimer = null;
    }
  }

  async updateCameraConfig(patch, save = true) {
    const cam = this.config.camera;
    if (patch.resolution && VALID_RESOLUTIONS.has(patch.resolution)) {
      cam.resolution = patch.resolution;
    }
    const maxFps = MAX_FPS_BY_RES[cam.resolution] || 30;
    if (patch.framerate !== undefined) {
      cam.framerate = Math.round(clamp(patch.framerate, 1, maxFps, cam.framerate));
    } else if (cam.framerate > maxFps) {
      cam.framerate = maxFps;
    }
    if (patch.quality !== undefined) cam.quality = Math.round(clamp(patch.quality, 10, 95, cam.quality));
    if (patch.exposureMode && ['auto', 'manual'].includes(patch.exposureMode)) cam.exposureMode = patch.exposureMode;
    if (patch.shutter !== undefined) cam.shutter = Math.round(clamp(patch.shutter, 100, 200000, cam.shutter));
    if (patch.gain !== undefined) cam.gain = Number(clamp(patch.gain, 1, 16, cam.gain).toFixed(2));
    if (patch.ev !== undefined) cam.ev = Number(clamp(patch.ev, -4, 4, cam.ev).toFixed(2));
    if (patch.awb && VALID_AWB.has(patch.awb)) cam.awb = patch.awb;
    if (patch.awbRed !== undefined) cam.awbRed = Number(clamp(patch.awbRed, 0.1, 8, cam.awbRed).toFixed(2));
    if (patch.awbBlue !== undefined) cam.awbBlue = Number(clamp(patch.awbBlue, 0.1, 8, cam.awbBlue).toFixed(2));
    if (patch.brightness !== undefined) cam.brightness = Number(clamp(patch.brightness, -1, 1, cam.brightness).toFixed(2));
    if (patch.contrast !== undefined) cam.contrast = Number(clamp(patch.contrast, 0, 2, cam.contrast).toFixed(2));
    if (patch.saturation !== undefined) cam.saturation = Number(clamp(patch.saturation, 0, 2, cam.saturation).toFixed(2));
    if (patch.sharpness !== undefined) cam.sharpness = Number(clamp(patch.sharpness, 0, 2, cam.sharpness).toFixed(2));
    if (typeof patch.hflip === 'boolean') cam.hflip = patch.hflip;
    if (typeof patch.vflip === 'boolean') cam.vflip = patch.vflip;
    if (patch.rotation !== undefined) cam.rotation = Number(patch.rotation) === 180 ? 180 : 0;
    if (patch.denoise && VALID_DENOISE.has(patch.denoise)) cam.denoise = patch.denoise;
    if (patch.metering && VALID_METERING.has(patch.metering)) cam.metering = patch.metering;
    if (patch.flicker && VALID_FLICKER.has(patch.flicker)) cam.flicker = patch.flicker;
    if (patch.zoom !== undefined) cam.zoom = Number(clamp(patch.zoom, 1, 4, cam.zoom).toFixed(2));
    if (patch.panX !== undefined) cam.panX = Number(clamp(patch.panX, -1, 1, cam.panX).toFixed(2));
    if (patch.panY !== undefined) cam.panY = Number(clamp(patch.panY, -1, 1, cam.panY).toFixed(2));

    if (save) this.saveConfig();

    if (this.camProc || this.camDesired) {
      await this.enqueueCamOp(async () => {
        await this._stopStreamImpl();
        if (this.camDesired) await this._startStreamImpl();
      });
    }
    return this.getCameraState();
  }

  captureSnapshot(fullRes = false) {
    if (!fullRes && this.camProc && this.lastFrame && Date.now() - this.lastFrameTime < 2000) {
      return Promise.resolve(this.lastFrame);
    }
    return this.enqueueCamOp(async () => {
      const wasStreaming = Boolean(this.camProc);
      if (wasStreaming) await this._stopStreamImpl();
      try {
        const cfg = { ...this.config.camera };
        if (fullRes) {
          cfg.resolution = '2592x1944';
          cfg.quality = Math.max(cfg.quality, 90);
        }
        const args = this.buildCameraArgs(cfg, true);
        const jpeg = await new Promise((resolve, reject) => {
          const proc = spawn('rpicam-jpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
          const chunks = [];
          let errText = '';
          const timer = setTimeout(() => {
            try { proc.kill('SIGKILL'); } catch {}
            reject(new Error('Snapshot timed out'));
          }, 10000);
          proc.stdout.on('data', (c) => chunks.push(c));
          proc.stderr.on('data', (c) => { errText += c.toString(); });
          proc.on('error', (e) => { clearTimeout(timer); reject(e); });
          proc.on('close', (code) => {
            clearTimeout(timer);
            const buf = Buffer.concat(chunks);
            if (code === 0 && buf.length > 100) resolve(buf);
            else reject(new Error(errText.trim().split('\n').slice(-2).join(' | ') || `rpicam-jpeg failed (${code})`));
          });
        });
        return jpeg;
      } finally {
        if (wasStreaming && this.camDesired) {
          await this._startStreamImpl();
        }
      }
    });
  }

  getCameraState() {
    return {
      ...this.config.camera,
      streaming: Boolean(this.camProc),
      starting: this.camStarting,
      viewers: this.camClients.size,
      fps: this.getMeasuredFps(),
      error: this.camError,
      detected: this.cameraListCache,
    };
  }

  async refreshCameraList() {
    const res = await execAsync('rpicam-hello', ['--list-cameras'], 4000);
    const lines = (res.stdout + '\n' + res.stderr).split('\n').map((s) => s.trim()).filter(Boolean);
    const match = lines.find((l) => /^\d+\s*:/.test(l));
    this.cameraListCache = match || (res.ok ? 'No cameras available' : 'Unavailable');
    return this.cameraListCache;
  }

  // --- Network & Hostname Management ---

  async getNetworkConfig() {
    const res = await execAsync('nmcli', ['-t', '-f', 'NAME,UUID,TYPE,DEVICE', 'con', 'show', '--active'], 4000);
    let eth = null;
    if (res.ok) {
      for (const line of res.stdout.trim().split('\n')) {
        const parts = line.split(':');
        if (parts.length >= 4 && parts[2] === '802-3-ethernet') {
          eth = { name: parts[0], uuid: parts[1], device: parts[3] };
          break;
        }
      }
    }
    let method = 'auto';
    let address = '';
    let gateway = '';
    let dns = '';
    let currentIp = '';
    let currentGw = '';
    if (eth) {
      const det = await execAsync(
        'nmcli',
        ['-t', '-f', 'ipv4.method,ipv4.addresses,ipv4.gateway,ipv4.dns,IP4.ADDRESS,IP4.GATEWAY', 'con', 'show', eth.uuid],
        4000
      );
      if (det.ok) {
        for (const line of det.stdout.trim().split('\n')) {
          const i = line.indexOf(':');
          if (i < 0) continue;
          const k = line.slice(0, i);
          const v = line.slice(i + 1).trim();
          if (k === 'ipv4.method') method = v || 'auto';
          else if (k === 'ipv4.addresses') address = v;
          else if (k === 'ipv4.gateway') gateway = v;
          else if (k === 'ipv4.dns') dns = v;
          else if (k.startsWith('IP4.ADDRESS') && !currentIp) currentIp = v;
          else if (k === 'IP4.GATEWAY' && !currentGw) currentGw = v;
        }
      }
    }
    const hostname = os.hostname();
    return {
      hostname,
      mdns: `${hostname}.local`,
      connection: eth,
      mode: method === 'manual' ? 'static' : 'dhcp',
      address: address || currentIp,
      gateway: gateway || currentGw,
      dns,
      currentIp,
      currentGw,
    };
  }

  async updateNetworkConfig(body) {
    const actions = [];
    let ipChanging = false;

    // Hostname update
    if (body.hostname !== undefined) {
      const nextHost = String(body.hostname).trim();
      if (!HOSTNAME_RE.test(nextHost)) {
        throw new Error('Invalid hostname (use letters, digits, hyphens; 1–63 chars)');
      }
      if (nextHost !== os.hostname()) {
        const r = await execAsync('sudo', ['-n', '/usr/bin/hostnamectl', 'set-hostname', nextHost], 5000);
        if (!r.ok) throw new Error(r.stderr.trim() || r.error || 'Failed to set hostname');
        actions.push(`hostname -> ${nextHost}`);
      }
    }

    // IPv4 config update via NetworkManager
    if (body.mode === 'dhcp' || body.mode === 'static') {
      const cur = await this.getNetworkConfig();
      if (!cur.connection) throw new Error('No active Ethernet NetworkManager connection found');
      const uuid = cur.connection.uuid;
      const modArgs = ['-n', '/usr/bin/nmcli', 'con', 'mod', uuid];

      if (body.mode === 'dhcp') {
        modArgs.push('ipv4.method', 'auto', 'ipv4.addresses', '', 'ipv4.gateway', '', 'ipv4.dns', '');
        actions.push('ipv4 -> DHCP');
        ipChanging = cur.mode !== 'dhcp';
      } else {
        const ip = String(body.ip || '').trim();
        const prefix = Math.round(Number(body.prefix ?? 24));
        const gateway = String(body.gateway || '').trim();
        const dns = String(body.dns || '').trim();
        if (!IPV4_RE.test(ip)) throw new Error('Invalid IPv4 address');
        if (!Number.isInteger(prefix) || prefix < 8 || prefix > 30) throw new Error('Prefix must be between 8 and 30');
        if (gateway && !IPV4_RE.test(gateway)) throw new Error('Invalid gateway IPv4 address');
        if (dns) {
          for (const d of dns.split(/[,\s]+/).filter(Boolean)) {
            if (!IPV4_RE.test(d)) throw new Error(`Invalid DNS server: ${d}`);
          }
        }
        modArgs.push(
          'ipv4.method', 'manual',
          'ipv4.addresses', `${ip}/${prefix}`,
          'ipv4.gateway', gateway,
          'ipv4.dns', dns.split(/[,\s]+/).filter(Boolean).join(',')
        );
        actions.push(`ipv4 -> ${ip}/${prefix}`);
        ipChanging = true;
      }

      const mr = await execAsync('sudo', modArgs, 5000);
      if (!mr.ok) throw new Error(mr.stderr.trim() || mr.error || 'nmcli modify failed');

      // Re-activate connection slightly after HTTP response is flushed so browser gets feedback
      setTimeout(() => {
        execFile('sudo', ['-n', '/usr/bin/nmcli', 'con', 'up', uuid], () => {});
      }, 350);
    }

    return { ok: true, actions, ipChanging };
  }

  // --- Logs & EEPROM ---

  async getLogs(source = 'service', lines = 80) {
    const n = Math.round(clamp(lines, 10, 300, 80));
    if (source === 'kernel') {
      const res = await execAsync('dmesg', ['-T', '--level=emerg,alert,crit,err,warn'], 4000);
      const out = res.ok ? res.stdout.trim().split('\n').slice(-n).join('\n') : (res.stderr || res.error);
      return { source: 'kernel', text: out || '(no kernel warnings or errors)' };
    }
    const res = await execAsync('journalctl', ['-u', 'limelight-panel', '-n', String(n), '--no-pager', '-o', 'short-iso'], 4000);
    const out = res.ok ? res.stdout.trim() : (res.stderr || res.error);
    return { source: 'service', text: out || '(no service logs)' };
  }

  async readEeprom(size = 256) {
    const bytes = [256, 512, 1024, 2048, 4096].includes(Number(size)) ? Number(size) : 256;
    const script = `
import fcntl, os, sys, base64
size = int(sys.argv[1])
fd = os.open('/dev/i2c-10', os.O_RDWR)
fcntl.ioctl(fd, 0x0703, 0x50)
out = bytearray()
for off in range(0, size, 64):
    os.write(fd, bytes([(off >> 8) & 0xff, off & 0xff]))
    out.extend(os.read(fd, min(64, size - off)))
os.close(fd)
sys.stdout.write(base64.b64encode(out).decode('ascii'))
`;
    const res = await execAsync('python3', ['-c', script, String(bytes)], 5000);
    if (!res.ok) throw new Error(res.stderr.trim() || res.error || 'EEPROM read failed');
    const buf = Buffer.from(res.stdout.trim(), 'base64');
    let nonBlank = 0;
    for (const b of buf) if (b !== 0xff && b !== 0x00) nonBlank++;

    const lines = [];
    for (let off = 0; off < buf.length; off += 16) {
      const slice = buf.subarray(off, off + 16);
      const hex = Array.from(slice, (b) => b.toString(16).padStart(2, '0')).join(' ').padEnd(47, ' ');
      const asc = Array.from(slice, (b) => (b >= 32 && b <= 126 ? String.fromCharCode(b) : '.')).join('');
      lines.push(`${off.toString(16).padStart(4, '0')}: ${hex}  |${asc}|`);
    }
    return {
      bus: 10,
      addr: '0x50',
      size: buf.length,
      blank: nonBlank === 0,
      nonBlankBytes: nonBlank,
      hexdump: lines.join('\n'),
      raw: buf,
    };
  }

  // --- Telemetry & Hardware Diagnostics ---

  readCpuSample() {
    const line = readText('/proc/stat').split('\n')[0] || '';
    const parts = line.split(/\s+/).slice(1).map(Number);
    if (parts.length < 4) return { idle: 0, total: 0 };
    const idle = parts[3] + (parts[4] || 0);
    const total = parts.reduce((a, b) => a + b, 0);
    return { idle, total };
  }

  decodeThrottled(hexStr) {
    const val = parseInt(hexStr, 16) || 0;
    const flags = [];
    if (val & 0x1) flags.push('Under-voltage NOW');
    if (val & 0x2) flags.push('ARM freq capped NOW');
    if (val & 0x4) flags.push('Throttled NOW');
    if (val & 0x8) flags.push('Soft temp limit NOW');
    if (val & 0x10000) flags.push('Under-voltage occurred');
    if (val & 0x20000) flags.push('ARM freq capped occurred');
    if (val & 0x40000) flags.push('Throttling occurred');
    if (val & 0x80000) flags.push('Soft temp limit occurred');
    return { raw: '0x' + val.toString(16), active: (val & 0xf) !== 0, flags };
  }

  async getDiskUsage() {
    const now = Date.now();
    if (now - this.diskCache.ts < 15000 && this.diskCache.data.length) {
      return this.diskCache.data;
    }
    const res = await execAsync('df', ['-B1', '--output=target,size,used,avail,pcent', '/', '/boot/firmware'], 3000);
    const rows = [];
    if (res.ok) {
      for (const line of res.stdout.split('\n').slice(1)) {
        const p = line.trim().split(/\s+/);
        if (p.length >= 5) {
          rows.push({
            mount: p[0],
            total: Number(p[1]),
            used: Number(p[2]),
            avail: Number(p[3]),
            percent: parseInt(p[4], 10) || 0,
          });
        }
      }
    }
    this.diskCache = { ts: now, data: rows };
    return rows;
  }

  async getTelemetry() {
    const tempC = this.readTempC();
    const cpuFreqKhz = parseInt(readText('/sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq', '0'), 10);

    const meminfo = readText('/proc/meminfo');
    const memTotalKb = parseInt((meminfo.match(/MemTotal:\s+(\d+)/) || [])[1] || '0', 10);
    const memAvailKb = parseInt((meminfo.match(/MemAvailable:\s+(\d+)/) || [])[1] || '0', 10);

    const [thrRes, disks] = await Promise.all([
      execAsync('vcgencmd', ['get_throttled'], 2000),
      this.getDiskUsage(),
    ]);
    const thrHex = ((thrRes.stdout || '').match(/throttled=(0x[0-9a-fA-F]+)/) || [])[1] || '0x0';

    const nets = [];
    const ifaces = os.networkInterfaces();
    for (const [name, addrs] of Object.entries(ifaces)) {
      if (name === 'lo') continue;
      const ipv4 = (addrs || []).filter((a) => a.family === 'IPv4').map((a) => a.address);
      const mac = (addrs || []).find((a) => a.mac)?.mac || '';
      const speed = readText(`/sys/class/net/${name}/speed`, '');
      const state = readText(`/sys/class/net/${name}/operstate`, 'unknown');
      nets.push({ name, ipv4, mac, speed: speed ? `${speed} Mbps` : '', state });
    }

    return {
      hostname: os.hostname(),
      model: readText('/proc/device-tree/model', 'Raspberry Pi CM4').replace(/\0/g, ''),
      kernel: os.release(),
      uptimeSec: Math.floor(os.uptime()),
      tempC,
      cpuPercent: this.cpuPercent,
      cpuMhz: Math.round(cpuFreqKhz / 1000),
      loadAvg: os.loadavg().map((n) => Number(n.toFixed(2))),
      memTotal: memTotalKb * 1024,
      memUsed: Math.max(0, (memTotalKb - memAvailKb) * 1024),
      throttled: this.decodeThrottled(thrHex),
      disks,
      network: nets,
    };
  }

  async getHardwareInfo() {
    if ((!this.cameraListCache || this.cameraListCache === 'Unavailable') && !this.camProc) {
      await this.refreshCameraList();
    }
    const [usbRes, pinRes] = await Promise.all([
      execAsync('lsusb', [], 3000),
      execAsync('pinctrl', ['get', '2,3,4,5,13,18,44,45'], 2000),
    ]);

    const i2cBuses = [];
    try {
      for (const entry of fs.readdirSync('/sys/bus/i2c/devices')) {
        if (/^i2c-(0|1|10)$/.test(entry)) {
          const busNum = entry.split('-')[1];
          const label = busNum === '1' ? 'External I2C / Qwiic (GPIO 2/3)'
            : busNum === '10' ? 'Camera CSI1 + EEPROM (GPIO 44/45)'
            : 'Internal I2C0 (GPIO 0/1)';
          i2cBuses.push({ bus: Number(busNum), device: `/dev/${entry}`, label });
        }
      }
      i2cBuses.sort((a, b) => a.bus - b.bus);
    } catch {}

    return {
      camera: this.cameraListCache,
      pwm: { ready: this.pwmReady, chip: PWM_CHIP, channels: ['pwm0 (GPIO 18)', 'pwm1 (GPIO 13)'], error: this.pwmError },
      statusLeds: this.getStatusLedsState().available,
      i2cBuses,
      usb: usbRes.ok ? usbRes.stdout.trim().split('\n').filter(Boolean) : [],
      gpio: pinRes.ok ? pinRes.stdout.trim().split('\n').filter(Boolean) : [],
    };
  }

  async scanI2c() {
    const script = `
import fcntl, os, json, glob
I2C_SLAVE = 0x0703
out = {}
for bus in [1, 10, 0]:
    dev = f'/dev/i2c-{bus}'
    if not os.path.exists(dev):
        continue
    bound = {}
    for p in glob.glob(f'/sys/bus/i2c/devices/{bus}-*'):
        name_p = os.path.join(p, 'name')
        addr_hex = '0x' + p.split('-')[-1].lstrip('0')
        if addr_hex == '0x': addr_hex = '0x0'
        drv = os.path.basename(os.readlink(os.path.join(p, 'driver'))) if os.path.exists(os.path.join(p, 'driver')) else None
        nm = open(name_p).read().strip() if os.path.exists(name_p) else ''
        if drv:
            bound[addr_hex] = f'{nm} ({drv})'
    found = []
    try:
        fd = os.open(dev, os.O_RDWR)
        for addr in range(0x03, 0x78):
            ah = hex(addr)
            if ah in bound:
                found.append({'addr': ah, 'info': bound[ah], 'bound': True})
                continue
            try:
                fcntl.ioctl(fd, I2C_SLAVE, addr)
                os.read(fd, 1)
                info = 'Calibration EEPROM' if (bus == 10 and addr == 0x50) else 'Detected'
                found.append({'addr': ah, 'info': info, 'bound': False})
            except OSError:
                pass
        os.close(fd)
    except Exception as e:
        out[str(bus)] = {'error': str(e), 'devices': []}
        continue
    out[str(bus)] = {'devices': found}
print(json.dumps(out))
`;
    const res = await execAsync('python3', ['-c', script], 5000);
    if (!res.ok) return { error: res.stderr || res.error || 'I2C scan failed', buses: {} };
    try {
      return { buses: JSON.parse(res.stdout) };
    } catch (e) {
      return { error: e.message, buses: {} };
    }
  }

  async getFullState() {
    const telemetry = await this.getTelemetry();
    return {
      illumination: { ...this.config.illumination, ready: this.pwmReady, error: this.pwmError },
      statusLeds: this.getStatusLedsState(),
      camera: this.getCameraState(),
      crosshair: { ...this.config.crosshair },
      safety: this.getSafetyState(),
      auth: this.getAuthPublicState(),
      profiles: Object.keys(this.config.profiles),
      telemetry,
    };
  }

  async shutdown() {
    this.clearIdleTimer();
    if (this.monitorTimer) clearInterval(this.monitorTimer);
    if (this.illumBlinkTimer) clearInterval(this.illumBlinkTimer);
    if (this.ethLedTimer) clearInterval(this.ethLedTimer);
    if (this.identifyTimer) clearInterval(this.identifyTimer);
    for (const k of ['green', 'yellow']) {
      if (this.statusTimers[k]) clearInterval(this.statusTimers[k]);
    }
    this.camDesired = false;
    await this._stopStreamImpl();
    this.writePwmChannel(0, 0, 1000);
    this.writePwmChannel(1, 0, 1000);
  }
}

module.exports = { LimelightHardware };
