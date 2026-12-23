#!/usr/bin/env python3
"""Generate a tiny test ROM: warm up, patch, then re-run a RAM JIT block."""
import sys
from pathlib import Path

rom = bytearray([0xEA] * 16384)
# Copy C100:C1FF to 1000:10FF, then jump to it.
rom[:16] = bytes.fromhex("A2 00 BD 00 C1 9D 00 10 E8 D0 F7 4C 00 10 EA EA")
rom[0x3FFA:0x4000] = bytes.fromhex("00 C0 00 C0 00 C0")
# Main program: two groups of 20 calls, patch the immediate in between.
# Each call must produce the expected result; crash on a stale block.
program = bytearray()
def seq(hexbytes):
    program.extend(bytes.fromhex(hexbytes))
def group(expected):
    seq("A0 00")                     # LDY #0
    start = len(program)
    seq(f"20 40 10 C9 {expected:02X}")  # JSR $1040; CMP #expected
    seq("F0 03 8D E0 FE")            # BEQ +3; STA crash register
    seq("C8 C0 14 D0")               # INY; CPY #20; BNE loop
    program.append((start - len(program) - 1) & 255)
group(0x3C)
seq("A9 55 8D 41 10")                # change cached LDA immediate
group(0x59)
seq("A9 A5 8D E2 FE")                # success
assert len(program) <= 0x40
rom[0x100:0x100+len(program)] = program
rom[0x140:0x147] = bytes.fromhex("A9 30 49 0C EA EA 60")  # LDA/EOR/NOP/NOP/RTS
Path(sys.argv[1]).write_bytes(rom)

# Separate boot ROM and two bank images: execute the same logical address
# under three bank selections. Cached translation must not survive a change
# of bank bytes even though the guest PC and memory pointer are unchanged.
folder = Path(sys.argv[1]).parent
bank_os = bytearray([0xEA] * 16384)
bank_os[0x3FFA:0x4000] = bytes.fromhex("00 C0 00 C0 00 C0")
program.clear()
seq("78 A2 FF 9A")                   # SEI; LDX #FF; TXS
for bank, value in [(0xC,0xAA),(0xD,0x55),(0xC,0xAA)]:
    seq(f"A9 {bank:02X} 8D 30 FE A0 00")
    start = len(program)
    seq(f"20 00 80 C9 {value:02X} F0 03 8D E0 FE")
    seq("C8 C0 40 D0")
    program.append((start-len(program)-1)&255)
seq("A9 A5 8D E2 FE")
bank_os[:len(program)] = program
(folder/"wasmjit_bank_os.rom").write_bytes(bank_os)
for bank,value in [("c",0xAA),("d",0x55)]:
    image = bytearray([0xEA]*16384)
    image[:7] = bytes.fromhex(f"A9 {value:02X} EA EA EA EA 60")
    (folder/f"wasmjit_bank_{bank}.rom").write_bytes(image)

# Exercise a collapsed RAM counter loop across real VIA IRQ deadlines, then
# patch its decrement into an increment. A read-only poll must resume after
# the interrupt changes the polled zero-page byte.
loops = bytearray([0xEA] * 16384)
loops[:16] = bytes.fromhex("A2 00 BD 00 C1 9D 00 10 E8 D0 F7 4C 00 10 EA EA")
loops[0x3FFA:0x4000] = bytes.fromhex("00 C2 00 C0 00 C2")
program.clear()
seq("78 A2 FF 9A A9 7F 8D 4E FE 8D 6E FE")  # SEI, stack, disable VIA IRQs
seq("A0 14")                                  # warm 20 calls
start = len(program)
seq("A2 00 20 C0 10 E0 00 F0 03 8D E0 FE")   # LDX 0; JSR; check X
seq("88 D0")
program.append((start - len(program) - 1) & 255)
seq("A9 E8 8D C1 10")                         # patch loop DEX -> INX
seq("A2 F0 20 C0 10 E0 00 F0 03 8D E0 FE")
# One-shot user VIA timer 1; IRQ triggers while a 256-iteration delay runs.
seq("A9 00 85 42 8D 6B FE A9 C0 8D 6E FE") 
seq("A9 40 8D 64 FE A9 00 8D 65 FE 58 A2 00 20 C0 10 78")
seq("A5 42 C9 01 F0 03 8D E0 FE")            # IRQ set sentinel
# Longer timer: heat the polling loop enough that it is compiled before IRQ.
seq("A9 00 85 42 8D 64 FE A9 08 8D 65 FE 58")
seq("A5 42 F0 FC 78")                        # LDA $42; BEQ back; SEI
seq("C9 01 F0 03 8D E0 FE A9 A5 8D E2 FE")
assert len(program) <= 0xC0
loops[0x100:0x100+len(program)] = program
loops[0x1C0:0x1C6] = bytes.fromhex("EA CA EA D0 FB 60")  # NOP DEX NOP BNE loop; RTS
# Preserve accumulator; clear timer IRQ and signal consumer.
loops[0x200:0x20A] = bytes.fromhex("48 AD 64 FE A9 01 85 42 68 40")
(folder/"wasmjit_loops.rom").write_bytes(loops)

