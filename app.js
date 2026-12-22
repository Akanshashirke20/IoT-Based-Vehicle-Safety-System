/* ==============================================================================
   Smart Ignition Interlock & Driver Eligibility System - Dashboard Logic (v2.2)
   Two-Way USB Web Serial & Live Telemetry Console (Bug-Free Sliders & Live Controls)
   ============================================================================== */

// State tracking
let port = null;
let reader = null;
let isConnected = false;
let serialReadLoopRunning = false;

// Command Queue & Mutex to prevent WritableStream locked errors
let isWritingCommand = false;
const commandQueue = [];

// Interaction Timestamps to prevent incoming 250ms telemetry from snapping sliders back
const lastSliderInteraction = {
  MQ3: 0,
  MQ2: 0,
  MIN_WT: 0,
  ADULT_WT: 0
};
let lastToggleInteraction = 0;
let isBuzzerMuted = false;

// Debounce timer collection for smooth slider streaming
const debounceTimers = {};

// Latest sensor cache for auto-tuning
let latestMQ3 = 45;
let latestMQ2 = 40;
let latestWeight = 0.0;

// Telemetry History for Strip Chart
const MAX_CHART_POINTS = 60;
const historyData = {
  weight: [],
  mq3: [],
  mq2: []
};

// DOM Elements Cache
const dom = {
  btnConnectSerial: document.getElementById('btnConnectSerial'),
  btnDisconnectSerial: document.getElementById('btnDisconnectSerial'),
  baudSelect: document.getElementById('baudSelect'),
  connStatusBadge: document.getElementById('connStatusBadge'),
  connStatusText: document.getElementById('connStatusText'),

  // Engine Hero
  engineHeroCard: document.getElementById('engineHeroCard'),
  iconLocked: document.getElementById('iconLocked'),
  iconUnlocked: document.getElementById('iconUnlocked'),
  engineStatusText: document.getElementById('engineStatusText'),
  driverStatusDescription: document.getElementById('driverStatusDescription'),
  currentModeTag: document.getElementById('currentModeTag'),

  // Status Pills
  pillEligibility: document.getElementById('pillEligibility'),
  pillEligibilityText: document.getElementById('pillEligibilityText'),
  pillBuzzer: document.getElementById('pillBuzzer'),
  pillBuzzerText: document.getElementById('pillBuzzerText'),
  pillTelemetryText: document.getElementById('pillTelemetryText'),

  // Sensor Values & Meters
  valWeight: document.getElementById('valWeight'),
  badgeWeight: document.getElementById('badgeWeight'),
  meterWeightFill: document.getElementById('meterWeightFill'),
  markerMinWt: document.getElementById('markerMinWt'),
  markerAdultWt: document.getElementById('markerAdultWt'),
  labelMinWt: document.getElementById('labelMinWt'),
  labelAdultWt: document.getElementById('labelAdultWt'),

  valMQ3: document.getElementById('valMQ3'),
  badgeMQ3: document.getElementById('badgeMQ3'),
  meterMQ3Fill: document.getElementById('meterMQ3Fill'),
  markerMQ3: document.getElementById('markerMQ3'),
  labelMQ3Th: document.getElementById('labelMQ3Th'),

  valMQ2: document.getElementById('valMQ2'),
  badgeMQ2: document.getElementById('badgeMQ2'),
  meterMQ2Fill: document.getElementById('meterMQ2Fill'),
  markerMQ2: document.getElementById('markerMQ2'),
  labelMQ2Th: document.getElementById('labelMQ2Th'),

  // Sensor Toggles
  chkUseWeight: document.getElementById('chkUseWeight'),
  chkUseMQ3: document.getElementById('chkUseMQ3'),
  chkUseMQ2: document.getElementById('chkUseMQ2'),
  badgeNVSStatus: document.getElementById('badgeNVSStatus'),
  subWeightStatus: document.getElementById('subWeightStatus'),
  subMQ3Status: document.getElementById('subMQ3Status'),
  subMQ2Status: document.getElementById('subMQ2Status'),

  // Chart Canvas
  canvas: document.getElementById('telemetryCanvas'),

  // Control Buttons & Inputs
  btnModeAuto: document.getElementById('btnModeAuto'),
  btnModeLock: document.getElementById('btnModeLock'),
  btnModeUnlock: document.getElementById('btnModeUnlock'),
  inputCalFactor: document.getElementById('inputCalFactor'),
  btnSetCal: document.getElementById('btnSetCal'),
  currentCalDisplay: document.getElementById('currentCalDisplay'),
  btnQuickTare: document.getElementById('btnQuickTare'),
  btnFullTare: document.getElementById('btnFullTare'),

  // Sliders & Numeric Inputs
  rangeMQ3: document.getElementById('rangeMQ3'),
  inputMQ3Th: document.getElementById('inputMQ3Th'),
  btnApplyMQ3: document.getElementById('btnApplyMQ3'),

  rangeMQ2: document.getElementById('rangeMQ2'),
  inputMQ2Th: document.getElementById('inputMQ2Th'),
  btnApplyMQ2: document.getElementById('btnApplyMQ2'),

  rangeMinWt: document.getElementById('rangeMinWt'),
  inputMinWt: document.getElementById('inputMinWt'),
  btnApplyMinWt: document.getElementById('btnApplyMinWt'),

  rangeAdultWt: document.getElementById('rangeAdultWt'),
  inputAdultWt: document.getElementById('inputAdultWt'),
  btnApplyAdultWt: document.getElementById('btnApplyAdultWt'),

  // Console / Terminal
  terminalLog: document.getElementById('terminalLog'),
  cmdForm: document.getElementById('cmdForm'),
  cmdInput: document.getElementById('cmdInput'),
  btnClearLog: document.getElementById('btnClearLog'),
  chkAutoScroll: document.getElementById('chkAutoScroll')
};

