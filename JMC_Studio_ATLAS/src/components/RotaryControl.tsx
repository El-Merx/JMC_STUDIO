import { useRef } from 'react';

interface Props {
  label: string; value: number; min: number; max: number; step?: number;
  reset: number; display: string; onChange: (value: number) => void; accent?: string;
}

/** Pointer drag, keyboard arrows, Home/End and double-click reset. */
export function RotaryControl({label, value, min, max, step = 1, reset, display, onChange, accent}: Props) {
  const drag = useRef<{ y: number; value: number } | null>(null);
  const angle = -135 + 270 * (value - min) / (max - min);
  const round = (v: number) => Math.min(max, Math.max(min, Number((Math.round(v / step) * step).toFixed(4))));
  return <div className="jmc-knob-control">
    <span className="jmc-knob-label">{label}</span>
    <div className="jmc-knob" role="slider" tabIndex={0} aria-label={label} aria-valuemin={min} aria-valuemax={max} aria-valuenow={value} aria-valuetext={display}
      title={`${label}: ${display}. Arrastra arriba/abajo. Doble clic para restablecer.`}
      onPointerDown={e => { if (e.button !== 0) return; e.currentTarget.focus(); e.currentTarget.setPointerCapture(e.pointerId); drag.current = {y: e.clientY, value}; }}
      onPointerMove={e => {if (drag.current) onChange(round(drag.current.value + (drag.current.y - e.clientY) * (max-min) / (e.shiftKey ? 700 : 150)));}}
      onPointerUp={() => {drag.current = null;}} onPointerCancel={() => {drag.current = null;}} onLostPointerCapture={() => {drag.current = null;}}
      onDoubleClick={() => onChange(reset)}
      onKeyDown={e => {let next: number; switch(e.key) {case 'ArrowUp': case 'ArrowRight': next=value+step; break; case 'ArrowDown': case 'ArrowLeft': next=value-step; break; case 'Home': next=min; break; case 'End': next=max; break; default: return;} e.preventDefault(); e.stopPropagation(); onChange(round(next));}}
      style={{color: accent || 'var(--jmc-accent)'}}>
      <svg viewBox="0 0 48 48" aria-hidden="true"><path d="M 10 38 A 20 20 0 1 1 38 38" fill="none" stroke="#41454d" strokeWidth="3" strokeLinecap="round"/><path d="M 10 38 A 20 20 0 1 1 38 38" pathLength="100" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeDasharray={`${(value-min)/(max-min)*100} 100`}/><circle cx="24" cy="24" r="15" fill="#23272e" stroke="#4a5059"/><line x1="24" y1="15" x2="24" y2="10" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" transform={`rotate(${angle} 24 24)`}/></svg>
    </div>
    <button type="button" className="jmc-knob-value" title="Restablecer valor" onClick={()=>onChange(reset)}>{display}</button>
  </div>;
}
