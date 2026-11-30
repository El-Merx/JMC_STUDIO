import { ChevronDown, ChevronUp, Mic, Monitor, Smartphone } from 'lucide-react';
import type { AspectRatio, DurationMode, GridTemplate } from '../types/studio';
import { VuMeter } from './VuMeter';

interface StageToolbarProps {
  template: GridTemplate;
  aspectRatio: AspectRatio;
  durationMode: DurationMode;
  fixedDurationSec: number;
  mixerOpen: boolean;
  inputClipping: boolean;
  hasLiveStream: boolean;
  onChangeTemplate: (tpl: GridTemplate) => void;
  onChangeAspectRatio: (ratio: AspectRatio) => void;
  onChangeDurationMode: (mode: DurationMode) => void;
  onChangeFixedDuration: (sec: number) => void;
  onToggleMixer: () => void;
  onCollapseToolbar: () => void;
  onOpenHardware: () => void;
  onInputClipChange: (clip: boolean) => void;
}

const TEMPLATES: { value: GridTemplate; label: string; cols: number; rows: number }[] = [
  { value: 1, label: '1', cols: 1, rows: 1 },
  { value: 2, label: '2', cols: 2, rows: 1 },
  { value: 3, label: '3', cols: 3, rows: 1 },
  { value: 4, label: '4', cols: 2, rows: 2 },
  { value: 5, label: '5', cols: 3, rows: 2 },
  { value: 6, label: '6', cols: 3, rows: 2 },
  { value: 8, label: '8', cols: 4, rows: 2 },
];

