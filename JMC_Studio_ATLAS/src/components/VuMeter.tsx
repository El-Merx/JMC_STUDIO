import { useEffect, useRef } from 'react';
import { studioAudioEngine } from '../audio/StudioAudioEngine';

interface VuMeterProps {
  mode: 'input' | 'master' | 'track';
  trackId?: number;
  orientation: 'horizontal' | 'vertical';
  stereo?: boolean;
  width?: number;
  height?: number;
  className?: string;
  onClipChange?: (clipping: boolean) => void;
}

/**
 * Zero-React-re-render canvas VU meter reading real-time AnalyserNode peaks
 * directly from StudioAudioEngine with smooth decay and peak hold.
 */
export function VuMeter({
  mode,
  trackId = 0,
  orientation,
  stereo = false,
  width,
  height,
  className = '',
  onClipChange,
}: VuMeterProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const clipCallbackRef = useRef(onClipChange);
  clipCallbackRef.current = onClipChange;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let rafId = 0;
    let smoothL = 0;
    let smoothR = 0;
    let peakHoldL = 0;
    let peakHoldR = 0;
    let peakHoldFramesL = 0;
    let peakHoldFramesR = 0;
    let lastClip = false;

    const drawBar = (
      x: number,
      y: number,
      w: number,
      h: number,
      level: number,
      peak: number
    ) => {
      // Background track
      ctx.fillStyle = '#0A0B0E';
      ctx.fillRect(x, y, w, h);

      const segments = orientation === 'vertical' ? 18 : 22;
      const gap = 1.5;

      if (orientation === 'vertical') {
        const segH = (h - gap * (segments - 1)) / segments;
        for (let i = 0; i < segments; i++) {
          const frac = (i + 1) / segments;
          const sy = y + h - (i + 1) * segH - i * gap;
          const active = level >= frac - 0.03;
          const isPeak = peak > 0.04 && Math.abs(peak - frac) < 1 / segments;

          if (active || isPeak) {
            if (frac > 0.88) ctx.fillStyle = '#EF4444';
            else if (frac > 0.66) ctx.fillStyle = '#FACC15';
            else ctx.fillStyle = '#84CC16';
          } else {
            ctx.fillStyle = '#1B1F27';
          }
          ctx.fillRect(x, sy, w, Math.max(1, segH));
        }
      } else {
        const segW = (w - gap * (segments - 1)) / segments;
        for (let i = 0; i < segments; i++) {
          const frac = (i + 1) / segments;
          const sx = x + i * (segW + gap);
          const active = level >= frac - 0.03;
          const isPeak = peak > 0.04 && Math.abs(peak - frac) < 1 / segments;

          if (active || isPeak) {
            if (frac > 0.88) ctx.fillStyle = '#EF4444';
            else if (frac > 0.66) ctx.fillStyle = '#FACC15';
            else ctx.fillStyle = '#84CC16';
          } else {
            ctx.fillStyle = '#1B1F27';
          }
          ctx.fillRect(sx, y, Math.max(1, segW), h);
        }
      }
    };

    let lastPaint=-Infinity;
    const render = (now:number) => {
      if(canvas.closest('[hidden]')||(mode!=='input'&&now-lastPaint<((globalThis as any).JMCOrigin?.meterInterval()??32))){rafId=requestAnimationFrame(render);return;}
      lastPaint=now;
      let rawL = 0;
      let rawR = 0;
      let clipping = false;

      if (mode === 'input') {
        const reading = studioAudioEngine.getInputMeterReading();
        rawL = reading.left;
        rawR = reading.right;
        clipping = reading.clipping;
      } else if (mode === 'master') {
        const reading = studioAudioEngine.getMasterMeterReading();
        rawL = reading.left;
        rawR = reading.right;
        clipping = reading.clipping;
      } else {
        const val = studioAudioEngine.getTrackMeterLevel(trackId);
        rawL = val;
        rawR = val;
        clipping = val > 0.95;
      }

      if (clipping !== lastClip) {
        lastClip = clipping;
        clipCallbackRef.current?.(clipping);
      }

      // Fast attack, smooth studio ballistics release
      smoothL = rawL > smoothL ? rawL : smoothL * 0.88;
      smoothR = rawR > smoothR ? rawR : smoothR * 0.88;

      if (smoothL >= peakHoldL) {
        peakHoldL = smoothL;
        peakHoldFramesL = 28;
      } else if (peakHoldFramesL > 0) {
        peakHoldFramesL--;
      } else {
        peakHoldL *= 0.95;
      }

      if (smoothR >= peakHoldR) {
        peakHoldR = smoothR;
        peakHoldFramesR = 28;
      } else if (peakHoldFramesR > 0) {
        peakHoldFramesR--;
      } else {
        peakHoldR *= 0.95;
      }

      const cw = canvas.width;
      const ch = canvas.height;
      ctx.clearRect(0, 0, cw, ch);

      if (stereo) {
        if (orientation === 'vertical') {
          const barW = Math.floor((cw - 2) / 2);
          drawBar(0, 0, barW, ch, smoothL, peakHoldL);
          drawBar(barW + 2, 0, barW, ch, smoothR, peakHoldR);
        } else {
          const barH = Math.floor((ch - 2) / 2);
          drawBar(0, 0, cw, barH, smoothL, peakHoldL);
          drawBar(0, barH + 2, cw, barH, smoothR, peakHoldR);
        }
      } else {
        drawBar(0, 0, cw, ch, smoothL, peakHoldL);
      }

      rafId = requestAnimationFrame(render);
    };

    const observer = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver(([entry]) => {
        cancelAnimationFrame(rafId);
        if (entry?.isIntersecting) rafId = requestAnimationFrame(render);
      })
      : null;
    if (observer) observer.observe(canvas);
    else rafId = requestAnimationFrame(render);
    return () => {
      observer?.disconnect();
      cancelAnimationFrame(rafId);
    };
  }, [mode, trackId, orientation, stereo]);

  const w = width ?? (orientation === 'vertical' ? (stereo ? 14 : 7) : 110);
  const h = height ?? (orientation === 'vertical' ? 88 : stereo ? 12 : 7);

  return (
    <canvas
      ref={canvasRef}
      width={w}
      height={h}
      aria-label={
        mode === 'input'
          ? 'Medidor de nivel de entrada'
          : mode === 'master'
          ? 'Medidor de nivel Master'
          : `Medidor de pista ${trackId + 1}`
      }
      className={`block rounded-[2px] ${className}`}
    />
  );
}
