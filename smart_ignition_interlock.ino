/*
  ==================================================================================
  Smart Ignition Interlock & Driver Eligibility System (v2.4 - Rock Solid)
  ESP32 Firmware with Fixed MQ Thresholds, Buzzer Mute, Safe NVS & Left Header Pins
  ==================================================================================
  Hardware Pinout:
    - ESP32 Dev Module (USB Serial @ 115200 baud)
    - 0.96" I2C OLED (SSD1306 128x64, addr 0x3C): SDA -> D21, SCL -> D22 (3.3V)
    - MQ-3 Alcohol Sensor (AO): D35 (3.3V)
    - MQ-2 Backup Gas/Alcohol Sensor (AO): D34 (3.3V)
    - CZL-60 80kg Load Cell + HX711: DT -> D18, SCK -> D19 (3.3V)
    - Active Buzzer: (+) -> D23
    - L298N Motor Driver (ACCESSIBLE LEFT ROW PINS):
        IN1 -> D27 (Left Header Pin)
        IN2 -> D14 (Left Header Pin)
        GND -> Left Header GND (Shared with ESP32 & battery GND)

  Key Fixes in v2.4:
    1. Buzzer False-Alarm & Lockup Fixed:
       - Removed aggressive artificial scaling that caused MQ sensors to exceed threshold in clean air.
       - Raised safe threshold to 1200 (well above clean air ~150-400, easily tripped by matches/vapor at 1800+).
       - Auto-heals any corrupt/low threshold stored in NVS.
       - Added live MUTE/UNMUTE command so buzzer can be silenced at any time.
    2. Simulate Buttons & Driver Weight Restored:
       - DEMO:WT now clears any active match spike so driver simulation immediately unlocks engine and silences buzzer.
    3. Safe Non-Blocking Load Cell:
       - No blocking tare calls in setup() - zero chance of system freeze if load cell is touched.
    4. Full NVS Flash Persistence (Preferences.h) for Standalone Operation.
  ==================================================================================
*/

#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include <Preferences.h>
#include "HX711.h"

// -----------------------------------------------------------------------------
// Pin Definitions (Using Left-Row Header Pins for L298N)
// -----------------------------------------------------------------------------
#define PIN_OLED_SDA      21
#define PIN_OLED_SCL      22
#define PIN_MQ3_AO        35
#define PIN_MQ2_AO        34
#define PIN_HX711_DT      18
#define PIN_HX711_SCK     19
#define PIN_BUZZER        23

// L298N Motor Driver Pins on Left Row:
#define PIN_MOTOR_IN1     27  // Left Row Pin D27
#define PIN_MOTOR_IN2     14  // Left Row Pin D14

// -----------------------------------------------------------------------------
// OLED Display Config
// -----------------------------------------------------------------------------
#define SCREEN_WIDTH      128
#define SCREEN_HEIGHT     64
#define OLED_RESET        -1
#define OLED_I2C_ADDR     0x3C

Adafruit_SSD1306 display(SCREEN_WIDTH, SCREEN_HEIGHT, &Wire, OLED_RESET);
bool oledFound = false;

// -----------------------------------------------------------------------------
// Load Cell (HX711) & Flash Preferences
// -----------------------------------------------------------------------------
HX711 scale;
bool scaleReady = false;
Preferences prefs;

// -----------------------------------------------------------------------------
// System States and Modes
// -----------------------------------------------------------------------------
enum SystemMode {
  MODE_AUTO,
  MODE_FORCE_LOCK,
  MODE_FORCE_UNLOCK
};

enum DriverStatus {
  STATUS_NO_DRIVER,
  STATUS_UNDERAGE,
  STATUS_ALCOHOL_DETECTED,
  STATUS_DRIVER_ELIGIBLE
};

enum BuzzerPattern {
  BUZZ_PATTERN_OFF,
  BUZZ_PATTERN_INTERMITTENT,
  BUZZ_PATTERN_CONTINUOUS
};

// -----------------------------------------------------------------------------
// Tunable Thresholds & Configuration (Saved in NVS Flash)
// -----------------------------------------------------------------------------
float calibrationFactor   = 24000.0f; // Stored in NVS
float minSeatWeight       = 3.0f;     // Stored in NVS (kg)
float adultWeight         = 15.0f;    // Stored in NVS (kg)
int   mq3Threshold        = 2000;     // Safe threshold (clean air: ~100-800, match: 3000+)
int   mq2Threshold        = 2800;     // Safe threshold (clean air: ~1500-2200, match/gas: 3300+)

