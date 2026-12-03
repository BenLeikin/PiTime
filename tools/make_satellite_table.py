#!/usr/bin/env python3
"""Make dashboard/static/satellites.json: which spacecraft is behind each
satellite number, for the readout when a satellite is pointed at.

    tools/make_satellite_table.py            # fetch the lists, rewrite the table
    tools/make_satellite_table.py --check    # only say whether it is out of date

A receiver reports numbers (GPS 13, SBAS 133); the numbers are handed to a
new spacecraft when one is retired, a few times a year. The lists come from
CelesTrak's satellite catalogue (celestrak.org), which names each spacecraft
with the number it is using. tools/satellite_nicknames.json adds the names
the catalogue does not carry, by catalogue number.

Covered: GPS, SBAS (WAAS, EGNOS and the rest), QZSS and BeiDou. The catalogue
does not say which Galileo or GLONASS spacecraft uses which number.

--check exits 0 if the table matches the lists, 1 if it does not, 2 if the
lists could not be fetched or read.
"""

import argparse
import datetime
import json
import re
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUTPUT = ROOT / "dashboard" / "static" / "satellites.json"
NICKNAMES = Path(__file__).resolve().parent / "satellite_nicknames.json"
SOURCE = "CelesTrak satellite catalogue (celestrak.org)"
URL = "https://celestrak.org/satcat/records.php?GROUP={group}&FORMAT=json"
GROUPS = ("gps-ops", "sbas", "beidou")
# Fewer GPS satellites than this means the list is not what it used to be:
# better to keep the old table than to write a broken one.
FEWEST_GPS = 24

GPS_BLOCKS = {"IIA": "IIA", "IIR": "IIR", "IIRM": "IIR-M", "IIF": "IIF",
              "III": "III", "IIIF": "IIIF"}
GPS_NAME = re.compile(r"GPS B([A-Z]+)-(\d+)\s*\(PRN (\d+)\)")
SBAS_NAME = re.compile(r"(.+?)\s*\((?:([A-Z]+)/)?PRN (\d+)\)")
BEIDOU_NAME = re.compile(r"(BEIDOU-\d+ \S+)\s*\(C(\d+)\)")


def tidy(name):
    """A catalogue name in ordinary capitals: EUTELSAT 117 WEST B becomes
    Eutelsat 117 West B. Short words and ones with digits (SES-15, QZS-2)
    are designations and stay as they are."""
    words = []
    for word in name.split():
        if word.startswith("BEIDOU"):
            words.append("BeiDou" + word[6:])
        elif word.isalpha() and len(word) > 3:
            words.append(word.capitalize())
        else:
            words.append(word)
    return " ".join(words)


def entry(record, name, **more):
    """One row of the table."""
    row = {"name": name}
    row.update({k: v for k, v in more.items() if v})
    if record.get("LAUNCH_DATE"):
        row["launched"] = record["LAUNCH_DATE"]
    row["catalogue"] = record.get("NORAD_CAT_ID")
    return row


def read_gps(records):
    """GPS number -> row, and the names that were not understood."""
    rows, unread = {}, []
    for record in records:
        m = GPS_NAME.fullmatch(record.get("OBJECT_NAME", "").strip())
        if not m:
            unread.append(record.get("OBJECT_NAME"))
            continue
        block = GPS_BLOCKS.get(m[1], m[1])
        rows[str(int(m[3]))] = entry(record, f"GPS {block}-{int(m[2])}")
    return rows, unread


def read_sbas(records):
    """The geostationary list: SBAS number -> row, QZSS number -> row, and
    the names that were not understood."""
    sbas, qzss, unread = {}, {}, []
    for record in records:
        m = SBAS_NAME.fullmatch(record.get("OBJECT_NAME", "").strip())
        if not m:
            unread.append(record.get("OBJECT_NAME"))
            continue
        name, service, number = tidy(m[1]), m[2], str(int(m[3]))
        if service == "QZSS":
            qzss[number] = entry(record, name)
        else:
            if not service and name.startswith("BeiDou"):
                service = "BDSBAS"
            sbas[number] = entry(record, name, service=service)
    return sbas, qzss, unread


