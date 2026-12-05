"""Tests for usr/local/sbin/timeserver-selfcheck: what it calls a problem, which
repair it picks, and how slowly it acts."""

import importlib.machinery
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
_path = str(ROOT / "usr" / "local" / "sbin" / "timeserver-selfcheck")
_loader = importlib.machinery.SourceFileLoader("timeserver_selfcheck", _path)
_spec = importlib.util.spec_from_loader("timeserver_selfcheck", _loader)
sc = importlib.util.module_from_spec(_spec)
_loader.exec_module(sc)


def healthy(**changes):
    """What gather() finds on a working server, with some of it changed."""
    facts = {
        "services": {"chrony.service": "active", "gpsd.service": "active",
                     "chrony-webpage.service": "active",
                     "timeserver-tempfilter.service": "active"},
        "tune": "active", "tune_wanted": True,
        "gps": {"answers": True, "recognised": True, "mode": 3},
        "pulses_expected": 10, "pulses_seen": 10,
        "chrony": {"answers": True, "has_pps": True, "on_pps": True},
        "dashboard": True, "throttled": 0, "disk_free": 0.6,
    }
    for key, value in changes.items():
        if isinstance(value, dict) and isinstance(facts.get(key), dict):
            facts[key] = {**facts[key], **value}
        else:
            facts[key] = value
    return facts


def found(**changes):
    return {p["key"]: p["repair"] for p in sc.diagnose(healthy(**changes))}


class DiagnoseTests(unittest.TestCase):
    def test_a_working_server_has_no_problems(self):
        self.assertEqual(sc.diagnose(healthy()), [])

    def test_a_stopped_service_is_restarted(self):
        self.assertEqual(found(services={"chrony.service": "failed"}),
                         {"stopped:chrony.service": "chrony.service"})
        self.assertEqual(found(services={"chrony-webpage.service": "inactive"}),
                         {"stopped:chrony-webpage.service": "chrony-webpage.service"})

    def test_a_service_still_starting_is_left_alone(self):
        self.assertEqual(found(services={"gpsd.service": "activating"}), {})

    def test_a_gps_gpsd_cannot_hear_gets_the_boot_tuning_again(self):
        # 2 Dec 2026: gpsd sat at the wrong serial speed and the tuning had failed.
        problems = found(gps={"recognised": False, "mode": None}, tune="failed",
                         chrony={"on_pps": False})
        self.assertEqual(problems, {"gps-unseen": "retune", "tune-failed": "retune"})

    def test_nothing_is_done_about_the_gps_while_the_tuning_is_still_running(self):
        self.assertEqual(found(gps={"recognised": False, "mode": None}, tune="activating",
                               chrony={"on_pps": False}), {})

    def test_no_fix_is_only_reported(self):
        self.assertEqual(found(gps={"mode": 1}, chrony={"on_pps": False}), {"no-fix": None})

    def test_a_gps_back_at_its_own_pulse_rate_gets_the_tuning(self):
        self.assertEqual(found(pulses_seen=1, chrony={"on_pps": False}),
                         {"pulse-rate": "retune"})

    def test_chrony_is_stopped_while_a_faster_gps_is_slowed(self):
        self.assertEqual(found(pulses_expected=1), {"pulse-rate": "retune-chrony-stopped"})
        names = [" ".join(c) for c in sc.commands("retune-chrony-stopped")]
        self.assertEqual(names, ["systemctl stop chrony.service",
                                 "systemctl restart timeserver-tune.service",
                                 "systemctl start chrony.service"])

    def test_missing_pulses_are_only_reported(self):
        self.assertEqual(found(pulses_seen=0, chrony={"on_pps": False}), {"no-pulses": None})

    def test_chrony_off_the_pulses_with_everything_else_fine_is_restarted(self):
        self.assertEqual(found(chrony={"on_pps": False}), {"not-on-pps": "chrony.service"})

    def test_chrony_is_not_blamed_when_the_gps_is_the_problem(self):
        for change in ({"gps": {"mode": 0}}, {"pulses_seen": 1},
                       {"gps": {"recognised": False}}):
            self.assertNotIn("not-on-pps", found(chrony={"on_pps": False}, **change))

    def test_a_server_without_pps_is_not_told_to_use_it(self):
        self.assertEqual(found(chrony={"has_pps": False, "on_pps": False},
                               pulses_expected=None, pulses_seen=None), {})

    def test_silent_chrony_and_dashboard_are_restarted(self):
        self.assertEqual(found(chrony={"answers": False, "has_pps": False, "on_pps": False}),
                         {"chrony-silent": "chrony.service"})
        self.assertEqual(found(dashboard=False),
                         {"dashboard-silent": "chrony-webpage.service"})

    def test_power_and_disk_are_only_reported(self):
        self.assertEqual(found(throttled=0x50005, disk_free=0.02),
                         {"under-voltage": None, "disk-full": None})
        # Bit 16 alone says it happened once since boot, not that it is happening.
        self.assertEqual(found(throttled=0x50000), {})

    def test_no_repair_reboots_or_edits_anything(self):
        repairs = {p["repair"] for change in (
            {"services": {"chrony.service": "failed"}}, {"tune": "failed"},
            {"pulses_seen": 1}, {"pulses_expected": 1}, {"dashboard": False},
            {"chrony": {"on_pps": False}}) for p in sc.diagnose(healthy(**change))}
        for repair in repairs:
            for command in sc.commands(repair):
                self.assertEqual(command[0], "systemctl")
                self.assertIn(command[1], {"start", "stop", "restart"})