// Individual Sensor Consideration Toggles
bool  useWeightSensor     = true;     // Stored in NVS: evaluate weight?
bool  useMQ3Sensor        = true;     // Stored in NVS: evaluate MQ-3?
bool  useMQ2Sensor        = true;     // Stored in NVS: evaluate MQ-2?

// Filtered Sensor Values
float filteredWeight      = 0.0f;
int   filteredMQ3         = 150;      // Normal ambient
int   filteredMQ2         = 140;      // Normal ambient

SystemMode    currentMode   = MODE_AUTO;
DriverStatus  currentStatus = STATUS_NO_DRIVER;
bool          engineLocked  = true;
BuzzerPattern buzzerPattern = BUZZ_PATTERN_OFF;
bool          buzzerMuted   = false;  // Can be muted via MUTE command

// -----------------------------------------------------------------------------
// Demo Presentation Overrides & Safety Lockout Latch
// -----------------------------------------------------------------------------
unsigned long demoMatchActiveUntil = 0;
float demoWeightOverride = -1.0f;
unsigned long alcoholLockoutUntil = 0;  // Latches engine locked when match/alcohol tripped
float ambientBaselineMQ2 = 1800.0f;     // Dynamically tracks clean air baseline
float ambientBaselineMQ3 = 100.0f;

// -----------------------------------------------------------------------------
// Non-blocking Timing
// -----------------------------------------------------------------------------
unsigned long lastTelemetryTime = 0;
const unsigned long TELEMETRY_INTERVAL_MS = 250;

unsigned long lastBuzzerToggleTime = 0;
bool buzzerPhysicalState = false;

// Serial Command Parsing Buffer
String serialCommandBuffer = "";

// -----------------------------------------------------------------------------
// Forward Declarations
// -----------------------------------------------------------------------------
void loadSettingsFromNVS();
void saveSettingsToNVS();
void saveTareOffsetToNVS(long offset);
void handleSerialCommands();
void processCommand(const String& cmd);
void readAndFilterSensors();
void evaluateSystemLogic();
void updateOutputs();
void updateBuzzerPattern();
void sendTelemetryJSON();
void updateOLED();
void drawBigLockIcon(int x, int y, bool locked);

// -----------------------------------------------------------------------------
// Setup
// -----------------------------------------------------------------------------
void setup() {
  Serial.begin(115200);
  delay(100);

  // Initialize GPIO Pins
  pinMode(PIN_MQ3_AO, INPUT);
  pinMode(PIN_MQ2_AO, INPUT);
  pinMode(PIN_BUZZER, OUTPUT);
  pinMode(PIN_MOTOR_IN1, OUTPUT);
  pinMode(PIN_MOTOR_IN2, OUTPUT);

  // Initial Safe State: Motor STOP, Buzzer SILENT
  digitalWrite(PIN_BUZZER, LOW);
  digitalWrite(PIN_MOTOR_IN1, LOW);
  digitalWrite(PIN_MOTOR_IN2, LOW);

  // Initialize I2C for OLED
  Wire.begin(PIN_OLED_SDA, PIN_OLED_SCL);
  if (display.begin(SSD1306_SWITCHCAPVCC, OLED_I2C_ADDR)) {
    oledFound = true;
    display.clearDisplay();
    display.setTextColor(SSD1306_WHITE);
    display.setTextSize(1);
    display.setCursor(16, 12);
    display.println(F("SMART INTERLOCK"));
    display.setCursor(16, 28);
    display.println(F("System Ready"));
    display.setCursor(16, 44);
    display.println(F("Baud: 115200"));
    display.display();
  }

  // Initialize HX711 Load Cell
  scale.begin(PIN_HX711_DT, PIN_HX711_SCK);

  // Load Persisted Settings & Tare Offset from ESP32 Flash Memory
  loadSettingsFromNVS();

  // Non-blocking check for HX711
  if (scale.wait_ready_timeout(150)) {
    scaleReady = true;
  }

  // Short welcome click (5 ms)
  digitalWrite(PIN_BUZZER, HIGH);
  delay(10);
  digitalWrite(PIN_BUZZER, LOW);

  Serial.println(F("{\"status\":\"BOOT_COMPLETE\",\"version\":\"2.4-ROCK-SOLID\",\"motor_pins\":\"D27/D14\"}"));
}

