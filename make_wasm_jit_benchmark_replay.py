#!/usr/bin/env python3
"""Deterministic BBC keyboard capture for headless BASIC/CLOCKSP profiling."""
import os
import struct
import sys
from pathlib import Path

# CH."CLOCKSP" at the BBC BASIC prompt. The capture uses BBC virtual keys
# (shift+2 for quote), not host keycodes or keyboard entry timing.
header = bytearray(32)
header[:15] = b"beebjit-capture"
header[16:21] = b"0.9.9"
capture = bytearray(header)
def event(ticks, keys, down):
    capture.extend(struct.pack("<QB", ticks, len(keys)))
    capture.extend(keys)
    capture.extend([down] * len(keys))
tick = 8_000_000
# Each argument is a line or response, separated by a deterministic wait
# (four million guest ticks) to allow disk loading and prompts. @ means no trailing Return (GET).
lines = sys.argv[2:] or ['CH."CLOCKSP"']
repeat = int(os.environ.get("WASM_REPLAY_REPEAT", "1"))
gap = int(os.environ.get("WASM_REPLAY_GAP", "4000000"))
assert repeat >= 1 and gap >= 0
for line in lines * repeat:
    for ch in (line[1:] if line.startswith("@") else line+"\n"):
        keys = bytes([133,ord("2")]) if ch=='"' else bytes([131 if ch=="\n" else ord(ch)])
        event(tick, keys, 1)
        event(tick+80_000, keys[::-1], 0)
        tick += 200_000
    tick += gap
# Keep replay active for bounded runs, so EOF does not turn off fast mode.
event(10_000_000_000, bytes([128]), 1)
Path(sys.argv[1]).write_bytes(capture)
