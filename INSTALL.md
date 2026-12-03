# Installation Guide

End-to-end setup for a GPS-disciplined Stratum 1 NTP server on a Raspberry Pi 4. Tested on Raspberry Pi OS Bookworm.

Most of the work is done by `install.sh`, which copies the dashboard, its service, and (with `--configs`) the system configs from this repository. The sections below explain what each piece is for, what to check, and what to change for your own network.

## Prerequisites

- Raspberry Pi 4 (any RAM variant)
- Fresh install of Raspberry Pi OS (64-bit recommended)
- Static IP or DHCP reservation for the Pi
- SSH access
- GT-U7 or similar GPS module wired per [WIRING.md](WIRING.md)

## 1. System preparation

Update and install required packages, then get this repository:

```bash
sudo apt update
sudo apt full-upgrade -y
sudo apt install -y chrony gpsd gpsd-clients pps-tools python3 git unattended-upgrades
git clone https://github.com/BenLeikin/PiTime.git
cd PiTime
```

### Make the settings yours

Everything that differs from one site to the next is in `site/`. Those files hold my server's values; change them before installing:

| File | What to change |
|---|---|
| `site/etc/chrony/conf.d/site.conf` | `allow all` serves anyone who can reach the Pi; narrow it to your LAN if you want (the file shows how). Set `ntsntpserver` to your host name, or remove the NTS block if you are not using NTS (without the certificate files chrony logs errors and NTS does not work). |
| `site/etc/default/chrony-dashboard` | `--trusted-proxy` is your reverse proxy's address; remove the option if nothing proxies to the dashboard. |

One value outside `site/` belongs to your hardware: the `offset` on the NMEA line in `etc/chrony/chrony.conf`. Section 5 shows how to measure it.

## 2. Free up the UART

The Pi 4 connects its internal Bluetooth chip to the primary (high-quality) UART by default. We need that UART for the GPS module.

`install.sh --configs` adds the lines below to `/boot/firmware/config.txt` if they are missing (keeping a backup) and leaves the rest of your file alone. If your PPS wire is on a different pin, add your own `dtoverlay=pps-gpio,gpiopin=N` line first and the installer will keep it. To do it by hand instead, add under `[all]`:

```
enable_uart=1
dtoverlay=disable-bt
dtoverlay=pps-gpio,gpiopin=18
```

`disable-bt` turns off the onboard Bluetooth so the UART is freed. `pps-gpio` registers GPIO 18 as the PPS input pin.

Edit `/boot/firmware/cmdline.txt` (all on one line, do not add line breaks):

Find any `console=serial0,115200` and remove it. Optionally append CPU isolation parameters:

```
isolcpus=3 nohz_full=3 rcu_nocbs=3 irqaffinity=0-2
```

This keeps ordinary tasks off CPU core 3. Note that the PPS interrupt itself is always serviced on CPU 0 (see section 10), so the isolation is not what keeps PPS quiet; the tuning script is.

Disable conflicting services:

```bash
sudo systemctl disable --now hciuart
sudo systemctl disable --now serial-getty@ttyAMA0
sudo systemctl disable --now bluetooth
```

## 3. Install

```bash
sudo ./install.sh --configs
sudo reboot
```

`install.sh --configs` installs chrony's and gpsd's configs and your `site/` settings, adds the boot config lines, and installs the dashboard and its service, the failover helpers and the tuning service. It restarts what changed. Every file it replaces is first copied to `<file>.bak-<timestamp>`. The reboot is needed once for the UART and PPS overlays.

After the reboot, verify:

```bash
ls -la /dev/serial0      # Should symlink to ttyAMA0
ls -la /dev/pps0          # Should exist
cat /proc/interrupts | grep pps   # Should show pps@12.-1 with rising counter
```

## 4. gpsd

`etc/default/gpsd` sets:

```
START_DAEMON="true"
USBAUTO="true"
DEVICES="/dev/serial0 /dev/pps0"
GPSD_OPTIONS="-n -G -s 115200"
```

The `-n` flag makes gpsd read continuously without waiting for a client, which chrony needs. The `-G` flag makes gpsd listen on all network interfaces instead of only localhost; remove it unless other machines need to read your GPS (it also exposes your position to them).

The `-s 115200` gives gpsd the receiver's serial speed. Without it gpsd searches for the speed, starting at 9600, and with this receiver at 115200 the search can fail every time: after one reboot gpsd never found the GPS and the server ran on internet time until it was noticed. A new receiver talks at 9600, so gpsd will not hear it until the tuning service (section 10) has switched it to 115200, which it does about a minute after its first start. To use another speed, change the number here; the tuning service reads it from this file.

Add a udev rule so PPS devices are readable without root (handy for `ppstest`):

