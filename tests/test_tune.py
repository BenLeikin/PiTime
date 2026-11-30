"""Tests for the GPS pulse-rate part of usr/local/sbin/timeserver-tune: the
bytes sent to the GPS, and that the rate follows chrony.conf."""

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


if __name__ == "__main__":
    unittest.main()
