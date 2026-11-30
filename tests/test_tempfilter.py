"""Tests for usr/local/sbin/timeserver-tempfilter: the smoothing that turns the
Pi's jittery temperature sensor into something chrony's tempcomp can use."""

import importlib.machinery
import importlib.util
import random
import statistics
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
_path = str(ROOT / "usr" / "local" / "sbin" / "timeserver-tempfilter")
_loader = importlib.machinery.SourceFileLoader("timeserver_tempfilter", _path)
_spec = importlib.util.spec_from_loader("timeserver_tempfilter", _loader)
tf = importlib.util.module_from_spec(_spec)
_loader.exec_module(tf)

STEP = 487          # the sensor's resolution, millidegrees


def sensor(true_mc, rng):
    """What the Pi's sensor reports: a degree of jitter, rounded to its step."""
    return round((true_mc + rng.gauss(0, 600)) / STEP) * STEP


class SmootherTests(unittest.TestCase):
    def test_first_values_are_a_plain_mean(self):
        s = tf.Smoother(tau=300)
        self.assertEqual(s.add(48000), 48000)
        self.assertEqual(s.add(50000), 49000)
        self.assertAlmostEqual(s.add(49000), 49000)

    def test_jitter_is_averaged_well_below_one_sensor_step(self):
        rng = random.Random(7)
        s = tf.Smoother(tau=300)
        out = [s.add(sensor(48900, rng)) for _ in range(3600)]
        settled = out[900:]
        self.assertAlmostEqual(statistics.mean(settled), 48900, delta=60)
        # Raw readings spread by more than a step; smoothed, by a small
        # fraction of one (0.141 ppm/C * 0.06 C is under 0.01 ppm).
        self.assertLess(statistics.pstdev(settled), 60)

    def test_follows_a_real_temperature_change_within_minutes(self):
        rng = random.Random(3)
        s = tf.Smoother(tau=300)
        for _ in range(1800):
            s.add(sensor(45000, rng))
        for _ in range(1500):                 # five time constants later
            value = s.add(sensor(50000, rng))
        self.assertAlmostEqual(value, 50000, delta=150)

    def test_time_constant_respects_the_reading_interval(self):
        fast, slow = tf.Smoother(tau=300), tf.Smoother(tau=300)
        for _ in range(600):
            fast.add(40000, dt=1.0)
        for _ in range(60):
            slow.add(40000, dt=10.0)
        for _ in range(300):
            fast.add(50000, dt=1.0)
        for _ in range(30):
            slow.add(50000, dt=10.0)
        # After one time constant both are about 63% of the way.
        self.assertAlmostEqual(fast.value, 46321, delta=100)
        self.assertAlmostEqual(slow.value, fast.value, delta=250)


class FileTests(unittest.TestCase):
    def test_read_sensor_tolerates_missing_and_garbled_files(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "temp"
            self.assertIsNone(tf.read_sensor(str(path)))
            path.write_text("not a number\n")
            self.assertIsNone(tf.read_sensor(str(path)))
            path.write_text("48686\n")
            self.assertEqual(tf.read_sensor(str(path)), 48686.0)

    def test_write_replaces_the_file_whole_in_chrony_format(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "temperature"
            tf.write_atomic(str(path), 48912.3456)
            self.assertEqual(path.read_text(), "48912.3\n")
            tf.write_atomic(str(path), 49000)
            self.assertEqual(path.read_text(), "49000.0\n")
            self.assertEqual([p.name for p in Path(d).iterdir()], ["temperature"])


class ConfigTests(unittest.TestCase):
    def test_chrony_reads_the_smoothed_file_the_service_writes(self):
        conf = (ROOT / "etc" / "chrony" / "chrony.conf").read_text()
        line = next(ln for ln in conf.splitlines() if ln.startswith("tempcomp "))
        self.assertEqual(line.split()[1], tf.OUTPUT)
        unit = (ROOT / "systemd" / "timeserver-tempfilter.service").read_text()
        self.assertIn("RuntimeDirectory=" + Path(tf.OUTPUT).parent.name, unit)
        self.assertIn("Before=chrony.service", unit)


if __name__ == "__main__":
    unittest.main()
