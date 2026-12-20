# Checking rotary preset switches

The pedal uses two A2-Lite engines and one convolver. A single-capture preset,
including one with a cabinet IR, leaves a free engine. The next capture can warm
in that engine while the old sound plays. The callback fades both output
channels to zero over 48 frames, then releases the old engines to the main loop.
The main loop finishes the new chain and publishes it for a 48-frame fade-in.
Explicit footswitch bypass keeps passing dry audio throughout.

## What stays in the quiet interval

The current A2-Lite revision warms a capture by processing 6,347 silent samples.
The table counts whole warmups performed **after** fade-out. A cabinet counts as
zero NAM engines. Replacing an active cabinet still requires installing its
new filter in the single convolver while muted.

| Old preset | Next preset | Before | After |
| --- | --- | ---: | ---: |
| One NAM | One NAM | 1 | 0 |
| One NAM | Two NAMs | 2 | 1 |
| Two NAMs | One NAM | 1 | 1 |
| Two NAMs | Two NAMs | 2 | 2 |
| Empty | One or two NAMs | 1 or 2 | 0 |

Preparation still costs CPU. Audio interrupts can lengthen the time from
turning the selector to hearing the next sound. The change removes the fixed
3 ms sleep and avoids passing dry input during the handoff. It does not
guarantee gapless playback or a specific total switch time.

## Reproduce the host checks

Run `make test-switch` at the repository root with the pinned submodules,
a C compiler and a C++17 compiler. The test uses the portable kernels from
the Cortex-M7 engine sources and the AC10 and Ampeg files in the A2 test set.
It checks each arrangement of the two physical engines against a freshly
warmed reference for 16 blocks. It also checks the previous sound during
staging, a bad second capture, invalid flash offsets, a non-finite IR,
deliberate empty slots and 1,000 handoffs between two host threads.

For the audio handoff test, the processed signal is a constant −0.5 and dry
input is +0.75. During 250 simulated load blocks both outputs must be exactly
zero and the renderer must not run. In bypass both must remain +0.75. These
are synthetic levels that make even one leaked sample easy to identify.

## Check on a Daisy board

1. Build release and `LOGGING=1` separately. Flash a test bank with one NAM,
   one NAM plus a 4,096-tap cabinet, two NAMs and an empty slot.
2. Record a repeatable dry source alongside the pedal output. Switch among
   all four slots in both directions. Check for clean input during the empty
   slot and bypass, and no clean burst between two loaded positions.
3. Hold a note through fast turns and stop between detents. The last valid
   position must keep playing until the selector settles. Repeat while bypassed.
4. With logging enabled, compare the number of staged captures to the table.
   The install log covers only the work after fade-out, at millisecond clock
   resolution. Check the callback maximum and overrun counter during staging.
   Measure the audible gap from the release recording, since USB logging adds work.
5. In a separate test bank, damage one byte in the second capture. Select the
   bad preset from a working one. Audio and the preset LED should stay on the
   previous slot. Restore the original bank after testing.

The host tests and firmware cross-builds do not exercise physical switches,
USB timing, the audio converter or interrupt headroom on a board.
