/** Configure only the mixer channel layout; never change captured samples or timing. */
export function configurePanInput(panner: StereoPannerNode, stereoInput = false): void {
  const count = stereoInput ? 2 : 1;
  const mode = stereoInput ? 'clamped-max' : 'explicit';
  if (panner.channelInterpretation !== 'speakers') panner.channelInterpretation = 'speakers';
  if (panner.channelCount !== count) panner.channelCount = count;
  if (panner.channelCountMode !== mode) panner.channelCountMode = mode;
}
