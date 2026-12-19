#!/usr/bin/env python3
"""Fails the Windows build when the claude.ai sidebar markup our usage-status
gear relies on is gone from the bundled web app.

The sidebar is remote claude.ai code, but resources/ion-dist.asar ships a copy
of the same front-end. Each string below is a class, attribute or value that
js/usage_status_page.js or js/usage_status.css selects on; every one must appear
in at least one assets/v1/*.js of the pristine ion-dist. If one is missing,
Anthropic renamed it: re-capture the row markup from the live DOM, fix the
selectors and the new-sidebar-row case in
scripts/tests/windows/test-windows-usage-status-page.mjs, then update this list.
Usage: check-sidebar-markup.py <ion-dist dir>
"""
import sys
from pathlib import Path

REQUIRED = [
    "dframe-nav-scroll",   # markSessions scope
    "data-row-main-button",  # session row button
    "data-row-nav",        # excluded navigation rows
    "sb-row-title",        # title wrapper that holds the icon slot or label
    "data-row-label",      # row label ...
    "iconless",            # ... value for rows without an icon
    "df-leading-slot",     # icon slot of rows with an icon
    "data-session-status", # screen-reader state label, e.g. " Running"
]

text = "".join(f.read_bytes().decode("utf-8", "replace") for f in sorted((Path(sys.argv[1]) / "assets/v1").glob("*.js")))
missing = [s for s in REQUIRED if s not in text]
if not text or missing:
    sys.exit(f"[FAIL] sidebar markup moved: {missing or 'no ion-dist JS found'} - see scripts/windows/check-sidebar-markup.py")
print(f"[OK] sidebar markup: {len(REQUIRED)} anchors present in ion-dist")