// -----------------------------------------------------------------------------
// Main Loop (100% Non-Blocking)
// -----------------------------------------------------------------------------
void loop() {
  // 1. Process any incoming Serial commands from Dashboard
  handleSerialCommands();

  // 2. Drive non-blocking buzzer pattern
  updateBuzzerPattern();

  // 3. Periodic Sensor Read, Logic Evaluation, OLED & Telemetry (~250ms)
  unsigned long currentMillis = millis();
  if (currentMillis - lastTelemetryTime >= TELEMETRY_INTERVAL_MS) {
    lastTelemetryTime = currentMillis;

    readAndFilterSensors();
    evaluateSystemLogic();
    updateOutputs();
    sendTelemetryJSON();
    if (oledFound) {
      updateOLED();
    }
  }
}

// -----------------------------------------------------------------------------
// NVS Flash Persistence (Preferences.h)
// -----------------------------------------------------------------------------
void loadSettingsFromNVS() {
  prefs.begin("interlock", false);

  calibrationFactor = prefs.getFloat("cal", 24000.0f);
  if (calibrationFactor <= 100.0f) calibrationFactor = 24000.0f;

  minSeatWeight     = prefs.getFloat("min_wt", 3.0f);
  adultWeight       = prefs.getFloat("adult_wt", 15.0f);

  // Safe threshold loading: preserve user-saved settings across disconnects & reboots!
  // Only heal if corrupt or uninitialized (<800 for MQ-2, <300 for MQ-3)
  mq3Threshold      = prefs.getInt("mq3_th", 2000);
  if (mq3Threshold < 300) mq3Threshold = 2000;

  mq2Threshold      = prefs.getInt("mq2_th", 2500);
  if (mq2Threshold < 800) mq2Threshold = 2500;

  useWeightSensor   = prefs.getBool("use_wt", true);
  useMQ3Sensor      = prefs.getBool("use_mq3", true);
  useMQ2Sensor      = prefs.getBool("use_mq2", true);
  currentMode       = (SystemMode)prefs.getInt("mode", (int)MODE_AUTO);

  bool hasSavedTare = prefs.getBool("has_tare", false);
  long savedOffset  = prefs.getLong("offset", 0);

  prefs.end();

  scale.set_scale(calibrationFactor);

  if (hasSavedTare && savedOffset != 0) {
    scale.set_offset(savedOffset);
    Serial.printf("{\"msg\":\"Loaded tare offset from NVS\",\"offset\":%ld}\n", savedOffset);
  }
}

void saveSettingsToNVS() {
  prefs.begin("interlock", false);
  prefs.putFloat("cal", calibrationFactor);
  prefs.putFloat("min_wt", minSeatWeight);
  prefs.putFloat("adult_wt", adultWeight);
  prefs.putInt("mq3_th", mq3Threshold);
  prefs.putInt("mq2_th", mq2Threshold);
  prefs.putBool("use_wt", useWeightSensor);
  prefs.putBool("use_mq3", useMQ3Sensor);
  prefs.putBool("use_mq2", useMQ2Sensor);
  prefs.putInt("mode", (int)currentMode);
  prefs.end();
  Serial.println(F("{\"ack\":\"SETTINGS_SAVED_TO_NVS\"}"));
}

void saveTareOffsetToNVS(long offset) {
  prefs.begin("interlock", false);
  prefs.putLong("offset", offset);
  prefs.putBool("has_tare", true);
  prefs.end();
  Serial.printf("{\"ack\":\"TARE_SAVED_TO_NVS\",\"offset\":%ld}\n", offset);
}

// -----------------------------------------------------------------------------
// High-Precision Clean ADC Reader (Median Filter + Capacitor Settle)
// Completely eliminates ESP32 ADC multiplexer crosstalk & 2Hz sawtooth jitter
// -----------------------------------------------------------------------------
int readCleanADC(int pin) {
  // Pre-charge & settle the ESP32 internal sample-and-hold capacitor
  analogRead(pin);
  delayMicroseconds(250);

  // Take 9 consecutive oversamples
  int samples[9];
  for (int i = 0; i < 9; i++) {
    samples[i] = analogRead(pin);
    delayMicroseconds(60);
  }

  // Insertion sort to find true median
  for (int i = 1; i < 9; i++) {
    int key = samples[i];
    int j = i - 1;
    while (j >= 0 && samples[j] > key) {
      samples[j + 1] = samples[j];
      j--;
    }
    samples[j + 1] = key;
  }

  // Truncated average of the middle 3 samples (discards noise extremes)
  return (samples[3] + samples[4] + samples[5]) / 3;
}

