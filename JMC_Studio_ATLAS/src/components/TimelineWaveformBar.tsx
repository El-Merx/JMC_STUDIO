import { useCallback, useEffect, useRef, type PointerEvent } from 'react';
import { Camera, Repeat, X } from 'lucide-react';
import type { LoopRange } from '../types/studio';
import { formatTimecode } from '../utils/audioMath';

interface TimelineWaveformBarProps {
  peaks: Float32Array;
  accent?: string;
  currentTimeSec: number;
  totalDurationSec: number;
  hasAnyTakes: boolean;
  loopRange: LoopRange;
  armedTrackNumber: number;
  armedTrackName: string;
  armedTrackColor: string;
  hasLiveStream: boolean;
  isRequestingStream: boolean;
  disabled?: boolean;
  onSeek: (timeSec: number) => void;
  onSetLoopA: () => void;
  onSetLoopB: () => void;
  onClearLoopRange: () => void;
  onRequestStream: () => void;
}

export function TimelineWaveformBar({
  peaks,
  accent = "#78d8cb",
  currentTimeSec,
  totalDurationSec,
  hasAnyTakes,
  loopRange,
  armedTrackNumber,
  armedTrackName,
  armedTrackColor,
  hasLiveStream,
  isRequestingStream,
  disabled = false,
  onSeek,
  onSetLoopA,
  onSetLoopB,
  onClearLoopRange,
  onRequestStream,
}: TimelineWaveformBarProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const draggingRef = useRef(false);

  const clientXToSec = useCallback(
    (clientX: number): number => {
      const el = canvasRef.current;
      if (!el || totalDurationSec <= 0) return 0;
      const rect = el.getBoundingClientRect();
      const frac = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
      return frac * totalDurationSec;
    },
    [totalDurationSec]
  );

  const handlePointerDown = (e: PointerEvent<HTMLCanvasElement>) => {
    if (disabled || !hasAnyTakes || totalDurationSec <= 0) return;
    draggingRef.current = true;
    e.currentTarget.setPointerCapture(e.pointerId);
    onSeek(clientXToSec(e.clientX));
  };

  const handlePointerMove = (e: PointerEvent<HTMLCanvasElement>) => {
    if (!draggingRef.current || disabled || totalDurationSec <= 0) return;
    onSeek(clientXToSec(e.clientX));
  };

  const handlePointerUp = (e: PointerEvent<HTMLCanvasElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    const midY = h / 2;

    ctx.clearRect(0, 0, w, h);

    ctx.fillStyle = '#090B0E';
    ctx.fillRect(0, 0, w, h);

    ctx.fillStyle = 'rgba(255,255,255,0.045)';
    for (let i = 1; i < 16; i++) {
      const gx = Math.round((i / 16) * w);
      ctx.fillRect(gx, 0, 1, h);
    }

    ctx.fillStyle = 'rgba(255,255,255,0.08)';
    ctx.fillRect(0, Math.floor(midY), w, 1);

    const dur = Math.max(0.01, totalDurationSec);
    const playFrac = hasAnyTakes ? Math.min(1, Math.max(0, currentTimeSec / dur)) : 0;

    if (loopRange.enabled && totalDurationSec > 0) {
      const ax = Math.round((loopRange.startSec / dur) * w);
      const bx = Math.round((loopRange.endSec / dur) * w);
      ctx.fillStyle = accent + '24';
      ctx.fillRect(ax, 0, Math.max(2, bx - ax), h);

      ctx.fillStyle = accent;
      ctx.fillRect(ax, 0, 2, h);
      ctx.fillRect(Math.max(0, bx - 2), 0, 2, h);
    }

    const count = peaks.length;
    if (hasAnyTakes && count > 0) {
      const step = w / count;
      const barW = Math.max(1.5, step - 1);
      for (let i = 0; i < count; i++) {
        const amp = peaks[i];
        const barH = Math.max(2, amp * (h - 5));
        const x = i * step;
        const frac = i / count;
        if (frac <= playFrac) {
          ctx.fillStyle = amp > 0.82 ? '#EF4444' : accent;
        } else {
          ctx.fillStyle = amp > 0.82 ? 'rgba(239, 68, 68, 0.55)' : '#525B6B';
        }
        ctx.fillRect(x, midY - barH / 2, barW, barH);
      }
    }

    if (hasAnyTakes) {
      const px = Math.min(w - 2, Math.max(0, Math.round(playFrac * w)));
      ctx.fillStyle = accent;
      ctx.fillRect(px, 0, 2, h);
    }
  }, [peaks, currentTimeSec, totalDurationSec, hasAnyTakes, loopRange, accent]);

  return (
    <div
      data-testid="timeline-waveform-bar"
      className="w-full max-w-[1380px] mb-1 flex items-center gap-2 px-2 py-0.5 rounded bg-[#0C0E12] border border-[#252A34] shrink-0"
    >
      {/* Compact Armed Track Indicator */}
      <div className="hidden sm:flex items-center gap-1.5 pr-1 border-r border-[#232833] text-[11px] shrink-0">
        <span
          className="w-2 h-2 rounded-sm shrink-0"
          style={{ backgroundColor: armedTrackColor }}
          aria-hidden="true"
        />
        <span className="font-display font-bold uppercase tracking-wide text-white whitespace-nowrap max-w-[115px] truncate">
          {String(armedTrackNumber).padStart(2, '0')} · {armedTrackName}
        </span>
      </div>

      {/* Interactive Waveform Scrub Canvas */}
      <div className="relative flex-1 h-6 rounded-sm overflow-hidden border border-[#20242C]">
        <canvas
          ref={canvasRef}
          width={960}
          height={24}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          aria-label="Línea de tiempo con forma de onda. Haz clic o arrastra para mover el cabezal"
          className={`w-full h-full block touch-none ${
            hasAnyTakes && !disabled ? 'cursor-ew-resize' : 'cursor-default opacity-70'
          }`}
        />
        {!hasAnyTakes && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <span className="text-[10px] font-mono-tabular uppercase tracking-wider text-[#626B7A]">
              Graba o importa una pista para comenzar
            </span>
          </div>
        )}
      </div>

      {/* Compact Loop A-B + Quick Camera Connect */}
      <div className="flex items-center gap-1 shrink-0">
        <div
          role="group"
          aria-label="Bucle de sección A-B"
          className="flex items-center gap-1"
        >
          <button
            type="button"
            disabled={!hasAnyTakes || disabled}
            onClick={onSetLoopA}
            title="Marcar inicio de bucle A en la posición actual"
            className={`h-5.5 px-1.5 rounded-sm font-mono-tabular text-[10px] font-bold border transition-colors disabled:opacity-35 ${
              loopRange.enabled
                ? 'bg-jmc-accent/15 text-jmc-accent border-jmc-accent/60'
                : 'bg-[#15181E] hover:bg-[#222630] text-[#D4D4D8] border-[#2E3440]'
            }`}
          >
            A
          </button>
          <button
            type="button"
            disabled={!hasAnyTakes || disabled}
            onClick={onSetLoopB}
            title="Marcar final de bucle B en la posición actual"
            className={`h-5.5 px-1.5 rounded-sm font-mono-tabular text-[10px] font-bold border transition-colors disabled:opacity-35 ${
              loopRange.enabled
                ? 'bg-jmc-accent/15 text-jmc-accent border-jmc-accent/60'
                : 'bg-[#15181E] hover:bg-[#222630] text-[#D4D4D8] border-[#2E3440]'
            }`}
          >
            B
          </button>
          {loopRange.enabled && (
            <span className="hidden md:inline-flex items-center gap-1 px-1.5 h-5.5 rounded-sm bg-[#1A180C] border border-jmc-accent/40 font-mono-tabular text-[10px] text-jmc-accent">
              <Repeat className="w-2.5 h-2.5" aria-hidden="true" />
              <span>
                {formatTimecode(loopRange.startSec)}–{formatTimecode(loopRange.endSec)}
              </span>
              <button
                type="button"
                onClick={onClearLoopRange}
                aria-label="Limpiar bucle A-B"
                className="ml-0.5 text-jmc-accent/80 hover:text-white"
              >
                <X className="w-2.5 h-2.5" />
              </button>
            </span>
          )}
        </div>

        {!hasLiveStream && (
          <button
            type="button"
            onClick={onRequestStream}
            disabled={isRequestingStream}
            className="h-5.5 px-2 flex items-center gap-1 rounded-sm bg-[#181B22] hover:bg-[#232833] text-[10px] font-semibold text-[#F4F4F5] border border-[#323846] transition-colors whitespace-nowrap"
          >
            <Camera className="w-3 h-3 text-jmc-accent" aria-hidden="true" />
            <span>{isRequestingStream ? 'Conectando...' : 'Activar cámara'}</span>
          </button>
        )}
      </div>
    </div>
  );
}
