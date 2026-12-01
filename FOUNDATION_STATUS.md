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

## Checkpoint 02 — native duplex infrastructure (2026-12-01)

Implemented on the same Foundation branch, with no release/version change. Native ASIO now negotiates rate, driver-compatible buffer granularity and input/output channel formats, opens both directions in a single session when duplex is requested, handles reset/rate-change notification, reports actual parameters, and outputs silence when a valid render is absent. The existing capture-only mode remains supported. Added a C++ block exchange with bounded preallocated queues, sequence-tagged JMD2 packets, late render rejection, independent L/R PCM, and a Node bridge. The new duplex command is isolated and NOT yet connected to the musical graph, UI, VST host, video record path or export. It does not automatically route input to output.

Capture API now reserves one recording before asynchronous directory creation, rejects invalid backends rather than using a silent synthetic fallback, waits for native confirmation, and reports actual negotiated rate/block size. The frontend status distinguishes actual parameters from requested ones.

A focused Ubuntu/Windows workflow compiles only SIGNAL, runs portable native tests, exercises the synthetic duplex subprocess and API lifecycle, runs F01 routing tests and TypeScript. The expensive Windows packaging workflow no longer runs automatically on this branch; its manual trigger is preserved. No installer generated.

- Run 46732731309, commit 65e19ed: native engine compiled on Ubuntu and Windows; all focused suites passed. However Windows synthetic audio rendered only 146/211 callback blocks, 65 silent, 60 output submissions rejected. This fails musical continuity expectations despite green CI. Ubuntu 202/207, zero capture loss.
- Follow-up changes: event-driven worker wake (Windows event/Linux eventfd), scoped Windows 1-ms timer resolution for synthetic/worker scheduling, stricter gate requiring at least 95% rendered callbacks, both output channels, no capture/output queue loss or sequence gaps. Run 46733195288, commit d0ab4bd: Ubuntu native contract and four tests passed (203/208, five silent, zero rejected/late/dropped output or capture gaps); renderer three tests and typecheck passed. Windows also completed successfully: 203/207 callback blocks rendered (98.07% vs 69.19% in the first run), four silent, zero rejected, late or dropped output, zero capture drops, both channels audible in all 203 rendered blocks. Four native/API tests passed, no skips. All three focused jobs completed successfully. These are simulated audio I/O results, not physical latency measurements. The test lead is four 256-frame periods (about 21.3 ms of target scheduling offset), not the final low-latency vocal design.

F03 is still required: connect one persistent hardware session to the SIGNAL graph without parallel timer-driven playback; derive actual rate/block size for every route, dry capture independent of monitoring, input mono-to-stereo mapping and actual VST3 processing, then measure physical round-trip latency and stability. F04 remains required for commercial VSTi compatibility and GUI/processor state. No release until Windows and hardware gates are met.