# Hot cross-ROM calls: baseline caller bytes never change, but the inlined
# callee in a sideways ROM changes. Warm the region again after each switch.
region_os = bytearray([0xEA] * 16384)
region_os[0x3FFA:0x4000] = bytes.fromhex("00 C0 00 C0 00 C0")
program.clear()
seq("78 A2 FF 9A")
for bank,value in [(0xC,0xAA),(0xD,0x55),(0xC,0xAA)]:
    seq(f"A9 {bank:02X} 8D 30 FE A0 00 A2 03")
    start = len(program)
    seq(f"20 00 C3 C9 {value:02X} F0 03 8D E0 FE C8 D0")
    program.append((start-len(program)-1)&255)
    seq("CA D0")
    program.append((start-len(program)-1)&255)
seq("A9 A5 8D E2 FE")
region_os[:len(program)] = program
region_os[0x300:0x306] = bytes.fromhex("EA EA 20 00 80 60")
(folder/"wasmjit_region_os.rom").write_bytes(region_os)

# A data-dependent hot branch reverses with no change to any code bytes.
# Warm each phase long enough to exercise the initial trial, periodic
# review, delayed retry, and re-observation of the new dominant path.
adaptive_os = bytearray([0xEA] * 16384)
adaptive_os[0x3FFA:0x4000] = bytes.fromhex("00 C0 00 C0 00 C0")
program.clear()
seq("78 A2 FF 9A")
for condition, value, groups in [(0,0x11,40),(1,0x22,80),(0,0x11,80)]:
    seq(f"A9 {condition:02X} 85 42 A0 00 A2 {groups:02X}")
    start = len(program)
    # Force an interpreter/MMIO boundary before JSR. Otherwise the
    # enclosing loop can inline the test caller and hide its own profile.
    seq(f"AD 4D FE 20 00 C3 C9 {value:02X} F0 03 8D E0 FE C8 D0")
    program.append((start-len(program)-1)&255)
    seq("CA D0")
    program.append((start-len(program)-1)&255)
seq("A9 A5 8D E2 FE")
adaptive_os[:len(program)] = program
adaptive_os[0x300:0x30B] = bytes.fromhex("EA EA A5 42 F0 3A EA EA 4C 80 C3")
adaptive_os[0x340:0x349] = bytes.fromhex("A9 11 EA EA EA EA EA EA 60")
adaptive_os[0x380:0x389] = bytes.fromhex("A9 22 EA EA EA EA EA EA 60")
(folder/"wasmjit_adaptive_os.rom").write_bytes(adaptive_os)

# Three discontiguous ROM fragments form a hot cycle across the fixed
# MOS and the selected sideways bank. Change only the target bank bytes
# after warmup; the old generated cyclic path must never execute them.
# Re-arm a user VIA IRQ once the same-bank cyclic path is hot.
cyclic_os = bytearray([0xEA] * 16384)
cyclic_os[0x3FFA:0x4000] = bytes.fromhex("00 C2 00 C0 00 C2")
program.clear()
seq("78 A2 FF 9A A9 7F 8D 4E FE 8D 6E FE") # disable VIA IRQs
for bank, value, irq in [(0xC,0xAA,False),(0xC,0xAA,True),(0xD,0x55,False),(0xC,0xAA,False)]:
    seq(f"A9 {bank:02X} 8D 30 FE A9 10 85 43 A0 00 A2 00")
    if irq:
        seq("A9 00 85 42 A9 C0 8D 6E FE A9 00 8D 64 FE A9 10 8D 65 FE 58")
    seq(f"20 00 C3 C9 {value:02X} F0 03 8D E0 FE")
    if irq:
        seq("78 A5 42 C9 01 F0 03 8D E0 FE")
seq("A9 A5 8D E2 FE")
assert len(program) < 0x200
cyclic_os[:len(program)] = program
cyclic_os[0x200:0x20A] = bytes.fromhex("48 AD 64 FE A9 01 85 42 68 40")
cyclic_os[0x300:0x305] = bytes.fromhex("EA EA 4C 00 80")
# INY; BNE C300; DEC $43; BNE C300; RTS
cyclic_os[0x340:0x348] = bytes.fromhex("C8 D0 BD C6 43 D0 B9 60")
(folder/"wasmjit_cyclic_os.rom").write_bytes(cyclic_os)
for bank,value in [("c",0xAA),("d",0x55)]:
    image = bytearray([0xEA]*16384)
    image[:6] = bytes.fromhex(f"A9 {value:02X} E8 4C 40 C3")
    (folder/f"wasmjit_cyclic_{bank}.rom").write_bytes(image)

