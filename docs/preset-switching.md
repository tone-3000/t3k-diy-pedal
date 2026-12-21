# Checking rotary preset switches

Turn from a two-capture preset to another one. The old preset should respond
to every new note until the new one takes over. The preset LED should follow
the sound. An invalid selection keeps the previous sound and LED. An empty
slot intentionally plays the clean input.

## How the handoff works

The main loop prepares the inactive chain. It checks the complete bank entry,
sets up any cabinet, sets levels and prepares each A2-Lite capture in 23
steps. The loop checks the controls between steps. Moving to a different
detent cancels unfinished work. An ambiguous position pauses the warmup.

The pinned engine normally runs 6,347 silent frames in 133 calls. On a
freshly reset capture, each settled layer receives a constant signal.
One frame gives the value to fill the following layer's entire history,
including its mirror. After 22 fills the last 15 silent frames prepare the
output filter. This shortcut only applies to this A2-Lite layout. It does
not skip samples of live input or change the weights. A faster warmup
does not measure the time spent on flash access, validation or the rotary
control itself.

The audio callback keeps processing live input through the old chain until
the new one is ready. It then renders the new chain once and acknowledges
the swap. Only then can the main loop reuse the previous chain's storage.
The callback never waits for the main loop or runs two chains at once.

On the switching block the output moves from the last sample of the old
chain to the fresh signal over 16 frames (one third of a millisecond at
48 kHz). Both channels carry the same mono result. A constant signal at the
same level stays flat. Bypass skips this smoothing.

There is no scheduled mute or dry fallback between populated presets. The
new cabinet starts with empty history and the old cabinet tail ends at the
switch. A delayed IR, a quiet capture or the gate can still produce silence.
The time from turning the knob to hearing the change depends on spare CPU
time. A two-capture preset leaves less time for preparation.

## Memory cost

Each chain needs either a second NAM history or a cabinet arena. Both use
the same storage on that side. The two sides share the read-only FFT tables.
The firmware needs no additional hardware or bank format changes.

| Linker region | Release at 4ab84df | New release | New logging | Available |
| --- | ---: | ---: | ---: | ---: |
| AXI SRAM | 295,592 B | 440,744 B | 440,744 B | 524,288 B |
| DTCM | 30,008 B | 56,696 B | 56,696 B | 131,072 B |
| ITCM | 23,832 B | 23,760 B | 23,864 B | 65,536 B |
| External SDRAM | 0 B | 0 B | 0 B | Not required |

These are linker totals from Arm GNU 15.2.1. Peak stack use remains unmeasured.

## Reproduce the host checks

Run `make test-switch` from the repository root with the pinned submodules,
a C compiler and a C++17 compiler. The test uses the portable A2-Lite kernels,
the AC10 and Ampeg files in the A2 test set, and daisyConvol's reference FFT.

- All 16 pairs of empty, one NAM, two NAMs and NAM plus cabinet run on both
  physical sides. Each old chain must match a fresh reference while the
  other warms. From sample 16 onward the incoming chain must match a
  freshly warmed reference across the rest of the 16 test blocks.
- At synthetic levels of −0.50 and −0.25, the renderer must run exactly
  once per callback, including 250 blocks waiting for the change. The
  handoff must stay within those levels. A forced zero or the +0.75 dry
  input would fail the check.
- Other tests cover bypass, empty slots, bad offsets, a damaged second
  capture, a non-finite IR and 1,000 handoffs between two host threads.

## Check on a Daisy board

1. Build release and `LOGGING=1` separately. Flash a test bank with one NAM,
   one NAM plus a 4,096-tap cabinet, two NAMs and an empty slot.
2. Record a repeatable dry source alongside the pedal output. Switch among
   all four slots in both directions. Check for clean input during bypass
   and the empty slot, and for dry bursts or dropouts between loaded slots.
3. Repeat with two different dual-NAM presets. Hold a note through fast turns,
   play a new note during preparation and stop between detents. The last
   accepted sound should keep responding. Repeat while bypassed.
4. In the logging build, record the reported time to activation, callback
   maximum and overrun count. Check that the maximum stays below the
   480,000-cycle deadline at 480 MHz and that overruns stay at zero.
   Verify the release recording separately because USB logging adds work.
5. In a separate test bank, damage one byte in the second capture. Select the
   bad preset from a working one. Audio and the preset LED should stay on the
   previous slot. Restore the original bank after testing.

Host tests and firmware cross-builds cannot establish the switch time,
audio quality or interrupt headroom on a physical board.