// -----------------------------------------------------------------------------
// Initialization
// -----------------------------------------------------------------------------
window.addEventListener('DOMContentLoaded', () => {
  setupEventListeners();
  initCanvas();
  renderChart();

  // Check Web Serial support
  if (!('serial' in navigator)) {
    logToTerminal('[Notice] Web Serial API is not supported in this browser. Please open in Google Chrome or Microsoft Edge.', 'system-msg');
    dom.btnConnectSerial.innerHTML = '<span>Browser Unsupported (Use Chrome/Edge)</span>';
    dom.btnConnectSerial.disabled = true;
  }
});

// -----------------------------------------------------------------------------
// Setup Event Listeners (Rock-solid Slider & Input Binding)
// -----------------------------------------------------------------------------
function setupEventListeners() {
  // Connection
  dom.btnConnectSerial.addEventListener('click', connectSerialPort);
  dom.btnDisconnectSerial.addEventListener('click', disconnectSerialPort);

  // Tare & Cal
  dom.btnQuickTare.addEventListener('click', () => sendCommand('TARE'));
  dom.btnFullTare.addEventListener('click', () => sendCommand('TARE'));

  dom.btnSetCal.addEventListener('click', () => {
    const cal = parseFloat(dom.inputCalFactor.value);
    if (!isNaN(cal) && cal > 0) {
      sendCommand(`CAL:${cal.toFixed(1)}`);
      flashButtonSuccess(dom.btnSetCal, 'Set Cal');
    }
  });

  // ---------------------------------------------------------------------------
  // 1. MQ-3 Threshold Controls (Live Drag + Number Input)
  // ---------------------------------------------------------------------------
  dom.rangeMQ3.addEventListener('input', (e) => {
    const val = parseInt(e.target.value, 10);
    lastSliderInteraction.MQ3 = Date.now();
    dom.inputMQ3Th.value = val;
    dom.labelMQ3Th.textContent = `Threshold: ${val}`;
    dom.markerMQ3.style.left = `${(val / 2000.0) * 100}%`;
    debounceSendSlider('MQ3', `MQ3_TH:${val}`, 90);
  });

  dom.rangeMQ3.addEventListener('change', (e) => {
    const val = parseInt(e.target.value, 10);
    lastSliderInteraction.MQ3 = Date.now();
    clearTimeout(debounceTimers['MQ3']);
    sendCommand(`MQ3_TH:${val}`);
    flashButtonSuccess(dom.btnApplyMQ3, 'Set');
  });

  dom.inputMQ3Th.addEventListener('input', (e) => {
    const val = parseInt(e.target.value, 10);
    if (!isNaN(val)) {
      lastSliderInteraction.MQ3 = Date.now();
      dom.rangeMQ3.value = val;
      dom.labelMQ3Th.textContent = `Threshold: ${val}`;
      dom.markerMQ3.style.left = `${(val / 2000.0) * 100}%`;
    }
  });

  dom.inputMQ3Th.addEventListener('change', (e) => {
    applyThreshold('MQ3');
  });
  dom.inputMQ3Th.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') applyThreshold('MQ3');
  });

  // ---------------------------------------------------------------------------
  // 2. MQ-2 Threshold Controls (Live Drag + Number Input)
  // ---------------------------------------------------------------------------
  dom.rangeMQ2.addEventListener('input', (e) => {
    const val = parseInt(e.target.value, 10);
    lastSliderInteraction.MQ2 = Date.now();
    dom.inputMQ2Th.value = val;
    dom.labelMQ2Th.textContent = `Threshold: ${val}`;
    dom.markerMQ2.style.left = `${(val / 2000.0) * 100}%`;
    debounceSendSlider('MQ2', `MQ2_TH:${val}`, 90);
  });

  dom.rangeMQ2.addEventListener('change', (e) => {
    const val = parseInt(e.target.value, 10);
    lastSliderInteraction.MQ2 = Date.now();
    clearTimeout(debounceTimers['MQ2']);
    sendCommand(`MQ2_TH:${val}`);
    flashButtonSuccess(dom.btnApplyMQ2, 'Set');
  });

  dom.inputMQ2Th.addEventListener('input', (e) => {
    const val = parseInt(e.target.value, 10);
    if (!isNaN(val)) {
      lastSliderInteraction.MQ2 = Date.now();
      dom.rangeMQ2.value = val;
      dom.labelMQ2Th.textContent = `Threshold: ${val}`;
      dom.markerMQ2.style.left = `${(val / 2000.0) * 100}%`;
    }
  });

  dom.inputMQ2Th.addEventListener('change', (e) => {
    applyThreshold('MQ2');
  });
  dom.inputMQ2Th.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') applyThreshold('MQ2');
  });

  // ---------------------------------------------------------------------------
  // 3. Min Seat Weight Controls (Live Drag + Number Input)
  // ---------------------------------------------------------------------------
  dom.rangeMinWt.addEventListener('input', (e) => {
    const val = parseFloat(e.target.value);
    lastSliderInteraction.MIN_WT = Date.now();
    dom.inputMinWt.value = val.toFixed(1);
    dom.labelMinWt.textContent = `Min: ${val.toFixed(1)}kg`;
    dom.markerMinWt.style.left = `${(val / 80.0) * 100}%`;
    debounceSendSlider('MIN_WT', `MIN_WT:${val.toFixed(1)}`, 90);
  });

  dom.rangeMinWt.addEventListener('change', (e) => {
    const val = parseFloat(e.target.value);
    lastSliderInteraction.MIN_WT = Date.now();
    clearTimeout(debounceTimers['MIN_WT']);
    sendCommand(`MIN_WT:${val.toFixed(1)}`);
    flashButtonSuccess(dom.btnApplyMinWt, 'Set');
  });

  dom.inputMinWt.addEventListener('input', (e) => {
    const val = parseFloat(e.target.value);
    if (!isNaN(val)) {
      lastSliderInteraction.MIN_WT = Date.now();
      dom.rangeMinWt.value = val;
      dom.labelMinWt.textContent = `Min: ${val.toFixed(1)}kg`;
      dom.markerMinWt.style.left = `${(val / 80.0) * 100}%`;
    }
  });

  dom.inputMinWt.addEventListener('change', (e) => {
    applyThreshold('MIN_WT');
  });
  dom.inputMinWt.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') applyThreshold('MIN_WT');
  });

  // ---------------------------------------------------------------------------
  // 4. Adult Weight Controls (Live Drag + Number Input)
  // ---------------------------------------------------------------------------
  dom.rangeAdultWt.addEventListener('input', (e) => {
    const val = parseFloat(e.target.value);
    lastSliderInteraction.ADULT_WT = Date.now();
    dom.inputAdultWt.value = val.toFixed(1);
    dom.labelAdultWt.textContent = `Adult: ${val.toFixed(1)}kg`;
    dom.markerAdultWt.style.left = `${(val / 80.0) * 100}%`;
    debounceSendSlider('ADULT_WT', `ADULT_WT:${val.toFixed(1)}`, 90);
  });

  dom.rangeAdultWt.addEventListener('change', (e) => {
    const val = parseFloat(e.target.value);
    lastSliderInteraction.ADULT_WT = Date.now();
    clearTimeout(debounceTimers['ADULT_WT']);
    sendCommand(`ADULT_WT:${val.toFixed(1)}`);
    flashButtonSuccess(dom.btnApplyAdultWt, 'Set');
  });

  dom.inputAdultWt.addEventListener('input', (e) => {
    const val = parseFloat(e.target.value);
    if (!isNaN(val)) {
      lastSliderInteraction.ADULT_WT = Date.now();
      dom.rangeAdultWt.value = val;
      dom.labelAdultWt.textContent = `Adult: ${val.toFixed(1)}kg`;
      dom.markerAdultWt.style.left = `${(val / 80.0) * 100}%`;
    }
  });

  dom.inputAdultWt.addEventListener('change', (e) => {
    applyThreshold('ADULT_WT');
  });
  dom.inputAdultWt.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') applyThreshold('ADULT_WT');
  });

  // Terminal Manual Form Submit
  dom.cmdForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const cmd = dom.cmdInput.value.trim();
    if (cmd) {
      sendCommand(cmd);
      dom.cmdInput.value = '';
    }
  });

  dom.btnClearLog.addEventListener('click', () => {
    dom.terminalLog.innerHTML = '<div class="log-line system-msg">[Console Cleared]</div>';
  });
}

