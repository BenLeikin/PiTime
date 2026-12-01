# Changelog

Notable changes to this project. Versions follow [semantic versioning](https://semver.org/): the major number changes when an upgrade needs action on an existing install.

## [2.10.0] - 2026-12-01

### Added

- **Clock stability**, a new section worked out every ten minutes from the minute-by-minute history (`/api/stability`):
  - **Allan deviation** of the clock against GPS, over the last week.
  - **If GPS were lost now**: how far off the clock would be after 1 hour, 6 hours and a day, in the usual case and a bad one, from replaying the last three days of its frequency.
  - **PPS offset spread**: a histogram of the last day's offsets, with the typical size and the 95% range.
  - **Crystal against temperature**: the crystal's own frequency against temperature with the fitted line, and the slope chrony's compensation leaves, rated green, yellow or red.
- **Sky forecast**: satellites expected in the fix over the next 24 hours. GPS satellites return to the same place 3 minutes 56 seconds earlier each day, so it is the last day moved on.
- **Replay**: a slider and play button under the satellite picture scrub back through what has been recorded, up to a day (`/api/replay`). The server keeps a day of satellite positions and saves them when it stops, so a restart no longer empties the tails; nothing is written while it runs.
- **Sun and day/night** on the World view, and the sun's place in the Sky and Horizon views for viewers on the server's own network.
- **Antenna score**: how much of what passes overhead the antenna hears, out of 100, with the score a week ago.
- **Time scales** card: UTC, TAI, GPS time and week, Unix time, Modified Julian date and day of year, with the leap-second count (from the system's leap-second table) and the next GPS week rollover.
- **Wall display faces**: analogue, flip and binary beside digital (`?display=analogue`, or the buttons in the wall display).
- **Sound**: an optional tick each second or the six pips before the hour, timed by the server's clock.
- **`/badge.svg`**, a small status image ("time server | stratum 1 · ±21 µs"), and **`/metrics`**, the main numbers as Prometheus text. Neither carries addresses or position.
- **Client insights**: requests per second, the share using NTS and the busiest clients.
- **Use this server** card: lines to paste into chrony, systemd-timesyncd, Windows, macOS and routers, folded away until asked for. Viewers on the server's network see its IP address; the new `--ntp-name NAME` option shows a name to everyone, with NTS if a certificate is set up.

### Changed

- Large JSON answers are gzipped.

### Notes

- The stability figures leave out readings far outside the rest (chrony restarts, clock steps) and say how many. The holdover forecast rebuilds the frequency record as if today's temperature compensation had always applied, and leaves out hours when chrony read the raw sensor; "after a day" appears once there is more than a day of such history.
- The replay starts from when this version first ran and grows to a full day.

## [2.9.0] - 2026-12-01

### Added

- **Satellites now: three views in one card.** Sky is the dome overhead. Horizon unrolls the same sky, compass direction across and height up. World shows the point on Earth each satellite is over, with the antenna marked. The choice is remembered in the browser.
- **The reception map is painted behind the Sky and Horizon views**, so a satellite can be seen heading for a blocked patch of sky. The separate "Sky visibility" card is gone; the PPS offset card sits under GPS receiver.
- **Tails.** Each satellite has a fading line of its last two hours. The server keeps them in memory (`/api/trails`, one point every two minutes), so they start empty after a restart and grow back.
- **Pointing at a satellite's mark or its signal bar picks it out in both**, thickens its tail and shows a readout: system, number, used or not, signal, height and bearing.
- **A shape for each satellite system** (circle for GPS; others for Galileo, GLONASS, BeiDou, QZSS and SBAS) with a count of each in the legend. Signal bars are grouped by system. Each satellite in `/api/status` has `gnss`, and `ground` (the point on Earth it is over) while the antenna's position is known.
- `tools/make_world_outline.py` makes the World view's coastlines, `dashboard/static/world.json`, from Natural Earth 1:110m land data (public domain).

### Changed

- Satellite numbers are drawn only where there is room; the rest show when the satellite is pointed at.
- The satellite picture is redrawn only when something changes, not 20 times a second.

### Fixed

- **Satellites in the Sky view were drawn closer to the centre than the rings said**: one 30° up sat halfway in, not a third. Satellites, rings and the reception map now share one even scale.

### Privacy

- Viewers outside the server's own network get no ground points, so the World view is hidden for them: a satellite's ground point with its direction gives the antenna's position by simple trigonometry.

## [2.8.0] - 2026-12-01

### Added

- **Health colours: green, yellow and red on the statistics that have a threshold.** Rated: server offset, error bound, NTP stratum, time on GPS, fix mode, satellites used, best SNR, HDOP, PDOP, PPS range, skew, CPU temperature, memory, load average, and the leap data and NTS certificate expiry dates. Numbers with no line between fine and not fine (position, altitude, packet counts) stay plain. Each label's "?" explanation gives its limits.
- Yellow and red values carry a small triangle or square, and a rated value says "Good", "Marginal" or "Poor" on hover, so the rating does not depend on telling the colours apart.

### Changed

- Yellow is the middle state on the status tiles (it was blue), so the three colours mean the same everywhere.
- The agreement dots in the time sources table are rated against each source's own margin of error: green within 10 µs or within the margin, yellow up to three margins away, red beyond. They used to turn red for any source more than 1 ms off, which is normal for internet servers.

### Fixed

- **The crystal ageing chart was blank in 2.7.0.** It asked for a colour the new theme no longer has, so its line was drawn with none. A test now checks every colour name the page's script uses.

## [2.7.0] - 2026-12-01

### Changed

- **The dashboard has a new look: plain and utilitarian, in light and dark.** A switch in the header picks Auto, Light or Dark. Auto follows your device; a choice is remembered in that browser. The space-mission styling is gone: no starfield, scanlines, glows, cut corners, blinking status dot or radar sweep on the sky view.
- **Plain wording.** Labels are sentence case instead of spaced capitals, and status texts say what they mean: "OK: synced and serving time" (was "NOMINAL ▸ LOCKED & SERVING"), "Serving time" / "Not synced" / "No connection" (were "TRANSMITTING" / "NOT SYNCED" / "NO LINK"), "Connection lost" (was "TELEMETRY LINK LOST"), "GPS lost: free-running". Some cards are renamed: "GPS receiver" (was "GPS Subsystem"), "Hardware" (was "Hardware Vitals"), "PPS offset" (was "PPS Discipline"), "Fix held for" (was "Time Since Lock").
- **System fonts.** The page uses the viewer's own fonts, so it looks slightly different from one device to another and has nothing to download. The bundled Orbitron and Space Mono files, and the server code that served them, are removed.
- Chart lines use a blue, orange and green set checked for colour-blind separation in both themes; the health chart's legend has colour swatches.
- Signal-strength numbers sit above their bars, not on top of them.

### Removed

- The help tip on the time zone label above the header clock.

### Fixed

- The status line showed a dash when there was nothing to report; it is now empty.
- Two texts still said the GPS sends one pulse a second (it sends ten since 2.6.0); they no longer give a rate.

### Upgrade notes

- `install.sh` deletes `/opt/chrony-dashboard/static/fonts`, which is no longer used.
- A browser with the old page open needs a reload to get the new look.

## [2.6.0] - 2026-11-30

Measured on the Pi over half an hour each, as the RMS of chrony's offsets from GPS: 184 ns before 2.5.0, 1242 ns with 2.5.0's compensation, 81 ns with the fix below, 48 ns with ten pulses a second as well.

### Fixed

- **Temperature compensation made the clock worse in 2.5.0.** The Pi's temperature sensor steps by 0.49 C and jitters by a degree from second to second; chrony took single readings, so every step jumped the clock's frequency by 0.07 ppm. A new service, `timeserver-tempfilter`, averages the sensor over five minutes and chrony reads that instead.
- `tools/fit_tempcomp.py` gave a wrong fit from logs recorded with compensation on, because chrony's logged frequency then includes the compensation. It now subtracts what was being applied, so it can be run at any time, and it prints the line with the averaged temperature's path.

### Added

- **Ten GPS pulses a second.** The GPS now sends ten pulses a second instead of one and chrony uses them all (`rate 10` on the PPS line), so more of the Pi's interrupt jitter averages out. `timeserver-tune` sets the GPS to whatever rate `chrony.conf` asks for, and `install.sh` stops chrony while the rate changes.
- **The clock at the top shows decimals as far as the clock is good**: down to the spread of its readings of the GPS pulse, seven decimals (100 ns) at present. The bright digits are the ones your browser really knows, from its round trip to the server; the fainter ones pass too fast for a network or a screen and only spin for show, as the "?" tip says. With "reduce motion" set it stays at milliseconds.
- `std_dev_s` on each row of `sourcestats` in `/api/status`.

### Changed

- The link in the header reads "Ethernet" or "Wi-Fi" (it said "cable").
- The NMEA `offset` in `chrony.conf` is 0.079 s (was 0.070): the GPS's time messages arrive about 9 ms later with ten pulses a second.

### Upgrade notes

- With ten pulses a second the GPS's time messages must be right within 40 ms, not 400, to number the pulses; they are within about 3 ms. If your receiver or baud rate differs, check `chronyc sourcestats` (NMEA's offset should be a few milliseconds) or use `rate 5`, as the comments in `chrony.conf` describe.
- Going back to an older version: deploy it, then power the GPS off and on (or run this version's `GPS_PPS_HZ=1 timeserver-tune`). Older versions do not set the pulse rate, and chrony expecting one pulse a second while the GPS sends ten is 0.1 s wrong.

## [2.5.0] - 2026-11-30

### Added

- **Temperature compensation is on.** Four days of logs showed the Pi's crystal running 0.141 ppm slower per degree C, which explained 99% of its frequency changes. chrony now corrects for the CPU temperature every 30 s, so the PPS loop no longer chases the board warming and cooling: the frequency spread it has to follow drops from 0.54 to 0.05 ppm, and holdover after losing GPS drifts less.
- **Position** is back in the GPS Subsystem card, in degrees with N/S and E/W, for viewers on the local network. Public viewers see "Hidden for public viewers": the server still never sends them the coordinates.

### Fixed

- After a reboot gpsd sometimes failed to find the GPS's serial speed (stuck at 9600 while the GPS sent at 115200), and the boot-time tuning then gave up, leaving NMEA unreachable and the server on internet time. The tuning now waits for gpsd to recognise the GPS and restarts gpsd (up to twice) if it has not after a minute, before setting the stationary model and the speed.

## [2.4.1] - 2026-11-26

### Added

- Explanations (the "?" tips) for everything new in 2.4.0: the five status tiles, the live satellite view, the signal bars, the sky visibility map, the Agreement column, Skew and Data Collected, and the server clock in the header. Explanations for labels that no longer exist are removed.
- A test that every label on the page has an explanation and every explanation has a label.

## [2.4.0] - 2026-11-26

### Added

- **Status at the top**: the status with its reasons, then five tiles - the server's offset, its error bound, stratum, time on GPS over 24 hours, and how far your own device's clock is off.
- **Signal bars**: one bar per satellite under the sky view, its height the signal strength, coloured by whether it is used.
- **Sky visibility map**: over days, where satellites are heard and where they never are, with the blocked directions named. Counts fade with a 7-day half-life, so moving the antenna shows within days. `/api/skymap` serves the grid.
- **Agreement column** in the time sources table: each source's offset and error margin on a scale even in powers of ten.
- **Readable history charts**: value labels on each axis, a time axis in the server's zone, a crosshair readout of the values under the pointer, and charts that start at the first sample while the history is shorter than the chosen range.
- **The browser tab** shows the status: a green, amber or red dot as the icon, and "OK", "DEGRADED", "FAULT" or "NO LINK" in the title.
- **Wall display**: `?display` (linked in the footer) shows only the clock, the status and the tiles, large.
- **Light theme** when the viewer's device asks for one.

### Changed

- Sections in order of importance: status, GPS, history, network, then system details folded away (remembered per browser). Hostname, IP, uptime and temperature are no longer repeated in the header.
- Green, amber and red are used only for good, warning and bad; plain values are plain.
- Clients: a summary line (how many, how many in the last hour, requests an hour), then the list sorted by most recent, folded away; localhost is left out.
- The fonts (Orbitron, Space Mono) are served by the dashboard itself, so viewers' browsers no longer contact Google; the Content-Security-Policy allows fonts from this server only.
- The page appears at once with placeholders instead of a loading screen; keyboard focus is visible, the status is announced to screen readers, and charts have text descriptions.

## [2.3.0] - 2026-11-26

### Fixed

- **Every clock on the page showed the viewer's own device time.** The header clock and the world clocks now show the server's time, measured from the browser the way an NTP client measures it (several quick requests to the new `/api/time`, keeping the shortest round trip), and the header says how far the viewer's device clock is off.
- The GPS-lost banner did not appear while chrony still named a silent PPS as its reference, and the source table showed it as a green "synced". Both now treat a selected source with no recent samples as lost ("silent").
- The frequency card was labelled "Clock Offset"; it is the crystal's rate error.
- The offset card lost its large-number style whenever it was coloured.
- Tooltips that described the wrong thing (uptime, altitude, last sample, the world clock) and "did you know" facts that were wrong or dated are corrected; the facts that use live numbers are only shown when those numbers mean something.

### Changed

- Readability: secondary text has at least 5.5:1 contrast (it was 2.9:1), nothing is smaller than 11 px, banner reasons are plain readable text, and times are shown in suitable units (216.33 µs rather than 0.000216328 seconds).
- Motion: with "reduce motion" set on the viewer's system there is no radar sweep, easing or blinking, and the fault banner no longer flashes on and off for anyone; it glows slowly.

## [2.2.1] - 2026-11-26

### Security

- The key that pushes the NTS certificate to the Pi as root is locked to one job: `nts-cert-receiver` carries out only "fingerprint", "put fullchain.crt", "put privkey.key" and "restart", checks that each file parses before installing it, and refuses anything else. Previously the key gave a full root shell to whoever held it.
- SSH: passwords are accepted only from the LAN (keys from anywhere), and X11 forwarding is off. The deploy account has passwordless sudo, so a guessed password used to be root.
- The certificate sync checks the Pi's host key strictly instead of trusting it on first use.

## [2.2.0] - 2026-11-26

### Added

- **On GPS percentage**: the History section says how much of the chosen period the server was disciplined by GPS, how many outages there were and the longest, from the recorded history.
- **GPS-lost banner**: while the clock is not on GPS, the page says since when, what it uses instead, and chrony's bound on the error.
- **Expiry warnings**: the health check turns DEGRADED three weeks before the NTS certificate expires and 30 days before the leap-second table does, so the monitor alerts in time. Both dates are on the page.
- **Active network link** in the page header: cable, or Wi-Fi with its signal strength.
- **Client traffic chart**: NTP requests per hour, how many were NTS-authenticated, and how many were dropped.
- **Crystal ageing**: the crystal's daily frequency at a fixed temperature over the last 30 days, with its trend in ppm per month.
- `tools/release_notes.py` prints a version's notes from this changelog for a GitHub or GitLab release.

### Changed

- The page is laid out for phones: banners, the sky view header and the "did you know" strip stack instead of squeezing side by side, and the history charts fit the screen.
- The history file gains three columns for traffic; older files are upgraded when the dashboard starts.

## [2.1.0] - 2026-11-26

### Added

- **History charts**: one sample a minute (offsets, frequency, temperature, satellites, signal, health) kept for 30 days, shown for the last 6 hours to 30 days, and available as `/api/history`.
- The health monitor compares the time server's time with outside NTP servers, using the four timestamps of each exchange, and alerts if it is further from them than network delay can explain.
- Automatic security updates with `unattended-upgrades`, rebooting at 03:30 only when an update needs it, in place of a nightly upgrade-and-reboot.
- The Pi's hardware watchdog, kept fed by systemd.
- `--state-dir` for where visitor counts and history are kept.

### Changed

- The GPS runs at 115200 baud instead of 9600, and its settings are saved in the receiver. NMEA time now reaches chrony 0.070 s after the second instead of 0.13 s; the NMEA offset in `chrony.conf` changes to match.
- chrony logs only `tracking` and `tempcomp`. The `measurements`, `statistics` and `refclocks` logs were most of the SD card's writes and nothing read them; the PPS chart now collects its samples from chronyc.

## [2.0.0] - 2026-11-26

PiTime and the openTimeServer repository are merged into one project.

**Upgrading from 1.0.0 needs action:** the chrony configuration is split into a generic file and `site/` settings, the dashboard is now several files installed by `install.sh`, and the NMEA refclock moves from SHM unit 2 to unit 0. Follow INSTALL.md rather than copying files over an old install.

### Fixed

- **chrony never took the time of day from GPS.** The refclock called NMEA read gpsd's SHM unit 2, which is the PPS pulse numbered by the system clock. It now reads unit 0 (the NMEA sentences) with a measured offset, and `minsources 1` lets GPS alone discipline the clock when the internet is down.
- Dashboard source table: offsets and error margins were parsed wrongly from chronyc's text output. Every chronyc report is now read in CSV mode.
- PPS chart: it mixed raw pulse phase with clock offsets, and showed about 22 samples instead of 60.
- "Time Since Lock" always showed 0-5 seconds. It is now tracked on the server.
- Every refresh waited 3 seconds whenever the GPS saw no satellites.
- A failed poll left old data on screen with no sign it was stale.
- The Activity row showed chronyc's "200 OK" status line as a count.
- Visitor counts behind a reverse proxy counted everyone as the proxy.
- The NTS certificate sync could fail silently and leave the server on an expiring certificate.

### Added

- `install.sh` and `deploy.sh`: one-command install on the Pi and deploy from a workstation, with config backups, a diff preview, validation of the chrony config and a health check.
- Health monitor (`scripts/health_monitor.py`) that alerts through a webhook when the server is unhealthy or unreachable, and `/api/health?strict=1` for monitors that read only the HTTP status.
- Health reports a source chrony still names as its reference but that has stopped responding.
- Wired + Wi-Fi failover on one address, with gratuitous ARP on link change.
- Boot-time low-jitter tuning: fixed CPU speed, other interrupts kept off the PPS CPU, GPS stationary mode.
- Temperature logging and `tools/fit_tempcomp.py` to fit chrony's `tempcomp`.
- Per-client rate limits for NTP and NTS key exchange.
- Tests (Python and JavaScript), `ruff` and `shellcheck` configuration, `tools/check.sh` and GitLab CI.
- Header clock in the server's own time zone (`--timezone`), `--trusted-proxy`, `--cache-ttl`, `--version`.

### Changed

- The dashboard runs as `_chrony` in a systemd sandbox instead of as root.
- The page moved out of the Python file into `dashboard/static/`; the Content-Security-Policy no longer allows inline scripts.
- Viewers outside the server's own network get client addresses shortened and no server address or antenna position.
- One data snapshot is shared by all viewers; a refresh takes about 0.03 s instead of 0.27 s.
- Problems reading chrony, gpsd or `/proc` are logged instead of silently showing a dash.
- Site-specific values live in `site/`; `install.sh` adds the lines it needs to `/boot/firmware/config.txt` instead of replacing the file.

## [1.0.0] - 2026-06-12

The project as first published as PiTime: a GPS-disciplined stratum 1 NTP server on a Raspberry Pi 4 with a single-file web dashboard, example configs for chrony, gpsd and PTP, an installation guide and a wiring guide.
