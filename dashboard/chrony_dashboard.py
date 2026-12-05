#!/usr/bin/env python3
"""
Chrony GPS Time Server Dashboard

Direct TCP query to gpsd (works regardless of service user).
Plain, utilitarian page with light and dark themes.

The page itself lives next to this file in static/ (index.html,
dashboard.css, dashboard.js, theme.js); this file is the server and the data collectors.

Usage:
    python3 chrony_dashboard.py [--port 8080] [--bind 0.0.0.0]
"""

import csv
import gzip
import subprocess
import json
import re
import argparse
import collections
import contextlib
import signal
import socket
import sqlite3
import struct
import os
import time
import hashlib
import ipaddress
import logging
import math
import threading
from concurrent.futures import ThreadPoolExecutor
from html import escape as html_escape
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import parse_qs, urlsplit
from datetime import datetime, UTC

# Keep in step with the newest entry in CHANGELOG.md (a test checks it).
__version__ = "2.10.0"

log = logging.getLogger("chrony-dashboard")
log.addHandler(logging.NullHandler())  # main() sets up real logging
_warned = {}


def warn(key, message, every=300.0):
    """Log a problem that may recur on every snapshot: once, then at most
    every `every` seconds per key, so a lasting fault does not flood the log."""
    now = time.monotonic()
    if now - _warned.get(key, float("-inf")) >= every:
        _warned[key] = now
        log.warning(message)


# ============================================================================
# Visitor tracking: lightweight fingerprinting of dashboard webpage viewers.
# (Distinct from NTP clients - this counts browsers loading the HTML page.)
# Fingerprint = SHA256(IP|UserAgent) truncated to 16 chars.
# Current = anyone seen within VISITOR_ACTIVE_S seconds.
# Total unique = every distinct fingerprint ever recorded, persisted to disk.
# ============================================================================
VISITOR_DATA_DIR = "/var/lib/chrony-dashboard"
VISITOR_FILE = os.path.join(VISITOR_DATA_DIR, "visitors.json")


class VisitorLog:
    """Who is looking at the page: how many now, and how many ever.

    The User-Agent is whatever the client sends, so everything it can make
    grow is bounded.
    """

    def __init__(self, path=VISITOR_FILE, active_s=120, max_unique=50000,
                 max_recent=5000, save_interval_s=30):
        self.path = path
        self.active_s = active_s              # "viewing now" means seen this recently
        self.max_unique = max_unique          # stored fingerprints (about 1 MB on disk)
        self.max_recent = max_recent          # fingerprints tracked as viewing now
        self.save_interval_s = save_interval_s  # write the file at most this often
        self.recent = {}                      # fingerprint -> last seen (epoch)
        self.unique = set()                   # every fingerprint ever recorded
        self._lock = threading.Lock()
        self._loaded = False
        self._dirty = False
        self._last_save = 0.0
        self._last_prune = 0.0

    def _load(self):
        try:
            with open(self.path) as f:
                self.unique = set(json.load(f).get("unique", []))
        except FileNotFoundError:
            self.unique = set()  # first run
        except (OSError, ValueError, AttributeError) as e:
            log.warning("visitor file %s unreadable, starting empty: %s", self.path, e)
            self.unique = set()
        self._loaded = True

    def _save(self):
        try:
            os.makedirs(os.path.dirname(self.path), exist_ok=True)
            tmp = self.path + ".tmp"
            with open(tmp, "w") as f:
                json.dump({"unique": sorted(self.unique)}, f)
            os.replace(tmp, self.path)
        except OSError as e:
            warn("visitors-save", f"cannot save {self.path}: {e}")

    def record(self, ip, ua):
        """Note one page view or API poll from this address and browser."""
        fp = hashlib.sha256(f"{ip}|{ua[:256]}".encode()).hexdigest()[:16]
        now = time.time()
        with self._lock:
            if not self._loaded:
                self._load()
            if now - self._last_prune >= 1.0:
                cutoff = now - self.active_s
                for k in [k for k, t in self.recent.items() if t < cutoff]:
                    del self.recent[k]
                self._last_prune = now
            if fp in self.recent or len(self.recent) < self.max_recent:
                self.recent[fp] = now
            if fp not in self.unique and len(self.unique) < self.max_unique:
                self.unique.add(fp)
                self._dirty = True
            if self._dirty and now - self._last_save >= self.save_interval_s:
                self._save()
                self._dirty = False
                self._last_save = now

    def stats(self):
        """Counts for the page footer: viewing now, and unique visitors ever."""
        cutoff = time.time() - self.active_s
        with self._lock:
            if not self._loaded:
                self._load()
            current = sum(1 for t in self.recent.values() if t >= cutoff)
            return {"current": current, "total_unique": len(self.unique)}


VISITORS = VisitorLog()


def record_visitor(ip, ua):
    """Record a viewer in the process-wide visitor log."""
    VISITORS.record(ip, ua)


def get_visitor_stats():
    """Current and all-time visitor counts."""
    return VISITORS.stats()


# Reverse proxies whose X-Real-IP header is believed (--trusted-proxy).
TRUSTED_PROXIES = set()


def client_ip(peer_ip, headers):
    """The viewer's address: X-Real-IP if a trusted proxy sent it, else the peer."""
    if peer_ip in TRUSTED_PROXIES:
        real = (headers.get("X-Real-IP") or "").strip()
        if real:
            return real[:64]
    return peer_ip


FORWARD_HEADERS = ("X-Real-IP", "X-Forwarded-For", "Forwarded")
# Addresses that can only be on the server's own network. Listed explicitly:
# ipaddress's is_private also covers documentation and other reserved ranges.
LOCAL_NETWORKS = [ipaddress.ip_network(n) for n in (
    "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16",   # private IPv4
    "127.0.0.0/8", "169.254.0.0/16",                    # loopback, link-local
    "::1/128", "fc00::/7", "fe80::/10",                 # IPv6 equivalents
)]


def viewer_is_local(peer_ip, headers):
    """Is this viewer on a private network, and so shown full details?

    A request passed on by a trusted proxy counts by the address that proxy
    reports. Any other request carrying forwarding headers came through a
    proxy we know nothing about, so it is treated as public rather than
    judged by the proxy's own (usually private) address.
    """
    if peer_ip in TRUSTED_PROXIES:
        address = (headers.get("X-Real-IP") or "").strip()
    elif any(headers.get(h) for h in FORWARD_HEADERS):
        return False
    else:
        address = peer_ip
    try:
        ip = ipaddress.ip_address(address)
    except ValueError:
        return False
    ip = getattr(ip, "ipv4_mapped", None) or ip
    return any(ip.version == net.version and ip in net for net in LOCAL_NETWORKS)


def mask_address(host):
    """Shorten an address to its network: 203.0.113.x, 2001:db8:1::x."""
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return "hidden"
    if address.version == 4:
        return ".".join(host.split(".")[:3]) + ".x"
    network = ipaddress.ip_network(f"{host}/48", strict=False).network_address
    return str(network).rstrip(":") + "::x"


# Public viewers see the satellites' ground points as they would be from the
# antenna's position rounded to this many degrees (a few hundred kilometres).
# The true points would give the antenna away to within a few kilometres: each
# is a known distance and direction from it. The rounded position is a fixed
# grid point, not noise that would average out over many readings.
PUBLIC_GRID_DEG = 5


def public_position(lat, lon):
    """The antenna's position as public viewers may know it: [lat, lon] on a
    grid of PUBLIC_GRID_DEG degrees, or None if there is no position."""
    if not isinstance(lat, (int, float)) or not isinstance(lon, (int, float)):
        return None
    grid = PUBLIC_GRID_DEG
    return [max(-90, min(90, round(lat / grid) * grid)),
            (round(lon / grid) * grid + 180) % 360 - 180]


def redact(data):
    """A copy of a snapshot without what identifies the site or its clients:
    client addresses are shortened, the server's own address is left out and
    the antenna's position is given only as public_position() has it, with
    the satellites' ground points worked out from there. Sent to viewers who
    are not on a private network."""
    out = dict(data, redacted=True)
    out["clients"] = [dict(c, host=mask_address(c.get("host", "")))
                      for c in data.get("clients", [])]
    out["system"] = dict(data.get("system", {}), ip="—")
    gps = data.get("gps", {})
    near = public_position(gps.get("lat"), gps.get("lon"))
    gps = dict(gps, lat=None, lon=None, near=near)
    if "satellites" in gps:
        satellites = []
        for sat in gps["satellites"]:
            seen = {k: v for k, v in sat.items() if k != "ground"}
            ground = ground_from(near, seen)
            if ground:
                seen["ground"] = ground
            satellites.append(seen)
        gps["satellites"] = satellites
    out["gps"] = gps
    return out


def run(cmd, timeout=5):
    """Output of a command, or "" if it could not be run.

    A non-zero exit is not treated as a failure: chronyc exits non-zero with
    "501 Not authorised" for reports the current user may not see, and the
    parsers already ignore that text.
    """
    try:
        result = subprocess.run(cmd, capture_output=True, text=True,
                                timeout=timeout, check=False)
        return result.stdout.strip()
    except (OSError, subprocess.SubprocessError) as e:
        warn("run:" + " ".join(cmd), f"{' '.join(cmd)} failed: {e}")
        return ""


def run_csv(cmd, timeout=5):
    """Run a chronyc command in CSV mode (-c) and return its rows."""
    raw = run(cmd, timeout=timeout)
    return [row for row in csv.reader(raw.splitlines()) if row]


def safe_float(s, default=None):
    """float(s), or `default` if s is not a number."""
    try:
        return float(s)
    except (ValueError, TypeError):
        return default


def safe_int(s, default=None):
    """int(s), or `default` if s is not a whole number."""
    try:
        return int(s)
    except (ValueError, TypeError):
        return default


# chronyc reports "never" as an all-ones 32-bit value.
CHRONY_NEVER = 4294967295


def fmt_seconds(x, signed=True):
    """Format seconds the way chronyc does: +12ns, -9623us, -10ms, 4000ms."""
    if x is None:
        return "—"
    value, unit = x, "s"
    for scale, name in ((1e9, "ns"), (1e6, "us"), (1e3, "ms")):
        if abs(x) * scale < 9999.5:
            value, unit = x * scale, name
            break
    return f"{value:+.0f}{unit}" if signed else f"{abs(value):.0f}{unit}"


def fmt_interval(s):
    """Format a whole-second interval the way chronyc does: 352, 120m, 13h, 4d."""
    s = safe_int(s)
    if s is None or s < 0 or s >= CHRONY_NEVER:
        return "-"
    if s < 1200:
        return str(s)
    if s < 36000:
        return f"{s // 60}m"
    if s < 345600:
        return f"{s // 3600}h"
    d = s // 86400
    return f"{d // 365}y" if d > 999 else f"{d}d"


TRACKING_UNKNOWN = {
    "reference_id": "—", "stratum": "—", "ref_time": "—", "system_time": "—",
    "last_offset": "—", "rms_offset": "—", "freq_error": "—", "residual_freq": "—",
    "skew": "—", "root_delay": "—", "root_dispersion": "—", "update_interval": "—",
    "leap_status": "—",
    "ref_time_epoch": None, "system_time_s": None, "last_offset_s": None,
    "rms_offset_s": None, "frequency_ppm": None, "residual_freq_ppm": None,
    "skew_ppm": None, "root_delay_s": None, "root_dispersion_s": None,
    "update_interval_s": None,
}


# chronyd's command socket, the one chronyc uses. chronyc prints frequencies
# to 3 decimals of a ppm, so a well-locked clock's residual frequency and skew
# read 0.000; chronyd sends them at full precision, so they are read here.
CHRONYD_SOCKET = "/run/chrony/chronyd.sock"
CMDMON_VERSION = 6        # chrony 2.2 and later
CMDMON_REQUEST, CMDMON_REPLY = 1, 2
CMDMON_HEADER = struct.Struct(">BBBBHHIII")      # a request's header
CMDMON_REPLY_HEADER = struct.Struct(">BBBBHHHHHHIII")
# (request, the reply it gets, bytes in that reply). chronyd answers only a
# request at least as long as its reply, so requests are padded to it.
TRACKING = (33, 5, 104)
N_SOURCES = (14, 2, 32)
SOURCESTATS = (34, 6, 84)


def chrony_float(word):
    """A number in chronyd's own 32-bit format: a 7-bit exponent, then a
    25-bit coefficient, both signed."""
    exponent, coefficient = word >> 25, word & 0x1FFFFFF
    if exponent >= 64:
        exponent -= 128
    if coefficient >= 1 << 24:
        coefficient -= 1 << 25
    return coefficient * math.ldexp(1.0, exponent - 25)


def chronyd_ask(asks, path=None, timeout=1.0):
    """Ask chronyd on its command socket: asks is a list of (kind, body), kind
    one of TRACKING, N_SOURCES, SOURCESTATS. The replies' contents after their
    headers, in order, or None if chronyd did not answer every one as expected.
    """
    path = path or CHRONYD_SOCKET
    # Our end of the conversation, next to chronyd's socket as chronyc makes it.
    mine = os.path.join(os.path.dirname(path),
                        f"dashboard.{os.getpid()}.{threading.get_ident()}.sock")
    replies = []
    try:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(mine)
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as s:
            try:
                s.bind(mine)
                s.settimeout(timeout)
                s.connect(path)
                for (command, answer, length), body in asks:
                    sequence = int.from_bytes(os.urandom(4), "big")
                    request = CMDMON_HEADER.pack(CMDMON_VERSION, CMDMON_REQUEST, 0, 0,
                                                 command, 0, sequence, 0, 0) + body
                    s.send(request + bytes(max(0, length - len(request))))
                    reply = s.recv(1024)
                    if len(reply) < length:
                        return None
                    (version, kind, _, _, echoed, got, status,
                     _, _, _, seq, _, _) = CMDMON_REPLY_HEADER.unpack_from(reply)
                    if (version, kind, echoed, got, status, seq) != (
                            CMDMON_VERSION, CMDMON_REPLY, command, answer, 0, sequence):
                        return None
                    replies.append(reply[CMDMON_REPLY_HEADER.size:length])
            finally:
                with contextlib.suppress(OSError):
                    os.unlink(mine)
    except OSError:
        return None
    return replies