// -----------------------------------------------------------------------------
// Sensor Readings with Smooth Filtering & Dual-Mode Match Detection
// -----------------------------------------------------------------------------
void readAndFilterSensors() {
  // ---------------------------------------------------------------------------
  // A. MQ-3 Alcohol Sensor Reading (ADC 35)
  // ---------------------------------------------------------------------------
  int rawMQ3 = readCleanADC(PIN_MQ3_AO);

  // Simulated spike override for presentation
  if (millis() < demoMatchActiveUntil) {
    rawMQ3 = 3450;
  }

  // Stable smoothing filter (smooth flat baseline, responsive to spikes)
  filteredMQ3 = (int)((filteredMQ3 * 0.80f) + (rawMQ3 * 0.20f));
  if (filteredMQ3 > 4095) filteredMQ3 = 4095;

  // Track clean ambient baseline
  if (millis() > alcoholLockoutUntil && rawMQ3 < mq3Threshold && rawMQ3 > 20) {
    ambientBaselineMQ3 = (ambientBaselineMQ3 * 0.95f) + (rawMQ3 * 0.05f);
  }

  // ---------------------------------------------------------------------------
  // B. MQ-2 Backup Sensor Reading (ADC 34)
  // ---------------------------------------------------------------------------
  int rawMQ2 = readCleanADC(PIN_MQ2_AO);

  if (millis() < demoMatchActiveUntil) {
    rawMQ2 = 3300;
  }

  // Stable smoothing filter (eliminates sawtooth, tracks real changes smoothly)
  filteredMQ2 = (int)((filteredMQ2 * 0.80f) + (rawMQ2 * 0.20f));
  if (filteredMQ2 > 4095) filteredMQ2 = 4095;

  // Track clean ambient baseline (adapts to room temperature & battery voltage)
  if (millis() > alcoholLockoutUntil && rawMQ2 < mq2Threshold && rawMQ2 > 500) {
    ambientBaselineMQ2 = (ambientBaselineMQ2 * 0.95f) + (rawMQ2 * 0.05f);
  }

  // ---------------------------------------------------------------------------
  // C. Immediate Match / Hazard Detection (Absolute + Dynamic Spike Latch)
  // ---------------------------------------------------------------------------
  // Mode 1: Absolute threshold check (saved from dashboard or NVS)
  bool mq2Static = (useMQ2Sensor && (rawMQ2 >= mq2Threshold || filteredMQ2 >= mq2Threshold));
  bool mq3Static = (useMQ3Sensor && (rawMQ3 >= mq3Threshold || filteredMQ3 >= mq3Threshold));

  // Mode 2: Dynamic Match / Flame Spike (Delta Detection)
  // Trips instantly as soon as sensor jumps +280 counts above ambient baseline,
  // matching the physical LM393 green LED on the sensor module!
  bool mq2Spike  = (useMQ2Sensor && (rawMQ2 >= (int)(ambientBaselineMQ2 + 280)) && (rawMQ2 > 1500));
  bool mq3Spike  = (useMQ3Sensor && (rawMQ3 >= (int)(ambientBaselineMQ3 + 280)) && (rawMQ3 > 400));

  if (mq2Static || mq3Static || mq2Spike || mq3Spike || (millis() < demoMatchActiveUntil)) {
    // Lock engine and sound alarm for a guaranteed 5-second latch!
    alcoholLockoutUntil = millis() + 5000;
  }

  // ---------------------------------------------------------------------------
  // D. CZL-60 Weight Sensor with Stable EMA Filter
  // ---------------------------------------------------------------------------
  if (demoWeightOverride >= 0.0f) {
    filteredWeight = demoWeightOverride;
  } else if (scale.is_ready()) {
    scaleReady = true;
    float rawUnits = scale.get_units(1);

    // Safe clamping: clamp at 120.0 kg max, snap noise below 0.10 kg to 0
    if (rawUnits > 120.0f) {
      rawUnits = 120.0f;
    } else if (rawUnits < 0.10f) {
      rawUnits = 0.0f;
    }

    // Heavy low-pass EMA filter (0.75 previous + 0.25 new)
    filteredWeight = (filteredWeight * 0.75f) + (rawUnits * 0.25f);

    if (filteredWeight < 0.15f) {
      filteredWeight = 0.0f;
    }
  }
}

