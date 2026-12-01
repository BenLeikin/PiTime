"""The coastlines behind the satellites' World view, and the tool that makes them."""

import importlib.util
import json
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("make_world_outline",
                                              ROOT / "tools" / "make_world_outline.py")
tool = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tool)


class OutlineToolTests(unittest.TestCase):
    def test_thin_keeps_corners_and_drops_what_does_not_show(self):
        line = [[0, 0], [1, 0.01], [2, 0], [3, 0.02], [4, 0], [4, 3], [4, 6]]
        self.assertEqual(tool.thin(line, 0.25), [[0, 0], [4, 0], [4, 6]])
        self.assertEqual(tool.thin(line, 0.001), line[:5] + [line[6]])   # 4,3 is on the line
        self.assertEqual(tool.thin([[0, 0], [5, 5]], 0.25), [[0, 0], [5, 5]])

    def test_outline_from_geojson(self):
        square = [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]]
        speck = [[20, 20], [20.01, 20], [20.01, 20.01], [20, 20]]
        geojson = {"features": [
            {"geometry": {"type": "Polygon", "coordinates": [square]}},
            {"geometry": {"type": "MultiPolygon", "coordinates": [[speck], [square]]}}]}
        land = tool.outline(geojson)
        # Two squares as flat lon, lat lists without the repeated closing
        # point; the island too small to show is left out.
        self.assertEqual(land, [[0, 0, 10, 0, 10, 10, 0, 10]] * 2)


class WorldFileTests(unittest.TestCase):
    def test_world_json_is_land_within_the_globe(self):
        world = json.loads((ROOT / "dashboard" / "static" / "world.json").read_text())
        self.assertIn("Natural Earth", world["source"])
        land = world["land"]
        self.assertGreater(len(land), 50)
        for ring in land:
            self.assertGreaterEqual(len(ring), 6)
            self.assertEqual(len(ring) % 2, 0)
            self.assertTrue(all(-180 <= lon <= 180 for lon in ring[0::2]))
            self.assertTrue(all(-90 <= lat <= 90 for lat in ring[1::2]))
        # Small enough to send to a phone.
        self.assertLess((ROOT / "dashboard" / "static" / "world.json").stat().st_size, 60000)


if __name__ == "__main__":
    unittest.main()