def chronyd_tracking(path=None, timeout=1.0):
    """The tracking report straight from chronyd: {"frequency_ppm",
    "residual_freq_ppm", "skew_ppm"} at full precision, or None if chronyd
    did not answer as expected."""
    replies = chronyd_ask([(TRACKING, b"")], path, timeout)
    if not replies:
        return None
    # Reference id, address, stratum, leap, reference time (40 bytes), then
    # nine numbers, of which these three are the 4th to 6th.
    frequency, residual, skew = (chrony_float(w)
                                 for w in struct.unpack_from(">3I", replies[0], 52))
    return {"frequency_ppm": frequency, "residual_freq_ppm": residual, "skew_ppm": skew}


def chronyd_source_name(ref_id, family, address):
    """A source's name as chronyc -n shows it: its address, or a reference
    clock's refid (PPS, NMEA). None for a source with no address yet."""
    if family == 1:
        return str(ipaddress.IPv4Address(address[:4]))
    if family == 2:
        return str(ipaddress.IPv6Address(address))
    if family == 0 and ref_id:
        return ref_id.to_bytes(4, "big").rstrip(b"\0").decode("ascii", "replace")
    return None


def chronyd_sourcestats(path=None, timeout=1.0):
    """Each source's frequency and skew straight from chronyd, at full
    precision: {name: {"samples", "freq_ppm", "skew_ppm"}}, or {} if chronyd
    did not answer as expected."""
    replies = chronyd_ask([(N_SOURCES, b"")], path, timeout)
    if not replies:
        return {}
    count = min(struct.unpack_from(">I", replies[0])[0], 64)
    replies = chronyd_ask([(SOURCESTATS, struct.pack(">I", i)) for i in range(count)],
                          path, timeout)
    stats = {}
    for reply in replies or ():
        ref_id, = struct.unpack_from(">I", reply)
        family, = struct.unpack_from(">H", reply, 20)
        name = chronyd_source_name(ref_id, family, reply[4:20])
        samples, = struct.unpack_from(">I", reply, 24)
        _, freq, skew = (chrony_float(w) for w in struct.unpack_from(">3I", reply, 36))
        if name:
            stats[name] = {"samples": samples, "freq_ppm": freq, "skew_ppm": skew}
    return stats


def ppm_figure(value, signed=False):
    """A frequency in ppm with the 3 decimals chronyc shows, or more for a
    small one to keep two significant figures: 0.0031, -0.000096."""
    decimals = 3
    if value:
        decimals = max(3, min(9, 1 - math.floor(math.log10(abs(value)))))
    return f"{value:{'+' if signed else ''}.{decimals}f}"


def ppm_words(value, signed=False):
    """ppm_figure with its unit: 0.0031 ppm."""
    return ppm_figure(value, signed) + " ppm"


def parse_tracking():
    """chronyd's synchronisation state, from `chronyc tracking`.

    Each value comes back twice: as a number (seconds or ppm) for anything
    that calculates with it, and worded the way chronyc prints it, which is
    what the page shows.
    """
    # CSV columns: reference id (hex), reference name, stratum, reference time
    # (epoch), system time offset (s, positive = slow), last offset (s), RMS
    # offset (s), frequency (ppm, positive = fast), residual frequency (ppm),
    # skew (ppm), root delay (s), root dispersion (s), update interval (s),
    # leap status.
    rows = run_csv(["chronyc", "-n", "-c", "tracking"])
    if not rows or len(rows[0]) < 14:
        return dict(TRACKING_UNKNOWN)
    row = rows[0]
    numbers = [safe_float(v) for v in row[3:13]]
    if None in numbers:
        return dict(TRACKING_UNKNOWN)
    (ref_time, system_time, last_offset, rms_offset, frequency, residual,
     skew, root_delay, root_dispersion, interval) = numbers
    residual_text, skew_text = f"{residual:+.3f} ppm", f"{skew:.3f} ppm"
    precise = chronyd_tracking()
    # The same report read a moment apart: it must agree with chronyc's.
    if precise and abs(precise["frequency_ppm"] - frequency) < 0.01:
        residual, skew = precise["residual_freq_ppm"], precise["skew_ppm"]
        residual_text, skew_text = ppm_words(residual, signed=True), ppm_words(skew)
    return {
        "reference_id":    f"{row[0]} ({row[1]})",
        "stratum":         row[2],
        "ref_time":        datetime.fromtimestamp(ref_time, tz=UTC).strftime(
                               "%a %b %d %H:%M:%S %Y"),
        "system_time":     f"{abs(system_time):.9f} seconds "
                           f"{'slow' if system_time > 0 else 'fast'} of NTP time",
        "last_offset":     f"{last_offset:+.9f} seconds",
        "rms_offset":      f"{rms_offset:.9f} seconds",
        "freq_error":      f"{abs(frequency):.3f} ppm {'fast' if frequency > 0 else 'slow'}",
        "residual_freq":   residual_text,
        "skew":            skew_text,
        "root_delay":      f"{root_delay:.9f} seconds",
        "root_dispersion": f"{root_dispersion:.9f} seconds",
        "update_interval": f"{interval:.1f} seconds",
        "leap_status":     row[13],
        "ref_time_epoch":     ref_time,
        "system_time_s":      system_time,
        "last_offset_s":      last_offset,
        "rms_offset_s":       rms_offset,
        "frequency_ppm":      frequency,
        "residual_freq_ppm":  residual,
        "skew_ppm":           skew,
        "root_delay_s":       root_delay,
        "root_dispersion_s":  root_dispersion,
        "update_interval_s":  interval,
    }


SOURCE_STATES = {
    "*": "synced", "+": "combined", "-": "not combined",
    "?": "unreachable", "x": "false ticker", "~": "too variable",
}
SOURCE_MODES = {"^": "server", "=": "peer", "#": "refclock"}


def parse_selectdata():
    """Map source name -> selection state letter from `chronyc selectdata`.

    selectdata needs an authorised (Unix socket) connection, so this is empty
    unless the dashboard runs as root or _chrony. 'N' means the source has the
    noselect option, as the NMEA refclock does when it only numbers PPS pulses.
    """
    return {row[1]: row[0]
            for row in run_csv(["chronyc", "-n", "-c", "selectdata"])
            if len(row) > 2}


def source_state(state_char, reach, select_state=None):
    """The state name the page shows for one source.

    state_char is chronyc's state symbol, reach its octal reach register,
    and select_state the letter from `chronyc selectdata` when that is
    available.
    """
    if state_char == "?" and reach in ("0", ""):
        # Nothing received in the last 8 polls. Checked first: selectdata still
        # says 'N' for a noselect source that has gone silent.
        return "unreachable"
    if select_state == "N":
        return "noselect"
    if state_char == "?":
        # chrony also shows '?' for sources that answer but fail its tests.
        return "unusable"
    return SOURCE_STATES.get(state_char, state_char)


def parse_sources():
    """chronyd's time sources, one dict each, from `chronyc sources`."""
    # CSV columns: mode, state, name, stratum, poll, reach (octal), last rx (s),
    # adjusted offset (s), measured offset (s), error bound (s).
    sources = []
    selectdata = None
    for row in run_csv(["chronyc", "-n", "-c", "sources"]):
        if len(row) < 10:
            continue
        if selectdata is None:
            selectdata = parse_selectdata()
        mode_char, state_char = row[0], row[1]
        offset = safe_float(row[7])
        measured = safe_float(row[8])
        error = safe_float(row[9])
        sources.append({
            "mode_char":  mode_char,
            "state_char": state_char,
            "state":      source_state(state_char, row[5], selectdata.get(row[2])),
            "mode":       SOURCE_MODES.get(mode_char, "unknown"),
            "name":       row[2],
            "stratum":    row[3],
            "poll":       row[4],
            "reach":      row[5],
            "last_rx":    fmt_interval(row[6]),
            "last_sample_offset": fmt_seconds(offset),
            "measured_offset":    fmt_seconds(measured),
            "margin":     "±" + fmt_seconds(error, signed=False) if error is not None else "—",
            "offset_s":   offset,
            "error_s":    error,
        })
    return sources


def parse_sourcestats():
    """Drift and offset statistics per source, from `chronyc sourcestats`."""
    # CSV columns: name, np, nr, span (s), frequency (ppm), freq skew (ppm),
    # offset (s), std dev (s).
    stats = []
    rows = run_csv(["chronyc", "-n", "-c", "sourcestats"])
    precise = chronyd_sourcestats() if rows else {}
    for row in rows:
        if len(row) < 8:
            continue
        freq = safe_float(row[4])
        skew = safe_float(row[5])
        freq_text = f"{freq:+.3f}" if freq is not None else "—"
        skew_text = f"{skew:.3f}" if skew is not None else "—"
        # chronyd's own figures, when they are for the same samples as chronyc's.
        exact = precise.get(row[0])
        if exact and str(exact["samples"]) == row[1]:
            freq_text = ppm_figure(exact["freq_ppm"], signed=True)
            skew_text = ppm_figure(exact["skew_ppm"])
        stats.append({
            "name":      row[0],
            "np":        row[1],
            "nr":        row[2],
            "span":      fmt_interval(row[3]),
            "freq":      freq_text,
            "freq_skew": skew_text,
            "offset":    fmt_seconds(safe_float(row[6])),
            "std_dev":   fmt_seconds(safe_float(row[7]), signed=False),
            "std_dev_s": safe_float(row[7]),
        })
    return stats


def parse_clients():
    """The NTP clients chronyd has served, from `chronyc clients`."""
    # CSV columns: host, NTP hits, NTP drops, NTP interval, NTP timeout interval,
    # NTP last (s ago), cmd hits, cmd drops, cmd interval, cmd last (s ago).
    # Needs access to chronyd's Unix socket (root or the chrony user).
    clients = []
    for row in run_csv(["chronyc", "-n", "-c", "clients"]):
        if len(row) < 6 or not re.match(r'^[\d.:a-fA-F]+$', row[0]):
            continue
        clients.append({
            "host":       row[0],
            "ntp":        row[1],
            "drops":      row[2],
            "interval":   row[3],
            "last_query": fmt_interval(row[5]),
            "last_s":     safe_int(row[5]),
        })
    return clients


SERVERSTATS_FIELDS = (
    # Order of `chronyc -c serverstats`. Later chrony versions append more.
    "ntp_packets_received", "ntp_packets_dropped",
    "command_packets_received", "command_packets_dropped",
    "client_log_records",          # client log records dropped
    "nts_ke_connections_accepted", "nts_ke_connections_dropped",
    "authenticated_ntp_packets",
)


def parse_serverstats():
    """Counters of what chronyd has served, from `chronyc serverstats`.

    Needs access to chronyd's Unix socket; without it every counter is "0".
    """
    stats = dict.fromkeys(SERVERSTATS_FIELDS, "0")
    rows = run_csv(["chronyc", "-n", "-c", "serverstats"])
    if rows and len(rows[0]) >= 5 and all(v.isdigit() for v in rows[0]):
        stats.update(zip(SERVERSTATS_FIELDS, rows[0], strict=False))
    return stats


ACTIVITY_LABELS = (
    # Order of `chronyc -c activity`.
    "sources online", "sources offline",
    "sources doing burst (return to online)",
    "sources doing burst (return to offline)",
    "sources with unknown address",
)


def parse_activity():
    """How many NTP sources are in each state, from `chronyc activity`."""
    rows = run_csv(["chronyc", "-n", "-c", "activity"])
    if not rows or len(rows[0]) < len(ACTIVITY_LABELS) or not all(
            v.isdigit() for v in rows[0]):
        return {}
    return dict(zip(ACTIVITY_LABELS, rows[0], strict=False))


REFCLOCKS_LOG = "/var/log/chrony/refclocks.log"


class PpsSampler:
    """The PPS refclock's recent filtered samples, collected from chronyc.

    chrony makes one filtered PPS sample per poll (16 s here), and
    `chronyc sources` reports the latest. Polling that more often than chrony
    polls catches every sample, so the chart needs no refclocks.log, which is
    the biggest source of SD card writes. Only if this has nothing yet does the
    dashboard fall back to reading the log, for setups that keep it.
    """

    def __init__(self, limit=60):
        self.samples = collections.deque(maxlen=limit)
        self._last_time = None

    def poll(self, refid):
        """Add the latest sample if it is new. Returns True if one was added."""
        for row in run_csv(["chronyc", "-n", "-c", "sources"]):
            if len(row) < 10 or row[2] != refid:
                continue
            last_rx, offset = safe_int(row[6]), safe_float(row[7])
            if last_rx is None or last_rx >= CHRONY_NEVER or offset is None:
                return False
            # When the sample was taken, to the second; the same sample seen
            # again on the next poll gives the same time.
            taken = round(time.time() - last_rx)
            if self._last_time is not None and abs(taken - self._last_time) <= 1:
                return False
            self._last_time = taken
            self.samples.append(offset)
            return True
        return False

    def history(self, refid):
        """Recent samples, oldest first; from refclocks.log if none collected yet."""
        return list(self.samples) or parse_pps_history(refid)


PPS_SAMPLER = PpsSampler()


def _pps_poller(interval=4):
    """Collect PPS samples as chrony makes them. Runs as a daemon thread."""
    while True:
        try:
            PPS_SAMPLER.poll(CONFIG["pps_refid"])
        except Exception:  # noqa: BLE001 - the poller must outlive any bug
            log.exception("pps sampler: unexpected error")
        time.sleep(interval)


