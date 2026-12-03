"""Tests for tools/make_satellite_table.py, on records shaped like CelesTrak's."""

import importlib.util
import io
import json
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("make_satellite_table",
                                              ROOT / "tools" / "make_satellite_table.py")
mst = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mst)


def record(name, launched="2020-01-02", number=1000):
    """One catalogue record."""
    return {"OBJECT_NAME": name, "LAUNCH_DATE": launched, "NORAD_CAT_ID": number}


def gps_list(count=24):
    """A GPS list long enough to be believed."""
    return [record(f"GPS BIIF-{n}  (PRN {n:02d})", number=40000 + n) for n in range(1, count + 1)]


LISTS = {
    "gps-ops": [*gps_list(), record("GPS BIIRM-3 (PRN 31)", "2006-11-17", 29601),
                record("GPS BIII-7  (PRN 32)", "2024-12-17", 62339)],
    "sbas": [record("EUTELSAT 117 WEST B (WAAS/PRN 131)", "2016-06-15", 41589),
             record("SES-15 (WAAS/PRN 133)", "2017-05-18", 42709),
             record("QZS-1R (QZSS/PRN 196)", "2021-10-26", 49336),
             record("BEIDOU-3 G1 (PRN 130)", "2018-11-01", 43683),
             record("SOMETHING ELSE")],
    "beidou": [record("BEIDOU-3 M1 (C19)", "2017-11-05", 43001),
               record("BEIDOU-2 IGSO-6 (C09)", "2016-03-29", 41434)],
}


class ReadingTests(unittest.TestCase):
    def test_names_are_put_in_ordinary_capitals(self):
        self.assertEqual(mst.tidy("EUTELSAT 117 WEST B"), "Eutelsat 117 West B")
        self.assertEqual(mst.tidy("SES-15"), "SES-15")
        self.assertEqual(mst.tidy("INMARSAT 4-F2"), "Inmarsat 4-F2")
        self.assertEqual(mst.tidy("BEIDOU-3 IGSO-1"), "BeiDou-3 IGSO-1")
        self.assertEqual(mst.tidy("QZS-1R"), "QZS-1R")

    def test_table_is_built_from_the_lists(self):
        satellites, unread = mst.build(LISTS, {"62339": "Sally Ride"})
        self.assertEqual(list(satellites), ["GPS", "SBAS", "QZSS", "BeiDou"])
        self.assertEqual(satellites["GPS"]["31"],
                         {"name": "GPS IIR-M-3", "launched": "2006-11-17", "catalogue": 29601})
        self.assertEqual(satellites["GPS"]["32"],
                         {"name": "GPS III-7", "launched": "2024-12-17", "catalogue": 62339,
                          "called": "Sally Ride"})
        self.assertEqual(satellites["GPS"]["3"]["name"], "GPS IIF-3")
        self.assertEqual(satellites["SBAS"]["131"],
                         {"name": "Eutelsat 117 West B", "service": "WAAS",
                          "launched": "2016-06-15", "catalogue": 41589})
        self.assertEqual(satellites["SBAS"]["130"]["service"], "BDSBAS")
        self.assertEqual(satellites["QZSS"], {"196": {"name": "QZS-1R", "launched": "2021-10-26",
                                                      "catalogue": 49336}})
        self.assertEqual(satellites["BeiDou"]["19"]["name"], "BeiDou-3 M1")
        # In number order, and what was not understood is reported, not guessed.
        self.assertEqual(list(satellites["BeiDou"]), ["9", "19"])
        self.assertEqual(list(satellites["GPS"])[:3], ["1", "2", "3"])
        self.assertEqual(unread, ["SOMETHING ELSE"])

    def test_a_short_gps_list_is_refused(self):
        # The source changed its format, or sent an error page as JSON.
        with self.assertRaises(ValueError):
            mst.build(dict(LISTS, **{"gps-ops": gps_list(5)}), {})
        with self.assertRaises(ValueError):
            mst.build(dict(LISTS, **{"gps-ops": [record("NAVSTAR 81") for _ in range(30)]}), {})

    def test_differences_say_what_happened_to_each_number(self):
        old, _ = mst.build(LISTS, {})
        newer = json.loads(json.dumps(LISTS))
        newer["gps-ops"][-2] = record("GPS BIIIF-1 (PRN 31)", "2027-03-01", 70000)   # 31 handed on
        newer["sbas"] = newer["sbas"][1:]                                             # 131 gone
        newer["beidou"].append(record("BEIDOU-3 M30 (C45)", "2027-01-01", 70001))    # 45 new
        new, _ = mst.build(newer, {"62339": "Sally Ride"})                            # 32 renamed
        self.assertEqual(mst.differences(old, new), [
            "  new      BeiDou 45: BeiDou-3 M30",
            "  replaced GPS 31: GPS IIR-M-3 -> GPS IIIF-1",
            "  changed  GPS 32: GPS III-7",
            "  gone     SBAS 131: Eutelsat 117 West B"])
        self.assertEqual(mst.differences(old, old), [])


