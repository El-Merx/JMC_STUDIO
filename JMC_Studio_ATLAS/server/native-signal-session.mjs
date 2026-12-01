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
  let closed = false, pending = null, closing = null, latestCapture = -1;
  // A single stdout chunk may contain several callback packets, especially on Windows.
  // Bound work by the existing render lead, rather than discarding every packet after the first
  // merely because the promise continuation has not had a chance to run yet.
  const queue = [];
  const counters = { inputBlocks: 0, inputSequenceGaps: 0, renderBusyDrops: 0, maxQueuedBlocks: 0, rendered: 0, submitted: 0, submitRejected: 0, errors: 0, lastError: '' };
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
    latestCapture = block.sequence;
    while (queue.length && (queue.length >= leadBlocks || queue[0].sequence + leadBlocks <= latestCapture)) {
      queue.shift(); counters.renderBusyDrops++;
    }
    queue.push(block);
    counters.maxQueuedBlocks = Math.max(counters.maxQueuedBlocks, queue.length);
    drain();
  }
  function drain() {
    if (pending || closed) return;
    pending = Promise.resolve().then(async () => {
      while (!closed && queue.length) {
        const block = queue.shift();
        if (block.sequence + leadBlocks <= latestCapture) { counters.renderBusyDrops++; continue; }
        try {
          const result = await engine.renderNativeBlock(token, block);
          counters.rendered++;
          if (!closed) {
            if (worker.submit(result.sequence + leadBlocks, result.samples)) counters.submitted++;
            else counters.submitRejected++;
          }
        } catch (error) { fail(error); }
      }
    }).finally(() => {
      pending = null;
      if (queue.length && !closed) drain();
    });
  }
  worker.events.on('capture', capture);
  function close() {
    if (closing) return closing;
    closed = true;
    worker.events.off('capture', capture);
    queue.length = 0;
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