def _tail_lines(path, max_bytes=64 * 1024):
    """Return the last lines of a file without reading all of it."""
    with open(path, "rb") as f:
        f.seek(0, os.SEEK_END)
        size = f.tell()
        f.seek(max(0, size - max_bytes))
        data = f.read().decode("utf-8", errors="replace")
    lines = data.splitlines()
    if size > max_bytes and lines:
        lines = lines[1:]  # first line is probably cut in half
    return lines


# Tail size that last held enough samples, per log file, so the usual case is
# one read of the right size.
_pps_window = {}


def _pps_samples(lines, refid):
    """Split one refclock's log lines into (filtered, per-pulse) cooked offsets."""
    filtered, per_pulse = [], []
    for line in lines:
        if refid not in line:
            continue
        parts = line.split()
        if len(parts) < 9 or parts[2] != refid:
            continue
        cooked = safe_float(parts[7])
        if cooked is None:
            continue
        (filtered if parts[3] == "-" else per_pulse).append(cooked)
    return filtered, per_pulse


def _recent_samples(path, refid, need, max_bytes):
    """Read the end of one log, growing the tail until it holds `need` samples.

    Returns (filtered, per_pulse, whole_file_was_read).
    """
    window = _pps_window.get(path, 64 * 1024)
    size = os.path.getsize(path)
    while True:
        filtered, per_pulse = _pps_samples(_tail_lines(path, window), refid)
        enough = (len(filtered) >= need
                  or (not filtered and len(per_pulse) >= need))
        if enough or window >= size or window >= max_bytes:
            break
        window *= 4
    _pps_window[path] = window
    return filtered, per_pulse, window >= size


def parse_pps_history(refid="PPS", path=REFCLOCKS_LOG, limit=60,
                      max_bytes=1024 * 1024):
    """Return the most recent filtered offsets (seconds) for one refclock.

    refclocks.log columns (chrony "log refclocks"):
      date time refid DP L P raw-offset cooked-offset dispersion

    chrony writes two kinds of lines. Per-pulse lines have a driver poll
    number in DP; for a PPS refclock locked to NMEA their offsets are only
    the pulse phase (e.g. 6.97e-02), not the clock error. Filtered samples,
    one per poll, have "-" in DP/P/raw and carry the real offset. Use those,
    and fall back to per-pulse cooked offsets only if none are present.

    Filtered samples are sparse (one per poll among ~2 per-pulse lines a
    second), so the tail that is read grows until it holds `limit` of them.
    Just after log rotation the previous log tops the list up.
    """
    try:
        filtered, per_pulse, whole_file = _recent_samples(path, refid, limit, max_bytes)
    except OSError:
        return []
    if len(filtered) < limit and whole_file:
        try:
            older, older_pulse, _ = _recent_samples(
                path + ".1", refid, limit - len(filtered), max_bytes)
            filtered = older + filtered
            per_pulse = older_pulse + per_pulse
        except OSError:
            pass
    return (filtered or per_pulse)[-limit:]


def _read_gpsd(host="127.0.0.1", port=2947, timeout=3.0):
    """Return the latest (TPV, SKY) reports from gpsd.

    Sends ?POLL right after ?WATCH so gpsd answers with its cached fix at once
    instead of us waiting for the next streamed report. The POLL reply is
    gpsd's whole current state, so reading stops there: if it lists no
    satellites, none are in view, and waiting longer would only stall every
    snapshot for the full timeout during a GPS outage. Newer gpsd versions also
    stream SKY reports that carry only DOPs; those are not used for the
    satellite list, but their DOPs are kept.
    """
    tpv = sky = dops = None
    polled = False
    deadline = time.monotonic() + timeout

    def consider(obj):
        nonlocal tpv, sky, dops, polled
        cls = obj.get("class")
        if cls == "TPV" and obj.get("mode") is not None:
            tpv = obj
        elif cls == "SKY":
            if obj.get("satellites"):
                sky = obj
            if any(k in obj for k in ("hdop", "pdop", "vdop")):
                dops = obj
        elif cls == "POLL":
            polled = True
            for t in obj.get("tpv") or []:
                consider(dict(t, **{"class": "TPV"}))
            for s in obj.get("sky") or []:
                consider(dict(s, **{"class": "SKY"}))

    with socket.create_connection((host, port), timeout=timeout) as s:
        s.sendall(b'?WATCH={"enable":true,"json":true};\n?POLL;\n')
        buf = b""
        while time.monotonic() < deadline and not (polled or (tpv and sky)):
            s.settimeout(max(0.05, deadline - time.monotonic()))
            try:
                data = s.recv(8192)
            except TimeoutError:
                break
            if not data:
                break
            buf += data
            while b"\n" in buf:
                line, _, buf = buf.partition(b"\n")
                line = line.strip()
                if not line:
                    continue
                try:
                    consider(json.loads(line))
                except (json.JSONDecodeError, AttributeError):
                    continue
        with contextlib.suppress(OSError):
            s.sendall(b'?WATCH={"enable":false};\n')
    return tpv, sky, dops


# How long the receiver has held a fix. gpsd does not report this, so it is
# tracked here: get_gpsd_data() updates it on every snapshot, and a monitor
# thread (started in main) polls every FIX_MONITOR_INTERVAL_S so the record is
# continuous even when nobody has the page open. At startup the
# record is picked up from the minute-by-minute history (restore_fix_since),
# so a restart or a reboot does not start it again from zero.
FIX_MONITOR_INTERVAL_S = 10.0
_fix_lock = threading.Lock()
_fix_state = {
    "seen": False,     # has gpsd been observed at least once?
    "since": None,     # epoch when the current unbroken fix was first observed
    "exact": False,    # False if the fix was already there at the first look
    "last_fix": None,  # epoch of the most recent observation with a fix
}


# A gap in the history longer than this breaks the fix's record: the dashboard
# was off long enough that the fix may have been lost and found again. A
# restart or a reboot leaves a gap of a minute or two; a crash up to the
# history's 10-minute flush.
FIX_HISTORY_GAP_S = 15 * 60


def fix_since_from_history(rows, now, max_gap=FIX_HISTORY_GAP_S):
    """When the fix that is in the history at `now` began, from (ts, fix) rows
    in time order: (since, exact), or None if the history ends without one.

    exact is False when the fix reaches back past what the history can say
    (its start, or a long gap), so it began earlier than `since`.
    """
    since, later = None, now
    for ts, fix in reversed(rows):
        if later - ts > max_gap:
            break
        if fix not in (2, 3):
            return (since, True) if since is not None else None
        since, later = ts, ts
    return (since, False) if since is not None else None


def restore_fix_since(history, now=None):
    """Start the fix record from the history, so a restart does not reset it."""
    now = time.time() if now is None else now
    found = fix_since_from_history(history._rows(now - history.keep_s, ["fix"]), now)
    if found is None:
        return None
    with _fix_lock:
        _fix_state["since"], _fix_state["exact"] = found
    return found


def _note_fix(tpv):
    """Record one observation of gpsd (tpv=None: gpsd gave nothing)."""
    has_fix = bool(tpv) and tpv.get("mode") in (2, 3)
    now = time.time()
    with _fix_lock:
        first = not _fix_state["seen"]
        _fix_state["seen"] = True
        if has_fix:
            # since may already hold the start found in the history.
            if _fix_state["since"] is None:
                _fix_state["since"] = now
                _fix_state["exact"] = not first
            _fix_state["last_fix"] = now
        else:
            _fix_state["since"] = None
        return {"has_fix": has_fix,
                "fix_since": _fix_state["since"],
                "fix_since_exact": _fix_state["exact"],
                "last_fix": _fix_state["last_fix"]}


def _gps_monitor(interval=FIX_MONITOR_INTERVAL_S):
    while True:
        try:
            _note_fix(_read_gpsd()[0])
        except (OSError, ValueError) as e:
            _note_fix(None)
            warn("gpsd", f"gpsd query failed: {e}")
        except Exception:  # noqa: BLE001 - this thread must outlive any bug
            _note_fix(None)
            log.exception("gps monitor: unexpected error")
        time.sleep(interval)


# gpsd's gnssid, as u-blox numbers the satellite systems.
GNSS_NAMES = {0: "GPS", 1: "SBAS", 2: "Galileo", 3: "BeiDou", 4: "IMES",
              5: "QZSS", 6: "GLONASS", 7: "NavIC"}
# Without a gnssid (older gpsd, NMEA-only receivers) the PRN's range says it.
PRN_RANGES = [(1, 32, "GPS"), (33, 64, "SBAS"), (65, 96, "GLONASS"),
              (120, 158, "SBAS"), (193, 200, "QZSS"), (201, 237, "BeiDou"),
              (301, 336, "Galileo"), (401, 437, "BeiDou")]
# Distance of each system's satellites from the centre of the Earth, km.
# SBAS, QZSS and NavIC are at geostationary height; BeiDou's few satellites
# up there are placed as if at its usual height, a few degrees out.
ORBIT_RADIUS_KM = {"GPS": 26560, "GLONASS": 25510, "Galileo": 29600,
                   "BeiDou": 27906, "SBAS": 42164, "QZSS": 42164, "NavIC": 42164}
EARTH_RADIUS_KM = 6371.0


def constellation(sat):
    """Which satellite system a gpsd satellite entry belongs to."""
    name = GNSS_NAMES.get(sat.get("gnssid"))
    if name:
        return name
    prn = sat.get("PRN") or 0
    for low, high, system in PRN_RANGES:
        if low <= prn <= high:
            return system
    return "other"


def ground_point(lat, lon, az, el, radius_km):
    """The point on Earth a satellite is over, as [lat, lon] in degrees.

    The satellite is seen from (lat, lon) at azimuth `az` and elevation `el`,
    and is `radius_km` from the Earth's centre. The angle at the centre
    between observer and satellite follows from the triangle they make; the
    point is that far along the great circle leaving the observer at `az`.
    """
    el_r = math.radians(el)
    reach = math.acos(EARTH_RADIUS_KM / radius_km * math.cos(el_r)) - el_r
    lat_r, az_r = math.radians(lat), math.radians(az)
    sin_lat = (math.sin(lat_r) * math.cos(reach)
               + math.cos(lat_r) * math.sin(reach) * math.cos(az_r))
    sin_lat = max(-1.0, min(1.0, sin_lat))
    lon_r = math.radians(lon) + math.atan2(
        math.sin(az_r) * math.sin(reach) * math.cos(lat_r),
        math.cos(reach) - math.sin(lat_r) * sin_lat)
    return [round(math.degrees(math.asin(sin_lat)), 1),
            round((math.degrees(lon_r) + 180) % 360 - 180, 1)]


def ground_from(place, sat):
    """A satellite's ground point as seen from `place` ([lat, lon]), from its
    direction; None without a place or a direction above the horizon."""
    el, az = sat.get("el"), sat.get("az")
    if not place or el is None or az is None or el < 0:
        return None
    return ground_point(place[0], place[1], az, el,
                        ORBIT_RADIUS_KM.get(sat.get("gnss"), ORBIT_RADIUS_KM["GPS"]))


def get_gpsd_data():
    """Query gpsd directly over TCP. Works regardless of service user."""
    try:
        tpv, sky, dops = _read_gpsd()

        sats_used = 0
        sats_visible = 0
        best_snr = 0
        sat_list = []

        if sky:
            satellites = sky.get("satellites", [])
            sats_visible = len(satellites)
            for sat in satellites:
                used = bool(sat.get("used", False))
                ss = sat.get("ss") or 0
                if used:
                    sats_used += 1
                    best_snr = max(best_snr, ss)
                sat_list.append({
                    "prn": sat.get("PRN", 0),
                    "gnss": constellation(sat),
                    "el": sat.get("el"),
                    "az": sat.get("az"),
                    "ss": ss,
                    "used": used,
                })
        dop_src = dops or sky or {}
        hdop = dop_src.get("hdop")
        pdop = dop_src.get("pdop")
        vdop = dop_src.get("vdop")

        fix_mode_map = {0: "unknown", 1: "no fix", 2: "2D", 3: "3D"}
        fix_mode = "—"
        fix_time = None
        lat = lon = alt = None
        if tpv:
            fix_mode = fix_mode_map.get(tpv.get("mode", 0), "—")
            fix_time = tpv.get("time")
            lat = tpv.get("lat")
            lon = tpv.get("lon")
            alt = next((tpv[k] for k in ("altMSL", "alt", "altHAE")
                        if tpv.get(k) is not None), None)
        if lat is not None and lon is not None:
            for sat in sat_list:
                ground = ground_from([lat, lon], sat)
                if ground:
                    sat["ground"] = ground

        return {
            "available": True,
            **_note_fix(tpv),
            "fix_mode": fix_mode,
            "fix_time": fix_time,
            "sats_used": sats_used,
            "sats_visible": sats_visible,
            "best_snr": best_snr,
            "hdop": hdop, "pdop": pdop, "vdop": vdop,
            "lat": lat, "lon": lon, "alt": alt,
            "satellites": sat_list,
        }
    except (OSError, ValueError, TypeError, AttributeError) as e:
        # Unreachable gpsd, or a report shaped differently than expected.
        warn("gpsd", f"gpsd query failed: {e}")
        return {
            "available": False,
            **_note_fix(None),
            "error": str(e),
            "satellites": [],
            "sats_used": 0, "sats_visible": 0, "best_snr": 0,
            "fix_mode": "—",
        }


def _cpu_snapshot():
    cores = {}
    with open("/proc/stat") as f:
        for line in f:
            if line.startswith("cpu") and not line.startswith("cpu "):
                parts = line.split()
                vals = [int(x) for x in parts[1:8]]
                cores[parts[0]] = (vals[3] + vals[4], sum(vals))
    return cores