```bash
sudo cp etc/udev/rules.d/99-pps.rules /etc/udev/rules.d/
sudo udevadm control --reload-rules
```

Verify GPS data:

```bash
gpspipe -w -n 10
```

You should see JSON with TPV (position) and SKY (satellites) data. If no TPV appears with `mode: 3`, your antenna needs better positioning. South-facing window with clear sky view works best.

## 5. chrony

`etc/chrony/chrony.conf` is installed by `install.sh --configs`, together with your `site/etc/chrony/conf.d/site.conf`, which it includes. Key sections:

```
# GPS time of day from gpsd (NMEA sentences), only used to number the pulses
refclock SHM 0 refid NMEA precision 1e-3 offset 0.079 delay 0.2 noselect

# PPS pulse from GPIO (high precision, used for sync)
refclock PPS /dev/pps0 refid PPS lock NMEA precision 1e-9 prefer

# Internet sanity-check sources
pool time.cloudflare.com iburst maxsources 4
pool 2.pool.ntp.org iburst maxsources 3

# One good source is enough, so GPS alone keeps the clock when the internet is down
minsources 1

# Per-client rate limits, so a public server cannot be abused
ratelimit interval 1 burst 16 leak 2
```

**Use SHM unit 0, not 2.** With `DEVICES="/dev/serial0 /dev/pps0"`, gpsd puts the NMEA time in unit 0. Unit 2 is the `/dev/pps0` pulse with the second taken from the system clock. It shows nanosecond offsets and looks like the better source, but it cannot tell chrony which second it is, so locking PPS to it means the time of day never comes from GPS.

**Calibrate the NMEA offset.** The sentences arrive a little after the second they describe, and `lock NMEA` only works if the corrected NMEA time is within 0.2 s of the truth. Measure the delay on your module:

```bash
sudo ntpshmmon -n 20
```

On the `NTP0` lines, the `Clock` column minus the `Real` column is the delay. Put its average in `offset`. Measure it after the tuning service (section 10) has switched the GPS to 115200 baud, because the delay depends on the speed: for my module it is about 0.079 s at 115200 baud with ten pulses a second (0.070 s at one a second) and 0.13 s at the module's default 9600.

Disable chrony's seccomp filter, which silently blocks the PPS device:

```bash
sudo sed -i 's|DAEMON_OPTS="-F 1"|DAEMON_OPTS=""|' /etc/default/chrony
```

Restart chrony:

```bash
sudo systemctl restart chrony
```

Wait 60 seconds, then verify:

```bash
chronyc sources
```

Expected output:

```
MS Name/IP address         Stratum Poll Reach LastRx Last sample
===============================================================================
#? NMEA                          0   4   377    15   +481us[ +480us] +/-  101ms
#* PPS                           0   4   377    15  +480ns[+1009ns] +/-  199ns
^- time.cloudflare.com           3   6   ...
```

The `#*` next to PPS means it's selected as the synced source. You're now Stratum 1. NMEA shows `?` because it is marked `noselect`: it only numbers the pulses. Its offset should be within a few milliseconds of zero; if it is near 100 ms or more, redo the offset calibration above.

## 6. The dashboard

Installed by `install.sh` (with or without `--configs`) to `/opt/chrony-dashboard/`: the server `chrony_dashboard.py` and the page in `static/`. It runs as the service `chrony-webpage`, as chrony's own user `_chrony`, inside a systemd sandbox; that user can use chronyd's command socket, which the Clients and Server Stats panels need. Its options come from `DASHBOARD_OPTS` in `/etc/default/chrony-dashboard`.

Access at `http://<pi-ip>:8080`. `curl -s localhost:8080/api/health` gives a one-line status for monitoring.

Viewers on the Pi's own network see everything. Anyone else sees client addresses shortened and no server address or antenna position.

To put it behind a reverse proxy (nginx, Caddy, etc.) for HTTPS, point your proxy at `http://<pi-ip>:8080`, have it send `X-Real-IP`, and give the dashboard the proxy's address with `--trusted-proxy` in `/etc/default/chrony-dashboard`. Without that, everyone coming through the proxy is treated as a public viewer and counted as one visitor. The dashboard sets its own security headers (`Content-Security-Policy`, `X-Frame-Options`, ...); if the proxy adds the same ones, hide the dashboard's copies (`proxy_hide_header` in nginx) so each is sent once.

The PPS chart collects chrony's PPS samples itself, one per poll, and fills in over its first 16 minutes. The History charts below it record one sample a minute and keep 30 days.

If a panel shows a dash where you expect a value, `journalctl -u chrony-webpage` says what the dashboard could not read.

## 7. (Optional) PTP master

Install:

