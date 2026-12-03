#!/usr/bin/env python3
"""Make the two pictures of the Earth behind the satellites' World view:
dashboard/static/earth-day.jpg and earth-night.jpg.

    tools/make_globe_pictures.py world.topo.bathy.200407.3x5400x2700.jpg BlackMarble_2016_01deg.jpg

The sources are NASA's, free to use with credit:

  day    Blue Marble: Next Generation with topography and bathymetry, July
         (NASA Earth Observatory)
         science.nasa.gov/earth/earth-observatory/blue-marble-next-generation/base-topography-bathymetry
  night  Earth at Night (Black Marble) 2016, colour, 0.1 degree
         (NASA Earth Observatory, Goddard Space Flight Center)
         science.nasa.gov/earth/earth-observatory/earth-at-night/maps

Both are maps with longitude across and latitude down, the whole Earth. The
globe is drawn at most 720 pixels across, where a degree is about 6 pixels,
so 2048 pixels round the equator is all it can show. Needs Pillow.
"""

import argparse
from pathlib import Path

from PIL import Image

STATIC = Path(__file__).resolve().parent.parent / "dashboard" / "static"
SIZE = (2048, 1024)


def shrink(source, name, quality):
    """Write `source` at SIZE as dashboard/static/<name>; returns its bytes."""
    Image.MAX_IMAGE_PIXELS = None     # NASA's larger maps are past Pillow's caution
    with Image.open(source) as picture:
        if abs(picture.width / picture.height - 2) > 0.01:
            raise SystemExit(f"{source}: not a whole-Earth map (twice as wide as high)")
        small = picture.convert("RGB").resize(SIZE, Image.Resampling.LANCZOS)
    target = STATIC / name
    small.save(target, "JPEG", quality=quality, optimize=True, progressive=True)
    return target.stat().st_size


def main():
    """Shrink the two maps given on the command line."""
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("day", help="NASA's Blue Marble map")
    parser.add_argument("night", help="NASA's Black Marble map")
    args = parser.parse_args()
    for source, name, quality in ((args.day, "earth-day.jpg", 78),
                                  (args.night, "earth-night.jpg", 80)):
        print(f"dashboard/static/{name}: {shrink(source, name, quality) / 1024:.0f} KB")


if __name__ == "__main__":
    main()