class CpuSampler:
    """Per-core usage since the previous sample.

    Measuring across the gap between snapshots needs no sleep and averages
    over a couple of seconds instead of a 0.2 s blip. Only the first sample,
    or one after a long idle gap, takes a short measurement of its own.
    """

    def __init__(self, max_window_s=30):
        self.max_window_s = max_window_s
        self._previous = None  # (monotonic time, {cpu: (idle, total)})

    def sample(self):
        """A list of {"core", "usage"}: the percent each core was busy."""
        try:
            now = time.monotonic()
            previous = self._previous
            if previous is None or now - previous[0] > self.max_window_s:
                previous = (now, _cpu_snapshot())
                time.sleep(0.1)
                now = time.monotonic()
            current = _cpu_snapshot()
            self._previous = (now, current)
            result = []
            for cpu_id in sorted(current):
                if cpu_id not in previous[1]:
                    continue
                idle1, total1 = previous[1][cpu_id]
                idle2, total2 = current[cpu_id]
                d_idle = idle2 - idle1
                d_total = total2 - total1
                usage = 100.0 * (1.0 - d_idle / d_total) if d_total > 0 else 0.0
                result.append({"core": cpu_id, "usage": round(usage, 1)})
            return result
        except (OSError, ValueError, IndexError) as e:
            warn("cpu", f"cannot read /proc/stat: {e}")
            return []


CPU_SAMPLER = CpuSampler()


def get_cpu_per_core():
    """Per-core CPU usage since the previous snapshot."""
    return CPU_SAMPLER.sample()


def get_pps_irq_count():
    """How many PPS interrupts the kernel has counted since boot."""
    try:
        with open("/proc/interrupts") as f:
            for line in f:
                if "pps" in line.lower():
                    parts = line.split()
                    counts = [int(p) for p in parts[1:5] if p.isdigit()]
                    return {"total": sum(counts), "per_core": counts,
                            "name": parts[-1] if parts else "pps"}
    except (OSError, ValueError) as e:
        warn("pps-irq", f"cannot read /proc/interrupts: {e}")
    return {"total": 0, "per_core": [], "name": "—"}


def get_isolated_cpus():
    """The CPUs reserved with isolcpus=, as the kernel lists them, or "none"."""
    try:
        with open("/sys/devices/system/cpu/isolated") as f:
            return f.read().strip() or "none"
    except OSError:
        return "—"  # not every kernel exposes this


CHRONY_CONFIGS = ("/etc/chrony/chrony.conf", "/etc/chrony/conf.d")
EXPIRY_WARN_DAYS = {"nts_cert": 21, "leap_table": 30}
_expiry_cache = {"at": float("-inf"), "value": None}


def _days_until(epoch, now=None):
    return int((epoch - (time.time() if now is None else now)) // 86400)


def nts_cert_path(configs=CHRONY_CONFIGS):
    """The certificate chrony serves NTS with (ntsservercert), or None."""
    files = []
    for path in configs:
        if os.path.isdir(path):
            files += sorted(os.path.join(path, n) for n in os.listdir(path)
                            if n.endswith(".conf"))
        else:
            files.append(path)
    cert = None
    for path in files:
        try:
            with open(path) as f:
                for line in f:
                    parts = line.split()
                    if len(parts) >= 2 and parts[0] == "ntsservercert":
                        cert = parts[1]
        except OSError:
            continue
    return cert


def cert_expiry(path):
    """When a PEM certificate expires (epoch seconds), or None if unreadable."""
    out = run(["openssl", "x509", "-noout", "-enddate", "-in", path])
    if not out.startswith("notAfter="):
        warn("nts-cert", f"cannot read the NTS certificate {path}")
        return None
    try:
        when = datetime.strptime(out.split("=", 1)[1].strip(), "%b %d %H:%M:%S %Y %Z")
    except ValueError:
        return None
    return when.replace(tzinfo=UTC).timestamp()


def get_expiries(max_age_s=3600):
    """Expiry dates that need renewing in time: the NTS certificate and the
    leap-second table. Each is {"expires": "YYYY-MM-DD", "days": n} or None.
    Read at most once an hour."""
    if time.monotonic() - _expiry_cache["at"] < max_age_s:
        return _expiry_cache["value"]
    result = {"nts_cert": None, "leap_table": None}
    cert = nts_cert_path()
    when = cert_expiry(cert) if cert else None
    if when is not None:
        result["nts_cert"] = {"expires": datetime.fromtimestamp(when, tz=UTC).strftime("%Y-%m-%d"),
                              "days": _days_until(when)}
    leap = get_leap_table_expiry()
    if leap:
        when = datetime.strptime(leap, "%Y-%m-%d").replace(tzinfo=UTC).timestamp()
        result["leap_table"] = {"expires": leap, "days": _days_until(when)}
    _expiry_cache.update(at=time.monotonic(), value=result)
    return result


def get_leap_table_expiry():
    """The date the system's leap-second table expires (YYYY-MM-DD), or None."""
    leap_file = "/usr/share/zoneinfo/leap-seconds.list"
    try:
        if not os.path.exists(leap_file):
            return None
        with open(leap_file) as f:
            content = f.read()
        m = re.search(r'^#@\s+(\d+)', content, re.MULTILINE)
        if m:
            ntp_ts = int(m.group(1))
            unix_ts = ntp_ts - 2208988800
            expiry = datetime.fromtimestamp(unix_ts, tz=UTC)
            return expiry.strftime("%Y-%m-%d")
    except (OSError, ValueError, OverflowError) as e:
        warn("leap", f"cannot read {leap_file}: {e}")
    return None


LEAP_FILE = "/usr/share/zoneinfo/leap-seconds.list"
_tai_cache = {"at": -1e9, "value": None}


def tai_minus_utc(now=None, path=LEAP_FILE, max_age_s=3600):
    """How many seconds TAI is ahead of UTC now, from the system's leap-second
    table (37 since 2017), or None if the table cannot be read. GPS time is
    always 19 s behind TAI."""
    if now is None and time.monotonic() - _tai_cache["at"] < max_age_s:
        return _tai_cache["value"]
    ntp_now = (time.time() if now is None else now) + 2208988800
    offset = None
    try:
        with open(path) as f:
            for line in f:
                fields = line.split("#")[0].split()
                if len(fields) >= 2 and int(fields[0]) <= ntp_now:
                    offset = int(fields[1])
    except (OSError, ValueError) as e:
        warn("leap-tai", f"cannot read {path}: {e}")
    if now is None:
        _tai_cache.update(at=time.monotonic(), value=offset)
    return offset


def get_uptime():
    """System uptime worded like `uptime -p`, read from /proc (no subprocess)."""
    try:
        with open("/proc/uptime") as f:
            minutes = int(float(f.read().split()[0])) // 60
    except (OSError, ValueError, IndexError) as e:
        warn("uptime", f"cannot read /proc/uptime: {e}")
        return "—"
    days, rem = divmod(minutes, 1440)
    hours, mins = divmod(rem, 60)
    parts = [f"{n} {unit}{'' if n == 1 else 's'}"
             for n, unit in ((days, "day"), (hours, "hour"), (mins, "minute")) if n]
    return "up " + (", ".join(parts) or "0 minutes")


def get_network_link(route="/proc/net/route", wireless="/proc/net/wireless",
                     sys_net="/sys/class/net"):
    """The interface carrying the default route: {"iface", "kind", "signal_dbm"}.

    kind is "Ethernet" or "Wi-Fi"; signal_dbm is the Wi-Fi signal, or None. It
    decides what clients get: tens of microseconds over a cable, milliseconds
    over Wi-Fi.
    """
    best = None
    try:
        with open(route) as f:
            next(f)
            for line in f:
                parts = line.split()
                if len(parts) >= 7 and parts[1] == "00000000":   # default route
                    metric = safe_int(parts[6], 0)
                    if best is None or metric < best[1]:
                        best = (parts[0], metric)
    except (OSError, StopIteration) as e:
        warn("route", f"cannot read /proc/net/route: {e}")
    if best is None:
        return {"iface": None, "kind": "none", "signal_dbm": None}
    iface = best[0]
    wifi = os.path.isdir(os.path.join(sys_net, iface, "wireless"))
    signal = None
    if wifi:
        try:
            with open(wireless) as f:
                for line in f:
                    if line.strip().startswith(iface + ":"):
                        signal = safe_float(line.split()[3].rstrip("."))
        except (OSError, IndexError):
            pass
    return {"iface": iface, "kind": "Wi-Fi" if wifi else "Ethernet", "signal_dbm": signal}


def get_system_info():
    """Host facts for the header and the Hardware panel."""
    hostname = socket.gethostname()
    try:
        # Connecting a UDP socket sends nothing; it only makes the kernel pick
        # the source address it would use for the default route. 192.0.2.1 is
        # a documentation address, used so no real host is named.
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("192.0.2.1", 80))
            ip = s.getsockname()[0]
    except OSError:
        ip = "—"  # no default route
    uptime_raw = get_uptime()
    temp_str = "—"
    temp_c = None
    try:
        with open("/sys/class/thermal/thermal_zone0/temp") as f:
            temp_c = round(int(f.read().strip()) / 1000, 1)
            temp_str = f"{temp_c}°C"
    except (OSError, ValueError) as e:
        warn("temperature", f"cannot read the CPU temperature: {e}")
    mem_str = "—"
    try:
        with open("/proc/meminfo") as f:
            meminfo = f.read()
        total_m = re.search(r'MemTotal:\s+(\d+)', meminfo)
        avail_m = re.search(r'MemAvailable:\s+(\d+)', meminfo)
        if total_m and avail_m:
            total = int(total_m.group(1))
            avail = int(avail_m.group(1))
            used_pct = round(100 * (total - avail) / total, 1)
            mem_str = f"{used_pct}% of {round(total/1024)}MB"
    except (OSError, ValueError, ZeroDivisionError) as e:
        warn("memory", f"cannot read /proc/meminfo: {e}")
    load_str = "—"
    try:
        with open("/proc/loadavg") as f:
            load_str = " ".join(f.read().strip().split()[:3])
    except OSError as e:
        warn("loadavg", f"cannot read /proc/loadavg: {e}")
    return {
        "hostname": hostname,
        "ip": ip,
        "uptime": uptime_raw,
        "temperature": temp_str,
        "temperature_c": temp_c,
        "memory": mem_str,
        "loadavg": load_str,
        "timestamp": datetime.now(UTC).strftime("%Y-%m-%d %H:%M:%S UTC"),
        "epoch": time.time(),
        "isolated_cpus": get_isolated_cpus(),
        "link": get_network_link(),
    }


# The self-check (usr/local/sbin/timeserver-selfcheck) leaves what it found
# here every five minutes. The health report passes on the problems it finds
# that the dashboard cannot see for itself.
SELFCHECK_STATE = "/run/timeserver-selfcheck/state.json"
SELFCHECK_PASSED_ON = ("antenna-moved",)
SELFCHECK_STALE_S = 20 * 60   # four missed runs: the self-check is not running


def get_selfcheck_warnings(path=SELFCHECK_STATE, now=None):
    """The self-check's problems the health report passes on, as sentences."""
    try:
        with open(path) as f:
            state = json.load(f)
        checked = float(state["checked"])
        problems = dict(state.get("problems") or {})
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return []
    if (time.time() if now is None else now) - checked > SELFCHECK_STALE_S:
        return []
    texts = [str(problems[key]) for key in SELFCHECK_PASSED_ON if key in problems]
    return [text[:1].upper() + text[1:] for text in texts]


def compute_health(tracking, sources, gps, expiries=None, warnings=()):
    """Overall status and the reasons for it.

    OK: disciplined by GPS as designed. DEGRADED: still serving time, but
    something is off (no GPS fix, internet time only, a silent source, a
    certificate or leap-second table close to expiring, a warning from the
    self-check such as a moved antenna). FAULT: chrony has no
    synchronised source at all.
    """
    issues = []
    status = "OK"
    stratum = tracking.get("stratum", "—")
    try:
        s = int(stratum)
        if s == 0 or s > 3:
            issues.append(f"Stratum {s}")
            status = "DEGRADED"
    except (ValueError, TypeError):
        issues.append("Unknown stratum")
        status = "DEGRADED"
    if gps.get("available"):
        if gps.get("fix_mode") not in ("3D", "2D"):
            issues.append(f"GPS fix: {gps.get('fix_mode')}")
            status = "DEGRADED"
        elif gps.get("sats_used", 0) < 4:
            issues.append(f"Only {gps.get('sats_used')} sats used")
            status = "DEGRADED"
    else:
        issues.append("gpsd unreachable")
        status = "DEGRADED"
    ref = tracking.get("reference_id", "")
    if "GPS" not in ref and "PPS" not in ref:
        issues.append("Not synced to GPS")
        if status == "OK":
            status = "DEGRADED"
    synced = [s for s in sources if s.get("state") == "synced"]
    if not synced:
        issues.append("No synced source")
        status = "FAULT"
    for source in synced:
        # chrony goes on naming a source as its reference after that source
        # falls silent (seen: an hour on a dead PPS), so check that the
        # selected source is still delivering samples.
        if source.get("reach") in ("0", ""):
            issues.append(f"{source.get('name')} is selected but has stopped responding")
            if status == "OK":
                status = "DEGRADED"
    names = {"nts_cert": "NTS certificate", "leap_table": "Leap-second table"}
    for key, item in (expiries or {}).items():
        if item is None or item["days"] >= EXPIRY_WARN_DAYS.get(key, 30):
            continue
        days = item["days"]
        issues.append(f"{names.get(key, key)} expired {-days} days ago" if days < 0
                      else f"{names.get(key, key)} expires in {days} days")
        if status == "OK":
            status = "DEGRADED"
    for warning in warnings:
        issues.append(warning)
        if status == "OK":
            status = "DEGRADED"
    return {"status": status, "issues": issues}