```bash
sudo apt install -y linuxptp
sudo cp etc/linuxptp/ptp4l.conf /etc/linuxptp/ptp4l.conf
sudo cp systemd/ptp4l.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now ptp4l
```

The last line of `ptp4l.conf` names the network interface (`[end0]`); change it if yours differs.

Verify with `systemctl status ptp4l` and look for "assuming the grand master role".

Note: the Pi 4's onboard NIC does not have hardware timestamping support, so PTP accuracy is limited to software timestamping (microseconds, not nanoseconds). Still useful for PTP-aware clients.

## 8. (Optional) NTS server

Requires a TLS certificate covering your time server's hostname.

If you already have a wildcard cert managed elsewhere, see `scripts/sync-nts-cert.sh.example` for a renewal hook that pushes the cert to this server via SSH. The key it uses logs in as root but is locked to one job: `install.sh --configs` installs `/usr/local/sbin/nts-cert-receiver`, and the key's line in `/root/.ssh/authorized_keys` forces it:

```
from="<renewing host>",restrict,command="/usr/local/sbin/nts-cert-receiver" ssh-ed25519 AAAA... cert-sync
```

Whatever that key asks for, it can only check the installed certificate's fingerprint, install a new certificate or key (each is checked before it replaces the old one), and restart chrony. Run it from the ACME client after each renewal and also daily from cron: it skips the push when the certificate is already in place, and a push that failed is retried the next day instead of leaving the time server on an expiring certificate.

If issuing fresh on this server, install acme.sh or certbot and point chrony at the cert files.

`site/etc/chrony/conf.d/site.conf` has:

```
ntsserverkey /etc/chrony/nts/privkey.key
ntsservercert /etc/chrony/nts/fullchain.crt
ntsport 4460
ntsdumpdir /var/lib/chrony
ntsntpserver your.hostname.here
```

The cert files must be owned by `_chrony:_chrony` with mode 644 (cert) and 600 (key).

Open TCP port 4460 in any firewall.

## 9. (Optional) Convert LAN clients

Use `scripts/convert-to-chrony.sh` to switch other Linux hosts on the network to use this time server. It detects the existing NTP client, swaps it for chrony, and writes a clean config. Edit `TIME_SERVER` at the top first.

```bash
scp scripts/convert-to-chrony.sh root@host:/tmp/
ssh root@host bash /tmp/convert-to-chrony.sh
```

## 10. Tuning

`install.sh --configs` also installs `timeserver-tune`, run at every boot by `timeserver-tune.service`. It:

- sets the CPU governor to `performance`;
- moves every movable interrupt (network, SD card, Wi-Fi, serial) to CPUs 1-2, leaving CPU 0 to the PPS interrupt, which Linux will not move;
- sets the u-blox receiver's dynamic model to stationary;
- sets the receiver's serial port to 115200 baud, the speed gpsd is given in `/etc/default/gpsd`, so each second's NMEA arrives sooner. If gpsd cannot hear the receiver after a minute (a new one, or one that lost its settings, talks at its factory speed), the script sends it the speed on the serial port directly;
- sets the receiver's pulse rate to the `rate` on the PPS line of `chrony.conf` (ten a second in this repository's config; one if the line has no `rate`).

The model and the speed are also saved in the receiver's battery-backed memory (`ubxtool -p SAVE`), but that memory does not survive a long power cut, so the script sends them again at every boot. The pulse rate is deliberately not saved: a receiver that lost power wakes at one pulse a second, which chrony accepts at any `rate`. The reverse is not safe. If you lower `rate` in `chrony.conf`, apply it with `install.sh --configs`, which stops chrony while the receiver changes rate; chrony running with fewer pulses expected than the receiver sends takes one of the extra pulses for the top of the second and is 0.1 s wrong.

Check it with `journalctl -u timeserver-tune`. To undo it, `sudo systemctl disable timeserver-tune` and reboot.

For temperature compensation, `chrony.conf` reads the CPU temperature from `/run/timeserver-temp/temperature`, a five-minute average written by `timeserver-tempfilter.service` (also installed by `--configs`). It does not read the sensor directly: the Pi's sensor steps by half a degree and jitters by a degree from second to second, and chrony would turn each step into a frequency jump. The coefficients in the repository are fitted to my Pi. For yours, set them to `0 0 0 0` (no correction, temperature still logged), wait a few days, and run `tools/fit_tempcomp.py --host <pi>` from a workstation; it prints the `tempcomp` line to put in `chrony.conf`, or says why there is not enough data yet. It can be run again at any time, with compensation on, to check or refine the fit.

### SSH

