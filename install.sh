#!/usr/bin/env bash
# Limelight3-Generic — Fresh Raspberry Pi OS (Trixie / Bookworm 64-bit) Setup Script
# Configures Limelight 3 hardware support (OV5647 camera, hardware PWM green illumination LEDs,
# green/yellow status LEDs, Qwiic I2C1, calibration EEPROM) and installs the tiny zero-dependency
# Node.js remote management web panel.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

INSTALL_DIR="/opt/limelight-panel"
PORT="5801"
SERVICE_USER="${SUDO_USER:-}"
SENSOR="ov5647"
KEEP_WIRELESS=0
NO_PANEL=0
SKIP_APT=0
UNINSTALL=0
PANEL_AUTH_VAL=""

usage() {
  cat <<'EOF'
Usage: sudo ./install.sh [options]

Options:
  --install-dir <dir>     Install directory for web panel (default: /opt/limelight-panel)
  --port <port>           Web panel HTTP port (default: 5801)
  --user <username>       Linux user to run the panel service (default: $SUDO_USER or 'limelight')
  --sensor <name>         Camera sensor overlay: ov5647 (Limelight 3) or ov9281 (Limelight 3G)
  --keep-wireless         Do not add disable-wifi / disable-bt overlays
  --auth <user:pass>      Enforce HTTP Basic Auth via systemd PANEL_AUTH env var
  --no-panel              Configure Limelight 3 hardware support only (skip Node.js web panel)
  --skip-apt              Skip apt-get package installation
  --uninstall             Remove panel service, sudoers, udev/modules, and config.txt block
  -h, --help              Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --install-dir)   INSTALL_DIR="$2"; shift 2 ;;
    --port)          PORT="$2"; shift 2 ;;
    --user)          SERVICE_USER="$2"; shift 2 ;;
    --sensor)        SENSOR="$2"; shift 2 ;;
    --keep-wireless) KEEP_WIRELESS=1; shift ;;
    --auth)          PANEL_AUTH_VAL="$2"; shift 2 ;;
    --no-panel)      NO_PANEL=1; shift ;;
    --skip-apt)      SKIP_APT=1; shift ;;
    --uninstall)     UNINSTALL=1; shift ;;
    -h|--help)       usage; exit 0 ;;
    *)               echo "Unknown option: $1" >&2; usage; exit 1 ;;
  esac
done

if [[ $EUID -ne 0 ]]; then
  echo "Error: Please run as root (e.g., sudo ./install.sh)." >&2
  exit 1
fi

if ! [[ "$PORT" =~ ^[0-9]+$ ]] || (( PORT < 1 || PORT > 65535 )); then
  echo "Error: Invalid --port '$PORT' (must be 1..65535)." >&2
  exit 1
fi

if [[ "$SENSOR" != "ov5647" && "$SENSOR" != "ov9281" ]]; then
  echo "Error: Unsupported --sensor '$SENSOR' (expected ov5647 or ov9281)." >&2
  exit 1
fi

if [[ -n "$PANEL_AUTH_VAL" && "$PANEL_AUTH_VAL" != *:* ]]; then
  echo "Error: --auth must be in 'username:password' format." >&2
  exit 1
fi

# Locate boot config.txt (Trixie/Bookworm use /boot/firmware/config.txt)
if [[ -f /boot/firmware/config.txt ]]; then
  BOOT_CONFIG="/boot/firmware/config.txt"
elif [[ -f /boot/config.txt ]]; then
  BOOT_CONFIG="/boot/config.txt"
else
  echo "Error: Could not find /boot/firmware/config.txt or /boot/config.txt." >&2
  exit 1
fi

# --- Uninstall path ---
if (( UNINSTALL )); then
  echo "==> Removing Limelight3-Generic service and hardware configs..."
  systemctl disable --now limelight-panel.service 2>/dev/null || true
  rm -f /etc/systemd/system/limelight-panel.service
  systemctl daemon-reload
  rm -f /etc/sudoers.d/020-limelight-panel
  rm -f /etc/udev/rules.d/99-limelight.rules
  rm -f /etc/modules-load.d/limelight.conf
  udevadm control --reload-rules 2>/dev/null || true

  python3 - "$BOOT_CONFIG" <<'PY'