# The collectors mostly wait on chronyc, gpsd or files, so running them side
# by side makes a snapshot take as long as the slowest one, not the sum.
_COLLECT_POOL = ThreadPoolExecutor(max_workers=8, thread_name_prefix="collect")


class SyncTracker:
    """When the server was last disciplined by GPS, for the GPS-lost banner.

    Updated on every snapshot (at least once a minute, by the history
    recorder).
    """

    def __init__(self):
        self._lock = threading.Lock()
        self.on_gps = None       # None until the first snapshot
        self.since = None        # when the current state was first seen
        self.since_exact = False
        self.last_on_gps = None

    def note(self, tracking, refid, sources=(), now=None):
        """Record one snapshot's reference; returns the state for the page.

        On GPS means chrony's reference is the PPS refclock and PPS is still
        delivering samples: chrony goes on naming a refclock as its reference
        for a while after its pulses stop.
        """
        now = time.time() if now is None else now
        pps = next((src for src in sources if src.get("name") == refid), None)
        silent = pps is not None and pps.get("reach") in ("0", "")
        on_gps = tracking.get("reference_id", "").endswith(f"({refid})") and not silent
        delay, dispersion = tracking.get("root_delay_s"), tracking.get("root_dispersion_s")
        with self._lock:
            if on_gps != self.on_gps:
                self.since_exact = self.on_gps is not None
                self.on_gps, self.since = on_gps, now
            if on_gps:
                self.last_on_gps = now
            return {
                "on_gps": on_gps,
                "since": self.since,
                "since_exact": self.since_exact,
                "last_on_gps": self.last_on_gps,
                "reference": tracking.get("reference_id"),
                # chrony's bound on the clock's error: everything accumulated
                # from its reference, plus half the round trip to it.
                "error_bound_s": (dispersion + delay / 2
                                  if delay is not None and dispersion is not None else None),
            }


SYNC = SyncTracker()


def get_all_data():
    """Collect one complete snapshot for /api/status."""
    jobs = {
        "tracking":    parse_tracking,
        "sources":     parse_sources,
        "sourcestats": parse_sourcestats,
        "clients":     parse_clients,
        "serverstats": parse_serverstats,
        "activity":    parse_activity,
        "gps":         get_gpsd_data,
        "cpu_cores":   get_cpu_per_core,
        "pps_irq":     get_pps_irq_count,
        "next_leap":   get_leap_table_expiry,
        "pps_history": lambda: PPS_SAMPLER.history(CONFIG["pps_refid"]),
        "system":      get_system_info,
        "expiries":    get_expiries,
        "selfcheck":   get_selfcheck_warnings,
    }
    futures = {name: _COLLECT_POOL.submit(fn) for name, fn in jobs.items()}
    data = {name: future.result() for name, future in futures.items()}
    data["sync"] = SYNC.note(data["tracking"], CONFIG["pps_refid"], data["sources"])
    data["health"] = compute_health(data["tracking"], data["sources"], data["gps"],
                                    data["expiries"], data.pop("selfcheck"))
    data["tai_minus_utc"] = tai_minus_utc()
    # The name clients should use for this server, if the site gave one.
    data["ntp_name"] = CONFIG.get("ntp_name")
    return data


class StatusCache:
    """Share one data snapshot between all viewers.

    Collecting a snapshot runs several chronyc commands and talks to gpsd.
    Every viewer polls every few seconds; without this, each poll would
    repeat that work. Concurrent requests that arrive while a refresh is
    running wait for it and reuse it.
    """

    def __init__(self, ttl):
        self.ttl = ttl
        self._lock = threading.Lock()
        self._data = None
        self._stamp = 0.0

    def get(self):
        """The current snapshot, refreshed if older than ttl, with live visitor counts."""
        with self._lock:
            if self._data is None or time.monotonic() - self._stamp >= self.ttl:
                self._data = get_all_data()
                self._stamp = time.monotonic()
            data = self._data
        # Visitor counts are cheap and change per request, so keep them live.
        return dict(data, visitors=get_visitor_stats())


CONFIG = {"pps_refid": "PPS"}
STATUS_CACHE = StatusCache(ttl=2.0)


# ============================================================================
# History: one sample a minute, kept for HISTORY_DAYS, for the charts.
# ============================================================================
HISTORY_FILE = os.path.join(VISITOR_DATA_DIR, "history.sqlite3")
HISTORY_DAYS = 30
HISTORY_FIELDS = (
    # name, what it is
    ("stratum", "chrony's stratum"),
    ("last_offset_s", "chrony's last clock correction, seconds"),
    ("rms_offset_s", "chrony's RMS offset, seconds"),
    ("frequency_ppm", "clock frequency error chrony corrects, ppm (positive = fast)"),
    ("skew_ppm", "uncertainty of that frequency, ppm"),
    ("pps_offset_s", "last PPS sample's offset, seconds"),
    ("pps_reach", "PPS reach register as a number, 0-255"),
    ("temperature_c", "CPU temperature, degrees C"),
    ("sats_used", "satellites in the GPS fix"),
    ("sats_visible", "satellites the GPS lists"),
    ("best_snr", "strongest signal among satellites in use, dB-Hz"),
    ("fix", "GPS fix: 0 none, 2 2D, 3 3D"),
    ("health", "dashboard health: 0 OK, 1 DEGRADED, 2 FAULT"),
    ("ntp_requests", "NTP requests answered in the minute"),
    ("ntp_dropped", "NTP requests dropped (rate limit, access) in the minute"),
    ("nts_requests", "NTS-authenticated requests in the minute"),
)


class CounterDeltas:
    """Per-sample increases of chrony's cumulative counters.

    The counters restart from zero when chronyd restarts; a counter lower
    than last time is taken as counting from zero again.
    """

    def __init__(self):
        self._last = {}

    def delta(self, name, value):
        """How much `name` grew since the previous call, or None the first time."""
        value = safe_int(value)
        previous, self._last[name] = self._last.get(name), value
        if value is None or previous is None:
            return None
        return value - previous if value >= previous else value


COUNTERS = CounterDeltas()
HEALTH_CODES = {"OK": 0, "DEGRADED": 1, "FAULT": 2}
FIX_CODES = {"2D": 2, "3D": 3}
HISTORY_RANGES = {"6h": 6 * 3600, "24h": 86400, "7d": 7 * 86400, "30d": 30 * 86400}
HISTORY_POINTS = 360   # buckets per chart: enough detail, small responses


def history_sample(data):
    """One history row (a dict of HISTORY_FIELDS) from a status snapshot."""
    tracking, gps = data.get("tracking", {}), data.get("gps", {})
    stats = data.get("serverstats", {})
    pps = next((src for src in data.get("sources", [])
                if src.get("name") == CONFIG["pps_refid"]), {})
    try:
        reach = int(pps["reach"], 8)  # chronyc prints reach in octal
    except (KeyError, TypeError, ValueError):
        reach = None
    return {
        "stratum": safe_int(tracking.get("stratum")),
        "last_offset_s": tracking.get("last_offset_s"),
        "rms_offset_s": tracking.get("rms_offset_s"),
        "frequency_ppm": tracking.get("frequency_ppm"),
        "skew_ppm": tracking.get("skew_ppm"),
        "pps_offset_s": pps.get("offset_s") if reach else None,
        "pps_reach": reach,
        "temperature_c": data.get("system", {}).get("temperature_c"),
        "sats_used": gps.get("sats_used") if gps.get("available") else None,
        "sats_visible": gps.get("sats_visible") if gps.get("available") else None,
        "best_snr": (gps.get("best_snr") or None) if gps.get("available") else None,
        "fix": FIX_CODES.get(gps.get("fix_mode"), 0) if gps.get("available") else None,
        "health": HEALTH_CODES.get(data.get("health", {}).get("status")),
        "ntp_requests": COUNTERS.delta("ntp", stats.get("ntp_packets_received")),
        "ntp_dropped": COUNTERS.delta("dropped", stats.get("ntp_packets_dropped")),
        "nts_requests": COUNTERS.delta("nts", stats.get("authenticated_ntp_packets")),
    }


