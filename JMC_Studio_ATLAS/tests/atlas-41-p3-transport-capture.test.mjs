import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createUnifiedEngineBridge } from '../server/unified-engine-bridge.mjs';

test('Phase 3 INTEGRATION: Scheduled future targetDeviceSamplePos + non-destructive preserveRaw manifest (zero sample trimming)', async () => {
  const bridge = createUnifiedEngineBridge();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'atlas-41-p3-'));
  try {
    await bridge.start();
    const open = await bridge.openDevice({ backend: 'synthetic', sampleRate: 48000, blockSize: 128 });
    assert.equal(open.ok, true);

    await bridge.configureTrack({
      trackId: 1,
      kind: 'audio',
      inputEnabled: true,
      stereo: false,
      chL: 0,
      chR: 0,
      recArmed: true,
      monitorEnabled: true,
      muted: false,
      solo: false,
      gain: 1.0,
      pan: 0.0,
    });

    // Set latency compensation to 256 samples
    await bridge.setLatencyComp(256);

    // Wait a moment so deviceSamplePos advances
    await new Promise((r) => setTimeout(r, 80));
    const teleBefore = bridge.getLatestTelemetry();
    const currentDevPos = Number(teleBefore?.deviceSamplePos || 0);
    // Schedule future recording 1024 + 37 samples ahead (tests exact intra-block offset!)
    const scheduledDevPos = currentDevPos + 1024 + 37;

    const startRes = await bridge.startRecordingAt(4800, tmpDir, {
      targetDeviceSamplePos: scheduledDevPos,
      preserveRaw: true,
    });
    assert.equal(startRes.ok, true);

    // Wait ~250ms so scheduled capture fires and records several thousand frames
    await new Promise((r) => setTimeout(r, 250));
    const stopRes = await bridge.stopRecording();
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.files.length, 1);

    const f = stopRes.files[0];
    assert.equal(f.nonDestructive, true, 'preserveRaw must set nonDestructive=true');
    assert.equal(f.framesTrimmed, 0, 'Non-destructive capture MUST NOT destroy raw samples (framesTrimmed === 0)');
    assert.equal(f.compensationOffsetSamples, -256, 'Signed compensationOffsetSamples must equal -256');
    assert.equal(f.projectStartSample, 4800, 'projectStartSample must match requested targetSamplePos');
    assert.ok(f.firstDeviceSamplePos >= scheduledDevPos, `firstDeviceSamplePos (${f.firstDeviceSamplePos}) must be >= scheduledDevPos (${scheduledDevPos})`);
    assert.ok(f.firstDeviceSamplePos - scheduledDevPos < 128, `firstDeviceSamplePos must activate on exact scheduled sample (delta=${f.firstDeviceSamplePos - scheduledDevPos})`);
    assert.ok(f.lastDeviceSamplePos > f.firstDeviceSamplePos, 'lastDeviceSamplePos must advance beyond firstDeviceSamplePos');
    assert.ok(f.framesWritten > 1000, `Expected > 1000 captured frames, got ${f.framesWritten}`);
    assert.equal(f.sampleRate, 48000);
    assert.equal(f.channels, 1);
    assert.equal(f.overruns, 0);
  } finally {
    await bridge.stop().catch(() => {});
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});