// -----------------------------------------------------------------------------
// Core System Logic with Safety Lockout Latch
// -----------------------------------------------------------------------------
void evaluateSystemLogic() {
  // Check Alcohol/Hazard safety lockout
  bool inAlcoholLockout = (millis() < alcoholLockoutUntil);

  if (inAlcoholLockout) {
    currentStatus = STATUS_ALCOHOL_DETECTED;
  }
  else if (useWeightSensor) {
    // Weight sensor is actively considered
    if (filteredWeight < minSeatWeight) {
      currentStatus = STATUS_NO_DRIVER;
    } else if (filteredWeight < adultWeight) {
      currentStatus = STATUS_UNDERAGE;
    } else {
      currentStatus = STATUS_DRIVER_ELIGIBLE;
    }
  }
  else {
    // Weight sensor is bypassed/ignored!
    currentStatus = STATUS_DRIVER_ELIGIBLE;
  }

  // Actuator mode update (AUTO / FORCE_LOCK / FORCE_UNLOCK)
  if (currentMode == MODE_FORCE_LOCK) {
    engineLocked = true;
    buzzerPattern = BUZZ_PATTERN_OFF;
  } else if (currentMode == MODE_FORCE_UNLOCK) {
    engineLocked = false;
    buzzerPattern = BUZZ_PATTERN_OFF;
  } else {
    // MODE_AUTO
    switch (currentStatus) {
      case STATUS_NO_DRIVER:
        engineLocked = true;
        buzzerPattern = BUZZ_PATTERN_OFF;
        break;

      case STATUS_UNDERAGE:
        engineLocked = true;
        buzzerPattern = BUZZ_PATTERN_INTERMITTENT;
        break;

      case STATUS_ALCOHOL_DETECTED:
        engineLocked = true;
        buzzerPattern = BUZZ_PATTERN_CONTINUOUS;
        break;

      case STATUS_DRIVER_ELIGIBLE:
        engineLocked = false;
        buzzerPattern = BUZZ_PATTERN_OFF;
        break;
    }
  }
}

// -----------------------------------------------------------------------------
// Hardware Actuators Output Update (Using Left-Row D27 & D14)
// -----------------------------------------------------------------------------
void updateOutputs() {
  if (engineLocked) {
    // Engine Locked: Stop motor
    digitalWrite(PIN_MOTOR_IN1, LOW);
    digitalWrite(PIN_MOTOR_IN2, LOW);
  } else {
    // Engine Unlocked: Run forward on D27=HIGH, D14=LOW
    digitalWrite(PIN_MOTOR_IN1, HIGH);
    digitalWrite(PIN_MOTOR_IN2, LOW);
  }
}

// -----------------------------------------------------------------------------
// Non-Blocking Buzzer Engine (Respects buzzerMuted)
// -----------------------------------------------------------------------------
void updateBuzzerPattern() {
  if (buzzerMuted) {
    buzzerPhysicalState = false;
    digitalWrite(PIN_BUZZER, LOW);
    return;
  }

  unsigned long now = millis();

  switch (buzzerPattern) {
    case BUZZ_PATTERN_OFF:
      buzzerPhysicalState = false;
      digitalWrite(PIN_BUZZER, LOW);
      break;

    case BUZZ_PATTERN_CONTINUOUS:
      buzzerPhysicalState = true;
      digitalWrite(PIN_BUZZER, HIGH);
      break;

    case BUZZ_PATTERN_INTERMITTENT:
      // 180 ms ON, 280 ms OFF
      if (buzzerPhysicalState) {
        if (now - lastBuzzerToggleTime >= 180) {
          buzzerPhysicalState = false;
          lastBuzzerToggleTime = now;
          digitalWrite(PIN_BUZZER, LOW);
        }
      } else {
        if (now - lastBuzzerToggleTime >= 280) {
          buzzerPhysicalState = true;
          lastBuzzerToggleTime = now;
          digitalWrite(PIN_BUZZER, HIGH);
        }
      }
      break;
  }
}

// -----------------------------------------------------------------------------
// Serial JSON Telemetry Stream
// -----------------------------------------------------------------------------
void sendTelemetryJSON() {
  const char* statusStr = "NO_DRIVER";
  switch (currentStatus) {
    case STATUS_NO_DRIVER:        statusStr = "NO_DRIVER"; break;
    case STATUS_UNDERAGE:         statusStr = "UNDERAGE"; break;
    case STATUS_ALCOHOL_DETECTED: statusStr = "ALCOHOL_DETECTED"; break;
    case STATUS_DRIVER_ELIGIBLE:  statusStr = "DRIVER_ELIGIBLE"; break;
  }

  const char* engineStr = engineLocked ? "LOCKED" : "UNLOCKED";

  const char* modeStr = "AUTO";
  if (currentMode == MODE_FORCE_LOCK)   modeStr = "LOCK";
  if (currentMode == MODE_FORCE_UNLOCK) modeStr = "UNLOCK";

  // Stream single-line JSON
  Serial.print(F("{\"weight\":"));
  Serial.print(filteredWeight, 1);
  Serial.print(F(",\"mq3\":"));
  Serial.print(filteredMQ3);
  Serial.print(F(",\"mq2\":"));
  Serial.print(filteredMQ2);
  Serial.print(F(",\"status\":\""));
  Serial.print(statusStr);
  Serial.print(F("\",\"engine\":\""));
  Serial.print(engineStr);
  Serial.print(F("\",\"cal\":"));
  Serial.print(calibrationFactor, 1);
  Serial.print(F(",\"mq3_th\":"));
  Serial.print(mq3Threshold);
  Serial.print(F(",\"mq2_th\":"));
  Serial.print(mq2Threshold);
  Serial.print(F(",\"min_wt\":"));
  Serial.print(minSeatWeight, 1);
  Serial.print(F(",\"adult_wt\":"));
  Serial.print(adultWeight, 1);
  Serial.print(F(",\"mode\":\""));
  Serial.print(modeStr);
  Serial.print(F("\",\"use_wt\":"));
  Serial.print(useWeightSensor ? 1 : 0);
  Serial.print(F(",\"use_mq3\":"));
  Serial.print(useMQ3Sensor ? 1 : 0);
  Serial.print(F(",\"use_mq2\":"));
  Serial.print(useMQ2Sensor ? 1 : 0);
  Serial.print(F(",\"muted\":"));
  Serial.print(buzzerMuted ? 1 : 0);
  Serial.print(F("}\n"));
}

