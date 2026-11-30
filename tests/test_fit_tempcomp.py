"""Tests for tools/fit_tempcomp.py using synthetic logs with a known answer."""

import importlib.util
import math
import random
import unittest
from datetime import datetime, UTC
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
_spec = importlib.util.spec_from_file_location(
    "fit_tempcomp", ROOT / "tools" / "fit_tempcomp.py")
ft = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ft)

START = datetime(2026, 11, 26, 5, 0, 0, tzinfo=UTC).timestamp()


def stamp(t):
    return datetime.fromtimestamp(t, tz=UTC).strftime("%Y-%m-%d %H:%M:%S")


def make_logs(hours, slope_per_mc, curve=0.0, swing_mc=4000, noise=0.004, seed=1,
              comp_from_hour=None, comp_k1=0.0):
    """Daily temperature cycle; frequency = 9.8 + slope*(T-40000) + curve*(T-40000)^2.

    From `comp_from_hour` on, chrony applies tempcomp with slope `comp_k1`
    around 40000: it logs the compensation, and tracking.log's frequency
    carries it on top of the crystal's.
    """
    rng = random.Random(seed)
    temp_lines, track_lines = [], []

    def temp_at(t):
        return 40000 + swing_mc * math.sin(2 * math.pi * (t - START) / 86400)

    def comp_at(t):
        if comp_from_hour is None or t < START + comp_from_hour * 3600:
            return 0.0
        return comp_k1 * (temp_at(t) - 40000)

    for i in range(int(hours * 120)):          # every 30 s
        t = START + i * 30
        temp_lines.append(f"{stamp(t)}  {temp_at(t):.4e}  {comp_at(t):.4e}")
    for i in range(int(hours * 225)):          # every 16 s
        t = START + i * 16
        d = temp_at(t) - 40000
        f = 9.8 + slope_per_mc * d + curve * d * d + comp_at(t) + rng.gauss(0, noise)
        track_lines.append(
            f"{stamp(t)} PPS              1 {f:10.3f}      0.020  1.0e-07 N  1  "
            "1.0e-07 -1.0e-11  1.0e-09  9.0e-06  2.6e-05")
    return temp_lines, track_lines


class FitTests(unittest.TestCase):
    def test_compensation_already_applied_is_taken_out(self):
        # Half the log is with compensation on (and a deliberately poor
        # coefficient): the fit must still be of the crystal itself, the same
        # as from logs with no compensation at all.
        plain = make_logs(96, slope_per_mc=-1.4e-4)
        mixed = make_logs(96, slope_per_mc=-1.4e-4, comp_from_hour=48, comp_k1=1.0e-4)
        a = ft.fit(ft.parse_tempcomp(plain[0]), ft.parse_tracking(plain[1]))
        b = ft.fit(ft.parse_tempcomp(mixed[0]), ft.parse_tracking(mixed[1]))
        self.assertEqual(b["problems"], [])
        self.assertAlmostEqual(b["k1"], 1.4e-4, delta=4e-6)
        self.assertAlmostEqual(b["k1"], a["k1"], delta=2e-6)
        self.assertGreater(b["r2"], 0.98)

    def test_recovers_linear_slope_with_opposite_sign(self):
        temps, tracks = make_logs(72, slope_per_mc=-8e-5)   # -0.08 ppm per C
        result = ft.fit(ft.parse_tempcomp(temps), ft.parse_tracking(tracks))
        self.assertEqual(result["problems"], [])
        self.assertEqual(result["model"], "linear")
        # The crystal slows as it warms, so compensation must speed it up.
        self.assertAlmostEqual(result["k1"], 8e-5, delta=4e-6)
        self.assertEqual(result["k2"], 0.0)
        self.assertGreater(result["r2"], 0.95)
        self.assertLess(result["resid_sd"], result["freq_sd"] / 5)
        self.assertIn("tempcomp /run/timeserver-temp/temperature 30 ", result["line"])

    def test_uses_a_curve_when_the_data_has_one(self):
        temps, tracks = make_logs(72, slope_per_mc=-5e-5, curve=1.5e-8)
        result = ft.fit(ft.parse_tempcomp(temps), ft.parse_tracking(tracks))
        self.assertEqual(result["model"], "quadratic")
        self.assertAlmostEqual(result["k2"], -1.5e-8, delta=3e-9)

    def test_refuses_too_little_data(self):
        temps, tracks = make_logs(6, slope_per_mc=-8e-5)
        result = ft.fit(ft.parse_tempcomp(temps), ft.parse_tracking(tracks))
        self.assertTrue(any("h of data" in p for p in result["problems"]))

    def test_refuses_when_temperature_does_not_explain_frequency(self):
        temps, tracks = make_logs(72, slope_per_mc=0.0, noise=0.05)
        result = ft.fit(ft.parse_tempcomp(temps), ft.parse_tracking(tracks))
        self.assertTrue(any("explains only" in p for p in result["problems"]))

    def test_refuses_flat_temperature(self):
        temps, tracks = make_logs(72, slope_per_mc=-8e-5, swing_mc=300)
        result = ft.fit(ft.parse_tempcomp(temps), ft.parse_tracking(tracks))
        self.assertTrue(any("temperature only varied" in p for p in result["problems"]))

    def test_few_minutes_cannot_be_fitted(self):
        temps, tracks = make_logs(0.1, slope_per_mc=-8e-5)
        with self.assertRaises(ValueError):
            ft.fit(ft.parse_tempcomp(temps), ft.parse_tracking(tracks))

    def test_ignores_other_sources_and_settling_after_restart(self):
        rows = ft.parse_tracking([
            "2026-11-26 05:00:00 162.159.200.1    3      9.000      0.020  1.0e-07 N  1",
            "2026-11-26 05:00:16 PPS              1      9.800      0.020  1.0e-07 N  1",
            "===========================================",
        ])
        self.assertEqual(len(rows), 1)
        freqs = [(START + i * 16, 9.8) for i in range(100)]          # 26 minutes
        freqs += [(START + 5000 + i * 16, 9.8) for i in range(100)]  # after a restart
        kept = ft.drop_after_restarts(freqs)
        self.assertTrue(all(t - START >= ft.SETTLE_S for t, _ in kept))
        self.assertFalse(any(5000 <= t - START < 5000 + ft.SETTLE_S for t, _ in kept))


if __name__ == "__main__":
    unittest.main()