class RunTests(unittest.TestCase):
    def run_tool(self, argv, lists=LISTS, table=None):
        """Run main() with the lists and the table's file stood in for."""
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            output = Path(tmp) / "dashboard" / "static" / "satellites.json"
            output.parent.mkdir(parents=True)
            if table is not None:
                output.write_text(json.dumps(table))
            fetch = (lambda group: lists[group]) if lists else mock.Mock(side_effect=OSError("offline"))
            out, err = io.StringIO(), io.StringIO()
            with mock.patch.object(mst, "OUTPUT", output), mock.patch.object(mst, "ROOT", Path(tmp)), \
                    mock.patch.object(mst, "fetch", fetch), redirect_stdout(out), redirect_stderr(err):
                status = mst.main(argv)
            written = json.loads(output.read_text()) if output.exists() else None
        return status, out.getvalue(), err.getvalue(), written

    def test_writes_the_table(self):
        status, out, err, written = self.run_tool([])
        self.assertEqual(status, 0)
        self.assertIn("26 GPS, 3 SBAS, 1 QZSS, 2 BeiDou", out)
        self.assertIn("SOMETHING ELSE", err)
        self.assertEqual(written["source"], mst.SOURCE)
        self.assertRegex(written["checked"], r"^\d{4}-\d{2}-\d{2}$")
        self.assertEqual(written["satellites"]["SBAS"]["133"]["name"], "SES-15")

    def test_check_says_whether_the_table_is_current_and_writes_nothing(self):
        current = {"checked": "2020-01-01", "satellites": mst.build(
            LISTS, json.loads(mst.NICKNAMES.read_text())["nicknames"])[0]}
        status, out, _, written = self.run_tool(["--check"], table=current)
        self.assertEqual((status, written["checked"]), (0, "2020-01-01"))
        self.assertIn("up to date", out)
        del current["satellites"]["GPS"]["31"]
        status, out, _, written = self.run_tool(["--check"], table=current)
        self.assertEqual(status, 1)
        self.assertIn("new      GPS 31: GPS IIR-M-3", out)
        self.assertNotIn("31", written["satellites"]["GPS"])

    def test_a_failed_fetch_leaves_the_table_alone(self):
        status, _, err, written = self.run_tool([], lists=None, table={"satellites": {}})
        self.assertEqual(status, 2)
        self.assertIn("offline", err)
        self.assertEqual(written, {"satellites": {}})


class ShippedTableTests(unittest.TestCase):
    def test_the_table_in_the_repo_is_sound(self):
        table = json.loads((ROOT / "dashboard" / "static" / "satellites.json").read_text())
        self.assertRegex(table["checked"], r"^\d{4}-\d{2}-\d{2}$")
        self.assertGreaterEqual(len(table["satellites"]["GPS"]), mst.FEWEST_GPS)
        for rows in table["satellites"].values():
            for number, row in rows.items():
                self.assertTrue(number.isdigit() and row["name"])


if __name__ == "__main__":
    unittest.main()