# Rejected ROM transitions separate hot compiled paths. Exercise nested
# JSR/RTS with stack wrap, status/branch bridges, and JMP (&02FF), whose
# high byte comes from &0200 on NMOS and &0300 on CMOS. Then run the same
# hot path across a real user VIA interrupt deadline.
for cpu, expected in [("nmos", 0x11), ("cmos", 0x22)]:
    image = bytearray([0xEA] * 16384)
    image[0x3FFA:0x4000] = bytes.fromhex("00 C2 00 C0 00 C2")
    program.clear()
    seq("78 A2 02 9A A9 7F 8D 4E FE 8D 6E FE")
    seq("A9 40 8D FF 02 A9 C3 8D 00 02 A9 C4 8D 00 03")
    for irq in (False, True):
        if irq:
            seq("A9 00 85 41 8D 6B FE A9 C0 8D 6E FE A9 00 8D 64 FE A9 10 8D 65 FE 58")
        seq("A9 04 85 42 A0 00 20 00 C3")
        seq(f"C9 {expected:02X} F0 03 8D E0 FE BA E0 02 F0 03 8D E0 FE")
        if irq:
            seq("78 A5 41 C9 01 F0 03 8D E0 FE")
    seq("A9 A5 8D E2 FE")
    assert len(program) < 0x200
    image[:len(program)] = program
    image[0x200:0x20a] = bytes.fromhex("48 AD 64 FE A9 01 85 41 68 40")
    image[0x300:0x305] = bytes.fromhex("EA EA 4C 10 C3")
    image[0x310:0x316] = bytes.fromhex("20 20 C3 4C 30 C3")
    image[0x320:0x322] = bytes.fromhex("38 60")
    image[0x330:0x336] = bytes.fromhex("B0 06 78 8D E0 FE")
    image[0x338:0x33b] = bytes.fromhex("6C FF 02")
    image[0x340:0x346] = bytes.fromhex("A9 11 EA 4C 50 C3")
    image[0x440:0x446] = bytes.fromhex("A9 22 EA 4C 50 C3")
    image[0x350:0x358] = bytes.fromhex("C8 D0 AD C6 42 D0 A9 60")
    (folder/f"wasmjit_bridge_{cpu}.rom").write_bytes(image)

# A recurring VIA deadline is shorter than a full 32-instruction block.
# Heat a budget-aware prefix, then change sideways ROM banks at the same
# logical PC. Both the original baseline and its prefix must be invalidated.
prefix_os = bytearray([0xEA] * 16384)
prefix_os[0x3FFA:0x4000] = bytes.fromhex("00 C2 00 C0 00 C2")
program.clear()
seq("78 A2 FF 9A A9 7F 8D 4E FE 8D 6E FE")
# Continuous T1 with interrupts masked; hardware still schedules deadlines.
seq("A9 40 8D 6B FE A9 20 8D 64 FE A9 00 8D 65 FE")
for bank, value in [(0xC,0xAA),(0xD,0x55),(0xC,0xAA)]:
    seq(f"A9 {bank:02X} 8D 30 FE A0 00 A2 04")
    start = len(program)
    seq(f"20 00 80 C9 {value:02X} F0 03 8D E0 FE C8 D0")
    program.append((start-len(program)-1)&255)
    seq("CA D0")
    program.append((start-len(program)-1)&255)
seq("A9 A5 8D E2 FE")
prefix_os[:len(program)] = program
(folder/"wasmjit_prefix_os.rom").write_bytes(prefix_os)
for bank,value in [("c",0xAA),("d",0x55)]:
    image=bytearray([0xEA]*16384)
    # Repeated stores and increments give observable prefix side effects.
    body=bytes.fromhex(f"A9 {value:02X} 85 44") + bytes.fromhex("E6 45 EA")*13 + bytes.fromhex("60")
    image[:len(body)]=body
    (folder/f"wasmjit_prefix_{bank}.rom").write_bytes(image)

# Warm a sideways RAM block and then patch its immediate at the same PC.
# Select a real ROM first, then switch to writable bank F; return to ROM
# and the RAM bank again, to catch accidental token reuse.
swram_os = bytearray([0xEA]*16384)
swram_os[0x3FFA:0x4000] = bytes.fromhex("00 C0 00 C0 00 C0")
program.clear()
seq("78 A2 FF 9A A9 0C 8D 30 FE A9 0F 8D 30 FE")
# Populate 8000 with LDA #AA / NOP / NOP / NOP / RTS.
for i, value in enumerate([0xA9,0xAA,0xEA,0xEA,0xEA,0x60]):
    seq(f"A9 {value:02X} 8D {i:02X} 80")
for value in [0xAA,0x55,0x33]:
    seq(f"A9 {value:02X} 8D 01 80 A0 00 A2 03")
    start=len(program)
    seq(f"20 00 80 C9 {value:02X} F0 03 8D E0 FE C8 D0")
    program.append((start-len(program)-1)&255)
    seq("CA D0")
    program.append((start-len(program)-1)&255)
    seq("A9 0C 8D 30 FE A9 0F 8D 30 FE")
seq("A9 A5 8D E2 FE")
swram_os[:len(program)]=program
(folder/"wasmjit_swram_os.rom").write_bytes(swram_os)
