export interface PcmChunk {
  left: Float32Array;
  right: Float32Array;
  /** AudioContext.currentTime (seconds) corresponding to sample 0 of this chunk. */
  startTimeSec: number;
}

export interface StitchedPcmResult {
  left: Float32Array;
  right: Float32Array;
  sampleRate: number;
  durationSec: number;
  /** Number of silent samples inserted to preserve gaps between captured blocks. */
  gapSamples: number;
  /** Number of duplicate/overlapping samples discarded. */
  overlapSamples: number;
}

/**
 * Rebuilds a stereo PCM timeline from timestamped audio blocks and trims it to
 * targetStartAudioTimeSec. Unlike simple concatenation, this preserves the
 * AudioContext clock: dropped callback time becomes silence instead of silently
 * shifting every sample that follows it.
 *
 * Chunks are aligned to integer AudioContext sample frames. Small overlaps caused
 * by timestamp rounding are discarded from the later block. Real gaps are kept
 * as silence. This is deliberately deterministic and does not depend on callback
 * arrival order.
 */
export function stitchAndTrimPcmChunks(
  chunks: PcmChunk[],
  sampleRate: number,
  targetStartAudioTimeSec: number,
  targetEndAudioTimeSec?: number
): StitchedPcmResult | null {
  if (
    chunks.length === 0 ||
    !Number.isFinite(sampleRate) ||
    sampleRate <= 0 ||
    !Number.isFinite(targetStartAudioTimeSec) ||
    (targetEndAudioTimeSec !== undefined && !Number.isFinite(targetEndAudioTimeSec))
  ) {
    return null;
  }

  const validChunks = chunks
    .filter(
      (chunk) =>
        chunk.left.length > 0 &&
        chunk.right.length > 0 &&
        Number.isFinite(chunk.startTimeSec)
    )
    .map((chunk) => ({
      ...chunk,
      frame: Math.round(chunk.startTimeSec * sampleRate),
      length: Math.min(chunk.left.length, chunk.right.length),
    }))
    .sort((a, b) => a.frame - b.frame);

  if (validChunks.length === 0) return null;

  const targetFrame = Math.round(targetStartAudioTimeSec * sampleRate);
  const capturedEndFrame = validChunks.reduce(
    (latest, chunk) => Math.max(latest, chunk.frame + chunk.length),
    Number.MIN_SAFE_INTEGER
  );
  const requestedEndFrame =
    targetEndAudioTimeSec === undefined
      ? capturedEndFrame
      : Math.round(targetEndAudioTimeSec * sampleRate);
  const outputEndFrame = Math.min(capturedEndFrame, requestedEndFrame);

  // Nothing was captured at or after the requested musical start. Returning
  // unrelated pre-roll audio here would create a deceptively valid but misaligned take.
  if (outputEndFrame <= targetFrame) return null;

  const outputLength = outputEndFrame - targetFrame;
  if (!Number.isSafeInteger(outputLength) || outputLength <= 0) return null;

  const left = new Float32Array(outputLength);
  const right = new Float32Array(outputLength);
  let lastWrittenFrame = targetFrame;
  let gapSamples = 0;
  let overlapSamples = 0;
  const internalGaps: {before:number;after:number}[]=[];

  for (const chunk of validChunks) {
    const chunkEnd = chunk.frame + chunk.length;
    if (chunkEnd <= targetFrame || chunk.frame >= outputEndFrame) continue;

    const overlap = Math.max(0, lastWrittenFrame - Math.max(chunk.frame, targetFrame));
    if (overlap > 0) overlapSamples += Math.min(overlap, chunk.length);
    const sourceStart = Math.max(0, targetFrame - chunk.frame, lastWrittenFrame - chunk.frame);
    const destinationFrame = chunk.frame + sourceStart;
    const copyLength = Math.max(0, chunk.length - sourceStart);
    if (copyLength === 0) continue;

    const clippedStart = Math.max(destinationFrame, targetFrame);
    const clippedSourceStart = sourceStart + (clippedStart - destinationFrame);
    const finalLength = Math.min(
      copyLength - (clippedSourceStart - sourceStart),
      outputEndFrame - clippedStart
    );
    if (finalLength <= 0) continue;

    if (clippedStart > lastWrittenFrame) {
      if(lastWrittenFrame>targetFrame)internalGaps.push({before:lastWrittenFrame-targetFrame,after:clippedStart-targetFrame});
      gapSamples += clippedStart - lastWrittenFrame;
    } else if (clippedStart < lastWrittenFrame) {
      overlapSamples += Math.min(finalLength, lastWrittenFrame - clippedStart);
      continue;
    }

    const outputOffset = clippedStart - targetFrame;
    left.set(chunk.left.subarray(clippedSourceStart, clippedSourceStart + finalLength), outputOffset);
    right.set(chunk.right.subarray(clippedSourceStart, clippedSourceStart + finalLength), outputOffset);
    lastWrittenFrame = clippedStart + finalLength;
  }

  // Smooth only the existing edges of internal holes. Do not move or invent samples.
  const edge=Math.floor(sampleRate*.003);
  for(const gap of internalGaps){
    const n=Math.min(edge,gap.before);for(let i=0;i<n;i++){const g=(n-1-i)/Math.max(1,n-1);left[gap.before-n+i]*=g;right[gap.before-n+i]*=g;}
    const m=Math.min(edge,outputLength-gap.after);for(let i=0;i<m;i++){const g=i/Math.max(1,m-1);left[gap.after+i]*=g;right[gap.after+i]*=g;}
  }

  // Avoid retaining a long block of silence when a callback starts well after the
  // requested downbeat. A short leading gap is useful and preserves alignment.
  const capturedSamples = outputLength - gapSamples;
  if (capturedSamples < Math.min(Math.floor(sampleRate * 0.05), outputLength)) return null;

  // Short edge fades suppress discontinuity clicks without changing the session clock.
  const fadeInSamples = Math.min(outputLength, Math.floor(sampleRate * 0.003));
  for (let i = 0; i < fadeInSamples; i++) {
    const gain = i / Math.max(1, fadeInSamples);
    left[i] *= gain;
    right[i] *= gain;
  }

  const fadeOutSamples = Math.min(outputLength, Math.floor(sampleRate * 0.005));
  for (let i = 0; i < fadeOutSamples; i++) {
    const gain = (fadeOutSamples - i) / Math.max(1, fadeOutSamples);
    const index = outputLength - fadeOutSamples + i;
    left[index] *= gain;
    right[index] *= gain;
  }

  return {
    left,
    right,
    sampleRate,
    durationSec: outputLength / sampleRate,
    gapSamples,
    overlapSamples,
  };
}
