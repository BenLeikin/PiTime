"""Tests for the GPS part of usr/local/sbin/timeserver-tune: the bytes sent to
the GPS, that the pulse rate follows chrony.conf, and that the serial speed
follows gpsd's settings."""

import os
import struct
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "usr" / "local" / "sbin" / "timeserver-tune"

# What ubxtool -p CFG-TP5 prints for the GT-U7 as shipped: one 100 ms pulse a second.
REPORT = """UBX-CFG-TP5:
  tpIdx 0 version 0 reserved1 0
  antCableDelay 50 rfGroupDelay 0 freqPeriod 1000000 freqPeriodLock 1000000
  pulseLenRatio 0 pulseLenRatioLock 100000 userConfigDelay 0
  flags xf7
"""


def tune(snippet, **env):
    """Run a line of shell with the script's functions defined, nothing applied."""
    result = subprocess.run(
        ["bash", "-c", f'source "{SCRIPT}"; {snippet}'],
        capture_output=True, text=True, check=False,
        env={**os.environ, "TIMESERVER_TUNE_LIBRARY": "1", "REPORT": REPORT, **env})
    return result.returncode, result.stdout.strip()


def decode(command):
    """The fields of a "06,31,..." CFG-TP5 command for ubxtool -c."""
    raw = bytes(int(b, 16) for b in command.split(","))
    names = ("tpIdx", "version", "reserved", "antCableDelay", "rfGroupDelay", "freqPeriod",
             "freqPeriodLock", "pulseLenRatio", "pulseLenRatioLock", "userConfigDelay", "flags")
    return raw[:2], dict(zip(names, struct.unpack("<BBHhhIIIIiI", raw[2:]), strict=True))


class PulseRateTests(unittest.TestCase):
    def test_ten_a_second_changes_only_the_locked_period_and_length(self):
        code, out = tune('tp5_command "$REPORT" 10')
        self.assertEqual(code, 0)
        header, f = decode(out)
        self.assertEqual(header, b"\x06\x31")
        self.assertEqual(f["freqPeriodLock"], 100_000)        # microseconds
        self.assertEqual(f["pulseLenRatioLock"], 10_000)      # a tenth of it
        # Everything else as the GPS reported it, including no pulse without a fix.
        self.assertEqual((f["freqPeriod"], f["pulseLenRatio"]), (1_000_000, 0))
        self.assertEqual((f["antCableDelay"], f["rfGroupDelay"], f["userConfigDelay"]), (50, 0, 0))
        self.assertEqual(f["flags"], 0xF7)

    def test_one_a_second_reproduces_the_factory_setting(self):
        _, out = tune('tp5_command "$REPORT" 1')
        _, f = decode(out)
        self.assertEqual((f["freqPeriodLock"], f["pulseLenRatioLock"]), (1_000_000, 100_000))

    def test_negative_delays_survive(self):
        report = REPORT.replace("antCableDelay 50", "antCableDelay -20")
        _, out = tune('tp5_command "$REPORT" 5', REPORT=report)
        _, f = decode(out)
        self.assertEqual(f["antCableDelay"], -20)
        self.assertEqual(f["freqPeriodLock"], 200_000)

    def test_a_module_counting_in_hz_is_left_alone(self):
        code, out = tune('tp5_command "$REPORT" 10', REPORT=REPORT.replace("xf7", "xff"))
        self.assertNotEqual(code, 0)
        self.assertEqual(out, "")

    def test_an_unreadable_report_is_refused(self):
        code, _ = tune('tp5_command "" 10')
        self.assertNotEqual(code, 0)

    def test_rate_follows_chrony_conf(self):
        with tempfile.TemporaryDirectory() as d:
            conf = Path(d) / "chrony.conf"
            conf.write_text("refclock SHM 0 refid NMEA noselect\n"
                            "refclock PPS /dev/pps0 refid PPS lock NMEA rate 10 dpoll -4\n")
            self.assertEqual(tune("pps_rate_wanted", CHRONY_CONF=str(conf)), (0, "10"))
            conf.write_text("refclock PPS /dev/pps0 refid PPS lock NMEA prefer\n")
            self.assertEqual(tune("pps_rate_wanted", CHRONY_CONF=str(conf)), (0, "1"))
            self.assertEqual(tune("pps_rate_wanted", CHRONY_CONF=str(conf), GPS_PPS_HZ="5"),
                             (0, "5"))
            self.assertEqual(tune("pps_rate_wanted", CHRONY_CONF=str(Path(d) / "none")), (0, "1"))

    def test_the_repo_config_asks_for_a_rate_the_script_supports(self):
        _, rate = tune("pps_rate_wanted", CHRONY_CONF=str(ROOT / "etc/chrony/chrony.conf"))
        self.assertIn(rate, {"1", "2", "4", "5", "8", "10"})
        line = next(ln for ln in (ROOT / "etc/chrony/chrony.conf").read_text().splitlines()
                    if ln.startswith("refclock PPS"))
        words = line.split()
        if rate != "1":
            # chrony reads the pulse device 2^-dpoll times a second: that must
            # outpace the pulses, and the NMEA sample each pulse is numbered
            # by arrives only once a second.
            self.assertGreater(2 ** -int(words[words.index("dpoll") + 1]), int(rate))
            self.assertGreaterEqual(int(words[words.index("maxlockage") + 1]), 2 * int(rate))


