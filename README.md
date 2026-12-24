# Limelight3-Generic

**Turn an FRC Limelight 3 into a clean, general-purpose Raspberry Pi OS Linux camera node — with full control over the OV5647 camera, 600-lumen hardware-PWM green LEDs, side status LEDs, Qwiic I2C bus, USB 3.0 port, and calibration EEPROM.**

At the end of the day, a Limelight 3 is a ruggedized **Raspberry Pi Compute Module 4** (1 GB RAM, 8 GB eMMC, Gigabit Ethernet, 5 Gbps USB-A, M12-lens OV5647 camera, and 600 lm illumination LEDs) in a compact mountable box. Stock Raspberry Pi OS images don't include the Limelight 3's device-tree overlays or pin mappings out of the box—this repo adds full hardware support plus an ultra-tiny, zero-dependency Node.js web app built specifically for the constrained 8 GB eMMC.

---

## Screenshots

### Main Dashboard (Live OV5647 Stream, Crosshair, PWM LEDs & Telemetry Sparklines)
![Limelight 3 Web Panel Dashboard](docs/ui-dashboard.png)

### Camera Settings & Hardware / I2C / EEPROM Diagnostics
![Camera Controls and Hardware Diagnostics](docs/ui-controls.png)

### Mobile Responsive View
<p align="center">
  <img src="docs/ui-mobile.png" alt="Limelight 3 Mobile Web UI" width="360">
</p>

---

## What's Included

1. **Automated Fresh-Image Setup (`install.sh`)**
   - Patches `/boot/firmware/config.txt` cleanly and idempotently (with automatic backup) for Raspberry Pi OS **Trixie** or **Bookworm** (64-bit Lite recommended).
   - Configures kernel modules (`i2c-dev`, `ledtrig-netdev`) and udev rules for non-root (`gpio`/`video`/`i2c`/`adm`) hardware control.
   - Installs only minimal packages (`--no-install-recommends`, no `npm` bloat) to preserve space on the 8 GB eMMC.
2. **Tiny Zero-Dependency Node.js Web Panel (`panel/`)**
   - **~109 KB total**, **0 npm packages**, **0 `node_modules`**, **100% offline UI** (no external CDNs), capped at 128 MB RAM.
   - Live low-latency MJPEG stream (`rpicam-vid`), instant & full 5 MP (`2592×1944`) JPEG snapshots, full manual/auto camera tuning, digital zoom/ROI, anti-flicker, and alignable crosshair.
   - Smooth flicker-free hardware PWM illumination LED control (`Off`, `On`, `Blink`, and gamma-corrected `Breathe`), linked or split per LED bank, with thermal cutoff & bench auto-off timer.
   - Side green & yellow status LED modes + physical unit identification flash.
   - Saved camera+LED presets, JSON config import/export, DHCP/Static IP & hostname manager (with FRC `10.TE.AM.xx` helper), live temp/FPS/CPU sparklines, `journalctl`/`dmesg` log viewer, I2C scanner, calibration EEPROM (`0x50`) hex viewer/backup, and optional HTTP Basic Auth.

---

## Hardware Mapping (Limelight 3)

Verified directly on Limelight 3 (CM4 Rev 1.1) hardware:

