# Core Lock: recovery candidate (not a certified release)

Base: 4.1.2 675aa8592ba775f42609f3f4fea53f10b18145a9.
Physically tested reference: 4.1.1 d4c72e6d4444ae6f9cd7cebf600bc71467b58df9.
Protected branch: backup/atlas-4.1.1-physical-baseline.

Field report: ASIO 44100/512, callbacks 3726, xruns 0, native tracks [], server MIDI routes [], zero received/delivered events; worklet underruns 263. The snapshot is not sufficient to prove whether a controller note arrived at WinMM.

Confirmed source defects: restored native driver can start earlier than WebMIDI; desktop and native process both open physical MIDI; native all-device wildcard is missing; frontend can assert native ownership based only on a running process and cached telemetry; track/monitor rehydration lacks session epoch dependency; old render loop may restart from WebSocket; persisted WASAPI hyphenated backend silently normalizes to WebAudio; muting the WebAudio master also mutes the PCM export tap; native click fader uses wrong units.

Candidate changes: single desktop physical MIDI ingress (existing WebMIDI -> server -> native VSTi control plane); standalone C++ physical MIDI remains available; process startup coalescing; effective driver/epoch gate, rehydrate existing tracks and monitors on transitions, separate listening gate, correct MIDI wildcard and click gain, expose route-sync errors. Added executable regression tests for ownership, process coalescing and native render guard. No claimed physical validation.

Remaining gates: physical commercial VSTi and FX, input hotplug (USB/BLE), native count-in/sample scheduling, long-session drift and eight video tiles, sample-rate/plugin reconfiguration, project persistence and render parity, camera lifecycle, full code audit/security. Do not install or promote based solely on green CI. This is a source recovery candidate on a separate Git branch, not a parallel application or a published version.