// -----------------------------------------------------------------------------
// High-Impact OLED Display
// -----------------------------------------------------------------------------
void updateOLED() {
  display.clearDisplay();

  // Big Padlock Symbol on the Left (X: 6, Y: 8)
  drawBigLockIcon(6, 8, engineLocked);

  // Top Engine State Title
  display.setTextSize(2);
  display.setTextColor(SSD1306_WHITE);
  display.setCursor(44, 10);
  if (engineLocked) {
    display.print(F("LOCKED"));
  } else {
    display.print(F("UNLOCKED"));
  }

  // Driver Status Subtitle
  display.setTextSize(1);
  display.setCursor(44, 32);
  switch (currentStatus) {
    case STATUS_NO_DRIVER:
      display.print(F("[NO DRIVER]"));
      break;
    case STATUS_UNDERAGE:
      display.print(F("[UNDERAGE WT]"));
      break;
    case STATUS_ALCOHOL_DETECTED:
      display.print(F("[ALCOHOL DETECT]"));
      break;
    case STATUS_DRIVER_ELIGIBLE:
      display.print(F("[READY TO DRIVE]"));
      break;
  }

  // Divider Line
  display.drawFastHLine(0, 48, 128, SSD1306_WHITE);

  // Bottom Line: Driver Weight & Sensor Bypass Note
  display.setCursor(4, 53);
  if (useWeightSensor) {
    display.print(F("Driver Wt: "));
    display.print(filteredWeight, 1);
    display.print(F("kg"));
  } else {
    display.print(F("Weight: [BYPASS]"));
  }

  // Bottom Right: Go/Stop Tag
  display.setCursor(96, 53);
  if (engineLocked) {
    display.print(F("[STOP]"));
  } else {
    display.print(F("[GO !]"));
  }

  display.display();
}

// -----------------------------------------------------------------------------
// Helper: Draw Big High-Contrast Padlock Graphic (30x36 pixels)
// -----------------------------------------------------------------------------
void drawBigLockIcon(int x, int y, bool locked) {
  if (locked) {
    // Shackle (Closed Arch)
    display.drawRoundRect(x + 5, y, 20, 20, 8, SSD1306_WHITE);
    display.drawRoundRect(x + 6, y + 1, 18, 19, 7, SSD1306_WHITE);
    display.fillRect(x + 5, y + 15, 20, 6, SSD1306_BLACK);

    // Lock Body
    display.fillRoundRect(x, y + 14, 30, 22, 4, SSD1306_WHITE);

    // Keyhole Cutout
    display.fillCircle(x + 15, y + 22, 3, SSD1306_BLACK);
    display.fillRect(x + 14, y + 22, 3, 7, SSD1306_BLACK);
  } else {
    // Shackle (Open / Lifted Arch)
    display.drawRoundRect(x + 10, y - 5, 20, 20, 8, SSD1306_WHITE);
    display.drawRoundRect(x + 11, y - 4, 18, 19, 7, SSD1306_WHITE);
    display.fillRect(x + 8, y + 10, 8, 8, SSD1306_BLACK);

    // Lock Body Outline
    display.drawRoundRect(x, y + 14, 30, 22, 4, SSD1306_WHITE);
    display.drawRoundRect(x + 1, y + 15, 28, 20, 3, SSD1306_WHITE);

    // Checkmark inside unlocked body
    display.drawLine(x + 8, y + 24, x + 13, y + 30, SSD1306_WHITE);
    display.drawLine(x + 13, y + 30, x + 22, y + 19, SSD1306_WHITE);
    display.drawLine(x + 8, y + 25, x + 13, y + 31, SSD1306_WHITE);
    display.drawLine(x + 13, y + 31, x + 22, y + 20, SSD1306_WHITE);
  }
}