def checksum(body):
    """The two UBX checksum bytes for a message body (class, id, length, payload)."""
    a = b = 0
    for byte in body:
        a = (a + byte) & 255
        b = (b + a) & 255
    return bytes((a, b))


class SerialSpeedTests(unittest.TestCase):
    def test_the_speed_message_is_a_valid_port_setting(self):
        for speed in (9600, 38400, 115200):
            result = subprocess.run(
                ["bash", "-c", f'source "{SCRIPT}"; printf "$(prt_message {speed})"'],
                capture_output=True, check=True,
                env={**os.environ, "TIMESERVER_TUNE_LIBRARY": "1"})
            raw = result.stdout
            self.assertEqual(raw[:6], bytes.fromhex("b56206001400"))      # CFG-PRT, 20 bytes
            port, _, _, mode, baud, protocols_in, protocols_out, _, _ = struct.unpack(
                "<BBHIIHHHH", raw[6:26])
            self.assertEqual((port, mode, baud), (1, 0x8D0, speed))        # UART 1, 8N1
            self.assertEqual(protocols_in & 1, 1)                          # still takes UBX
            self.assertEqual(protocols_out & 3, 3)                         # sends UBX and NMEA
            self.assertEqual(raw[26:], checksum(raw[2:26]))
        # The message u-blox's own tool sends for 115200.
        self.assertTrue(raw.hex().endswith("c07e"))

    def test_speed_follows_gpsd_settings(self):
        with tempfile.TemporaryDirectory() as d:
            defaults = Path(d) / "gpsd"
            defaults.write_text('DEVICES="/dev/serial0"\nGPSD_OPTIONS="-n -G -s 38400"\n')
            self.assertEqual(tune("gps_speed_wanted", GPSD_DEFAULTS=str(defaults)), (0, "38400"))
            self.assertEqual(
                tune("gps_speed_wanted", GPSD_DEFAULTS=str(defaults), GPS_BAUD="9600"),
                (0, "9600"))
            defaults.write_text('GPSD_OPTIONS="--speed=57600 -n"\n')
            self.assertEqual(tune("gps_speed_wanted", GPSD_DEFAULTS=str(defaults)), (0, "57600"))
            defaults.write_text('GPSD_OPTIONS="-n -G"\n')
            self.assertEqual(tune("gps_speed_wanted", GPSD_DEFAULTS=str(defaults)), (0, "115200"))
            self.assertEqual(
                tune("gps_speed_wanted", GPSD_DEFAULTS=str(Path(d) / "none")), (0, "115200"))

    def test_the_repo_tells_gpsd_the_speed_chrony_was_measured_at(self):
        # gpsd's own search for the speed failed after a reboot (2 Dec 2026),
        # so the repo's settings must give it one; chrony.conf's NMEA offset
        # is the delay measured at 115200.
        self.assertEqual(
            tune("gps_speed_wanted", GPSD_DEFAULTS=str(ROOT / "etc/default/gpsd"), GPS_BAUD=""),
            (0, "115200"))
        self.assertIn("-s 115200", (ROOT / "etc/default/gpsd").read_text())
        self.assertIn("115200 baud", (ROOT / "etc/chrony/chrony.conf").read_text())

    def test_sending_the_speed_frees_the_port_and_tries_the_other_speeds(self):
        with tempfile.TemporaryDirectory() as d:
            log, device, tools = Path(d) / "log", Path(d) / "serial", Path(d) / "bin"
            tools.mkdir()
            for name in ("systemctl", "stty"):
                (tools / name).write_text(f'#!/bin/sh\necho "{name} $*" >> "{log}"\n')
                (tools / name).chmod(0o755)
            (tools / "sleep").write_text("#!/bin/sh\n")
            (tools / "sleep").chmod(0o755)
            code, _ = tune(f'send_gps_speed 115200 "{device}"',
                           PATH=f'{tools}:{os.environ["PATH"]}')
            self.assertEqual(code, 0)
            calls = log.read_text().splitlines()
            self.assertEqual(calls[0], "systemctl stop gpsd.socket gpsd.service")
            self.assertEqual(calls[-1], "systemctl start gpsd.socket gpsd.service")
            speeds = [line.split()[4] for line in calls[1:-1]]
            self.assertEqual(speeds[0], "9600")            # the factory speed first
            self.assertIn("38400", speeds)                 # a u-blox 9's factory speed
            self.assertNotIn("115200", speeds)             # no point at the speed asked for
            self.assertEqual(device.read_bytes().hex()[-4:], "c07e")


if __name__ == "__main__":
    unittest.main()