// -----------------------------------------------------------------------------
// Slider Debouncer
// -----------------------------------------------------------------------------
function debounceSendSlider(key, cmdStr, delayMs = 90) {
  clearTimeout(debounceTimers[key]);
  debounceTimers[key] = setTimeout(() => {
    sendCommand(cmdStr);
  }, delayMs);
}

function flashButtonSuccess(btnElement, originalText = 'Set') {
  if (!btnElement) return;
  btnElement.classList.add('saved');
  btnElement.textContent = '✓';
  setTimeout(() => {
    btnElement.classList.remove('saved');
    btnElement.textContent = originalText;
  }, 900);
}

// -----------------------------------------------------------------------------
// Global Threshold Applier (Triggered by 'Set' buttons or Enter key)
// -----------------------------------------------------------------------------
window.applyThreshold = function(type) {
  switch (type) {
    case 'MQ3': {
      const val = parseInt(dom.inputMQ3Th.value, 10);
      if (!isNaN(val)) {
        lastSliderInteraction.MQ3 = Date.now();
        dom.rangeMQ3.value = val;
        sendCommand(`MQ3_TH:${val}`);
        flashButtonSuccess(dom.btnApplyMQ3, 'Set');
      }
      break;
    }
    case 'MQ2': {
      const val = parseInt(dom.inputMQ2Th.value, 10);
      if (!isNaN(val)) {
        lastSliderInteraction.MQ2 = Date.now();
        dom.rangeMQ2.value = val;
        sendCommand(`MQ2_TH:${val}`);
        flashButtonSuccess(dom.btnApplyMQ2, 'Set');
      }
      break;
    }
    case 'MIN_WT': {
      const val = parseFloat(dom.inputMinWt.value);
      if (!isNaN(val)) {
        lastSliderInteraction.MIN_WT = Date.now();
        dom.rangeMinWt.value = val;
        sendCommand(`MIN_WT:${val.toFixed(1)}`);
        flashButtonSuccess(dom.btnApplyMinWt, 'Set');
      }
      break;
    }
    case 'ADULT_WT': {
      const val = parseFloat(dom.inputAdultWt.value);
      if (!isNaN(val)) {
        lastSliderInteraction.ADULT_WT = Date.now();
        dom.rangeAdultWt.value = val;
        sendCommand(`ADULT_WT:${val.toFixed(1)}`);
        flashButtonSuccess(dom.btnApplyAdultWt, 'Set');
      }
      break;
    }
  }
};