| Subsystem | Hardware / Interface | Linux Device / Path | Boot Overlay / Setting |
| --- | --- | --- | --- |
| **Camera Sensor** | OmniVision OV5647 (5 MP color rolling shutter, M12 lens) on CSI1 | `rpicam-*` / libcamera (`i2c-10` @ `0x36`, GPIO 44/45) | `camera_auto_detect=0`, `dtoverlay=ov5647` |
| **Illumination LED Bank 0** | Green LEDs (half of 600 lm array) — **GPIO 18** (`PWM0`, Alt5) | `/sys/class/pwm/pwmchip0/pwm0` | `dtoverlay=pwm-2chan,pin=18,func=2,pin2=13,func2=4` |
| **Illumination LED Bank 1** | Green LEDs (half of 600 lm array) — **GPIO 13** (`PWM1`, Alt0) | `/sys/class/pwm/pwmchip0/pwm1` | *(same `pwm-2chan` overlay)* |
| **Green Status LED** | Side target indicator — **GPIO 5** (active-low) | `/sys/class/leds/ll-green` | `dtoverlay=gpio-led,gpio=5,label=ll-green,active_low=1,trigger=none` |
| **Yellow Status LED** | Side network indicator — **GPIO 4** (active-low) | `/sys/class/leds/ll-yellow` | `dtoverlay=gpio-led,gpio=4,label=ll-yellow,active_low=1,trigger=none` |
| **External I2C / Qwiic** | 3.3 V JST-SH Qwiic bus — **GPIO 2 (SDA1) / GPIO 3 (SCL1)** | `/dev/i2c-1` | `dtparam=i2c_arm=on` + `i2c-dev` |
| **Calibration EEPROM** | Onboard EEPROM on camera I2C bus — **GPIO 44/45** | `/dev/i2c-10` @ `0x50` | Enabled automatically with `ov5647` |
| **USB 3.0 Host Port** | VIA VL805/806 PCIe xHCI 5 Gbps USB-A port (e.g. Coral TPU, storage) | `/dev/bus/usb` (`lsusb`) | Native CM4 PCIe + `[cm4] otg_mode=1` |
| **Ethernet** | Gigabit RGMII RJ45 | `eth0` | Native CM4 |
| **Audio PWM** | Disabled to avoid conflicts with LED hardware PWM0/1 | — | `dtparam=audio=off` |
| **WiFi / Bluetooth** | Not populated on stock Limelight 3 CM4 (disabled to eliminate boot timeouts) | — | `dtoverlay=disable-wifi`, `dtoverlay=disable-bt` |

> **Limelight 3G note:** The Limelight 3G uses an OV9281 monochrome global-shutter sensor (and has no illumination LEDs). Pass `--sensor ov9281` to `install.sh` if using a 3G.

---

## Use Cases

- **Repurposing retired/spare FRC Limelight 3 units** as self-contained PoE/12 V Linux smart cameras.
- **Home lab / workshop / 3D-printer monitoring** (e.g., OctoPrint / Mainsail / Fluidd MJPEG feed via `/stream.mjpg`, with controllable green work-light illumination).
- **Custom computer vision & edge AI** — run Python, OpenCV, ROS 2, GStreamer, MediaMTX, or a **Google Coral USB Accelerator** on the 5 Gbps USB-A port with full standard Debian/Raspberry Pi OS packages.
- **Robotics outside FRC** — FTC/VEX/university/autonomous rovers that want an all-in-one 12 V-tolerant Ethernet vision box with Qwiic I2C sensor expansion (IMUs, ToF distance sensors, environmental sensors).
- **Machine vision / retroreflective inspection & timelapse rigs** — hardware-timed manual exposure, fixed gain, custom white balance, and flicker-free PWM green illumination.

---

## Setup From a Fresh Raspberry Pi OS Image

### 1. Mount the Limelight 3 eMMC & Flash Raspberry Pi OS Lite (64-bit)

First, power off the Limelight 3 and disconnect main power. Put the internal CM4 into USB mass-storage (bootloader) mode using **any** of the three options below:

#### Option A — Limelight Hardware Manager *(easiest if you already have it)*
If you already use Limelight on FRC, [**Limelight Hardware Manager**](https://docs.limelightvision.io/docs/resources/downloads) includes the same CM4 USB bootloader (`rpiboot`) capability built in:
1. Plug a **USB-C** cable from your computer into the unpowered Limelight 3 (it powers on automatically in CM4 flash mode; on older revisions, hold the config button while plugging in).
2. Open **Limelight Hardware Manager** and go to the **Flash OS** tab — clicking refresh/detect puts the CM4 into mass-storage mode and exposes the internal 8 GB eMMC as a drive on your computer.
3. Once the Compute Module drive is mounted, open **Raspberry Pi Imager** (recommended so you can preconfigure SSH, user, and hostname) to flash it—or flash an image file directly.

#### Option B — Windows (`rpiboot` standalone installer)
1. Download and run the official Raspberry Pi Windows installer [**`rpiboot_setup.exe`**](https://github.com/raspberrypi/usbboot/raw/master/win32/rpiboot_setup.exe) (from [`raspberrypi/usbboot`](https://github.com/raspberrypi/usbboot)). This installs the CM4 USB boot driver and `rpiboot.exe` under `C:\Program Files (x86)\Raspberry Pi\`.
2. Launch **rpiboot** from the Start Menu (or run `rpiboot.exe` from an Administrator Command Prompt/PowerShell). It will print `Waiting for BCM2835/6/7/2711/2712...`.
3. Plug a **USB-C** cable from your PC into the unpowered Limelight 3. `rpiboot` will push the mass-storage bootloader and Windows will mount the CM4 eMMC as a removable drive *(click **Cancel** if Windows prompts to format the disk)*.

#### Option C — Linux / macOS (`rpiboot`)
1. Install or build [`raspberrypi/usbboot`](https://github.com/raspberrypi/usbboot) (e.g., `sudo apt install rpiboot` on Debian/Ubuntu, or clone and run `make` with `libusb` + `pkg-config`).
2. Run:
   ```bash
   sudo rpiboot
   ```
3. Plug a **USB-C** cable from your computer into the unpowered Limelight 3 until the CM4 eMMC enumerates as a block device.

#### Flash with Raspberry Pi Imager
1. Open **Raspberry Pi Imager**:
   - **Device:** Raspberry Pi 4 / CM4 (or No filtering)
   - **OS:** **Raspberry Pi OS Lite (64-bit)** (Trixie or Bookworm — Lite is strongly recommended for the 8 GB eMMC)
   - **Storage:** Select the mounted Compute Module drive
2. Click **Edit Settings** to preconfigure your username, password/SSH key, and hostname (and enable SSH).
3. Flash the image, safely eject, and **unplug the USB-C cable** *(the Limelight 3 stays in flash mode whenever USB-C is connected)*.
4. Connect **Ethernet** and **power** (4.1 V–16 V, or up to 24 V on red-button 2025 LL3 units; note the green illumination LEDs require ≥ 7 V input).

### 2. Install Hardware Support & Web Panel

SSH into the freshly booted Limelight 3 and run:

```bash
git clone https://github.com/EthyMoney/Limelight3-Generic.git
cd Limelight3-Generic
sudo ./install.sh
sudo reboot
```

After reboot, open the web panel in any browser:
- **Web UI:** `http://<limelight-ip>:5801` (or `http://<hostname>.local:5801`)
- **Direct MJPEG Stream:** `http://<limelight-ip>:5801/stream.mjpg`
- **Direct Snapshot:** `http://<limelight-ip>:5801/api/camera/snapshot` (append `?full=1` for full 5 MP)

### Installer Options

```text
sudo ./install.sh [options]

  --install-dir <dir>     Install directory for web panel (default: /opt/limelight-panel)
  --port <port>           Web panel HTTP port (default: 5801)
  --user <username>       Linux user to run the panel service (default: $SUDO_USER or 'limelight')
  --sensor <name>         Camera sensor overlay: ov5647 (Limelight 3) or ov9281 (Limelight 3G)
  --keep-wireless         Keep WiFi/BT enabled (if using a wireless CM4 module)
  --auth <user:pass>      Enforce HTTP Basic Auth via systemd PANEL_AUTH env var
  --no-panel              Configure Limelight 3 hardware support only (skip Node.js web panel)
  --skip-apt              Skip apt-get package installation
  --uninstall             Remove panel service, sudoers, udev/modules, and config.txt block
```

---

## Web Panel Features & API

### Web UI Highlights
- **OV5647 Live View:** On-demand MJPEG stream (auto-stops after 15 s idle to minimize CPU & heat), instant stream snapshot, full 5 MP still, 1-click stream URL copy, and persisted alignable crosshair (`ring` / `cross` / `dot`, slider or click-to-place).
- **Camera Controls:** Resolution presets (`640×480` up to 60 fps, `1296×972` up to 46 fps, `1920×1080` up to 30 fps, `2592×1944` up to 15 fps), JPEG quality, Auto/Manual exposure (shutter µs, gain, EV), White Balance (presets + custom R/B gains), Metering (`centre`/`spot`/`average`), Anti-Flicker (`50 Hz`/`60 Hz`), Denoise, Digital Zoom (`1×–4×` ROI + Pan X/Y), Brightness/Contrast/Saturation/Sharpness, H-Flip/V-Flip/Rotate 180°.
- **Presets & Config Backup:** Built-in *Driver Viewfinder*, *AprilTag (Low Exp)*, and *Retroreflective (Green LED)* presets; save/load/delete custom profiles and export/import full JSON configs.
- **Illumination LEDs:** `Off`, `On`, `Blink`, and smooth gamma-corrected `Breathe` (`0.6 s–8.0 s` cycle), linked or independent Bank 0 (GPIO 18) / Bank 1 (GPIO 13) dimming, PWM frequency (`500 Hz–10 kHz`), thermal cutoff (default `75 °C` with `5 °C` hysteresis), and bench auto-off timer (default `15 min`).
- **Status LEDs:** Independent control of Green (GPIO 5) and Yellow (GPIO 4) LEDs (`Off`, `On`, `Slow`, `Fast`, kernel `heartbeat` / `mmc0` / `cpu`, plus `Eth Link` / `Eth Act` Ethernet mirroring and a 1-click **Mirror eth0** preset) plus an **Identify Unit** flash.
- **System, Network & Diagnostics:** Live 2-minute temp/FPS/CPU SVG sparklines, brownout/undervoltage throttle flag decoder, RAM & eMMC gauges, DHCP/Static IP + FRC team-number helper + hostname editor, hardware/GPIO/USB/I2C scanner, calibration EEPROM (`0x50`) hex viewer & `.bin` backup, live `journalctl`/`dmesg` log viewer, optional HTTP Basic Auth (salted `scrypt` hash), and guarded Reboot/Shutdown.

### Key HTTP Endpoints

| Method & Path | Description |
| --- | --- |
| `GET /` | Web management UI |
| `GET /stream.mjpg` | Shared `multipart/x-mixed-replace` MJPEG camera stream |
| `GET /api/camera/snapshot[?full=1&download=1]` | Instant frame or full 5 MP JPEG snapshot |
| `GET /api/state` | Full hardware, LED, camera, safety, auth, and telemetry state |
| `POST /api/leds/illumination` | `{ mode: "off"\|"on"\|"blink"\|"breathe", brightness, linked, bank0, bank1, frequency, blinkMs, breatheMs }` |
| `POST /api/leds/status` | `{ green: "off"\|"on"\|"slow"\|"fast"\|"heartbeat"\|"mmc0"\|"eth-link"\|"eth-act"\|"eth-link-act", yellow: ... }` |
| `POST /api/leds/identify` | Brief alternating flash to locate the unit |
| `POST /api/camera/config` | Update resolution, fps, exposure, AWB, ROI zoom, metering, flicker, etc. |
| `POST /api/camera/stream` | `{ action: "start"\|"stop" }` |
| `POST /api/crosshair` | `{ enabled, x, y, style }` |
| `POST /api/safety` | `{ thermalCutoffC, autoOffMin }` |
| `POST /api/profiles/{save,apply,delete}` | Manage saved camera + LED + crosshair presets |
| `GET /api/config/export` / `POST /api/config/import` | Backup or restore JSON configuration |
| `GET /api/network` / `POST /api/network` | Read or update hostname and DHCP / Static IPv4 |
| `GET /api/hardware` / `POST /api/i2c/scan` | Hardware diagnostics and live I2C bus scan |
| `GET /api/eeprom[?size=256&raw=1]` | Read calibration EEPROM `0x50` hex dump or raw `.bin` |
| `GET /api/logs[?source=service\|kernel&lines=80]` | View service (`journalctl`) or kernel (`dmesg`) logs |
| `POST /api/auth` | Enable/disable HTTP Basic Auth |
| `POST /api/system/power` | `{ action: "reboot"\|"poweroff", confirm: true }` |

---

## Controlling the Hardware Directly from Linux (CLI / Custom Apps)

Even if you run with `--no-panel` or build your own vision software, all Limelight 3 hardware is exposed through standard Linux interfaces:

```bash
# Verify OV5647 camera detection
rpicam-hello --list-cameras

# Capture a test image
rpicam-jpeg -n -t 500 --width 1296 --height 972 -o test.jpg

# Control 600 lm illumination LEDs via hardware PWM (1 kHz, 25% brightness)
echo 0 > /sys/class/pwm/pwmchip0/export 2>/dev/null || true   # Bank 0 (GPIO 18)
echo 1 > /sys/class/pwm/pwmchip0/export 2>/dev/null || true   # Bank 1 (GPIO 13)
for ch in 0 1; do
  echo 1000000 > /sys/class/pwm/pwmchip0/pwm$ch/period
  echo 250000  > /sys/class/pwm/pwmchip0/pwm$ch/duty_cycle
  echo 1       > /sys/class/pwm/pwmchip0/pwm$ch/enable
done

# Turn illumination LEDs off
for ch in 0 1; do
  echo 0 > /sys/class/pwm/pwmchip0/pwm$ch/duty_cycle
  echo 0 > /sys/class/pwm/pwmchip0/pwm$ch/enable
done

# Control side status LEDs (active-low handled automatically by kernel driver)
echo 1 > /sys/class/leds/ll-green/brightness
echo heartbeat > /sys/class/leds/ll-yellow/trigger
echo none > /sys/class/leds/ll-yellow/trigger
echo 0 > /sys/class/leds/ll-green/brightness
```

---

## Repository Layout

```text
Limelight3-Generic/
├── install.sh                       # Idempotent setup & uninstall script for fresh Pi OS
├── hardware/
│   ├── config.txt.limelight3        # Reference /boot/firmware/config.txt hardware block
│   ├── 99-limelight.rules           # Non-root udev rules for status LEDs
│   └── limelight-modules.conf       # /etc/modules-load.d autoload (i2c-dev, ledtrig-netdev)
└── panel/                           # Zero-dependency Node.js remote management app (~109 KB)
    ├── package.json
    ├── server.js
    ├── hw.js
    └── public/
        └── index.html
```

---

## Thermal & Power Notes

- **LED voltage:** The Limelight 3 runs down to 4.1 V, but the 600 lm green LED driver requires **≥ 7 V** input power.
- **Heat in the ABS enclosure:** Avoid aggressive CPU overclocks (`arm_boost=1` is safe; heavy overclocks + sustained 100% LED brightness can cause thermal throttling). Keep the built-in thermal cutoff and auto-off bench timer enabled when running on a desk.
- **eMMC wear & space:** The CM4 inside a Limelight 3 only has an 8 GB eMMC. The panel keeps all telemetry history in RAM, streams directly from `rpicam-vid` stdout without temp files, has zero `node_modules`, and only writes `config.json` when you explicitly change a setting.

---

## Troubleshooting

- **`No cameras available!` after install:** Make sure you rebooted (`sudo reboot`) after running `install.sh` and confirm `dtoverlay=ov5647` + `camera_auto_detect=0` appear in `/boot/firmware/config.txt` with no other overlay claiming GPIO 44/45 (`i2c0`).
- **Illumination LEDs don't light up:** Verify input power is ≥ 7 V (not 5 V USB) and check `ls /sys/class/pwm/pwmchip0` + `pinctrl get 13,18` (GPIO 13 should be `PWM0_1`, GPIO 18 should be `PWM0_0`).
- **Service logs:** `journalctl -u limelight-panel -f`