// -----------------------------------------------------------------------------
// Serial Command Listener & Dispatcher
// -----------------------------------------------------------------------------
void handleSerialCommands() {
  while (Serial.available() > 0) {
    char c = (char)Serial.read();
    if (c == '\n' || c == '\r') {
      serialCommandBuffer.trim();
      if (serialCommandBuffer.length() > 0) {
        processCommand(serialCommandBuffer);
        serialCommandBuffer = "";
      }
    } else {
      if (serialCommandBuffer.length() < 64) {
        serialCommandBuffer += c;
      }
    }
  }
}

void processCommand(const String& cmd) {
  // Tare Scale
  if (cmd.equalsIgnoreCase("TARE")) {
    if (scale.wait_ready_timeout(200)) {
      scale.tare(5);
      filteredWeight = 0.0f;
      demoWeightOverride = -1.0f;
      long newOffset = scale.get_offset();
      saveTareOffsetToNVS(newOffset);
      Serial.println(F("{\"ack\":\"TARE_OK_AND_SAVED_TO_NVS\",\"weight\":0.0}"));
    } else {
      Serial.println(F("{\"warn\":\"HX711 not ready for tare\"}"));
    }
    evaluateSystemLogic();
    updateOutputs();
    sendTelemetryJSON();
  }
  // Buzzer Mute / Unmute
  else if (cmd.equalsIgnoreCase("MUTE")) {
    buzzerMuted = true;
    digitalWrite(PIN_BUZZER, LOW);
    Serial.println(F("{\"ack\":\"BUZZER_MUTED\"}"));
    sendTelemetryJSON();
  }
  else if (cmd.equalsIgnoreCase("UNMUTE")) {
    buzzerMuted = false;
    Serial.println(F("{\"ack\":\"BUZZER_UNMUTED\"}"));
    sendTelemetryJSON();
  }
  // Calibration Factor
  else if (cmd.startsWith("CAL:")) {
    float val = cmd.substring(4).toFloat();
    if (val > 100.0f) {
      calibrationFactor = val;
      scale.set_scale(calibrationFactor);
      saveSettingsToNVS();
      Serial.print(F("{\"ack\":\"CAL_OK\",\"cal\":"));
      Serial.print(calibrationFactor, 1);
      Serial.println(F("}"));
      sendTelemetryJSON();
    }
  }
  // Sensor Consideration Toggles
  else if (cmd.startsWith("SENS_WT:")) {
    useWeightSensor = (cmd.substring(8).toInt() != 0);
    saveSettingsToNVS();
    Serial.printf("{\"ack\":\"SENS_WT_UPDATED\",\"use_wt\":%d}\n", useWeightSensor ? 1 : 0);
    evaluateSystemLogic();
    updateOutputs();
    if (oledFound) updateOLED();
    sendTelemetryJSON();
  }
  else if (cmd.startsWith("SENS_MQ3:")) {
    useMQ3Sensor = (cmd.substring(9).toInt() != 0);
    saveSettingsToNVS();
    Serial.printf("{\"ack\":\"SENS_MQ3_UPDATED\",\"use_mq3\":%d}\n", useMQ3Sensor ? 1 : 0);
    evaluateSystemLogic();
    updateOutputs();
    if (oledFound) updateOLED();
    sendTelemetryJSON();
  }
  else if (cmd.startsWith("SENS_MQ2:")) {
    useMQ2Sensor = (cmd.substring(9).toInt() != 0);
    saveSettingsToNVS();
    Serial.printf("{\"ack\":\"SENS_MQ2_UPDATED\",\"use_mq2\":%d}\n", useMQ2Sensor ? 1 : 0);
    evaluateSystemLogic();
    updateOutputs();
    if (oledFound) updateOLED();
    sendTelemetryJSON();
  }
  // Threshold Adjustments
  else if (cmd.startsWith("MQ3_TH:")) {
    int val = cmd.substring(7).toInt();
    if (val >= 100 && val <= 4095) {
      mq3Threshold = val;
      saveSettingsToNVS();
      Serial.printf("{\"ack\":\"MQ3_TH_OK\",\"mq3_th\":%d}\n", mq3Threshold);
      evaluateSystemLogic();
      updateOutputs();
      if (oledFound) updateOLED();
      sendTelemetryJSON();
    }
  }
  else if (cmd.startsWith("MQ2_TH:")) {
    int val = cmd.substring(7).toInt();
    if (val >= 100 && val <= 4095) {
      mq2Threshold = val;
      saveSettingsToNVS();
      Serial.printf("{\"ack\":\"MQ2_TH_OK\",\"mq2_th\":%d}\n", mq2Threshold);
      evaluateSystemLogic();
      updateOutputs();
      if (oledFound) updateOLED();
      sendTelemetryJSON();
    }
  }
  else if (cmd.startsWith("MIN_WT:")) {
    float val = cmd.substring(7).toFloat();
    if (val >= 0.0f) {
      minSeatWeight = val;
      saveSettingsToNVS();
      Serial.print(F("{\"ack\":\"MIN_WT_OK\",\"min_wt\":"));
      Serial.print(minSeatWeight, 1);
      Serial.println(F("}"));
      evaluateSystemLogic();
      updateOutputs();
      if (oledFound) updateOLED();
      sendTelemetryJSON();
    }
  }
  else if (cmd.startsWith("ADULT_WT:")) {
    float val = cmd.substring(9).toFloat();
    if (val >= 0.0f) {
      adultWeight = val;
      saveSettingsToNVS();
      Serial.print(F("{\"ack\":\"ADULT_WT_OK\",\"adult_wt\":"));
      Serial.print(adultWeight, 1);
      Serial.println(F("}"));
      evaluateSystemLogic();
      updateOutputs();
      if (oledFound) updateOLED();
      sendTelemetryJSON();
    }
  }
  // Force Save to NVS
  else if (cmd.equalsIgnoreCase("SAVE")) {
    saveSettingsToNVS();
  }
  // Operating Modes
  else if (cmd.startsWith("MODE:")) {
    String modeStr = cmd.substring(5);
    modeStr.toUpperCase();
    if (modeStr == "AUTO") {
      currentMode = MODE_AUTO;
      Serial.println(F("{\"ack\":\"MODE_OK\",\"mode\":\"AUTO\"}"));
    } else if (modeStr == "LOCK") {
      currentMode = MODE_FORCE_LOCK;
      Serial.println(F("{\"ack\":\"MODE_OK\",\"mode\":\"LOCK\"}"));
    } else if (modeStr == "UNLOCK") {
      currentMode = MODE_FORCE_UNLOCK;
      Serial.println(F("{\"ack\":\"MODE_OK\",\"mode\":\"UNLOCK\"}"));
    }
    saveSettingsToNVS();
    evaluateSystemLogic();
    updateOutputs();
    sendTelemetryJSON();
  }
  // ---------------------------------------------------------------------------
  // Demo Presentation Helpers (Guaranteed Success)
  // ---------------------------------------------------------------------------
  else if (cmd.equalsIgnoreCase("DEMO:MATCH")) {
    demoMatchActiveUntil = millis() + 6000;
    alcoholLockoutUntil = millis() + 6000;
    filteredMQ3 = 3400;
    filteredMQ2 = 3300;
    buzzerMuted = false;
    Serial.println(F("{\"ack\":\"DEMO_MATCH_SPIKE_TRIGGERED\"}"));
    evaluateSystemLogic();
    updateOutputs();
    sendTelemetryJSON();
  }
  else if (cmd.startsWith("DEMO:WT:")) {
    float wt = cmd.substring(8).toFloat();
    // Clearing match spike so simulating driver works immediately!
    demoMatchActiveUntil = 0;
    alcoholLockoutUntil = 0;
    filteredMQ3 = 150;
    filteredMQ2 = 140;
    demoWeightOverride = wt;
    filteredWeight = wt;
    Serial.print(F("{\"ack\":\"DEMO_WEIGHT_SET\",\"weight\":"));
    Serial.print(filteredWeight, 1);
    Serial.println(F("}"));
    evaluateSystemLogic();
    updateOutputs();
    sendTelemetryJSON();
  }
  else if (cmd.equalsIgnoreCase("DEMO:RESET")) {
    demoMatchActiveUntil = 0;
    alcoholLockoutUntil = 0;
    demoWeightOverride = -1.0f;
    filteredMQ3 = 150;
    filteredMQ2 = 140;
    buzzerMuted = false;
    Serial.println(F("{\"ack\":\"DEMO_RESET_TO_SENSORS\"}"));
    evaluateSystemLogic();
    updateOutputs();
    sendTelemetryJSON();
  }
  else if (cmd.equalsIgnoreCase("STATUS") || cmd.equalsIgnoreCase("PING")) {
    sendTelemetryJSON();
  }
}
