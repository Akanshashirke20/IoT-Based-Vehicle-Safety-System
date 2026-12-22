# IoT-Based Vehicle Safety System Using ESP32

## Project Overview
The IoT-Based Vehicle Safety System is designed to improve vehicle safety using an ESP32 microcontroller, sensors and an IoT-based web dashboard.

The system monitors alcohol and smoke levels and controls engine locking and unlocking based on predefined safety conditions.

## Key Features
- Alcohol detection using MQ-3 sensor.
- Smoke detection using MQ-2 sensor.
- Driver eligibility monitoring.
- Automatic engine locking and unlocking.
- Real-time sensor monitoring through a web dashboard.
- OLED display for system status.

## Hardware Components
- ESP32 Development Board
- MQ-2 Smoke Sensor
- MQ-3 Alcohol Sensor
- OLED Display
- FSR Sensor
- Buzzer
- L298N Motor Driver

## Software and Technologies
- Arduino IDE
- Embedded C
- Visual Studio Code
- HTML, CSS and JavaScript
- AntiGravity Web Dashboard

## Project Files
- `smart_ignition_interlock.ino` – ESP32 source code
- `index.html` – Dashboard interface
- `app.js` – Dashboard functionality
- `HOW_TO_RUN.html` – Dashboard instructions
- `flow chart.png` – Project flowchart
- `Final Project Report.pdf` – Detailed project report

## Working Principle
The ESP32 receives sensor readings and checks them against predefined safety thresholds. When an unsafe condition is detected, the system activates the engine-locking mechanism and updates the system status on the OLED display and web dashboard.

## Project Objective
To develop an IoT-based vehicle safety solution that helps monitor driving risks and supports safer vehicle operation.

## Future Scope
- GPS-based vehicle tracking.
- Cloud-based data storage.
- Mobile application integration.
- Advanced driver monitoring.

## Author
**Akansha Shirke**

B.Tech – VLSI Design and Technology

## Project Status
Final Year Academic Project
