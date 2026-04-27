#!/usr/bin/env python3
"""
Generate a cross-project life calendar from actual events, birthdays, and hikes.
Output: <repo>/calendar.md

What belongs here: things that HAPPENED (or will happen) — concerts, festivals,
dinners, hikes, conference talks, birthdays. NOT voice note recording dates.

Triggered by watch.py after every ingest, cron every 15 min, and session wrap-up.
"""

import json
import re
import sys
from pathlib import Path
from datetime import date, datetime, timedelta
from collections import defaultdict

SCRIPT_DIR    = Path(__file__).parent
WIKI_ROOT     = SCRIPT_DIR.parent
PROJECTS_FILE = SCRIPT_DIR / "projects.json"
CALENDAR_FILE = WIKI_ROOT / "calendar.md"
TODAY         = date.today()
UPCOMING_DAYS = 120  # show events within this window in the Upcoming section
LAST_UPDATED_PREFIX = "_Last updated "


def load_projects() -> list[dict]:
    with open(PROJECTS_FILE) as f:
        return json.load(f)


def parse_frontmatter(text: str) -> dict[str, str]:
    match = re.match(r'^---\s*\n(.*?)\n---', text, re.DOTALL)
    if not match:
        return {}
    result = {}
    for line in match.group(1).splitlines():
        if ':' in line:
            key, _, val = line.partition(':')
            result[key.strip()] = val.strip().strip('"').strip("'")
    return result


def first_heading(text: str) -> str | None:
    m = re.search(r'^#\s+(.+)$', text, re.MULTILINE)
    return m.group(1).strip() if m else None


def parse_date(s: str) -> date | None:
    """Parse YYYY-MM-DD, YYYY-MM, or YYYY. Returns None if estimated/unknown."""
    if not s or 'unknown' in s.lower() or 'estimate' in s.lower():
        return None
    s = s.strip().split()[0]  # drop trailing comments
    for fmt in ('%Y-%m-%d', '%Y-%m', '%Y'):
        try:
            return datetime.strptime(s, fmt).date()
        except ValueError:
            continue
    return None


# ---------------------------------------------------------------------------
# Collectors
# ---------------------------------------------------------------------------

def collect_events(projects: list[dict]) -> list[dict]:
    """Actual events: concerts, dinners, parties, festivals, hikes, talks."""
    entries = []

    for project in projects:
        if project.get("hideCalendar"):
            continue
        wiki = Path(project["path"]) / "wiki"

        # events/
        events_dir = wiki / "events"
        if events_dir.exists():
            for f in events_dir.glob("*.md"):
                text = f.read_text()
                fm = parse_frontmatter(text)
                d = parse_date(fm.get("date", ""))
                if not d:
                    continue
                subtype = fm.get("type", "event")
                venue = fm.get("location") or fm.get("venue") or ""
                entries.append({
                    "date":    d,
                    "type":    subtype,
                    "title":   first_heading(text) or f.stem,
                    "venue":   venue,
                    "project": project["name"],
                    "slug":    f.stem,
                    "estimated": "estimate" in fm.get("date", "").lower(),
                })

        # talks/ (conference genre — actual talk dates)
        talks_dir = wiki / "talks"
        if talks_dir.exists():
            for f in talks_dir.glob("*.md"):
                text = f.read_text()
                fm = parse_frontmatter(text)
                d = parse_date(fm.get("date", ""))
                if not d:
                    continue
                entries.append({
                    "date":    d,
                    "type":    "talk",
                    "title":   first_heading(text) or f.stem,
                    "venue":   fm.get("affiliation", ""),
                    "project": project["name"],
                    "slug":    f.stem,
                    "estimated": False,
                })

        # hikes/
        hikes_dir = wiki / "hikes"
        if hikes_dir.exists():
            for f in hikes_dir.glob("*.md"):
                text = f.read_text()
                fm = parse_frontmatter(text)
                d = parse_date(fm.get("date", ""))
                if not d:
                    continue
                entries.append({
                    "date":    d,
                    "type":    "hike",
                    "title":   first_heading(text) or f.stem,
                    "venue":   fm.get("location", ""),
                    "project": project["name"],
                    "slug":    f.stem,
                    "estimated": False,
                })

    return entries


def collect_birthdays(projects: list[dict]) -> list[dict]:
    """Birthdays from people pages — returned as recurring annual items."""
    birthdays = []
    seen = set()
    for project in projects:
        if project.get("hideCalendar"):
            continue
        people_dir = Path(project["path"]) / "wiki" / "people"
        if not people_dir.exists():
            continue
        for f in people_dir.glob("*.md"):
            if f.suffix != ".md":
                continue
            text = f.read_text()
            fm = parse_frontmatter(text)
            bday_str = fm.get("birthday", "unknown")
            d = parse_date(bday_str)
            if not d:
                continue
            name = first_heading(text) or f.stem
            key = (name, d.month, d.day)
            if key in seen:
                continue
            seen.add(key)
            birthdays.append({
                "name":      name,
                "birth_year": d.year,
                "month":     d.month,
                "day":       d.day,
                "slug":      f.stem,
                "project":   project["name"],
            })
    return birthdays