import re, sys
p = sys.argv[1]
txt = open(p, 'r', encoding='utf-8').read()
new = re.sub(r'\n?# BEGIN LIMELIGHT3-GENERIC.*?# END LIMELIGHT3-GENERIC\n?', '\n', txt, flags=re.S)
if new != txt:
    open(p, 'w', encoding='utf-8').write(new.rstrip() + '\n')
PY
  echo "Removed system configs and boot block from $BOOT_CONFIG."
  echo "Note: Panel files in $INSTALL_DIR were kept (remove manually with 'sudo rm -rf $INSTALL_DIR')."
  echo "Reboot to restore previous hardware boot state."
  exit 0
fi

# Verify hardware platform (warn only, allow running anyway)
MODEL="$(tr -d '\0' < /proc/device-tree/model 2>/dev/null || echo 'Unknown')"
echo "==> Detected hardware: $MODEL"
if [[ "$MODEL" != *"Compute Module 4"* ]]; then
  echo "Warning: Expected Raspberry Pi Compute Module 4 (Limelight 3). Continuing anyway..."
fi

# 1. Install minimal required packages (eMMC-conscious: --no-install-recommends, no npm!)
if (( ! SKIP_APT )); then
  PKGS=()
  command -v rpicam-vid   >/dev/null 2>&1 || PKGS+=(rpicam-apps-lite)
  command -v python3      >/dev/null 2>&1 || PKGS+=(python3)
  command -v lsusb        >/dev/null 2>&1 || PKGS+=(usbutils)
  command -v pinctrl      >/dev/null 2>&1 || PKGS+=(raspi-utils-core)
  if (( ! NO_PANEL )); then
    command -v node       >/dev/null 2>&1 || PKGS+=(nodejs)
  fi

  if (( ${#PKGS[@]} > 0 )); then
    echo "==> Installing minimal packages: ${PKGS[*]}"
    apt-get update
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${PKGS[@]}"
    apt-get clean
    rm -rf /var/lib/apt/lists/*
  else
    echo "==> Required system packages already installed."
  fi
fi

# 2. Configure /boot/firmware/config.txt idempotently
echo "==> Configuring $BOOT_CONFIG for Limelight 3 ($SENSOR)..."
if [[ ! -f "${BOOT_CONFIG}.pre-limelight3.bak" ]]; then
  cp "$BOOT_CONFIG" "${BOOT_CONFIG}.pre-limelight3.bak"
  echo "    Backed up original config to ${BOOT_CONFIG}.pre-limelight3.bak"
fi

WIRELESS_BLOCK=""
if (( ! KEEP_WIRELESS )); then
  WIRELESS_BLOCK=$'# Disable WiFi/Bluetooth (stock Limelight 3 CM4 has no wireless module)\ndtoverlay=disable-wifi\ndtoverlay=disable-bt\n'
fi

python3 - "$BOOT_CONFIG" "$SENSOR" "$WIRELESS_BLOCK" <<'PY'
import re, sys

cfg_path, sensor, wireless_block = sys.argv[1], sys.argv[2], sys.argv[3]
text = open(cfg_path, 'r', encoding='utf-8').read()

# Strip any previous managed block
text = re.sub(r'\n?# BEGIN LIMELIGHT3-GENERIC.*?# END LIMELIGHT3-GENERIC\n?', '\n', text, flags=re.S)

# Comment out lines known to conflict with Limelight 3 camera / PWM LEDs / I2C1
conflict_patterns = [
    r'^(\s*camera_auto_detect\s*=\s*1\b.*)$',
    r'^(\s*dtparam\s*=\s*audio\s*=\s*on\b.*)$',
    r'^(\s*dtoverlay\s*=\s*i2c1\b.*pins_44_45.*)$',
    r'^(\s*dtoverlay\s*=\s*spi6-1cs.*)$',
    r'^(\s*dtoverlay\s*=\s*tpm-nuvoton.*)$',
    r'^(\s*dtoverlay\s*=\s*i2c-rtc,pcf85063a.*)$',
]
for pat in conflict_patterns:
    text = re.sub(pat, r'# [disabled by limelight3-generic] \1', text, flags=re.M)

block = f"""
# BEGIN LIMELIGHT3-GENERIC
[all]
# Safe firmware boost for enclosed Limelight 3 casing
arm_boost=1

# Disable onboard audio PWM so it never conflicts with illumination LED PWM
dtparam=audio=off

{wireless_block.rstrip()}

# Enable I2C1 on GPIO 2/3 (Limelight 3 external I2C / Qwiic port)
dtparam=i2c_arm=on

# Limelight 3 Camera on CSI1 (i2c0 on GPIO 44/45, calibration EEPROM at 0x50)
camera_auto_detect=0
dtoverlay={sensor}

# Limelight 3 Illumination LEDs (600 lm green, 2 independent banks via hardware PWM)
# Bank 0: GPIO 18 (PWM0, Alt5 = func 2) -> /sys/class/pwm/pwmchip0/pwm0
# Bank 1: GPIO 13 (PWM1, Alt0 = func 4) -> /sys/class/pwm/pwmchip0/pwm1
dtoverlay=pwm-2chan,pin=18,func=2,pin2=13,func2=4

# Limelight 3 Status LEDs (active-low)
# Green status LED:  GPIO 5 -> /sys/class/leds/ll-green
# Yellow status LED: GPIO 4 -> /sys/class/leds/ll-yellow
dtoverlay=gpio-led,gpio=5,label=ll-green,active_low=1,trigger=none
dtoverlay=gpio-led,gpio=4,label=ll-yellow,active_low=1,trigger=none

[cm4]
# Enable host mode on the BCM2711 built-in XHCI USB controller
otg_mode=1

[all]
# END LIMELIGHT3-GENERIC
"""

# Collapse excess blank lines in our block if wireless_block was empty
block = re.sub(r'\n{3,}', '\n\n', block)
open(cfg_path, 'w', encoding='utf-8').write(text.rstrip() + '\n' + block)
PY

# 3. Install kernel module autoload & udev rules
echo "==> Installing kernel module autoload and udev rules..."
install -m 0644 "$SCRIPT_DIR/hardware/limelight-modules.conf" /etc/modules-load.d/limelight.conf
install -m 0644 "$SCRIPT_DIR/hardware/99-limelight.rules" /etc/udev/rules.d/99-limelight.rules
modprobe i2c-dev 2>/dev/null || true
modprobe ledtrig-netdev 2>/dev/null || true
udevadm control --reload-rules 2>/dev/null || true
udevadm trigger --subsystem-match=leds --action=change 2>/dev/null || true

if (( NO_PANEL )); then
  echo ""
  echo "Limelight 3 hardware support installed (--no-panel set)."
  echo "Reboot now to activate the device-tree overlays: sudo reboot"
  exit 0
fi

# 4. Prepare non-root service user & group memberships
if [[ -z "$SERVICE_USER" || "$SERVICE_USER" == "root" ]]; then
  SERVICE_USER="limelight"
  if ! id "$SERVICE_USER" >/dev/null 2>&1; then
    echo "==> Creating dedicated system user '$SERVICE_USER'..."
    useradd --system --home-dir "$INSTALL_DIR" --shell /usr/sbin/nologin "$SERVICE_USER"
  fi
fi

if ! id "$SERVICE_USER" >/dev/null 2>&1; then
  echo "Error: User '$SERVICE_USER' does not exist." >&2
  exit 1
fi

SERVICE_GROUP="$(id -gn "$SERVICE_USER")"
for grp in gpio video i2c adm; do
  if getent group "$grp" >/dev/null 2>&1; then
    usermod -aG "$grp" "$SERVICE_USER"
  fi
done

# 5. Install scoped least-privilege sudoers rule for web UI network/power controls
echo "==> Installing scoped sudoers rule (/etc/sudoers.d/020-limelight-panel)..."
SYSTEMCTL_BIN="$(command -v systemctl || echo /usr/bin/systemctl)"
NMCLI_BIN="$(command -v nmcli || echo /usr/bin/nmcli)"
HOSTNAMECTL_BIN="$(command -v hostnamectl || echo /usr/bin/hostnamectl)"

SUDOERS_TMP="$(mktemp)"
cat > "$SUDOERS_TMP" <<EOF
# Least-privilege commands for limelight-panel web service
${SERVICE_USER} ALL=(root) NOPASSWD: ${SYSTEMCTL_BIN} reboot, ${SYSTEMCTL_BIN} poweroff, ${NMCLI_BIN}, ${HOSTNAMECTL_BIN}
EOF
chmod 0440 "$SUDOERS_TMP"
visudo -cf "$SUDOERS_TMP" >/dev/null
mv "$SUDOERS_TMP" /etc/sudoers.d/020-limelight-panel
chmod 0440 /etc/sudoers.d/020-limelight-panel

# 6. Install tiny zero-dependency Node.js web panel (preserving existing config.json)
echo "==> Installing web panel into $INSTALL_DIR..."
mkdir -p "$INSTALL_DIR/public"
install -m 0644 "$SCRIPT_DIR/panel/package.json" "$INSTALL_DIR/package.json"
install -m 0644 "$SCRIPT_DIR/panel/server.js" "$INSTALL_DIR/server.js"
install -m 0644 "$SCRIPT_DIR/panel/hw.js" "$INSTALL_DIR/hw.js"
install -m 0644 "$SCRIPT_DIR/panel/public/index.html" "$INSTALL_DIR/public/index.html"
chown -R "$SERVICE_USER:$SERVICE_GROUP" "$INSTALL_DIR"
[[ -f "$INSTALL_DIR/config.json" ]] && chmod 0600 "$INSTALL_DIR/config.json"

NODE_BIN="$(command -v node)"

# 7. Install and enable systemd service
echo "==> Enabling limelight-panel.service (port $PORT, user $SERVICE_USER)..."
{
  cat <<EOF
[Unit]
Description=Limelight 3 Tiny Remote Management Web Panel
After=network.target systemd-udev-settle.service
Wants=network.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_GROUP}
SupplementaryGroups=gpio video i2c adm
WorkingDirectory=${INSTALL_DIR}
Environment=PORT=${PORT}
Environment=NODE_ENV=production
EOF
  if [[ -n "$PANEL_AUTH_VAL" ]]; then
    printf 'Environment="PANEL_AUTH=%s"\n' "${PANEL_AUTH_VAL//\"/\\\"}"
  fi
  cat <<EOF
ExecStart=${NODE_BIN} ${INSTALL_DIR}/server.js
Restart=on-failure
RestartSec=2
MemoryMax=128M

[Install]
WantedBy=multi-user.target
EOF
} > /etc/systemd/system/limelight-panel.service

if [[ -n "$PANEL_AUTH_VAL" ]]; then
  chmod 0600 /etc/systemd/system/limelight-panel.service
else
  chmod 0644 /etc/systemd/system/limelight-panel.service
fi

systemctl daemon-reload
systemctl enable --now limelight-panel.service

IP_ADDR="$(hostname -I 2>/dev/null | awk '{print $1}')"
HOST_NAME="$(hostname 2>/dev/null || echo limelight)"
echo ""
echo "============================================================"
echo " Limelight3-Generic installation complete!"
echo "------------------------------------------------------------"
echo " Panel URL : http://${IP_ADDR:-<device-ip>}:${PORT}"
echo " mDNS URL  : http://${HOST_NAME}.local:${PORT}"
echo " MJPEG URL : http://${IP_ADDR:-<device-ip>}:${PORT}/stream.mjpg"
echo " App Size  : $(du -sh "$INSTALL_DIR" | awk '{print $1}') (zero npm dependencies)"
echo "============================================================"
echo ""
echo "IMPORTANT: Reboot now to load the Limelight 3 device-tree overlays:"
echo "  sudo reboot"
