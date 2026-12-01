import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeDuplexBlock, createDuplexParser, openNativeDuplex } from '../server/native-duplex.mjs';

test('JMD2 parser preserves independent channels, fragmented packets, and sequence gaps', () => {
  const received = [];
  const parser = createDuplexParser(block => received.push(block));
  const a = encodeDuplexBlock(0, 2, 2, Float32Array.of(0.25, -0.5, 0.125, 0));
  const b = encodeDuplexBlock(2, 2, 2, Float32Array.of(0.5, 0.25, -0.25, -0.5));
  parser.push(a.subarray(0, 7));
  parser.push(Buffer.concat([a.subarray(7), b.subarray(0, 25)]));
  parser.push(b.subarray(25)); parser.finish();
  assert.deepEqual(received.map(x => x.sequence), [0, 2]);
  assert.deepEqual(received.map(x => x.gap), [0, 1]);
  assert.deepEqual([...received[0].samples], [0.25, -0.5, 0.125, 0]);
  assert.throws(() => parser.push(a), /out-of-order/);
  const bad = Buffer.from(a); bad.writeUInt32LE(0, 0);
  assert.throws(() => createDuplexParser(() => {}).push(bad), /Invalid/);
  const short = createDuplexParser(() => {}); short.push(a.subarray(0, 29));
  assert.throws(() => short.finish(), /Truncated/);
});

test('Native synthetic duplex uses one callback clock, negotiated format and independent output channels', { timeout: 20000 }, async () => {
  // The native executable must be compiled beforehand. This test is never skipped.
  const worker = openNativeDuplex({ backend: 'synthetic', sampleRate: 48000, blockFrames: 256, inputChannels: 2 });
  let received = 0, submitted = 0, previous = -1, inputSignal = false, ordering = true, gapCount = 0;
  try {
    const profile = await worker.ready;
    assert.equal(profile.physical, false);
    assert.equal(profile.sampleRate, 48000);
    assert.equal(profile.blockFrames, 256);
    assert.equal(profile.inputChannels, 2);
    assert.equal(profile.outputChannels, 2);
    const stereo = new Float32Array(profile.blockFrames * 2);
    for (let i = 0; i < profile.blockFrames; i++) { stereo[i * 2] = 0.125; stereo[i * 2 + 1] = -0.25; }
    worker.events.on('capture', block => {
      ordering &&= block.sequence > previous;
      previous = block.sequence;
      gapCount += block.gap;
      inputSignal ||= block.samples.some(v => Math.abs(v) > 0.001);
      received++;
      if (worker.submit(block.sequence + 4, stereo)) submitted++;
    });
    await new Promise(resolve => setTimeout(resolve, 1100));
  } finally {
    const result = await worker.close();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok(received >= 40, `Only ${received} callback blocks`);
    assert.ok(submitted >= 30);
    assert.equal(ordering, true);
    assert.equal(inputSignal, true);
    // Require continuity, not merely the existence of nonzero samples. Initial pipeline priming is excluded.
    assert.ok(result.renderedBlocks / result.callbackBlocks >= 0.95, `Duplex continuity below 95%: ${JSON.stringify(result)}`);
    assert.equal(result.audibleLeftBlocks, result.renderedBlocks);
    assert.equal(result.audibleRightBlocks, result.renderedBlocks);
    assert.equal(result.captureDrops, 0);
    assert.equal(result.outputDrops, 0);
    assert.equal(gapCount, 0);
    assert.equal(result.callbackBlocks, result.renderedBlocks + result.silentBlocks);
    assert.equal(result.formatFaults, 0);
    assert.equal(result.deviceXruns, 0);
    console.log('Native synthetic duplex counters:', { received, submitted, gapCount, ...result });
  }
});