def read_beidou(records):
    """BeiDou number -> row, and the names that were not understood."""
    rows, unread = {}, []
    for record in records:
        m = BEIDOU_NAME.fullmatch(record.get("OBJECT_NAME", "").strip())
        if not m:
            unread.append(record.get("OBJECT_NAME"))
            continue
        rows[str(int(m[2]))] = entry(record, tidy(m[1]))
    return rows, unread


def build(lists, nicknames):
    """The table's satellites from the fetched lists ({group: records}) and
    the nicknames ({catalogue number: name}), and what was not understood."""
    gps, unread_gps = read_gps(lists["gps-ops"])
    sbas, qzss, unread_sbas = read_sbas(lists["sbas"])
    beidou, unread_beidou = read_beidou(lists["beidou"])
    if len(gps) < FEWEST_GPS:
        raise ValueError(f"only {len(gps)} GPS satellites understood in the list "
                         f"(not understood: {unread_gps})")
    satellites = {"GPS": gps, "SBAS": sbas, "QZSS": qzss, "BeiDou": beidou}
    for rows in satellites.values():
        for row in rows.values():
            called = nicknames.get(str(row["catalogue"]))
            if called:
                row["called"] = called
    ordered = {system: dict(sorted(rows.items(), key=lambda item: int(item[0])))
               for system, rows in satellites.items()}
    return ordered, unread_gps + unread_sbas + unread_beidou


def differences(old, new):
    """What changed between two tables' satellites, as lines to print."""
    lines = []
    for system in sorted(set(old) | set(new)):
        before, after = old.get(system, {}), new.get(system, {})
        for number in sorted(set(before) | set(after), key=int):
            was, now = before.get(number), after.get(number)
            if was == now:
                continue
            label = f"{system} {number}"
            if was is None:
                lines.append(f"  new      {label}: {now['name']}")
            elif now is None:
                lines.append(f"  gone     {label}: {was['name']}")
            elif was.get("catalogue") != now.get("catalogue"):
                lines.append(f"  replaced {label}: {was['name']} -> {now['name']}")
            else:
                lines.append(f"  changed  {label}: {now['name']}")
    return lines


def fetch(group, timeout=30):
    """One list from CelesTrak."""
    request = urllib.request.Request(URL.format(group=group),
                                     headers={"User-Agent": "satellite-table-tool"})
    with urllib.request.urlopen(request, timeout=timeout) as response:  # noqa: S310 - fixed https URL
        return json.load(response)


def main(argv=None):
    """Fetch the lists and rewrite the table, or with --check only compare."""
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--check", action="store_true",
                        help="say whether the table is out of date; write nothing")
    args = parser.parse_args(argv)

    try:
        lists = {group: fetch(group) for group in GROUPS}
        nicknames = json.loads(NICKNAMES.read_text())["nicknames"]
        satellites, unread = build(lists, nicknames)
    except (OSError, ValueError, KeyError, TypeError) as e:
        print(f"could not make the table: {e}", file=sys.stderr)
        return 2
    for name in unread:
        print(f"note: not understood, left out: {name}", file=sys.stderr)

    try:
        old = json.loads(OUTPUT.read_text()).get("satellites", {})
    except (OSError, ValueError):
        old = {}
    changes = differences(old, satellites)
    counts = ", ".join(f"{len(rows)} {system}" for system, rows in satellites.items())
    if args.check:
        if changes:
            print(f"{OUTPUT.relative_to(ROOT)} is out of date:")
            print("\n".join(changes))
            print("Run tools/make_satellite_table.py, then commit and deploy.")
            return 1
        print(f"{OUTPUT.relative_to(ROOT)} is up to date ({counts}).")
        return 0

    table = {"source": SOURCE, "checked": datetime.date.today().isoformat(),
             "satellites": satellites}
    OUTPUT.write_text(json.dumps(table, indent=1, ensure_ascii=False) + "\n")
    print(f"{OUTPUT.relative_to(ROOT)}: {counts}.")
    print("\n".join(changes) if changes else "  no satellites changed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