// -----------------------------------------------------------------------------
// Web Serial API Connection & Hardware Plug/Unplug Listeners
// -----------------------------------------------------------------------------
if ('serial' in navigator) {
  navigator.serial.addEventListener('disconnect', (event) => {
    logToTerminal('[Hardware Disconnected] USB cable was unplugged!', 'error');
    handleDeviceDisconnected();
  });

  navigator.serial.addEventListener('connect', (event) => {
    logToTerminal('[Hardware Attached] ESP32 detected on USB. Click "Connect USB (COM6)" to resume.', 'system-msg');
    dom.btnConnectSerial.innerHTML = '<span>⚡ Re-Connect USB (COM6)</span>';
  });
}

function handleDeviceDisconnected() {
  serialReadLoopRunning = false;
  isConnected = false;
  if (reader) {
    try { reader.releaseLock(); } catch(e){}
    reader = null;
  }
  port = null;
  isWritingCommand = false;
  commandQueue.length = 0;
  updateConnectionUI(false);
  dom.connStatusText.textContent = 'DISCONNECTED (UNPLUGGED)';
  dom.btnConnectSerial.innerHTML = '<span>⚡ Re-Connect USB (COM6)</span>';
}

async function connectSerialPort() {
  try {
    const baudRate = parseInt(dom.baudSelect.value, 10);
    logToTerminal(`[Connecting] Requesting USB Serial Port at ${baudRate} baud...`, 'system-msg');

    port = await navigator.serial.requestPort();
    await port.open({ baudRate: baudRate });

    isConnected = true;
    updateConnectionUI(true);
    logToTerminal(`[Connected] Serial port opened successfully at ${baudRate} baud.`, 'ack');

    // Query immediate status
    setTimeout(() => {
      sendCommand('STATUS');
    }, 400);

    // Start read loop
    readSerialStream();

  } catch (err) {
    console.error('Serial Connection Error:', err);
    logToTerminal(`[Connection Error] ${err.message}`, 'error');
    updateConnectionUI(false);
  }
}

async function disconnectSerialPort() {
  try {
    serialReadLoopRunning = false;
    if (reader) {
      await reader.cancel();
      reader.releaseLock();
      reader = null;
    }
    if (port) {
      await port.close();
      port = null;
    }
    isConnected = false;
    updateConnectionUI(false);
    logToTerminal('[Disconnected] Serial port closed.', 'system-msg');
  } catch (err) {
    console.error('Disconnect Error:', err);
    logToTerminal(`[Disconnect Error] ${err.message}`, 'error');
  }
}

function updateConnectionUI(connected) {
  if (connected) {
    dom.connStatusBadge.classList.add('connected');
    dom.connStatusText.textContent = 'CONNECTED (USB)';
    dom.btnConnectSerial.classList.add('hidden');
    dom.btnDisconnectSerial.classList.remove('hidden');
    dom.baudSelect.disabled = true;
  } else {
    dom.connStatusBadge.classList.remove('connected');
    dom.connStatusText.textContent = 'DISCONNECTED';
    dom.btnConnectSerial.classList.remove('hidden');
    dom.btnDisconnectSerial.classList.add('hidden');
    dom.baudSelect.disabled = false;
  }
}

// -----------------------------------------------------------------------------
// Serial Stream Reader Loop (Line-buffered JSON)
// -----------------------------------------------------------------------------
async function readSerialStream() {
  serialReadLoopRunning = true;
  let lineBuffer = '';

  const textDecoder = new TextDecoderStream();
  const readableStreamClosed = port.readable.pipeTo(textDecoder.writable);
  reader = textDecoder.readable.getReader();

  try {
    while (serialReadLoopRunning) {
      const { value, done } = await reader.read();
      if (done) break;

      if (value) {
        lineBuffer += value;
        const lines = lineBuffer.split(/\r?\n/);
        lineBuffer = lines.pop(); // keep trailing incomplete chunk

        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed.length > 0) {
            handleIncomingSerialLine(trimmed);
          }
        }
      }
    }
  } catch (err) {
    if (serialReadLoopRunning) {
      console.error('Stream read error:', err);
      logToTerminal(`[USB Disconnected] Cable unplugged or port closed (${err.message}).`, 'error');
      handleDeviceDisconnected();
    }
  } finally {
    if (reader) {
      reader.releaseLock();
    }
  }
}