class HistoryStore:
    """A minute-by-minute record of the server's state, for the history charts.

    Samples are kept in memory and written to SQLite every `flush_s` seconds,
    so the SD card sees one small write every few minutes instead of one a
    minute. A crash loses at most that much. Rows older than `keep_days` are
    removed once a day.
    """

    def __init__(self, path=HISTORY_FILE, keep_days=HISTORY_DAYS, flush_s=600):
        self.path = path
        self.keep_s = keep_days * 86400
        self.flush_s = flush_s
        self._lock = threading.Lock()
        self._pending = []           # (ts, row) not yet written
        self._last_flush = time.monotonic()
        self._last_prune = 0.0
        self._ready = False

    def _connect(self):
        conn = sqlite3.connect(self.path, timeout=10)
        if not self._ready:
            os.makedirs(os.path.dirname(self.path), exist_ok=True)
            columns = ", ".join(f"{name} REAL" for name, _ in HISTORY_FIELDS)
            conn.execute(f"CREATE TABLE IF NOT EXISTS samples (ts INTEGER PRIMARY KEY, {columns})")
            # A file from an older version lacks the newer fields: add them.
            have = {row[1] for row in conn.execute("PRAGMA table_info(samples)")}
            for name, _ in HISTORY_FIELDS:
                if name not in have:
                    conn.execute(f"ALTER TABLE samples ADD COLUMN {name} REAL")
            self._ready = True
        return conn

    def add(self, row, ts=None):
        """Queue one sample; writes to disk when the flush interval has passed."""
        ts = int(ts if ts is not None else time.time())
        with self._lock:
            self._pending.append((ts, row))
            if time.monotonic() - self._last_flush >= self.flush_s:
                self._flush_locked()

    def flush(self):
        """Write queued samples to disk now."""
        with self._lock:
            self._flush_locked()

    def _flush_locked(self):
        self._last_flush = time.monotonic()
        if not self._pending:
            return
        names = [name for name, _ in HISTORY_FIELDS]
        try:
            conn = self._connect()
            try:
                with conn:
                    conn.executemany(
                        f"INSERT OR REPLACE INTO samples (ts, {', '.join(names)}) "
                        f"VALUES ({', '.join('?' * (len(names) + 1))})",
                        [(ts, *(row.get(n) for n in names)) for ts, row in self._pending])
                    now = time.time()
                    if now - self._last_prune >= 86400:
                        conn.execute("DELETE FROM samples WHERE ts < ?", (now - self.keep_s,))
                        self._last_prune = now
            finally:
                conn.close()
            self._pending.clear()
        except (sqlite3.Error, OSError) as e:
            # Keep the samples and try again next time; cap memory meanwhile.
            del self._pending[:-1440]
            warn("history", f"cannot write {self.path}: {e}")

    def _rows(self, start, names):
        rows = []
        try:
            conn = self._connect()
            try:
                rows = conn.execute(
                    f"SELECT ts, {', '.join(names)} FROM samples WHERE ts >= ? ORDER BY ts",
                    (start,)).fetchall()
            finally:
                conn.close()
        except (sqlite3.Error, OSError) as e:
            warn("history-read", f"cannot read {self.path}: {e}")
        with self._lock:
            rows += [(ts, *(row.get(n) for n in names))
                     for ts, row in self._pending if ts >= start]
        return rows

    def summary(self, seconds, now=None):
        """How much of the period the server was on GPS (stratum 1), and its outages.

        Samples are a minute apart; a stretch with no samples (the dashboard
        or the Pi was down) is unknown, so it neither counts as on GPS nor
        joins two outages together.
        """
        now = int(now if now is not None else time.time())
        rows = self._rows(now - seconds, ["stratum"])
        known = [(ts, st) for ts, st in rows if st is not None]
        on = sum(1 for _, st in known if st == 1)
        outages, longest, run_start, last_ts = 0, 0, None, None
        for ts, st in known:
            if run_start is not None and (st == 1 or ts - last_ts > 150):
                outages += 1
                longest = max(longest, last_ts - run_start + 60)
                run_start = None
            if st != 1 and run_start is None:
                run_start = ts
            last_ts = ts
        ongoing = None
        if run_start is not None:
            outages += 1
            longest = max(longest, last_ts - run_start + 60)
            ongoing = run_start
        return {"on_gps_pct": round(100 * on / len(known), 2) if known else None,
                "minutes_recorded": len(known), "outages": outages,
                "longest_outage_s": longest, "ongoing_outage_since": ongoing}

    def ageing(self, days=30, reference_c=40.0, now=None):
        """The crystal's frequency at a fixed temperature, day by day.

        Frequency follows temperature, so a straight line is fitted to
        frequency against temperature over the whole period (only minutes on
        GPS, when chrony's estimate is good) and each day's mean frequency is
        shifted to `reference_c` with it. What remains changes only slowly as
        the crystal ages; the trend is a straight line through the days.
        """
        now = int(now if now is not None else time.time())
        rows = [(ts, f, t) for ts, st, f, t in
                self._rows(now - days * 86400, ["stratum", "frequency_ppm", "temperature_c"])
                if st == 1 and f is not None and t is not None]
        result = {"reference_c": reference_c, "temp_coeff_ppm_per_c": None,
                  "daily": [], "trend_ppm_per_month": None}
        if len(rows) < 60:
            return result
        n = len(rows)
        mean_t = sum(t for _, _, t in rows) / n
        mean_f = sum(f for _, f, _ in rows) / n
        var_t = sum((t - mean_t) ** 2 for _, _, t in rows)
        slope = (sum((t - mean_t) * (f - mean_f) for _, f, t in rows) / var_t
                 if var_t > 0 else 0.0)
        result["temp_coeff_ppm_per_c"] = round(slope, 5)
        by_day = {}
        for ts, f, t in rows:
            by_day.setdefault(ts // 86400, []).append(f - slope * (t - reference_c))
        daily = [(day * 86400, sum(v) / len(v)) for day, v in sorted(by_day.items())
                 if len(v) >= 60]   # at least an hour of data that day
        result["daily"] = [[day, round(v, 4)] for day, v in daily]
        if len(daily) >= 3:
            xs = [d / 86400 for d, _ in daily]
            ys = [v for _, v in daily]
            mx, my = sum(xs) / len(xs), sum(ys) / len(ys)
            vx = sum((x - mx) ** 2 for x in xs)
            if vx > 0:
                per_day = sum((x - mx) * (y - my) for x, y in zip(xs, ys, strict=True)) / vx
                result["trend_ppm_per_month"] = round(per_day * 30, 4)
        return result

    def query(self, seconds, points=HISTORY_POINTS, now=None):
        """Averages over `points` equal buckets covering the last `seconds`.

        Returns {"start", "step", "fields": {name: [value or None, ...]}}.
        Health is the worst value in each bucket rather than the average, so a
        short fault still shows.
        """
        now = int(now if now is not None else time.time())
        start = now - seconds
        step = seconds / points
        names = [name for name, _ in HISTORY_FIELDS]
        rows = self._rows(start, names)
        sums = [[0.0] * points for _ in names]
        counts = [[0] * points for _ in names]
        worst = [None] * points
        health_col = names.index("health")
        for ts, *values in rows:
            b = min(points - 1, int((ts - start) / step))
            for i, v in enumerate(values):
                if v is None:
                    continue
                sums[i][b] += v
                counts[i][b] += 1
                if i == health_col:
                    worst[b] = v if worst[b] is None else max(worst[b], v)
        fields = {}
        for i, name in enumerate(names):
            if i == health_col:
                fields[name] = worst
            else:
                fields[name] = [sums[i][b] / counts[i][b] if counts[i][b] else None
                                for b in range(points)]
        return {"start": start, "step": step, "fields": fields}


HISTORY = HistoryStore()
_history_cache = {}   # range name -> (monotonic time, response)


# ============================================================================
# Clock stability: what the minute-by-minute history says about the clock.
# ============================================================================
TEMPCOMP_LOG = "/var/log/chrony/tempcomp.log"


def minute_grid(rows, start, minutes):
    """Rows of (ts, value) as a list with one slot per minute from `start`;
    None where there is no row or no value."""
    grid = [None] * minutes
    for ts, value in rows:
        i = int((ts - start) // 60)
        if 0 <= i < minutes and value is not None:
            grid[i] = value
    return grid


def allan_deviation(phase, tau0):
    """Overlapping Allan deviation of a clock from its time error.

    `phase` is the time error in seconds every `tau0` seconds, None where it
    is not known. Returns [[tau, deviation, terms], ...] for tau = tau0 times
    1, 2, 4, ... as far as there are at least 30 terms to average.
    """
    out = []
    n, m = len(phase), 1
    while 2 * m < n:
        total, terms = 0.0, 0
        for i in range(n - 2 * m):
            a, b, c = phase[i], phase[i + m], phase[i + 2 * m]
            if a is None or b is None or c is None:
                continue
            total += (c - 2 * b + a) ** 2
            terms += 1
        if terms >= 30:
            tau = m * tau0
            out.append([tau, math.sqrt(total / (2 * terms)) / tau, terms])
        m *= 2
    return out


def without_outliers(values, floor=1e-6):
    """`values` with readings far from the rest replaced by None, and how many
    were: those further from the median than the larger of `floor` and ten
    times the usual distance from it. A chrony restart or a clock step leaves
    a few readings thousands of times the size of the rest, and they would
    otherwise decide every figure worked out from the record."""
    known = sorted(v for v in values if v is not None)
    if len(known) < 10:
        return list(values), 0
    middle = known[len(known) // 2]
    usual = sorted(abs(v - middle) for v in known)[len(known) // 2]
    limit = max(floor, 10 * usual)
    kept = [v if v is None or abs(v - middle) <= limit else None for v in values]
    return kept, sum(a is not None and b is None for a, b in zip(values, kept, strict=True))


def percentile(ordered, share):
    """The value `share` (0 to 1) of the way through a sorted list."""
    if not ordered:
        return None
    return ordered[min(len(ordered) - 1, max(0, round(share * (len(ordered) - 1))))]


def offset_histogram(values, bins=41):
    """How the offsets are spread: counts in equal bins between the 0.5th and
    99.5th percentile (so a few wild values do not flatten the picture)."""
    ordered = sorted(v for v in values if v is not None)
    if len(ordered) < 30:
        return None
    lo, hi = percentile(ordered, 0.005), percentile(ordered, 0.995)
    if hi <= lo:
        return None
    counts = [0] * bins
    for v in ordered:
        if lo <= v <= hi:
            counts[min(bins - 1, int((v - lo) / (hi - lo) * bins))] += 1
    mean = sum(ordered) / len(ordered)
    return {"lo": lo, "hi": hi, "counts": counts, "n": len(ordered),
            "median": percentile(ordered, 0.5),
            "rms": math.sqrt(sum(v * v for v in ordered) / len(ordered)),
            "std": math.sqrt(sum((v - mean) ** 2 for v in ordered) / len(ordered)),
            "p95_abs": percentile(sorted(abs(v) for v in ordered), 0.95)}


def holdover_forecast(frequency, spans=(3600, 6 * 3600, 86400), every=10):
    """How far the clock would drift if GPS were lost, from how its frequency
    behaved while GPS was there.

    `frequency` is chrony's frequency in ppm for each minute (None for gaps).
    Without GPS chrony holds the frequency it last had, so the time error
    after a span is the sum of how far the true frequency then wanders from
    that. This replays the record: at each start (every `every` minutes) the
    frequency is frozen and the error after each span worked out. Returns
    [{"after_s", "typical_s", "bad_s", "runs"}] with the median and the 95th
    percentile of the error's size; a span with too few complete runs is
    left out.
    """
    n = len(frequency)
    # Running sum with gaps bridged by the last known value, and a count of
    # real values so runs with too many gaps can be skipped.
    total, known, last = [0.0], [0], None
    for value in frequency:
        if value is not None:
            last = value
        total.append(total[-1] + (last if last is not None else 0.0))
        known.append(known[-1] + (value is not None))
    out = []
    for span in spans:
        steps = span // 60
        errors = []
        for start in range(0, n - steps, every):
            frozen = frequency[start]
            if frozen is None or known[start + steps + 1] - known[start + 1] < 0.9 * steps:
                continue
            drift_ppm_min = total[start + steps + 1] - total[start + 1] - steps * frozen
            errors.append(abs(drift_ppm_min) * 60e-6)
        if len(errors) >= 20:
            errors.sort()
            out.append({"after_s": span, "typical_s": percentile(errors, 0.5),
                        "bad_s": percentile(errors, 0.95), "runs": len(errors)})
    return out


def read_tempcomp_log(path=TEMPCOMP_LOG, since=0, max_bytes=1_500_000):
    """chrony's record of the temperature it read and the compensation it
    applied: {minute: (degrees C, ppm)}. Empty if compensation is off."""
    out = {}
    try:
        lines = _tail_lines(path, max_bytes)
    except OSError:
        return out            # no log: compensation is off, or not logged
    for line in lines:
        fields = line.split()
        if len(fields) != 4 or not fields[0][:1].isdigit():
            continue
        try:
            ts = datetime.strptime(f"{fields[0]} {fields[1]}", "%Y-%m-%d %H:%M:%S") \
                .replace(tzinfo=UTC).timestamp()
            if ts >= since:
                out[int(ts // 60)] = (float(fields[2]) / 1000, float(fields[3]))
        except ValueError:
            continue
    return out


def line_fit(points):
    """Least-squares line through [(x, y)]: (slope, intercept), or None."""
    n = len(points)
    if n < 3:
        return None
    mx = sum(x for x, _ in points) / n
    my = sum(y for _, y in points) / n
    vx = sum((x - mx) ** 2 for x, _ in points)
    if vx <= 0:
        return None
    slope = sum((x - mx) * (y - my) for x, y in points) / vx
    return slope, my - slope * mx


def current_compensation(comp, now_minute, window_min=1440):
    """The compensation chrony applies now, as (ppm per degree, ppm at zero
    degrees), read off the last day of its own log; None if it applies none."""
    recent = [value for minute, value in comp.items() if minute >= now_minute - window_min]
    line = line_fit(recent)
    return line if line and abs(line[0]) > 1e-6 else None


def temperature_fit(rows, comp, line=None, max_points=300):
    """The crystal's frequency against temperature, and whether chrony's
    temperature compensation still fits it.

    `rows` are (ts, frequency ppm, CPU degrees C) for minutes on GPS, `comp`
    is read_tempcomp_log()'s record and `line` current_compensation(). While
    chrony compensates, its frequency has the compensation in it, so the
    crystal's own frequency is what is left after taking out what was applied
    that minute. The crystal's slope plus the compensation's is what today's
    compensation leaves uncorrected.
    """
    crystal = []
    for ts, freq, cpu in rows:
        if freq is None:
            continue
        logged = comp.get(int(ts // 60))
        if logged is not None:
            crystal.append((logged[0], freq - logged[1]))
        elif cpu is not None and not comp:
            crystal.append((cpu, freq))
    if len(crystal) < 60:
        return None
    fit = line_fit(crystal)
    if fit is None:
        return None           # the temperature never changed: nothing to fit
    step = max(1, len(crystal) // max_points)
    return {"compensated": line is not None, "n": len(crystal),
            "points": [[round(t, 2), round(f, 4)] for t, f in crystal[::step]],
            "crystal_ppm_per_c": round(fit[0], 4), "intercept_ppm": round(fit[1], 4),
            "left_ppm_per_c": round(fit[0] + line[0], 4) if line else None}


def rough_minutes(comp, window=10, limit=0.15):
    """Minutes when the temperature chrony read was jumping about: the CPU's
    sensor read directly, rather than the steady average timeserver-tempfilter
    provides. A reading that jumps by half a degree says little about what
    the crystal was doing, so those minutes cannot be made consistent with
    the rest."""
    rough = set()
    recent = collections.deque(maxlen=window)
    previous = None
    for minute in sorted(comp):
        if previous is not None and minute - previous <= 2:
            recent.append(abs(comp[minute][0] - comp[previous][0]))
        else:
            recent.clear()
        if len(recent) >= 3 and sum(recent) / len(recent) > limit:
            rough.add(minute)
        previous = minute
    return rough


def steady_frequency(rows, comp, line):
    """(ts, frequency) for each row as chrony would have logged it had today's
    compensation been in force throughout.

    What chrony logs includes whatever compensation it applied at the time,
    so switching compensation on, or changing it, steps the record by tenths
    of a ppm although the crystal did nothing. Taking out what was applied
    and putting in what would be applied now gives one consistent record.
    Minutes when chrony was reading a jumpy temperature are left out.
    """
    if line is None:
        return [(ts, freq) for ts, freq, _cpu in rows]
    rough = rough_minutes(comp)
    out = []
    for ts, freq, _cpu in rows:
        minute = int(ts // 60)
        logged = comp.get(minute)
        if freq is None or logged is None or minute in rough:
            out.append((ts, None))
        else:
            out.append((ts, freq - logged[1] + line[1] + line[0] * logged[0]))
    return out


def stability_report(now=None):
    """Everything the page's clock stability section shows."""
    now = int(now if now is not None else time.time())
    week, days3 = 7 * 1440, 3 * 1440
    rows = [r for r in HISTORY._rows(now - week * 60,
                                     ["stratum", "pps_offset_s", "frequency_ppm", "temperature_c"])
            if r[1] == 1]                                   # minutes on GPS only
    start = now - week * 60
    phase, dropped = without_outliers(
        minute_grid([(ts, pps) for ts, _, pps, _, _ in rows], start, week))
    recent = [(ts, f, t) for ts, _, _, f, t in rows if ts >= now - days3 * 60]
    comp = read_tempcomp_log(since=now - days3 * 60)
    line = current_compensation(comp, now // 60)
    freq = minute_grid(steady_frequency(recent, comp, line), now - days3 * 60, days3)
    return {
        "minutes": sum(v is not None for v in phase),
        "left_out": dropped,
        "adev": [[tau, float(f"{dev:.4g}"), terms]
                 for tau, dev, terms in allan_deviation(phase, 60)],
        "histogram": offset_histogram(phase[-1440:]),
        "holdover": holdover_forecast(freq),
        "temperature": temperature_fit(recent, comp, line),
    }


_stability_cache = {"at": -1e9, "value": None}


def get_stability(max_age_s=600):
    """stability_report(), worked out at most every ten minutes."""
    if time.monotonic() - _stability_cache["at"] >= max_age_s:
        _stability_cache.update(at=time.monotonic(), value=stability_report())
    return _stability_cache["value"]


class SkyMap:
    """Where in the sky satellites are heard, and where they never are.

    Every minute each satellite the receiver lists is counted in a cell of a
    grid over azimuth and elevation, with whether a signal was heard and how
    strong. Over days the satellites sweep most of the sky, so cells that are
    passed through but never heard show what blocks the antenna's view.
    Counts fade with a 7-day half-life, so moving the antenna shows up within
    days. Saved to disk every 10 minutes.
    """

    AZ_STEP = 10      # degrees
    EL_STEP = 10
    HALF_LIFE_S = 7 * 86400
    GOOD_SNR = 35             # dB-Hz: a signal this strong counts in full
    SCORE_MIN_PASSES = 5000   # satellite-minutes before a score means anything
    SCORE_DAYS = 90

    def __init__(self, path=None, flush_s=600):
        self.path = path
        self.flush_s = flush_s
        self.cells = {}            # "az,el" -> [passes, heard, signal_sum, used]
        self.scores = []           # [[day's epoch, antenna score that day], ...]
        self.updated = None
        self._lock = threading.Lock()
        self._loaded = False
        self._last_flush = time.monotonic()

    def _load(self):
        self._loaded = True
        if not self.path:
            return
        try:
            with open(self.path) as f:
                data = json.load(f)
            self.cells = {k: list(v) for k, v in data.get("cells", {}).items()}
            self.scores = [list(v) for v in data.get("scores", [])]
            self.updated = data.get("updated")
        except FileNotFoundError:
            pass
        except (OSError, ValueError, AttributeError) as e:
            warn("skymap", f"sky map {self.path} unreadable, starting empty: {e}")

    def _save(self):
        if not self.path:
            return
        try:
            os.makedirs(os.path.dirname(self.path), exist_ok=True)
            tmp = self.path + ".tmp"
            with open(tmp, "w") as f:
                json.dump({"updated": self.updated, "cells": self.cells,
                           "scores": self.scores}, f)
            os.replace(tmp, self.path)
        except OSError as e:
            warn("skymap-save", f"cannot save {self.path}: {e}")

    def add(self, satellites, now=None):
        """Count one observation of the listed satellites."""
        now = time.time() if now is None else now
        with self._lock:
            if not self._loaded:
                self._load()
            if self.updated is not None and now > self.updated:
                fade = 0.5 ** ((now - self.updated) / self.HALF_LIFE_S)
                for cell in self.cells.values():
                    for i in range(4):
                        cell[i] *= fade
            self.updated = now
            for sat in satellites:
                el, az, ss = sat.get("el"), sat.get("az"), sat.get("ss") or 0
                if el is None or az is None or el < 0:
                    continue
                key = (f"{int(az % 360) // self.AZ_STEP * self.AZ_STEP},"
                       f"{min(int(el), 89) // self.EL_STEP * self.EL_STEP}")
                cell = self.cells.setdefault(key, [0.0, 0.0, 0.0, 0.0])
                cell[0] += 1
                if ss > 0:
                    cell[1] += 1
                    cell[2] += ss
                if sat.get("used"):
                    cell[3] += 1
            # Forget cells that have faded to nothing.
            for key in [k for k, c in self.cells.items() if c[0] < 0.01]:
                del self.cells[key]
            # Keep each day's antenna score, so moving the antenna shows up.
            score = self._score()
            if score is not None:
                day = int(now // 86400) * 86400
                if self.scores and self.scores[-1][0] == day:
                    self.scores[-1][1] = score
                else:
                    self.scores.append([day, score])
                    del self.scores[:-self.SCORE_DAYS]
            if time.monotonic() - self._last_flush >= self.flush_s:
                self._save()
                self._last_flush = time.monotonic()

    def flush(self):
        """Save now."""
        with self._lock:
            self._save()

    def _score(self):
        """How much of what passes overhead the antenna hears, 0 to 100.

        Of the satellite-minutes counted more than 10 degrees up (lower down
        satellites are often lost whatever the antenna), the share with a
        signal, a weak signal counting as part: 35 dB-Hz or more is full
        marks. None until there is a day's worth of counts.
        """
        passes = heard = 0.0
        for key, (count, with_signal, strength, _used) in self.cells.items():
            if int(key.split(",")[1]) < 10:
                continue
            passes += count
            heard += min(with_signal, strength / self.GOOD_SNR)
        return round(100 * heard / passes, 1) if passes >= self.SCORE_MIN_PASSES else None

    def report(self):
        """The grid for the page: one entry per cell that has seen satellites."""
        with self._lock:
            if not self._loaded:
                self._load()
            cells = []
            for key, (passes, heard, signal, used) in self.cells.items():
                az, el = (int(v) for v in key.split(","))
                cells.append({"az": az, "el": el, "passes": round(passes, 2),
                              "heard_pct": round(100 * heard / passes, 1) if passes else None,
                              "mean_snr": round(signal / heard, 1) if heard else None,
                              "used_pct": round(100 * used / passes, 1) if passes else None})
            return {"az_step": self.AZ_STEP, "el_step": self.EL_STEP,
                    "half_life_days": self.HALF_LIFE_S / 86400, "cells": cells,
                    "score": self._score(), "scores": [list(v) for v in self.scores]}


SKYMAP = SkyMap()


class SkyTrails:
    """Where each satellite has been over the last day.

    One point per satellite every two minutes: time, elevation, azimuth,
    signal, whether it was in the fix and, while the antenna's position is
    known, the point on Earth it was over. The page draws the last two hours
    as each satellite's tail and replays the whole day. Kept in memory and
    written to disk only when the service stops, to spare the SD card: a
    restart keeps the day, a power cut loses it.
    """

    KEEP_S = 24 * 3600
    TAIL_S = 2 * 3600
    SPACING_S = 110       # just under two minutes: the recorder ticks each minute

    def __init__(self, path=None):
        self.path = path
        self.trails = {}   # prn -> {"gnss": name, "points": deque of [t, el, az, ss, used, ground]}
        self._lock = threading.Lock()
        self._loaded = False

    def _load(self):
        self._loaded = True
        if not self.path:
            return
        try:
            with open(self.path) as f:
                data = json.load(f)
            for prn, trail in data.get("trails", {}).items():
                self.trails[int(prn) if prn.lstrip("-").isdigit() else prn] = {
                    "gnss": trail.get("gnss"),
                    "points": collections.deque(list(pt) for pt in trail.get("points", []))}
        except FileNotFoundError:
            pass
        except (OSError, ValueError, AttributeError, TypeError) as e:
            self.trails = {}
            warn("trails", f"satellite trails {self.path} unreadable, starting empty: {e}")

    def flush(self):
        """Save now (called when the service stops)."""
        if not self.path:
            return
        with self._lock:
            try:
                os.makedirs(os.path.dirname(self.path), exist_ok=True)
                tmp = self.path + ".tmp"
                with open(tmp, "w") as f:
                    json.dump({"trails": {str(prn): {"gnss": t["gnss"], "points": list(t["points"])}
                                          for prn, t in self.trails.items()}}, f,
                              separators=(",", ":"))
                os.replace(tmp, self.path)
            except OSError as e:
                warn("trails-save", f"cannot save {self.path}: {e}")

    def add(self, satellites, now=None):
        """Note where the listed satellites are now."""
        now = time.time() if now is None else now
        with self._lock:
            if not self._loaded:
                self._load()
            for sat in satellites:
                el, az = sat.get("el"), sat.get("az")
                if el is None or az is None or el < 0:
                    continue
                trail = self.trails.setdefault(
                    sat.get("prn"), {"gnss": sat.get("gnss"), "points": collections.deque()})
                points = trail["points"]
                if points and now - points[-1][0] < self.SPACING_S:
                    continue
                points.append([int(now), round(el), round(az), round(sat.get("ss") or 0),
                               1 if sat.get("used") else 0, sat.get("ground")])
            for prn in list(self.trails):
                points = self.trails[prn]["points"]
                while points and now - points[0][0] > self.KEEP_S:
                    points.popleft()
                if not points:
                    del self.trails[prn]

    @staticmethod
    def _ground(trail, el, az, recorded, seen_from):
        """A point's ground point as a list to append: the one recorded, or,
        for public viewers, the one seen from `seen_from` (see redact)."""
        if seen_from is None:
            return recorded or []
        return ground_from(seen_from, {"el": el, "az": az, "gnss": trail["gnss"]}) or []

    def report(self, with_ground=True, now=None, seen_from=None):
        """Each satellite's tail: [time, elevation, azimuth] and the ground
        point's lat and lon: the recorded one, the one seen from `seen_from`
        if that is given, or none without `with_ground`."""
        now = time.time() if now is None else now
        with self._lock:
            if not self._loaded:
                self._load()
            out = []
            for prn, trail in self.trails.items():
                points = [[t, el, az, *(self._ground(trail, el, az, ground, seen_from)
                                        if with_ground else [])]
                          for t, el, az, _ss, _used, ground in trail["points"]
                          if now - t <= self.TAIL_S]
                if points:
                    out.append({"prn": prn, "gnss": trail["gnss"], "points": points})
            return {"spacing_s": self.SPACING_S, "trails": out}

    def replay(self, with_ground=True, seen_from=None):
        """The whole day for the page's replay: every other point, each
        [time, elevation, azimuth, signal, in the fix] and the ground point,
        chosen as in report()."""
        with self._lock:
            if not self._loaded:
                self._load()
            return {"keep_s": self.KEEP_S, "satellites": [
                {"prn": prn, "gnss": trail["gnss"],
                 "points": [[t, el, az, ss, used,
                             *(self._ground(trail, el, az, ground, seen_from)
                               if with_ground else [])]
                            for t, el, az, ss, used, ground in list(trail["points"])[::2]]}
                for prn, trail in self.trails.items()]}


TRAILS = SkyTrails()


def _history_recorder(interval=60):
    """Add one sample a minute to HISTORY. Runs as a daemon thread."""
    while True:
        try:
            snapshot = STATUS_CACHE.get()
            HISTORY.add(history_sample(snapshot))
            gps = snapshot.get("gps", {})
            if gps.get("available"):
                SKYMAP.add(gps.get("satellites", []))
                TRAILS.add(gps.get("satellites", []))
        except Exception:  # noqa: BLE001 - the recorder must outlive any bug
            log.exception("history: could not record a sample")
        time.sleep(interval - time.time() % interval)

def metrics_text(data):
    """A status snapshot as Prometheus text: numbers only, nothing that
    identifies the site or its clients."""
    t, gps = data.get("tracking", {}), data.get("gps", {})
    stats, sync = data.get("serverstats", {}), data.get("sync") or {}
    values = [
        ("timeserver_info", "Dashboard version.", f'{{version="{__version__}"}}', 1),
        ("timeserver_health", "0 OK, 1 degraded, 2 fault.", "",
         HEALTH_CODES.get(data.get("health", {}).get("status"))),
        ("timeserver_stratum", "NTP stratum.", "", safe_int(t.get("stratum"))),
        ("timeserver_on_gps", "1 while the clock follows GPS.", "",
         None if sync.get("on_gps") is None else int(bool(sync.get("on_gps")))),
        ("timeserver_offset_seconds", "Last clock correction.", "", t.get("last_offset_s")),
        ("timeserver_rms_offset_seconds", "RMS of recent corrections.", "",
         t.get("rms_offset_s")),
        ("timeserver_error_bound_seconds", "Most the clock could be off.", "",
         sync.get("error_bound_s")),
        ("timeserver_frequency_ppm", "Frequency error chrony corrects.", "",
         t.get("frequency_ppm")),
        ("timeserver_skew_ppm", "Uncertainty of that frequency.", "", t.get("skew_ppm")),
        ("timeserver_root_delay_seconds", "Root delay.", "", t.get("root_delay_s")),
        ("timeserver_root_dispersion_seconds", "Root dispersion.", "", t.get("root_dispersion_s")),
        ("timeserver_gps_satellites_used", "Satellites in the fix.", "", gps.get("sats_used")),
        ("timeserver_gps_satellites_visible", "Satellites in view.", "", gps.get("sats_visible")),
        ("timeserver_gps_best_snr_dbhz", "Strongest signal in the fix.", "", gps.get("best_snr")),
        ("timeserver_gps_hdop", "Horizontal dilution of precision.", "", gps.get("hdop")),
        ("timeserver_cpu_temperature_celsius", "CPU temperature.", "",
         data.get("system", {}).get("temperature_c")),
        ("timeserver_ntp_packets_received_total", "NTP requests since chrony started.", "",
         safe_int(stats.get("ntp_packets_received"))),
        ("timeserver_ntp_packets_dropped_total", "NTP requests dropped.", "",
         safe_int(stats.get("ntp_packets_dropped"))),
        ("timeserver_clients", "Clients chrony has served.", "", len(data.get("clients", []))),
    ]
    lines = []
    for name, help_text, labels, value in values:
        if value is None:
            continue
        kind = "counter" if name.endswith("_total") else "gauge"
        lines += [f"# HELP {name} {help_text}", f"# TYPE {name} {kind}",
                  f"{name}{labels} {float(value):.12g}"]
    return "\n".join(lines) + "\n"


BADGE_COLOURS = {"OK": "#177a3a", "DEGRADED": "#8f6200", "FAULT": "#c62828"}


def plain_seconds(x):
    """A duration for people: "21 µs", "1.4 ms"."""
    size = abs(x)
    for limit, scale, unit in ((1e-6, 1e9, "ns"), (1e-3, 1e6, "µs"), (1, 1e3, "ms")):
        if size < limit:
            return f"{float(f'{x * scale:.2g}'):g} {unit}"
    return f"{float(f'{x:.2g}'):g} s"


def badge_svg(data):
    """A small status image for a README or another page: "time server |
    stratum 1 · ±21 µs", coloured by health."""
    status = data.get("health", {}).get("status", "FAULT")
    stratum = data.get("tracking", {}).get("stratum", "?")
    bound = (data.get("sync") or {}).get("error_bound_s")
    if status == "FAULT":
        message = "not synced"
    else:
        message = f"stratum {stratum}"
        if bound is not None:
            message += f" · ±{plain_seconds(bound)}"
    label = "time server"
    # About 6.2 px a character at this size, plus padding.
    lw, mw = round(len(label) * 6.2) + 12, round(len(message) * 6.2) + 12
    colour = BADGE_COLOURS.get(status, BADGE_COLOURS["FAULT"])
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{lw + mw}" height="20" role="img" '
        f'aria-label="{label}: {html_escape(message)}">'
        f'<title>{label}: {html_escape(message)}</title>'
        f'<rect width="{lw + mw}" height="20" rx="3" fill="#555"/>'
        f'<rect x="{lw}" width="{mw}" height="20" rx="3" fill="{colour}"/>'
        f'<rect x="{lw}" width="6" height="20" fill="{colour}"/>'
        '<g fill="#fff" text-anchor="middle" font-family="Verdana,DejaVu Sans,sans-serif" '
        'font-size="11">'
        f'<text x="{lw / 2}" y="14">{label}</text>'
        f'<text x="{lw + mw / 2}" y="14">{html_escape(message)}</text></g></svg>')


SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": (
        "default-src 'self'; "
        # Scripts only from this server: the page has no inline script.
        "script-src 'self'; "
        # 'unsafe-inline' is for style="" attributes (bar widths and the like).
        "style-src 'self' 'unsafe-inline'; "
        "img-src 'self' data:; "
        "connect-src 'self'; "
        "base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    ),
}


# ============================================================================
# The page: static/index.html plus the stylesheet and script it links to.
# All are read once at startup and kept in memory, plain and gzipped.
# ============================================================================
STATIC_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")
# The page uses the viewer's system fonts, so there are no font files.
STATIC_FILES = {
    "/static/dashboard.css": ("dashboard.css", "text/css; charset=utf-8"),
    "/static/dashboard.js": ("dashboard.js", "text/javascript; charset=utf-8"),
    # Sets the saved light/dark theme before the page is painted.
    "/static/theme.js": ("theme.js", "text/javascript; charset=utf-8"),
    # Coastlines for the satellites' world view, fetched when it is opened.
    "/static/world.json": ("world.json", "application/json"),
    # Which spacecraft is behind each satellite number, fetched when one is
    # pointed at. Made by tools/make_satellite_table.py.
    "/static/satellites.json": ("satellites.json", "application/json"),
    # The Earth by day and by night, behind the World view. Made from NASA's
    # maps by tools/make_globe_pictures.py; fetched when that view is opened.
    "/static/earth-day.jpg": ("earth-day.jpg", "image/jpeg"),
    "/static/earth-night.jpg": ("earth-night.jpg", "image/jpeg"),
    # The icon search engines and bookmarks show. An open tab swaps it for a
    # dot in the status colour.
    "/static/icon.svg": ("icon.svg", "image/svg+xml"),
}
# What a search engine shows under the page's title. {name} is the site name.
# Search engines cut it at about 155 characters.
DESCRIPTION = ("{name} is a stratum 1 NTP time server disciplined by GPS. Live accuracy, "
               "satellites in view, clock stability and how to use it.")
ASSETS = {}   # URL path -> {"body", "gzip", "type", "version"}
PAGE = {}     # {"body", "gzip"} for index.html


def detect_timezone():
    """The server's IANA time zone name (e.g. America/Los_Angeles), or UTC."""
    try:
        with open("/etc/timezone") as f:
            name = f.read().strip()
        if name:
            return name
    except OSError:
        pass
    try:
        target = os.path.realpath("/etc/localtime")
        if "/zoneinfo/" in target:
            return target.split("/zoneinfo/", 1)[1]
    except OSError:
        pass
    return "UTC"


def load_page(hostname=None, tz=None, static_dir=STATIC_DIR, site_name=None):
    """Read the page and its assets from disk into ASSETS and PAGE.

    site_name is what the browser title and search engines call the site;
    without one it is the host name.
    """
    versions = {}
    for url, (filename, content_type) in STATIC_FILES.items():
        with open(os.path.join(static_dir, filename), "rb") as f:
            body = f.read()
        # The version goes in the page's links, so a changed file gets a new
        # URL and browsers can cache each version indefinitely.
        version = hashlib.sha256(body).hexdigest()[:12]
        # A JPEG is compressed already: gzip would only cost time.
        ASSETS[url] = {"body": body, "type": content_type, "version": version,
                       "gzip": None if content_type == "image/jpeg" else gzip.compress(body, 9)}
        versions[filename] = version
    with open(os.path.join(static_dir, "index.html"), encoding="utf-8") as f:
        html = f.read()
    hostname = hostname or socket.gethostname()
    site_name = html_escape(site_name or hostname, quote=True)
    html = (html
            .replace("{description}", DESCRIPTION.format(name=site_name))
            .replace("{site_name}", site_name)
            .replace("{icon_version}", versions["icon.svg"])
            .replace("{hostname}", html_escape(hostname))
            .replace("{timezone}", html_escape(tz or detect_timezone(), quote=True))
            .replace("{version}", __version__)
            .replace("{css_version}", versions["dashboard.css"])
            .replace("{js_version}", versions["dashboard.js"])
            .replace("{theme_version}", versions["theme.js"])
            .replace("{earth_day_version}", versions["earth-day.jpg"])
            .replace("{earth_night_version}", versions["earth-night.jpg"]))
    body = html.encode()
    PAGE.update(body=body, gzip=gzip.compress(body, 9))


class Handler(BaseHTTPRequestHandler):
    """Serves the page, its assets and the JSON API, and nothing else."""
    # Drop idle or slow connections instead of tying up a thread forever.
    timeout = 15
    server_version = "chrony-dashboard"
    sys_version = ""

    def log_message(self, fmt, *args):
        """Drop the default per-request access log."""
        pass

    def _send(self, status, body, content_type, cache="no-store", extra=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        for k, v in SECURITY_HEADERS.items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_json(self, data, status=200):
        """Send `data` as a JSON response, compressed if it is large and the
        browser takes that."""
        body = json.dumps(data, default=str, separators=(",", ":")).encode()
        extra = None
        if len(body) > 2000 and "gzip" in self.headers.get("Accept-Encoding", ""):
            body = gzip.compress(body, 5)
            extra = {"Content-Encoding": "gzip", "Vary": "Accept-Encoding"}
        self._send(status, body, "application/json", extra=extra)

    def _send_compressible(self, item, content_type, cache):
        extra = {"Vary": "Accept-Encoding"}
        body = item["body"]
        if item["gzip"] is not None and "gzip" in self.headers.get("Accept-Encoding", ""):
            body = item["gzip"]
            extra["Content-Encoding"] = "gzip"
        self._send(200, body, content_type, cache=cache, extra=extra)

    def _record_visitor(self):
        try:
            record_visitor(client_ip(self.client_address[0], self.headers),
                           self.headers.get("User-Agent", "unknown"))
        except Exception:  # noqa: BLE001 - counting visitors must never fail a request
            log.exception("could not record visitor")

    def _ground_points(self):
        """Which ground points this viewer's trails carry: the recorded ones
        for a local viewer; for anyone else those seen from the antenna's
        rounded position, or none while that is unknown."""
        if viewer_is_local(self.client_address[0], self.headers):
            return {}
        try:
            gps = STATUS_CACHE.get().get("gps", {})
        except Exception:  # noqa: BLE001 - trails without ground points still draw
            log.exception("could not build the status snapshot")
            gps = {}
        near = public_position(gps.get("lat"), gps.get("lon"))
        return {"seen_from": near} if near else {"with_ground": False}

    def do_GET(self):
        """Route a request: API, page, asset, or 404."""
        url = urlsplit(self.path)
        path = url.path

        if path == "/api/status":
            # Record viewer activity on API polls (the page polls while open).
            self._record_visitor()
            try:
                data = STATUS_CACHE.get()
                if not viewer_is_local(self.client_address[0], self.headers):
                    data = redact(data)
                self.send_json(data)
            except Exception:  # noqa: BLE001 - answer 500 rather than drop the connection
                log.exception("could not build the status snapshot")
                self.send_json({"error": "internal error"}, status=500)
        elif path == "/api/health":
            # Small endpoint for monitoring and deploy checks. Always 200 with
            # the status in the body; with ?strict=1 the HTTP status itself
            # says it (503 unless OK), for monitors that only look at that.
            try:
                d = STATUS_CACHE.get()
                healthy = d["health"]["status"] == "OK"
                strict = parse_qs(url.query).get("strict", ["0"])[0] not in ("", "0")
                self.send_json({"status": d["health"]["status"],
                                "issues": d["health"]["issues"],
                                "reference_id": d["tracking"]["reference_id"],
                                "version": __version__},
                               status=503 if strict and not healthy else 200)
            except Exception:  # noqa: BLE001 - see above
                log.exception("could not build the health report")
                self.send_json({"status": "ERROR"}, status=500)
        elif path == "/api/skymap":
            self.send_json(SKYMAP.report())
        elif path == "/api/trails":
            self.send_json(TRAILS.report(**self._ground_points()))
        elif path == "/api/replay":
            self.send_json(TRAILS.replay(**self._ground_points()))
        elif path == "/api/stability":
            try:
                self.send_json(get_stability())
            except Exception:  # noqa: BLE001 - answer 500 rather than drop the connection
                log.exception("could not work out the stability report")
                self.send_json({"error": "internal error"}, status=500)
        elif path in ("/metrics", "/badge.svg"):
            try:
                data = STATUS_CACHE.get()
            except Exception:  # noqa: BLE001 - see above
                log.exception("could not build the status snapshot")
                self.send_json({"error": "internal error"}, status=500)
                return
            if path == "/metrics":
                self._send(200, metrics_text(data).encode(),
                           "text/plain; version=0.0.4; charset=utf-8")
            else:
                self._send(200, badge_svg(data).encode(), "image/svg+xml; charset=utf-8",
                           cache="max-age=60")
        elif path == "/api/time":
            # The server's clock, read as late as possible before answering,
            # for the page to work out how far the viewer's clock is off.
            self.send_json({"now": time.time()})
        elif path == "/api/history":
            name = parse_qs(url.query).get("range", ["24h"])[0]
            if name not in HISTORY_RANGES:
                self.send_json({"error": f"range must be one of {', '.join(HISTORY_RANGES)}"},
                               status=400)
                return
            cached = _history_cache.get(name)
            if cached is None or time.monotonic() - cached[0] >= 60:
                seconds = HISTORY_RANGES[name]
                cached = (time.monotonic(), dict(HISTORY.query(seconds),
                                                 summary=HISTORY.summary(seconds),
                                                 ageing=HISTORY.ageing()))
                _history_cache[name] = cached
            self.send_json(dict(cached[1], range=name))
        elif path in ("/", "/index.html"):
            self._record_visitor()
            self._send_compressible(PAGE, "text/html; charset=utf-8", "no-store")
        elif path in ASSETS:
            asset = ASSETS[path]
            # Only the URL the page links to (with its version) is cacheable
            # for good; anything else must be revalidated.
            current = parse_qs(url.query).get("v", [""])[0] == asset["version"]
            self._send_compressible(
                asset, asset["type"],
                "public, max-age=31536000, immutable" if current else "no-cache")
        else:
            self._send(404, b"not found\n", "text/plain; charset=utf-8")

    def do_HEAD(self):
        """Answer HEAD like GET; _send leaves the body out."""
        self.do_GET()


class DashboardServer(ThreadingHTTPServer):
    """One thread per request; daemon threads, so shutdown never waits on a client."""
    daemon_threads = True
    allow_reuse_address = True


def _stop_on_sigterm(signum, frame):
    raise KeyboardInterrupt


def main():
    """Parse the command line and serve until interrupted."""
    parser = argparse.ArgumentParser(description="Chrony GPS Dashboard")
    parser.add_argument("--version", action="version", version=__version__)
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--bind", default="0.0.0.0")
    parser.add_argument("--pps-refid", default="PPS",
                        help="refid of the PPS refclock in chrony.conf (default: PPS)")
    parser.add_argument("--cache-ttl", type=float, default=2.0,
                        help="seconds to reuse one data snapshot across viewers (default: 2)")
    parser.add_argument("--trusted-proxy", action="append", default=[], metavar="IP",
                        help="reverse proxy whose X-Real-IP header gives the real "
                             "visitor address (repeatable)")
    parser.add_argument("--state-dir", default=VISITOR_DATA_DIR, metavar="DIR",
                        help="where visitor counts and history are kept "
                             f"(default: {VISITOR_DATA_DIR})")
    parser.add_argument("--ntp-name", metavar="NAME",
                        help="the name or address clients should use for this NTP "
                             "server, shown on the page with setup lines "
                             "(default: viewers on the local network see its IP address)")
    parser.add_argument("--site-name", metavar="NAME",
                        help="what the browser title and search engines call this "
                             "site, such as its public web address "
                             "(default: --ntp-name, else the host name)")
    parser.add_argument("--timezone", metavar="NAME",
                        help="IANA time zone for the header clock "
                             "(default: this server's, e.g. America/Los_Angeles)")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    CONFIG["pps_refid"] = args.pps_refid
    CONFIG["ntp_name"] = args.ntp_name
    STATUS_CACHE.ttl = args.cache_ttl
    TRUSTED_PROXIES.update(args.trusted_proxy)
    VISITORS.path = os.path.join(args.state_dir, os.path.basename(VISITOR_FILE))
    HISTORY.path = os.path.join(args.state_dir, os.path.basename(HISTORY_FILE))
    SKYMAP.path = os.path.join(args.state_dir, "skymap.json")
    TRAILS.path = os.path.join(args.state_dir, "trails.json")
    load_page(tz=args.timezone, site_name=args.site_name or args.ntp_name)
    # Before the GPS monitor's first look, which keeps this start if the fix
    # is still there and drops it if not.
    found = restore_fix_since(HISTORY)
    if found:
        log.info("GPS fix held since %s%s, from the history",
                 "" if found[1] else "at least ",
                 datetime.fromtimestamp(found[0], tz=UTC).strftime("%Y-%m-%d %H:%M UTC"))
    threading.Thread(target=_gps_monitor, name="gps-monitor", daemon=True).start()
    threading.Thread(target=_history_recorder, name="history", daemon=True).start()
    threading.Thread(target=_pps_poller, name="pps", daemon=True).start()
    # systemd stops the service with SIGTERM: leave serve_forever the same
    # way as Ctrl-C, so pending history is written below.
    signal.signal(signal.SIGTERM, _stop_on_sigterm)

    server = DashboardServer((args.bind, args.port), Handler)
    log.info("listening on http://%s:%s", args.bind, args.port)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        log.info("stopping")
    finally:
        HISTORY.flush()
        SKYMAP.flush()
        TRAILS.flush()


if __name__ == "__main__":
    main()
