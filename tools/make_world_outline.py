#!/usr/bin/env python3
"""Make dashboard/static/world.json, the coastlines behind the satellites'
World view, from Natural Earth's 1:110m land polygons.

    curl -LO https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_110m_land.geojson
    tools/make_world_outline.py ne_110m_land.geojson

Natural Earth (naturalearthdata.com) is in the public domain. The map is
drawn about 600 pixels wide, so the outline is thinned to what shows at that
size: corners that move the line by less than a quarter of a degree go, the
rest are rounded to a tenth of a degree.
"""

import argparse
import json
from pathlib import Path

OUTPUT = Path(__file__).resolve().parent.parent / "dashboard" / "static" / "world.json"
SOURCE = "Natural Earth 1:110m land (naturalearthdata.com), public domain"


def distance_from_line(p, a, b):
    """How far point p is from the line through a and b, in degrees."""
    (px, py), (ax, ay), (bx, by) = p, a, b
    dx, dy = bx - ax, by - ay
    if dx == 0 and dy == 0:
        return ((px - ax) ** 2 + (py - ay) ** 2) ** 0.5
    return abs(dy * (px - ax) - dx * (py - ay)) / (dx * dx + dy * dy) ** 0.5


def thin(points, tolerance):
    """Drop points that move the line by less than `tolerance`
    (Douglas-Peucker). The first and last points stay."""
    keep = [False] * len(points)
    keep[0] = keep[-1] = True
    stack = [(0, len(points) - 1)]
    while stack:
        first, last = stack.pop()
        worst, index = 0.0, None
        for i in range(first + 1, last):
            d = distance_from_line(points[i], points[first], points[last])
            if d > worst:
                worst, index = d, i
        if index is not None and worst > tolerance:
            keep[index] = True
            stack += [(first, index), (index, last)]
    return [p for p, k in zip(points, keep, strict=True) if k]


def rings(geojson):
    """Every ring (outline or hole) of every polygon in the file."""
    for feature in geojson["features"]:
        geometry = feature["geometry"]
        polygons = (geometry["coordinates"] if geometry["type"] == "MultiPolygon"
                    else [geometry["coordinates"]])
        for polygon in polygons:
            yield from polygon


def outline(geojson, tolerance=0.25):
    """The land as flat [lon, lat, lon, lat, ...] rings, largest first."""
    land = []
    for ring in rings(geojson):
        # A ring's last point repeats its first; thin it as two halves so the
        # closing point does not make the whole ring one zero-length line.
        middle = len(ring) // 2
        points = thin(ring[:middle + 1], tolerance)[:-1] + thin(ring[middle:], tolerance)[:-1]
        if len(points) < 3:
            continue          # an island too small to show
        land.append([round(v, 1) for point in points for v in point[:2]])
    return sorted(land, key=len, reverse=True)


def main(argv=None):
    """Read the GeoJSON named on the command line and write world.json."""
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("geojson", help="ne_110m_land.geojson from Natural Earth")
    parser.add_argument("--output", default=str(OUTPUT))
    args = parser.parse_args(argv)
    with open(args.geojson) as f:
        land = outline(json.load(f))
    with open(args.output, "w") as f:
        json.dump({"source": SOURCE, "land": land}, f, separators=(",", ":"))
        f.write("\n")
    print(f"{len(land)} rings, {sum(len(r) for r in land) // 2} points -> {args.output}")


if __name__ == "__main__":
    main()