class DecideTests(unittest.TestCase):
    def runs(self, facts_per_run, minutes=5):
        """decide() over runs five minutes apart: the repairs and lines of each."""
        state, out = {}, []
        for i, facts in enumerate(facts_per_run):
            lines, repairs = sc.decide(sc.diagnose(facts), state, 1000.0 + i * minutes * 60)
            out.append((repairs, lines))
        return out

    def test_nothing_wrong_means_nothing_done_and_nothing_logged(self):
        self.assertEqual(self.runs([healthy()] * 3), [([], [])] * 3)

    def test_a_stopped_service_is_started_on_the_first_sighting(self):
        (repairs, lines), = self.runs([healthy(services={"gpsd.service": "failed"})])
        self.assertEqual(repairs, ["gpsd.service"])
        self.assertEqual(lines, ["problem: gpsd.service is not running (failed)"])

    def test_an_unseen_gps_must_last_two_runs(self):
        lost = healthy(gps={"recognised": False, "mode": None}, chrony={"on_pps": False})
        first, second = self.runs([lost, lost])
        self.assertEqual(first[0], [])
        self.assertEqual(second[0], ["retune"])
        self.assertEqual(second[1], [])          # the problem was logged once, on the first run

    def test_chrony_gets_half_an_hour_to_return_to_the_pulses(self):
        off = healthy(chrony={"on_pps": False})
        out = self.runs([off] * 6)
        self.assertEqual([repairs for repairs, _ in out], [[]] * 5 + [["chrony.service"]])

    def test_one_tuning_run_covers_every_problem_that_needs_it(self):
        both = healthy(gps={"recognised": False, "mode": None}, tune="failed",
                       chrony={"on_pps": False})
        self.assertEqual(self.runs([both])[0][0], ["retune"])

    def test_recovery_is_logged_once(self):
        lost = healthy(services={"chrony.service": "failed"})
        out = self.runs([lost, healthy(), healthy()])
        self.assertEqual(out[1][1], ["recovered: chrony.service is not running (failed)"])
        self.assertEqual(out[2], ([], []))

    def test_a_repair_is_not_repeated_within_ten_minutes(self):
        lost = healthy(services={"chrony.service": "failed"})
        out = self.runs([lost] * 4)
        self.assertEqual([repairs for repairs, _ in out],
                         [["chrony.service"], [], ["chrony.service"], []])

    def test_three_tries_then_it_gives_up_and_says_so_once(self):
        lost = healthy(services={"chrony.service": "failed"})
        out = self.runs([lost] * 12)
        self.assertEqual(sum(len(repairs) for repairs, _ in out), 3)
        giving_up = [line for _, lines in out for line in lines if line.startswith("giving up")]
        self.assertEqual(len(giving_up), 1)
        self.assertIn("restarting chrony.service", giving_up[0])

    def test_it_tries_again_six_hours_later(self):
        lost = healthy(services={"chrony.service": "failed"})
        out = self.runs([lost] * 9, minutes=60)
        tried = [i for i, (repairs, _) in enumerate(out) if repairs]
        self.assertEqual(tried, [0, 1, 2, 6, 7, 8])

    def test_what_only_a_person_can_repair_is_said_once_and_left(self):
        dark = healthy(gps={"mode": 1}, chrony={"on_pps": False})
        out = self.runs([dark] * 3)
        self.assertEqual([repairs for repairs, _ in out], [[], [], []])
        said = "problem: the GPS has no fix (sky view, antenna, cable?) - nothing I can repair"
        self.assertEqual(out[0][1], [said])
        self.assertEqual(out[1][1], [])

    def test_the_state_survives_being_written_and_read(self):
        state = {}
        sc.decide(sc.diagnose(healthy(dashboard=False)), state, 1000.0)
        with tempfile.TemporaryDirectory() as d:
            path = str(Path(d) / "run" / "state.json")
            sc.save_state(path, state)
            self.assertEqual(sc.load_state(path), json.loads(json.dumps(state)))
            self.assertEqual(sc.load_state(str(Path(d) / "none.json")), {})