// -----------------------------------------------------------------------------
// Incoming Line Dispatcher & JSON Telemetry Parser
// -----------------------------------------------------------------------------
function handleIncomingSerialLine(raw) {
  let cleaned = raw.trim();
  // Resilient JSON sanitizer: strip any accidental trailing quotes like ,"muted":0"} -> ,"muted":0}
  cleaned = cleaned.replace(/([0-9a-zA-Z_])"\s*}$/, '$1}');

  if (cleaned.startsWith('{') && cleaned.endsWith('}')) {
    try {
      const data = JSON.parse(cleaned);

      // Check if it's the continuous telemetry packet
      if (data.weight !== undefined && data.status !== undefined) {
        processTelemetryPacket(data);
        return;
      }

      // Check for ACK or system messages
      if (data.ack) {
        logToTerminal(`[ACK] ${data.ack}` + (data.mode ? ` (Mode: ${data.mode})` : '') + (data.cal ? ` (Cal: ${data.cal})` : ''), 'ack');
        return;
      }

      if (data.status === 'BOOT_COMPLETE') {
        logToTerminal(`[Boot] ESP32 Ready (${data.version || 'v2.4'}) - Motor: ${data.motor_pins || 'D27/D14'}`, 'system-msg');
        return;
      }

      if (data.warn) {
        logToTerminal(`[Warning] ${data.warn}`, 'system-msg');
        return;
      }

    } catch (e) {
      console.warn('JSON Parse Error on incoming line:', cleaned, e);
    }
  }

  logToTerminal(raw, 'incoming');
}

// -----------------------------------------------------------------------------
// Process Telemetry Packet & Update All UI Elements (Without Clobbering User)
// -----------------------------------------------------------------------------
function processTelemetryPacket(d) {
  const weight = parseFloat(d.weight) || 0.0;
  const mq3 = parseInt(d.mq3, 10) || 0;
  const mq2 = parseInt(d.mq2, 10) || 0;
  const status = d.status || 'NO_DRIVER';
  const engine = d.engine || 'LOCKED';
  const mode = d.mode || 'AUTO';
  const cal = parseFloat(d.cal) || 24000.0;
  const mq3Th = parseInt(d.mq3_th, 10) || 350;
  const mq2Th = parseInt(d.mq2_th, 10) || 350;
  const minWt = parseFloat(d.min_wt) || 3.0;
  const adultWt = parseFloat(d.adult_wt) || 15.0;

  // Cache for auto-tuning
  latestMQ3 = mq3;
  latestMQ2 = mq2;
  latestWeight = weight;

  // 1. Engine Hero State
  const isLocked = (engine === 'LOCKED');
  if (isLocked) {
    dom.engineHeroCard.className = 'card status-hero-card engine-locked';
    dom.engineStatusText.textContent = 'ENGINE LOCKED';
    dom.iconLocked.classList.remove('hidden');
    dom.iconUnlocked.classList.add('hidden');
  } else {
    dom.engineHeroCard.className = 'card status-hero-card engine-unlocked';
    dom.engineStatusText.textContent = 'ENGINE UNLOCKED';
    dom.iconLocked.classList.add('hidden');
    dom.iconUnlocked.classList.remove('hidden');
  }

  // 2. Driver Status & Description
  dom.currentModeTag.textContent = `MODE: ${mode}`;

  let desc = '';
  let buzzerStateText = 'BUZZER: OFF';
  let buzzerDotClass = '';

  switch (status) {
    case 'NO_DRIVER':
      desc = `Seat is empty (Weight: ${weight.toFixed(1)} kg < ${minWt.toFixed(1)} kg min cutoff). Interlock active, engine disabled.`;
      dom.pillEligibilityText.textContent = 'NO DRIVER';
      dom.pillEligibility.querySelector('.pill-dot').className = 'pill-dot';
      buzzerStateText = 'BUZZER: OFF';
      buzzerDotClass = 'pill-dot';
      break;

    case 'UNDERAGE':
      desc = `Underweight driver detected (${weight.toFixed(1)} kg < ${adultWt.toFixed(1)} kg adult threshold). Engine locked, alert beeping.`;
      dom.pillEligibilityText.textContent = 'UNDERAGE / LOW WT';
      dom.pillEligibility.querySelector('.pill-dot').className = 'pill-dot amber';
      buzzerStateText = 'BUZZER: BEEPING (180ms)';
      buzzerDotClass = 'pill-dot amber';
      break;

    case 'ALCOHOL_DETECTED':
      const trigger = (mq3 > mq3Th && mq2 > mq2Th) ? 'MQ-3 & MQ-2' : (mq3 > mq3Th ? 'MQ-3 (Alcohol/Match)' : 'MQ-2 (Flame/Gas)');
      desc = `HAZARD / ALCOHOL DETECTED via ${trigger}! Threshold exceeded. Engine locked, continuous alarm sounding!`;
      dom.pillEligibilityText.textContent = 'ALCOHOL DETECTED';
      dom.pillEligibility.querySelector('.pill-dot').className = 'pill-dot red';
      buzzerStateText = 'BUZZER: ALARM ON';
      buzzerDotClass = 'pill-dot red';
      break;

    case 'DRIVER_ELIGIBLE':
      desc = `Driver verified: Weight verified (${weight.toFixed(1)} kg) & alcohol-free. Safe to drive! Engine running forward.`;
      dom.pillEligibilityText.textContent = 'DRIVER ELIGIBLE';
      dom.pillEligibility.querySelector('.pill-dot').className = 'pill-dot green';
      buzzerStateText = 'BUZZER: OFF';
      buzzerDotClass = 'pill-dot green';
      break;
  }

  dom.driverStatusDescription.textContent = desc;
  dom.pillBuzzerText.textContent = buzzerStateText;
  dom.pillBuzzer.querySelector('.pill-dot').className = buzzerDotClass;

  // 3. Weight Sensor Card
  dom.valWeight.textContent = weight.toFixed(1);
  const wtPercent = Math.min(100, Math.max(0, (weight / 80.0) * 100));
  dom.meterWeightFill.style.width = `${wtPercent}%`;

  if (weight < minWt) {
    dom.badgeWeight.textContent = 'Empty Seat';
    dom.badgeWeight.className = 'metric-badge';
  } else if (weight < adultWt) {
    dom.badgeWeight.textContent = 'Child / Low Wt';
    dom.badgeWeight.className = 'metric-badge warn';
  } else {
    dom.badgeWeight.textContent = 'Adult Driver';
    dom.badgeWeight.className = 'metric-badge safe';
  }

  // Position markers
  dom.markerMinWt.style.left = `${(minWt / 80.0) * 100}%`;
  dom.markerAdultWt.style.left = `${(adultWt / 80.0) * 100}%`;
  dom.labelMinWt.textContent = `Min: ${minWt.toFixed(1)}kg`;
  dom.labelAdultWt.textContent = `Adult: ${adultWt.toFixed(1)}kg`;

  // 4. MQ-3 Alcohol Sensor Card
  dom.valMQ3.textContent = mq3;
  const mq3Percent = Math.min(100, Math.max(0, (mq3 / 2000.0) * 100));
  dom.meterMQ3Fill.style.width = `${mq3Percent}%`;
  dom.markerMQ3.style.left = `${(mq3Th / 2000.0) * 100}%`;
  dom.labelMQ3Th.textContent = `Threshold: ${mq3Th}`;

  if (mq3 > mq3Th) {
    dom.badgeMQ3.textContent = 'Match / Alcohol Spike!';
    dom.badgeMQ3.className = 'metric-badge danger';
  } else {
    dom.badgeMQ3.textContent = 'Sober';
    dom.badgeMQ3.className = 'metric-badge safe';
  }

  // 5. MQ-2 Backup Sensor Card
  dom.valMQ2.textContent = mq2;
  const mq2Percent = Math.min(100, Math.max(0, (mq2 / 2000.0) * 100));
  dom.meterMQ2Fill.style.width = `${mq2Percent}%`;
  dom.markerMQ2.style.left = `${(mq2Th / 2000.0) * 100}%`;
  dom.labelMQ2Th.textContent = `Threshold: ${mq2Th}`;

  if (mq2 > mq2Th) {
    dom.badgeMQ2.textContent = 'Flame / Smoke!';
    dom.badgeMQ2.className = 'metric-badge danger';
  } else {
    dom.badgeMQ2.textContent = 'Safe';
    dom.badgeMQ2.className = 'metric-badge safe';
  }

  // 6. Safe Sync of Sliders & Number Inputs
  // ONLY update controls if the user has NOT touched them in the last 2500ms
  // and the user is NOT actively focusing on that input element!
  const now = Date.now();
  dom.currentCalDisplay.textContent = cal.toFixed(1);

  // 6b. Sync Sensor Consideration Checkboxes & Badges
  const useWt = (d.use_wt !== undefined) ? (d.use_wt !== 0) : true;
  const useMQ3 = (d.use_mq3 !== undefined) ? (d.use_mq3 !== 0) : true;
  const useMQ2 = (d.use_mq2 !== undefined) ? (d.use_mq2 !== 0) : true;

  if (now - lastToggleInteraction > 2500) {
    if (dom.chkUseWeight) dom.chkUseWeight.checked = useWt;
    if (dom.chkUseMQ3) dom.chkUseMQ3.checked = useMQ3;
    if (dom.chkUseMQ2) dom.chkUseMQ2.checked = useMQ2;
  }

  // Visual Override for Bypassed Sensors on Metric Cards
  if (!useWt) {
    dom.badgeWeight.textContent = 'Bypassed (Ignored)';
    dom.badgeWeight.className = 'metric-badge bypassed';
    if (dom.subWeightStatus) dom.subWeightStatus.textContent = 'Status: BYPASSED (Will not lock for weight)';
  } else {
    if (dom.subWeightStatus) dom.subWeightStatus.textContent = 'Evaluates empty seat & underage driver';
  }

  if (!useMQ3) {
    dom.badgeMQ3.textContent = 'Bypassed';
    dom.badgeMQ3.className = 'metric-badge bypassed';
    if (dom.subMQ3Status) dom.subMQ3Status.textContent = 'Status: BYPASSED (Breath check ignored)';
  } else {
    if (dom.subMQ3Status) dom.subMQ3Status.textContent = 'Breath check & match flame lockout';
  }

  if (!useMQ2) {
    dom.badgeMQ2.textContent = 'Bypassed';
    dom.badgeMQ2.className = 'metric-badge bypassed';
    if (dom.subMQ2Status) dom.subMQ2Status.textContent = 'Status: BYPASSED (Backup check ignored)';
  } else {
    if (dom.subMQ2Status) dom.subMQ2Status.textContent = 'Backup alcohol, smoke & gas check';
  }

  // 6c. Handle Buzzer Mute UI Sync
  if (d.muted !== undefined) {
    const isMuted = (d.muted !== 0);
    isBuzzerMuted = isMuted;
    const muteTitle = document.getElementById('labelMuteTitle');
    const muteStatus = document.getElementById('subMuteStatus');
    const muteBtn = document.getElementById('btnMuteBuzzer');
    if (muteTitle) muteTitle.textContent = isMuted ? 'Unmute Buzzer 🔔' : 'Mute Buzzer 🔇';
    if (muteStatus) muteStatus.textContent = isMuted ? 'Buzzer is SILENCED (Click to restore)' : 'Click to silence alarm';
    if (muteBtn) muteBtn.classList.toggle('active', isMuted);
    if (isMuted) {
      dom.pillBuzzerText.textContent = 'BUZZER: MUTED';
      dom.pillBuzzer.querySelector('.pill-dot').className = 'pill-dot';
    }
  }

  if (now - lastSliderInteraction.MQ3 > 2500 && document.activeElement !== dom.rangeMQ3 && document.activeElement !== dom.inputMQ3Th) {
    dom.rangeMQ3.value = mq3Th;
    dom.inputMQ3Th.value = mq3Th;
  }

  if (now - lastSliderInteraction.MQ2 > 2500 && document.activeElement !== dom.rangeMQ2 && document.activeElement !== dom.inputMQ2Th) {
    dom.rangeMQ2.value = mq2Th;
    dom.inputMQ2Th.value = mq2Th;
  }

  if (now - lastSliderInteraction.MIN_WT > 2500 && document.activeElement !== dom.rangeMinWt && document.activeElement !== dom.inputMinWt) {
    dom.rangeMinWt.value = minWt;
    dom.inputMinWt.value = minWt.toFixed(1);
  }

  if (now - lastSliderInteraction.ADULT_WT > 2500 && document.activeElement !== dom.rangeAdultWt && document.activeElement !== dom.inputAdultWt) {
    dom.rangeAdultWt.value = adultWt;
    dom.inputAdultWt.value = adultWt.toFixed(1);
  }

  // 7. Update Mode Toggle Buttons
  dom.btnModeAuto.classList.toggle('active', mode === 'AUTO');
  dom.btnModeLock.classList.toggle('active', mode === 'LOCK');
  dom.btnModeUnlock.classList.toggle('active', mode === 'UNLOCK');

  // 8. Push to Rolling Chart Data
  historyData.weight.push(weight);
  historyData.mq3.push(mq3);
  historyData.mq2.push(mq2);

  if (historyData.weight.length > MAX_CHART_POINTS) {
    historyData.weight.shift();
    historyData.mq3.shift();
    historyData.mq2.shift();
  }

  renderChart();
}

// -----------------------------------------------------------------------------
// Robust Asynchronous Serial Command Queue (Zero Stream Locks)
// -----------------------------------------------------------------------------
function sendCommand(cmdStr) {
  if (!port || !port.writable) {
    logToTerminal(`[Simulated Send] ${cmdStr} (Connect USB first to send to ESP32)`, 'outgoing');
    return;
  }
  commandQueue.push(cmdStr);
  processCommandQueue();
}

async function processCommandQueue() {
  if (isWritingCommand || commandQueue.length === 0) return;
  if (!port || !port.writable) {
    commandQueue.length = 0;
    return;
  }

  isWritingCommand = true;
  const cmdStr = commandQueue.shift();

  try {
    const encoder = new TextEncoder();
    const data = encoder.encode(cmdStr + '\n');
    const writer = port.writable.getWriter();
    await writer.write(data);
    writer.releaseLock();
    logToTerminal(`> ${cmdStr}`, 'outgoing');
  } catch (err) {
    console.error('Command Send Error:', err);
    logToTerminal(`[Send Error] ${err.message}`, 'error');
  } finally {
    isWritingCommand = false;
    if (commandQueue.length > 0) {
      setTimeout(processCommandQueue, 15);
    }
  }
}

// -----------------------------------------------------------------------------
// Preset Sensitivity Actions
// -----------------------------------------------------------------------------
window.setSensitivityPreset = function(type) {
  if (type === 'MATCH') {
    logToTerminal('[Preset] Setting Flame & Match sensitivity (MQ-3: 1800, MQ-2: 2800)...', 'system-msg');
    lastSliderInteraction.MQ3 = Date.now();
    lastSliderInteraction.MQ2 = Date.now();
    dom.rangeMQ3.value = 1800;
    dom.inputMQ3Th.value = 1800;
    dom.rangeMQ2.value = 2800;
    dom.inputMQ2Th.value = 2800;
    sendCommand('MQ3_TH:1800');
    sendCommand('MQ2_TH:2800');
    flashButtonSuccess(dom.btnApplyMQ3, 'Set');
    flashButtonSuccess(dom.btnApplyMQ2, 'Set');
  } else if (type === 'ALCOHOL') {
    logToTerminal('[Preset] Setting Alcohol Breath sensitivity (MQ-3: 1600, MQ-2: 2700)...', 'system-msg');
    lastSliderInteraction.MQ3 = Date.now();
    lastSliderInteraction.MQ2 = Date.now();
    dom.rangeMQ3.value = 1600;
    dom.inputMQ3Th.value = 1600;
    dom.rangeMQ2.value = 2700;
    dom.inputMQ2Th.value = 2700;
    sendCommand('MQ3_TH:1600');
    sendCommand('MQ2_TH:2700');
    flashButtonSuccess(dom.btnApplyMQ3, 'Set');
    flashButtonSuccess(dom.btnApplyMQ2, 'Set');
  }
};

window.autoCalibrateThresholds = function() {
  const targetMQ3 = Math.max(1400, latestMQ3 + 600);
  const targetMQ2 = Math.max(2600, latestMQ2 + 500);
  logToTerminal(`[Auto-Tune] Ambient MQ-3: ${latestMQ3}, MQ-2: ${latestMQ2}. Calibrating thresholds to MQ-3=${targetMQ3}, MQ-2=${targetMQ2}...`, 'system-msg');
  lastSliderInteraction.MQ3 = Date.now();
  lastSliderInteraction.MQ2 = Date.now();
  dom.rangeMQ3.value = targetMQ3;
  dom.inputMQ3Th.value = targetMQ3;
  dom.rangeMQ2.value = targetMQ2;
  dom.inputMQ2Th.value = targetMQ2;
  sendCommand(`MQ3_TH:${targetMQ3}`);
  sendCommand(`MQ2_TH:${targetMQ2}`);
  flashButtonSuccess(dom.btnApplyMQ3, 'Set');
  flashButtonSuccess(dom.btnApplyMQ2, 'Set');
};

// -----------------------------------------------------------------------------
// Sensor Consideration Matrix & NVS Persistence Helpers
// -----------------------------------------------------------------------------
window.toggleSensorConsideration = function(type, isChecked) {
  lastToggleInteraction = Date.now();
  const flag = isChecked ? 1 : 0;
  if (type === 'WT') {
    sendCommand(`SENS_WT:${flag}`);
    logToTerminal(`[Sensor Consideration] Driver Weight Sensor: ${isChecked ? 'ACTIVE' : 'BYPASSED (IGNORED)'} - Saved to Flash`, 'system-msg');
  } else if (type === 'MQ3') {
    sendCommand(`SENS_MQ3:${flag}`);
    logToTerminal(`[Sensor Consideration] MQ-3 Alcohol Sensor: ${isChecked ? 'ACTIVE' : 'BYPASSED (IGNORED)'} - Saved to Flash`, 'system-msg');
  } else if (type === 'MQ2') {
    sendCommand(`SENS_MQ2:${flag}`);
    logToTerminal(`[Sensor Consideration] MQ-2 Backup Sensor: ${isChecked ? 'ACTIVE' : 'BYPASSED (IGNORED)'} - Saved to Flash`, 'system-msg');
  }
  flashNVSStatus();
};

window.saveAllSettingsToNVS = function() {
  sendCommand('SAVE');
  logToTerminal('[Flash Memory] All settings, thresholds, and tare zero offset committed to ESP32 NVS!', 'ack');
  flashNVSStatus();
  const btn = document.getElementById('btnSaveToNVS');
  if (btn) flashButtonSuccess(btn, 'Save Profile to ESP32 Flash');
};

function flashNVSStatus() {
  const badge = document.getElementById('badgeNVSStatus');
  if (badge) {
    badge.textContent = '✓ Saved to Flash';
    badge.style.borderColor = 'var(--accent-green)';
    badge.style.color = 'var(--accent-green)';
    setTimeout(() => {
      badge.textContent = '💾 Saved to NVS';
      badge.style.borderColor = '';
      badge.style.color = '';
    }, 1500);
  }
}

// -----------------------------------------------------------------------------
// Demo Presentation Helpers & Buzzer Muting
// -----------------------------------------------------------------------------
window.toggleBuzzerMute = function() {
  isBuzzerMuted = !isBuzzerMuted;
  if (isBuzzerMuted) {
    sendCommand('MUTE');
    logToTerminal('[Buzzer] Mute command sent. Buzzer silenced.', 'ack');
  } else {
    sendCommand('UNMUTE');
    logToTerminal('[Buzzer] Unmute command sent. Sound enabled.', 'ack');
  }
};

window.triggerDemo = function(action) {
  if (!port || !port.writable) {
    logToTerminal('[Connection Warning] ESP32 not connected over USB! Please click "Connect USB (COM6)" above first.', 'error');
    dom.btnConnectSerial.classList.add('pulse-connect');
    return;
  }

  switch (action) {
    case 'MATCH':
      logToTerminal('[Demo Trigger] Simulating Lit Match / Alcohol Spike (6 seconds)...', 'system-msg');
      sendCommand('DEMO:MATCH');
      break;

    case 'ADULT':
      logToTerminal('[Demo Trigger] Simulating Eligible Adult Driver (55.0 kg)...', 'system-msg');
      sendCommand('DEMO:WT:55.0');
      break;

    case 'CHILD':
      logToTerminal('[Demo Trigger] Simulating Underage Driver (12.0 kg)...', 'system-msg');
      sendCommand('DEMO:WT:12.0');
      break;

    case 'EMPTY':
      logToTerminal('[Demo Trigger] Simulating Empty Seat (0.0 kg)...', 'system-msg');
      sendCommand('DEMO:WT:0.0');
      break;

    case 'RESET':
      logToTerminal('[Demo Reset] Resuming live physical sensor inputs.', 'system-msg');
      sendCommand('DEMO:RESET');
      break;
  }
};

window.sendMode = function(modeName) {
  sendCommand(`MODE:${modeName}`);
};

// -----------------------------------------------------------------------------
// Real-Time Strip Chart (High DPI Canvas)
// -----------------------------------------------------------------------------
let ctx = null;

function initCanvas() {
  const canvas = dom.canvas;
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  canvas.width = rect.width * dpr;
  canvas.height = rect.height * dpr;
  ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
}

window.addEventListener('resize', () => {
  initCanvas();
  renderChart();
});

function renderChart() {
  if (!ctx) return;

  const canvas = dom.canvas;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.width / dpr;
  const h = canvas.height / dpr;

  // Clear background
  ctx.fillStyle = '#0a0e18';
  ctx.fillRect(0, 0, w, h);

  // Draw Horizontal Gridlines
  ctx.strokeStyle = '#161e30';
  ctx.lineWidth = 1;
  for (let y = 0; y <= h; y += h / 4) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }

  const len = historyData.weight.length;
  if (len < 2) return;

  const stepX = w / (MAX_CHART_POINTS - 1);
  const startX = w - (len - 1) * stepX;

  const drawSeries = (dataArray, maxVal, color, glowColor) => {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.2;
    ctx.shadowColor = glowColor;
    ctx.shadowBlur = 6;
    ctx.beginPath();

    for (let i = 0; i < len; i++) {
      const x = startX + i * stepX;
      const normalized = Math.min(1, Math.max(0, dataArray[i] / maxVal));
      const y = h - (normalized * (h - 16)) - 8;

      if (i === 0) {
        ctx.moveTo(x, y);
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.stroke();
    ctx.restore();
  };

  // 1. Draw MQ-2 Series (Max scale: 4095) - Amber
  drawSeries(historyData.mq2, 4095, '#f59e0b', 'rgba(245, 158, 11, 0.4)');

  // 2. Draw MQ-3 Series (Max scale: 4095) - Red
  drawSeries(historyData.mq3, 4095, '#ef4444', 'rgba(239, 68, 68, 0.4)');

  // 3. Draw Weight Series (Max scale: 80 kg) - Cyan
  drawSeries(historyData.weight, 80, '#06b6d4', 'rgba(6, 182, 212, 0.5)');
}

// -----------------------------------------------------------------------------
// Terminal Logging
// -----------------------------------------------------------------------------
function logToTerminal(message, type = 'incoming') {
  const line = document.createElement('div');
  line.className = `log-line ${type}`;

  const now = new Date();
  const timeStr = now.toTimeString().split(' ')[0] + '.' + String(now.getMilliseconds()).padStart(3, '0');

  line.textContent = `[${timeStr}] ${message}`;
  dom.terminalLog.appendChild(line);

  while (dom.terminalLog.children.length > 150) {
    dom.terminalLog.removeChild(dom.terminalLog.firstChild);
  }

  if (dom.chkAutoScroll.checked) {
    dom.terminalLog.scrollTop = dom.terminalLog.scrollHeight;
  }
}
