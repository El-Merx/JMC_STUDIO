# ATLAS FOUNDATION — engineering checkpoint 01

## Baseline and release policy
- Independent branch: engineering/atlas-foundation, based on 15cc31c652d5c18a546f4d3319a755dba2736864 (application 3.5.4; installer 3.5.4.1).
- No changes to main, baseline-3.0.1, audit/3.1.0 or engineering/atlas-native-complete.
- No version increment, installer publication or claim of production readiness. Intermediate commits skip the expensive Windows packaging workflow intentionally; consolidate after targeted tests and architecture work.

## Implemented in checkpoint 01
- Separate MIDI audition/arming from the physical camera target. Instrument tracks can be armed from the mixer and Studio; preserve the armed track when starting clip playback. Remove duplicate route initialization during MIDI import.
- Report route-sync failures and server-skipped MIDI instruments instead of silently counting them as successful.
- AUTO routes only to armed tracks (or active recording); preserve note-off for held notes after disarming. Explicit IN and existing armed-OFF recording behavior are not otherwise redefined here.
- Remap controller and pitch-bend event channels with note channels; preserve note-off source channels in stop/disconnect handling.
- Apply the default WebAudio output choice when clearing an explicit sink.
- Float the mixer track context menu above the scroll container with adaptive position, viewport bounds and Escape/click/scroll dismissal.
- Translate one-based physical input labels into zero-based native indices. Pass the requested block size through the existing API to the native capture engine. Correct new track labels and avoid replacing a different device's captured track by channel index alone.
- Filter native capture choices to ASIO drivers or WASAPI capture endpoints as appropriate; clear stale device choice on backend changes.
- Add tests/foundation-routing.test.mjs to the existing regression suite.

## Evidence and limitations
Comparative checks executed on fetched source using injected test doubles: 5 playback/diagnostic checks, 7 server MIDI routing/packing checks; all passed after modification. 6 channel-conversion checks and 3 source-contract checks passed. These are isolated logic and static checks, NOT a Windows build, full npm test run, actual MIDI controller, commercial VST or hardware measurement. The repository regression file is ready for execution with node --import tsx --test tests/foundation-routing.test.mjs inside JMC_Studio_ATLAS. Visual placement remains to be checked in Electron.

## Critical next engineering scope (not implemented)
1. Define one authoritative device/session contract: requested versus negotiated rate, hardware block, input/output channels, driver state and explicit errors. ASIO currently creates only input buffers in AsioCapture, not a full-duplex output path. The native capture workflow opens on REC; WebAudio and the SIGNAL live worker still use different clocks and output contexts.
2. Implement persistent native full-duplex device ownership with a single hardware sample timeline, preallocated bounded queues, no synchronous disk/UI/HTTP work on audio callbacks, safe reconfiguration, dry capture and independent monitor routing. Preserve a clearly labeled compatibility backend.
3. Integrate VST3/VSTi, native DSP, master/buses and MIDI into the same effective graph. Check GUI/processor state synchronization, active output bus negotiation, MIDI channel and note identity, per-channel sustain and plugin faults. Avoid global waits on the slowest worker. Test actual audio through the output, including software monitoring of mono inputs centered L/R; do not treat interface direct monitoring as a fix.
4. Audit physical and VSTi audiovisual capture separately: selected track versus master, pre/post-FX, dry mono, metronome excluded, audio/video anchors and offset/drift. Validate route changes, stop, pause, seek, loop, project load/save and import; retain the original project data.
5. Keep existing Flagship Glass UI and 3.5.4.1 installer contract. Run targeted tests before a consolidated build; no merge/release until evidence and hardware validation. Compare real UMC1820 input/output latency and VST playback with the same driver/configuration in a reference DAW. Verify Roland SRX Piano, EZdrummer, EZbass, Mantra and SWAM with licensed plugins on the user's Windows computer.
6. Remaining known risks: armed OFF/recording audibility policy, stale/multiple routing updates, device negotiation and actual ASIO block size, explicit stereo vs mono semantics, all commercial instrument behavior, UI and Windows build, export/live parity, full regression and installer interaction. No blanket approval.