`install.sh --configs` installs `site/etc/ssh/sshd_config.d/01-timeserver.conf`: SSH keys work from anywhere, passwords only from your own network, and X11 forwarding is off. The account used for deploys has passwordless sudo, so a guessed password would be root. Set the address range in that file to your LAN (or delete its `Match` block to allow keys only) before installing. The installer checks the result with `sshd -t` and keeps the previous settings if the check fails.

### Updates and the watchdog

`install.sh --configs` also sets up automatic security updates (`unattended-upgrades`), which reboot at 03:30 only when an update needs it, and turns on the Pi's hardware watchdog through systemd. If you had a cron job that upgrades and reboots every night, remove it (`sudo crontab -e`); `install.sh` reminds you if it finds one.

Check them with:

```bash
sudo unattended-upgrade --dry-run --debug 2>&1 | grep -i "allowed origins"
sudo wdctl
```

## 11. Alerts

A dashboard only helps while someone is looking at it. To be told when the server stops being healthy, run `scripts/health_monitor.py` from cron on a different machine (so it also notices the Pi being down):

```bash
sudo install -m 755 scripts/health_monitor.py /usr/local/bin/timeserver-monitor
sudo install -m 600 scripts/timeserver-monitor.conf.example /etc/default/timeserver-monitor
sudoedit /etc/default/timeserver-monitor       # the Pi's address and your webhook URL
sudo timeserver-monitor --show                 # what it sees right now
sudo timeserver-monitor --test                 # sends a test message
echo '*/5 * * * * root /usr/local/bin/timeserver-monitor' | sudo tee /etc/cron.d/timeserver-monitor
```

It reports a change once it has lasted three runs (so a restart stays quiet), reports recovery, and repeats a lasting problem once a day.

## 12. Self-check

`install.sh --configs` also installs `timeserver-selfcheck` and a timer that runs it every five minutes, starting ten minutes after boot. It checks that the services are running, that gpsd has recognised the GPS and the GPS has a fix, that the GPS sends the pulse rate `chrony.conf` expects, that chrony is synchronised to the pulses, and that the dashboard answers. It repairs what a restart can repair: it starts a stopped service, runs the boot tuning of section 10 again, or restarts chrony or the dashboard. It never reboots the Pi and never edits a config file; the table in the README lists each case.

```bash
sudo timeserver-selfcheck --show          # what it sees now; changes nothing
journalctl -u timeserver-selfcheck        # problems, repairs and recoveries
```

It starts whatever it finds stopped. Before stopping chrony or gpsd on purpose, pause it with `sudo systemctl stop timeserver-selfcheck.timer`, and `start` the timer again when you are done. To turn it off for good, `sudo systemctl disable --now timeserver-selfcheck.timer`.

## 13. Updating from a workstation

Once the Pi is set up, `deploy.sh` pushes changes from a checkout on another machine and runs `install.sh` there:

```bash
./deploy.sh --diff     # what differs between this checkout and the Pi
./deploy.sh            # dashboard and its service
./deploy.sh --configs  # system configs too (shows the diff and asks first)
```

See the README for the SSH alias it expects.

## Troubleshooting

**Reach 0 on PPS source**: Either PPS pulses aren't reaching the kernel (check `cat /proc/interrupts | grep pps`), or chrony can't read /dev/pps0. If the IRQ counter isn't incrementing, the PPS wire is loose, the GPIO pin is wrong, or the GPS has no fix (most modules only pulse once they have one). Run `sudo ppstest /dev/pps0` to see raw pulses.

**Reach 0 on NMEA source**: gpsd is not feeding SHM unit 0. Run `sudo ntpshmmon -n 5`: you should see `NTP0` lines once a second. If there are none, check `gpspipe -w -n 5` shows TPV reports with a `time`, and that gpsd was started with `-n`.

**NMEA is fine but PPS is never selected**: The lock needs the NMEA time within 0.2 s of the truth. Check the NMEA line in `chronyc sources`; if its offset is far from zero, recalibrate `offset` (section 5).

**PPS pulses firing too fast**: With this repository's `rate 10`, ten a second is correct (`journalctl -u timeserver-tune` says what rate the receiver was set to). More than that, or more than one a second at `rate 1`, is almost always a loose wire or the wrong GPIO pin. A floating PPS line picks up noise. Re-seat the connection at both ends.

**Dashboard shows "DEGRADED"**: Means chrony is synced to internet NTP instead of GPS, or the GPS has no fix. The banner lists the reasons. Check GPS antenna position and `chronyc sources` to confirm.

**Dashboard shows "Connection lost"**: The page cannot reach the dashboard service; what is on screen is old. Check `systemctl status chrony-webpage`.

**No satellites visible**: GPS module needs a clear view of the sky. Indoor reception works in windows but not in basements or rooms without exterior walls. Signal strengths of 35 dB-Hz and up are good; a fix that hangs on with 20-25 dB-Hz is fragile.