def next_birthday(b: dict) -> date:
    """Return the next occurrence of this birthday on or after today."""
    this_year = date(TODAY.year, b["month"], b["day"])
    if this_year >= TODAY:
        return this_year
    return date(TODAY.year + 1, b["month"], b["day"])


# ---------------------------------------------------------------------------
# Rendering
# ---------------------------------------------------------------------------

TYPE_EMOJI = {
    "concert":      "🎵",
    "festival":     "🎪",
    "dinner":       "🍽",
    "party":        "🎉",
    "talk":         "🎤",
    "hike":         "🥾",
    "workshop":     "🛠",
    "meetup":       "👥",
    "session":      "📋",
    "excursion":    "🗺",
    "event":        "📅",
    "other":        "📅",
}


def fmt_event(e: dict) -> str:
    emoji = TYPE_EMOJI.get(e["type"], "📅")
    est = " _(est.)_" if e.get("estimated") else ""
    venue = f" · {e['venue']}" if e.get("venue") else ""
    return f"- {emoji} `{e['type']}` [[{e['slug']}]]{venue}{est}"


def normalize_calendar_content_for_compare(content: str) -> str:
    normalized_lines = []
    for line in str(content or "").splitlines():
        if line.startswith(LAST_UPDATED_PREFIX):
            normalized_lines.append(LAST_UPDATED_PREFIX)
        else:
            normalized_lines.append(line)
    return "\n".join(normalized_lines).strip()


def generate() -> int:
    projects  = load_projects()
    events    = collect_events(projects)
    birthdays = collect_birthdays(projects)

    lines = [
        "# Calendar",
        "",
        f"_Last updated {datetime.now().strftime('%Y-%m-%d %H:%M')} · "
        f"{len(events)} events · {len(birthdays)} birthdays tracked_",
        "",
        "---",
        "",
    ]

    # ---- Upcoming (next UPCOMING_DAYS days) --------------------------------
    cutoff = TODAY + timedelta(days=UPCOMING_DAYS)
    upcoming_events = [e for e in events if TODAY <= e["date"] <= cutoff]
    upcoming_bdays  = [(b, next_birthday(b)) for b in birthdays
                       if TODAY <= next_birthday(b) <= cutoff]

    if upcoming_events or upcoming_bdays:
        lines.append(f"## Upcoming  _(next {UPCOMING_DAYS} days)_")
        lines.append("")
        items = []
        for e in upcoming_events:
            items.append((e["date"], fmt_event(e)))
        for b, d in upcoming_bdays:
            age = d.year - b["birth_year"]
            items.append((d, f"- 🎂 **[[{b['slug']}]]** birthday — {d.strftime('%b %-d')} (turns {age})"))
        for _, line in sorted(items, key=lambda x: x[0]):
            lines.append(line)
        lines.append("")
        lines.append("---")
        lines.append("")

    # ---- Birthdays (all known) ---------------------------------------------
    if birthdays:
        lines.append("## Birthdays")
        lines.append("")
        for b in sorted(birthdays, key=lambda x: (x["month"], x["day"])):
            nd = next_birthday(b)
            age = nd.year - b["birth_year"]
            lines.append(
                f"- 🎂 [[{b['slug']}]] — "
                f"{date(2000, b['month'], b['day']).strftime('%B %-d')}, {b['birth_year']} "
                f"_(turns {age} on {nd.strftime('%b %-d, %Y')})_"
            )
        lines.append("")
        lines.append("---")
        lines.append("")

    # ---- Past events by year → month ---------------------------------------
    past_events = sorted(
        [e for e in events if e["date"] < TODAY],
        key=lambda e: e["date"], reverse=True
    )

    if past_events:
        by_year: dict[int, dict[str, list]] = defaultdict(lambda: defaultdict(list))
        for e in past_events:
            by_year[e["date"].year][e["date"].strftime("%B")].append(e)

        for year in sorted(by_year.keys(), reverse=True):
            lines.append(f"## {year}")
            lines.append("")
            # months in reverse chronological order
            month_order = sorted(
                by_year[year].keys(),
                key=lambda m: datetime.strptime(m, "%B").month,
                reverse=True
            )
            for month in month_order:
                lines.append(f"### {month}")
                for e in sorted(by_year[year][month], key=lambda x: x["date"], reverse=True):
                    day = e["date"].strftime("%-d")
                    est = " _(est.)_" if e.get("estimated") else ""
                    emoji = TYPE_EMOJI.get(e["type"], "📅")
                    venue = f" · {e['venue']}" if e.get("venue") else ""
                    lines.append(f"- **{day}** {emoji} `{e['type']}` [[{e['slug']}]]{venue}{est}")
                lines.append("")

    rendered = "\n".join(lines)
    existing = ""
    try:
        existing = CALENDAR_FILE.read_text()
    except FileNotFoundError:
        existing = ""

    changed = normalize_calendar_content_for_compare(existing) != normalize_calendar_content_for_compare(rendered)
    if changed:
        CALENDAR_FILE.write_text(rendered)

    total = len(events) + len(birthdays)
    if changed:
        print(f"[calendar] {len(events)} events + {len(birthdays)} birthdays → {CALENDAR_FILE}", file=sys.stderr)
    return total


if __name__ == "__main__":
    generate()
