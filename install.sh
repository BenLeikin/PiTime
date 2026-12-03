#!/usr/bin/env bash
# Install or update openTimeServer on the Pi. Run as root from a checkout
# (or from the staging dir that deploy.sh uploads).
#
#   sudo ./install.sh              # dashboard + its systemd unit only
#   sudo ./install.sh --configs    # also chrony, gpsd, boot and tuning configs
#
# Settings that differ from one site to the next (who may use the server, the
# NTS host name, the reverse proxy's address) live under site/ in this
# repository; edit those for your own server.
#
# Config files that would change are backed up next to the original as
# <file>.bak-<timestamp> before being replaced.
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR=/opt/chrony-dashboard
UNIT=chrony-webpage.service
PORT=8080
BOOT_CONFIG=/boot/firmware/config.txt
WITH_CONFIGS=0
RESTART_CHRONY=0
RESTART_TEMPFILTER=0
RESTART_GPSD=0

for arg in "$@"; do
  case "$arg" in
    --configs) WITH_CONFIGS=1 ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

if [[ $EUID -ne 0 ]]; then
  echo "install.sh must run as root (use sudo)" >&2
  exit 1
fi

log() { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
STAMP="$(date +%Y%m%d-%H%M%S)"

# install_config <repo path> <system path> [mode]: copy only if different,
# keep a backup. Returns 0 if the file was installed, 1 if it was unchanged.
install_config() {
  local src="$SRC/$1" dst="$2" mode="${3:-0644}"
  if [[ -f "$dst" ]] && cmp -s "$src" "$dst"; then
    echo "    unchanged: $dst"
    return 1
  fi
  if [[ -f "$dst" ]]; then
    local bak="$dst.bak-$STAMP"
    # Some directories run or load every file in them, backups included
    # (NetworkManager's dispatcher.d, chrony's conf.d), so keep those elsewhere.
    case "$dst" in
      */dispatcher.d/*|*/conf.d/*|*/apt.conf.d/*|*/system.conf.d/*)
        bak="/root/$(basename "$dst").bak-$STAMP" ;;
    esac
    cp -a "$dst" "$bak"
    echo "    backup:    $bak"
  fi
  install -D -m "$mode" "$src" "$dst"
  echo "    updated:   $dst"
  return 0
}

# Add the lines listed in boot/firmware/config.txt.required that the boot
# config does not have yet. Nothing else in the file is touched.
ensure_boot_config() {
  local missing=() pattern line
  if [[ ! -f "$BOOT_CONFIG" ]]; then
    echo "    skipped:   $BOOT_CONFIG not found (not Raspberry Pi OS Bookworm?)"
    return 1
  fi
  while IFS=$'\t' read -r pattern line; do
    [[ -z "$pattern" || "$pattern" == \#* ]] && continue
    grep -qE "$pattern" "$BOOT_CONFIG" || missing+=("$line")
  done < "$SRC/boot/firmware/config.txt.required"
  if [[ ${#missing[@]} -eq 0 ]]; then
    echo "    unchanged: $BOOT_CONFIG"
    return 1
  fi
  cp -a "$BOOT_CONFIG" "$BOOT_CONFIG.bak-$STAMP"
  echo "    backup:    $BOOT_CONFIG.bak-$STAMP"
  {
    echo
    echo "# Added by openTimeServer install.sh"
    echo "[all]"
    printf '%s\n' "${missing[@]}"
  } >> "$BOOT_CONFIG"
  printf '    added to %s: %s\n' "$BOOT_CONFIG" "${missing[*]}"
  return 0
}

if ! id _chrony >/dev/null 2>&1; then
  echo "user _chrony not found - is chrony installed?" >&2
  exit 1
fi

# Sanity-check the code before touching the running service.
# compile() checks syntax without writing a root-owned __pycache__ into the
# upload folder, which would block the next deploy.
python3 -c 'import sys; compile(open(sys.argv[1]).read(), sys.argv[1], "exec")' \
  "$SRC/dashboard/chrony_dashboard.py"

if [[ $WITH_CONFIGS -eq 1 ]]; then
  # A chrony config that does not parse would take the time server down, so
  # have chronyd read the new files before anything is replaced.
  for conf in etc/chrony/chrony.conf site/etc/chrony/conf.d/site.conf; do
    if ! /usr/sbin/chronyd -p -f "$SRC/$conf" >/dev/null; then
      echo "$conf is not a valid chrony config - nothing was changed" >&2
      exit 1
    fi
  done
fi

log "Installing dashboard to $APP_DIR"
install -d -m 0755 "$APP_DIR" "$APP_DIR/static"
install -m 0644 "$SRC/dashboard/chrony_dashboard.py" "$APP_DIR/chrony_dashboard.py"
install -m 0644 "$SRC"/dashboard/static/*.* "$APP_DIR/static/"
# Versions before 2.7.0 served their own fonts; the page now uses system fonts.
rm -rf "$APP_DIR/static/fonts"
rm -rf "$APP_DIR/__pycache__"
install -m 0644 "$SRC/systemd/$UNIT" "/etc/systemd/system/$UNIT"
# The unit reads the dashboard's site options from here.
install_config site/etc/default/chrony-dashboard /etc/default/chrony-dashboard || true

if [[ $WITH_CONFIGS -eq 1 ]]; then
  log "Installing system configs"
  # The self-check starts whatever it finds stopped, and this script stops
  # things on purpose (chrony, while the GPS changes its pulse rate). So the
  # check is paused until the end; one that is running is left to finish.
  systemctl stop timeserver-selfcheck.timer 2>/dev/null || true
  for _ in $(seq 1 390); do
    [ "$(systemctl is-active timeserver-selfcheck.service 2>/dev/null)" = activating ] || break
    sleep 2
  done
  # Smoothed temperature for chrony's tempcomp. Installed and started before
  # chrony's config, which reads the file it writes.
  if install_config usr/local/sbin/timeserver-tempfilter \
      /usr/local/sbin/timeserver-tempfilter 0755; then
    RESTART_TEMPFILTER=1
  fi
  if install_config systemd/timeserver-tempfilter.service \
      /etc/systemd/system/timeserver-tempfilter.service; then
    RESTART_TEMPFILTER=1
  fi
  systemctl daemon-reload
  systemctl enable timeserver-tempfilter.service >/dev/null 2>&1
  if [[ $RESTART_TEMPFILTER -eq 1 ]]; then
    systemctl restart timeserver-tempfilter.service
  else
    systemctl start timeserver-tempfilter.service
  fi
  if install_config etc/chrony/chrony.conf /etc/chrony/chrony.conf; then
    RESTART_CHRONY=1
  fi
  if install_config site/etc/chrony/conf.d/site.conf /etc/chrony/conf.d/site.conf; then
    RESTART_CHRONY=1
  fi
  if install_config etc/default/gpsd /etc/default/gpsd; then
    RESTART_GPSD=1
  fi
  install_config etc/NetworkManager/dispatcher.d/50-link-failover-garp \
    /etc/NetworkManager/dispatcher.d/50-link-failover-garp 0755 || true
  if install_config etc/sysctl.d/90-timeserver-failover.conf \
      /etc/sysctl.d/90-timeserver-failover.conf; then
    /usr/sbin/sysctl -q -p /etc/sysctl.d/90-timeserver-failover.conf
  fi
  # Boot-time tuning: always (re)run it so a changed script takes effect now.
  install_config usr/local/sbin/timeserver-tune /usr/local/sbin/timeserver-tune 0755 || true
  install_config systemd/timeserver-tune.service \
    /etc/systemd/system/timeserver-tune.service || true
  systemctl daemon-reload
  systemctl enable timeserver-tune.service >/dev/null 2>&1
  # The five-minute self-check. Its timer is started at the end of this script.
  install_config usr/local/sbin/timeserver-selfcheck /usr/local/sbin/timeserver-selfcheck 0755 || true
  install_config systemd/timeserver-selfcheck.service \
    /etc/systemd/system/timeserver-selfcheck.service || true
  install_config systemd/timeserver-selfcheck.timer \
    /etc/systemd/system/timeserver-selfcheck.timer || true
  systemctl daemon-reload
  # Receiver for pushed NTS certificates (see scripts/sync-nts-cert.sh.example).
  install_config usr/local/sbin/nts-cert-receiver /usr/local/sbin/nts-cert-receiver 0755 || true

  # SSH hardening. A broken sshd config locks everyone out, so check it with
  # sshd -t and put the old file back if the check fails.
  ssh_conf=/etc/ssh/sshd_config.d/01-timeserver.conf
  ssh_old=""
  [[ -f "$ssh_conf" ]] && ssh_old="$(cat "$ssh_conf")"
  if install_config site/etc/ssh/sshd_config.d/01-timeserver.conf "$ssh_conf"; then
    if sshd -t; then
      systemctl reload ssh
    else
      if [[ -n "$ssh_old" ]]; then printf '%s\n' "$ssh_old" > "$ssh_conf"; else rm -f "$ssh_conf"; fi
      echo "    WARNING: new SSH settings failed sshd -t; previous settings kept" >&2
    fi
  fi

  # Hardware watchdog: systemd reads its own config only on (re)execution.
  if install_config etc/systemd/system.conf.d/90-timeserver-watchdog.conf \
      /etc/systemd/system.conf.d/90-timeserver-watchdog.conf; then
    systemctl daemon-reexec
  fi
  # Automatic security updates, rebooting only when needed.
  install_config etc/apt/apt.conf.d/20auto-upgrades /etc/apt/apt.conf.d/20auto-upgrades || true
  install_config etc/apt/apt.conf.d/52timeserver-unattended-upgrades \
    /etc/apt/apt.conf.d/52timeserver-unattended-upgrades || true
  if ! dpkg -s unattended-upgrades >/dev/null 2>&1; then
    echo "    NOTE: automatic updates need: apt install unattended-upgrades"
  fi
  if crontab -l 2>/dev/null | grep -q "full-upgrade.*reboot"; then
    echo "    NOTE: root's crontab still has a nightly upgrade-and-reboot job;"
    echo "          remove it (sudo crontab -e) - unattended-upgrades replaces it"
  fi

  # Only where a GitLab runner is installed on this machine: keep its jobs
  # out of the way of timekeeping.
  if systemctl cat gitlab-runner.service >/dev/null 2>&1; then
    if install_config site/etc/systemd/system/gitlab-runner.service.d/timeserver.conf \
        /etc/systemd/system/gitlab-runner.service.d/timeserver.conf; then
      systemctl daemon-reload
      systemctl try-restart gitlab-runner.service
    fi
  fi
  if ensure_boot_config; then
    echo "    NOTE: $BOOT_CONFIG changed - reboot the Pi for it to take effect"
  fi
  if [[ $RESTART_GPSD -eq 1 ]]; then
    log "Restarting gpsd"
    systemctl restart gpsd.socket gpsd.service 2>/dev/null || systemctl restart gpsd
  fi
  # The tuning sets the GPS's pulse rate to the one in chrony.conf. chrony must
  # not be running with the old rate while the GPS sends at the new one: with
  # more pulses a second than it expects, it takes one of the extra pulses for
  # the top of the second. So chrony is stopped across the change.
  if [[ $RESTART_CHRONY -eq 1 ]]; then
    log "Stopping chrony while the GPS is set up for the new config"
    systemctl stop chrony
  fi
  log "Applying low-jitter tuning"
  # After gpsd's restart above, so the GPS mode is sent to the running gpsd.
  systemctl restart timeserver-tune.service \
    || echo "    WARNING: tuning did not fully apply (journalctl -u timeserver-tune)"
  journalctl -u timeserver-tune.service -n 5 --no-pager -o cat | sed 's/^/    /'
  if [[ $RESTART_CHRONY -eq 1 ]]; then
    log "Starting chrony"
    systemctl start chrony
  fi
fi

log "Restarting $UNIT"
systemctl daemon-reload
systemctl enable "$UNIT" >/dev/null 2>&1
systemctl restart "$UNIT"
if [[ $WITH_CONFIGS -eq 1 ]]; then
  systemctl enable timeserver-selfcheck.timer >/dev/null 2>&1
  systemctl start timeserver-selfcheck.timer
fi

log "Waiting for the dashboard to answer"
for _ in $(seq 1 20); do
  if out="$(python3 - "$PORT" <<'EOF' 2>/dev/null
import json, sys, urllib.request
with urllib.request.urlopen(f"http://127.0.0.1:{sys.argv[1]}/api/health", timeout=5) as r:
    print(json.dumps(json.load(r)))
EOF
)"; then
    echo "    health: $out"
    systemctl --no-pager --lines=0 status "$UNIT" | head -3
    log "Done"
    exit 0
  fi
  sleep 1
done

echo "dashboard did not come up; recent log:" >&2
journalctl -u "$UNIT" -n 30 --no-pager >&2
exit 1