class ReadingTests(unittest.TestCase):
    def test_pulses_expected_follows_chrony_conf(self):
        conf = (ROOT / "etc/chrony/chrony.conf").read_text()
        self.assertEqual(sc.pulses_expected(conf), 10)
        self.assertEqual(sc.pulses_expected("refclock PPS /dev/pps0 lock NMEA prefer\n"), 1)
        self.assertIsNone(sc.pulses_expected("pool 2.pool.ntp.org iburst\n"))

    def test_pulse_counter(self):
        self.assertEqual(sc.pulse_count("1796261802.000934716#4892\n"), 4892)
        self.assertIsNone(sc.pulse_count(""))

    def test_pulses_seen_counts_a_second(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "assert"
            path.write_text("1.0#100\n")

            def later(_):
                path.write_text("3.0#120\n")
            with mock.patch.object(sc.time, "sleep", later), \
                    mock.patch.object(sc.time, "monotonic", side_effect=[50.0, 52.001]):
                self.assertEqual(sc.pulses_seen(str(path)), 10)
            self.assertIsNone(sc.pulses_seen(str(Path(d) / "none")))

    def test_gpsd_report(self):
        seen = "\n".join([
            '{"class":"VERSION","release":"3.22"}',
            ('{"class":"DEVICES","devices":[{"class":"DEVICE","path":"/dev/serial0",'
             '"driver":"u-blox","bps":115200},{"class":"DEVICE","path":"/dev/pps0","driver":"PPS"}]}'),
            '{"class":"TPV","device":"/dev/serial0","mode":3,"time":"2026-12-03T01:41:57.000Z"}',
        ])
        self.assertEqual(sc.gps_report(seen),
                         {"answers": True, "recognised": True, "mode": 3, "position": None})
        # What gpsd said on 2 Dec 2026: the serial device without a driver.
        unseen = ('{"class":"DEVICES","devices":[{"class":"DEVICE","path":"/dev/serial0",'
                  '"bps":9600},{"class":"DEVICE","path":"/dev/pps0","driver":"PPS"}]}')
        self.assertEqual(sc.gps_report(unseen),
                         {"answers": True, "recognised": False, "mode": None,
                          "position": None})
        self.assertFalse(sc.gps_report("")["answers"])

    def test_chrony_report(self):
        on = "#,?,NMEA,0,4,377,23,0.003,0.003,0.1\n#,*,PPS,0,4,377,10,0.0,0.0,0.0\n^,-,1.2.3.4,3,6,37,16,0,0,0\n"
        self.assertEqual(sc.chrony_report(on), {"answers": True, "has_pps": True, "on_pps": True})
        off = on.replace("#,*,PPS", "#,?,PPS").replace("^,-,1.2.3.4", "^,*,1.2.3.4")
        self.assertEqual(sc.chrony_report(off),
                         {"answers": True, "has_pps": True, "on_pps": False})
        self.assertFalse(sc.chrony_report(None)["answers"])

    def test_dashboard_port_comes_from_its_unit(self):
        unit = (ROOT / "systemd/chrony-webpage.service").read_text()
        self.assertEqual(sc.dashboard_port(unit), 8080)
        self.assertIsNone(sc.dashboard_port(""))


HOME = [45.0, -122.0]


def metres_north(place, metres):
    """A place this many metres north of another."""
    return [place[0] + metres / 111195.0, place[1]]


class AntennaTests(unittest.TestCase):
    def test_a_fix_where_it_has_always_been_is_fine(self):
        self.assertEqual(found(home=HOME, gps={"position": metres_north(HOME, 30)}), {})

    def test_a_fix_far_from_where_it_has_been_is_reported_and_not_repaired(self):
        facts = healthy(home=HOME, gps={"position": metres_north(HOME, 1234)})
        problem, = sc.diagnose(facts)
        self.assertEqual(problem["key"], "antenna-moved")
        self.assertIsNone(problem["repair"])
        self.assertEqual(problem["text"], "the GPS puts the antenna 1.2 km from where it"
                                          " has been (moved, or a false signal?)")

    def test_nothing_is_compared_without_a_learned_place_or_a_3d_fix(self):
        far_away = metres_north(HOME, 5000)
        self.assertEqual(found(gps={"position": far_away}), {})
        self.assertEqual(found(home=HOME, gps={"position": None}), {})
        self.assertNotIn("antenna-moved",
                         found(home=HOME, gps={"mode": 1, "position": far_away},
                               chrony={"on_pps": False}))

    def test_distances(self):
        self.assertAlmostEqual(sc.distance_m(HOME, metres_north(HOME, 1000)), 1000, delta=1)
        # Across the 180th meridian: 0.002 degrees of longitude at the equator.
        self.assertAlmostEqual(sc.distance_m([0, 179.999], [0, -179.999]), 222, delta=1)
        self.assertEqual(sc.middle([[0, 179.999], [0, -179.999]]), [0, -180.0])
        self.assertEqual([sc.far(m) for m in (104, 1234, 56789)], ["100 m", "1.2 km", "57 km"])

    def test_the_place_is_learned_from_an_hour_of_fixes_that_agree(self):
        fixes, place = [], None
        for i in range(sc.LEARN_RUNS):
            self.assertIsNone(place)
            fixes, place = sc.learn(fixes, metres_north(HOME, i % 3))
        self.assertEqual(fixes, [])
        self.assertLess(sc.distance_m(place, HOME), 2)

    def test_a_fix_that_disagrees_starts_the_learning_again(self):
        fixes, _ = sc.learn([HOME] * 5, metres_north(HOME, 500))
        self.assertEqual(fixes, [metres_north(HOME, 500)])
        fixes, _ = sc.learn([HOME] * 5, None)       # no fix this run: nothing counted
        self.assertEqual(len(fixes), 5)

    def test_gpsd_report_gives_the_position_of_a_3d_fix_only(self):
        tpv = '{"class":"TPV","mode":%d,"lat":45.5,"lon":-122.6}'
        self.assertEqual(sc.gps_report(tpv % 3)["position"], [45.5, -122.6])
        self.assertIsNone(sc.gps_report(tpv % 2)["position"])
        self.assertIsNone(sc.gps_report((tpv % 3) + "\n" + (tpv % 2))["position"])

    def test_runs_learn_keep_and_compare_the_place(self):
        with tempfile.TemporaryDirectory() as d, \
                mock.patch.object(sc, "STATE_PATH", str(Path(d) / "run" / "state.json")), \
                mock.patch.object(sc, "POSITION_PATH", str(Path(d) / "lib" / "position.json")), \
                mock.patch.object(sc, "say") as said:
            def run_at(place):
                with mock.patch.object(sc, "gather", lambda: healthy(
                        home=sc.load_position(), gps={"position": place})):
                    sc.main([])
                return [c.args[0] for c in said.call_args_list[-3:]]

            for _ in range(sc.LEARN_RUNS - 1):
                run_at(HOME)
            self.assertIsNone(sc.load_position())
            self.assertEqual(said.call_count, 0)
            self.assertEqual(len(sc.load_state(sc.STATE_PATH)["learning"]), sc.LEARN_RUNS - 1)
            run_at(HOME)
            self.assertEqual(sc.load_position(), HOME)
            self.assertIn("learned where the antenna is", said.call_args.args[0])

            # Moved 3 km: reported once, and not learned as the new normal.
            moved = metres_north(HOME, 3000)
            run_at(moved)
            self.assertEqual(said.call_args.args[0],
                             "problem: the GPS puts the antenna 3.0 km from where it has"
                             " been (moved, or a false signal?) - nothing I can repair")
            calls = said.call_count
            run_at(moved)
            self.assertEqual(said.call_count, calls)
            self.assertEqual(sc.load_position(), HOME)

            # Moved on purpose: forget it, and the new place is learned.
            with mock.patch("builtins.print"):
                self.assertEqual(sc.main(["--new-position"]), 0)
            self.assertIsNone(sc.load_position())
            for _ in range(sc.LEARN_RUNS):
                run_at(moved)
            self.assertLess(sc.distance_m(sc.load_position(), moved), 1)

    def test_a_bad_position_file_counts_as_none(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "position.json"
            for text in ("", "[]", '{"position": [99, 0]}', '{"position": "here"}'):
                path.write_text(text)
                self.assertIsNone(sc.load_position(str(path)))
            self.assertTrue(sc.save_position(HOME, 1000.0, str(path)))
            self.assertEqual(sc.load_position(str(path)), HOME)
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)


class UnitTests(unittest.TestCase):
    def test_the_timer_runs_the_check_and_waits_for_the_boot_tuning(self):
        timer = (ROOT / "systemd/timeserver-selfcheck.timer").read_text()
        service = (ROOT / "systemd/timeserver-selfcheck.service").read_text()
        self.assertIn("OnBootSec=10min", timer)
        self.assertIn("ExecStart=/usr/local/sbin/timeserver-selfcheck", service)
        # The tuning may take its whole six minutes inside one check.
        tune = (ROOT / "systemd/timeserver-tune.service").read_text()
        self.assertIn("TimeoutStartSec=6min", tune)
        self.assertIn("TimeoutStartSec=12min", service)

    def test_the_learned_position_is_kept_where_the_unit_lets_it_write(self):
        service = (ROOT / "systemd/timeserver-selfcheck.service").read_text()
        self.assertIn("StateDirectory=timeserver-selfcheck", service)
        self.assertTrue(sc.POSITION_PATH.startswith("/var/lib/timeserver-selfcheck/"))


if __name__ == "__main__":
    unittest.main()