function MiniGridIcon({ cols, rows, count }: { cols: number; rows: number; count: number }) {
  const cells = [];
  for (let i = 0; i < count; i++) {
    cells.push(
      <span key={i} className="block bg-current rounded-[1px] opacity-90" />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="grid gap-[1.5px] w-3.5 h-2.5 shrink-0"
      style={{
        gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
        gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`,
      }}
    >
      {cells}
    </span>
  );
}

export function StageToolbar({
  template,
  aspectRatio,
  durationMode,
  fixedDurationSec,
  mixerOpen,
  inputClipping,
  hasLiveStream,
  onChangeTemplate,
  onChangeAspectRatio,
  onChangeDurationMode,
  onChangeFixedDuration,
  onToggleMixer,
  onCollapseToolbar,
  onOpenHardware,
  onInputClipChange,
}: StageToolbarProps) {
  return (
    <div
      data-testid="stage-toolbar"
      className="studio-toolbar-shell w-full bg-[#0E1014] border-b border-[#252932] px-3 py-1 flex flex-wrap items-center justify-between gap-2 shrink-0"
    >
      {/* Left: Grid Template + Aspect Ratio + Duration */}
      <div className="flex flex-wrap items-center gap-1.5">
        <div
          role="group"
          aria-label="Selector de cuadrícula"
          className="flex items-center gap-0.5 studio-lcd p-0.5 rounded border border-[#272B35]"
        >
          <span className="font-display text-[10px] font-bold uppercase tracking-wider text-[#9CA3AF] px-1.5 whitespace-nowrap">
            Cuadrícula
          </span>
          {TEMPLATES.map((tpl) => {
            const active = template === tpl.value;
            return (
              <button
                key={tpl.value}
                type="button"
                onClick={() => onChangeTemplate(tpl.value)}
                aria-label={`Plantilla de ${tpl.value} ${tpl.value === 1 ? 'cuadro' : 'cuadros'}`}
                aria-pressed={active}
                className={`h-6 px-1.5 flex items-center gap-1 rounded-sm text-[11px] font-mono-tabular font-semibold transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-jmc-accent text-[#090A0C] border border-jmc-accent'
                    : 'text-[#A1A1AA] hover:text-white hover:bg-[#1B1F27] border border-transparent'
                }`}
              >
                <MiniGridIcon cols={tpl.cols} rows={tpl.rows} count={tpl.value} />
                <span>{tpl.label}</span>
              </button>
            );
          })}
        </div>

        {/* Aspect Ratio Selector */}
        <div
          role="group"
          aria-label="Relación de aspecto"
          className="flex items-center gap-0.5 studio-lcd p-0.5 rounded border border-[#272B35]"
        >
          <button
            type="button"
            onClick={() => onChangeAspectRatio('16:9')}
            aria-pressed={aspectRatio === '16:9'}
            className={`h-6 px-2 flex items-center gap-1 rounded-sm text-[11px] font-semibold transition-colors whitespace-nowrap ${
              aspectRatio === '16:9'
                ? 'bg-[#F4F4F5] text-[#090A0C] border border-[#F4F4F5]'
                : 'text-[#A1A1AA] hover:text-white hover:bg-[#1B1F27] border border-transparent'
            }`}
          >
            <Monitor className="w-3 h-3" aria-hidden="true" />
            <span>16:9</span>
          </button>
          <button
            type="button"
            onClick={() => onChangeAspectRatio('9:16')}
            aria-pressed={aspectRatio === '9:16'}
            className={`h-6 px-2 flex items-center gap-1 rounded-sm text-[11px] font-semibold transition-colors whitespace-nowrap ${
              aspectRatio === '9:16'
                ? 'bg-[#F4F4F5] text-[#090A0C] border border-[#F4F4F5]'
                : 'text-[#A1A1AA] hover:text-white hover:bg-[#1B1F27] border border-transparent'
            }`}
          >
            <Smartphone className="w-3 h-3" aria-hidden="true" />
            <span>9:16</span>
          </button>
        </div>

        {/* Duration Reference / Limit Control */}
        <div className="flex items-center gap-1 studio-lcd px-1.5 py-0.5 rounded border border-[#272B35] h-7">
          <label
            htmlFor="duration-mode-select"
            className="font-display text-[10px] font-bold uppercase tracking-wider text-[#9CA3AF] whitespace-nowrap"
          >
            Duración
          </label>
          <select
            id="duration-mode-select"
            value={durationMode}
            onChange={(e) => onChangeDurationMode(e.target.value as DurationMode)}
            className="bg-[#14171E] text-[#F4F4F5] text-[11px] px-1.5 py-0.5 rounded-sm border border-[#2F3542] focus:outline-none focus:border-jmc-accent"
          >
            <option value="reference">Referencia (1.ª toma)</option>
            <option value="fixed">Duración máxima fija</option>
          </select>

          {durationMode === 'fixed' && (
            <select
              aria-label="Segundos máximos de toma"
              value={fixedDurationSec}
              onChange={(e) => onChangeFixedDuration(Number(e.target.value))}
              className="bg-[#14171E] text-jmc-accent font-mono-tabular text-[11px] font-semibold px-1.5 py-0.5 rounded-sm border border-[#2F3542] focus:outline-none focus:border-jmc-accent"
            >
              <option value={15}>15 s</option>
              <option value={30}>30 s</option>
              <option value={60}>60 s</option>
              <option value={120}>120 s</option>
              <option value={0}>Libre</option>
            </select>
          )}
        </div>
      </div>

      {/* Right: Live Input VU Meter + Mixer Collapse + Hide Toolbar */}
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          onClick={onOpenHardware}
          title="Abrir configuración de hardware y medidor de entrada"
          className="h-7 px-2 flex items-center gap-1.5 rounded studio-lcd hover:border-jmc-accent/50 border border-[#272B35] transition-colors"
        >
          <Mic
            className={`w-3 h-3 shrink-0 ${
              inputClipping
                ? 'text-[#EF4444]'
                : hasLiveStream
                ? 'text-[#84CC16]'
                : 'text-[#6B7280]'
            }`}
            aria-hidden="true"
          />
          <span className="font-display text-[10px] font-bold uppercase tracking-wider text-[#9CA3AF] whitespace-nowrap">
            Entrada
          </span>
          <VuMeter
            mode="input"
            orientation="horizontal"
            stereo
            width={78}
            height={10}
            onClipChange={onInputClipChange}
          />
          {inputClipping && (
            <span className="text-[10px] font-mono-tabular font-bold text-[#EF4444]">
              CLIP
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={onToggleMixer}
          aria-expanded={mixerOpen}
          className="h-7 px-2.5 flex items-center gap-1 rounded font-display text-[11px] font-bold uppercase tracking-wider bg-[#181B22] hover:bg-[#232833] text-[#F4F4F5] border border-[#303642] transition-colors whitespace-nowrap"
        >
          <span>Mezclador</span>
          {mixerOpen ? (
            <ChevronDown className="w-3.5 h-3.5 text-jmc-accent" aria-hidden="true" />
          ) : (
            <ChevronUp className="w-3.5 h-3.5 text-jmc-accent" aria-hidden="true" />
          )}
        </button>

        <button
          type="button"
          onClick={onCollapseToolbar}
          aria-label="Ocultar barra de herramientas para ampliar cuadrícula"
          title="Ocultar barra para ampliar la cuadrícula de video"
          className="h-7 w-7 flex items-center justify-center rounded bg-[#14171E] hover:bg-[#232833] text-[#9CA3AF] hover:text-white border border-[#2A303B] transition-colors"
        >
          <ChevronUp className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
}
