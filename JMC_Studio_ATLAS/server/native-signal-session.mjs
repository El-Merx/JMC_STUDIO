// Explicit engineering session: connects native hardware callbacks to the SIGNAL master.
// Not enabled by the normal renderer/device preferences yet. Callers must reserve the device.
import { openNativeDuplex } from './native-duplex.mjs';

export async function openNativeSignalSession(engine, {
  profile = {}, leadBlocks = 4, configure = async () => {},
  onDryInput = null, openDevice = openNativeDuplex,
} = {}) {
  if (!Number.isInteger(leadBlocks) || leadBlocks < 1 || leadBlocks > 8) throw new Error('Invalid native render lead');
  const worker = openDevice(profile);
  let token;
  try {
    const actual = await worker.ready;
    token = await engine.acquireNativeClock(actual);
    await configure(engine, actual);
  } catch (error) {
    await worker.close();
    if (token) await engine.releaseNativeClock(token);
    throw error;
  }
  let closed = false, pending = null, closing = null;
  const counters = { inputBlocks: 0, inputSequenceGaps: 0, renderBusyDrops: 0, rendered: 0, submitted: 0, submitRejected: 0, errors: 0, lastError: '' };
  const fail = error => { counters.errors++; counters.lastError = String(error?.message || error); };
  function capture(block) {
    if (closed) return;
    counters.inputBlocks++;
    counters.inputSequenceGaps += block.gap || 0;
    // Raw capture is deliberately dispatched even if the processor misses a deadline.
    // The tap must be non-blocking and must not mutate the source buffer.
    if (onDryInput) {
      try { onDryInput(block); } catch (error) { fail(error); }
    }
    if (pending) { counters.renderBusyDrops++; return; }
    pending = engine.renderNativeBlock(token, block).then(result => {
      counters.rendered++;
      if (!closed) {
        if (worker.submit(result.sequence + leadBlocks, result.samples)) counters.submitted++;
        else counters.submitRejected++;
      }
    }).catch(fail).finally(() => { pending = null; });
  }
  worker.events.on('capture', capture);
  function close() {
    if (closing) return closing;
    closed = true;
    worker.events.off('capture', capture);
    closing = (async () => {
      const result = await worker.close();
      await pending;
      await engine.releaseNativeClock(token);
      return { ...result, graph: { ...counters } };
    })();
    return closing;
  }
  // Unexpected child termination still relinquishes the engine clock and records the error.
  void worker.done.then(result => {
    if (!closed) { if (!result.ok) fail(result.error || 'Native device stopped unexpectedly'); void close().catch(fail); }
  });
  return { profile: worker.profile, stats: () => ({ ...counters }), close, done: worker.done };
}
