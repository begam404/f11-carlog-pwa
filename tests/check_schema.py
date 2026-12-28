#!/usr/bin/env python3
"""Verify gas/Code.gs HEADERS['OBD스캔'] matches js/qr-codec.js OBD_COLUMNS identically (73 cols, v24)."""

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def extract_strings(text: str) -> list[str]:
    return re.findall(r"'([^']+)'", text)


def main() -> int:
    gas_txt = (ROOT / "gas" / "Code.gs").read_text(encoding="utf-8")
    qr_txt = (ROOT / "js" / "qr-codec.js").read_text(encoding="utf-8")

    m_gas = re.search(r"'OBD스캔'\s*:\s*\[([^\]]+)\]", gas_txt)
    m_qr = re.search(r"export\s+const\s+OBD_COLUMNS\s*=\s*\[([^\]]+)\]", qr_txt)
    if not m_gas:
        print("FAIL: could not find HEADERS['OBD스캔'] in gas/Code.gs")
        return 1
    if not m_qr:
        print("FAIL: could not find OBD_COLUMNS in js/qr-codec.js")
        return 1

    gas_cols = extract_strings(m_gas.group(1))
    qr_cols = extract_strings(m_qr.group(1))

    if len(gas_cols) != 73 or len(qr_cols) != 73:
        print(f"FAIL: expected 73 columns, got gas={len(gas_cols)}, qr={len(qr_cols)}")
        return 1
    if gas_cols[-1] != "trip_fuel_l" or qr_cols[-1] != "trip_fuel_l" or qr_cols[-2] != "vtg_wear":
        print(f"FAIL: trip_fuel_l must follow vtg_wear (tail gas={gas_cols[-2:]}, qr={qr_cols[-2:]})")
        return 1
    if gas_cols != qr_cols:
        print("FAIL: column mismatch between gas/Code.gs and js/qr-codec.js")
        for i, (g, q) in enumerate(zip(gas_cols, qr_cols)):
            if g != q:
                print(f"  index {i}: gas={g!r} vs qr={q!r}")
        return 1

    print(f"OK: gas/Code.gs HEADERS['OBD스캔'] == js/qr-codec.js OBD_COLUMNS ({len(gas_cols)} columns)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
