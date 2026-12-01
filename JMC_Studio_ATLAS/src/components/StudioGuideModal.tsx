import React from 'react';
import { BookOpen, HardDrive, Mic, Music2, Sliders, Video } from 'lucide-react';

interface StudioGuideContentProps {
  compact?: boolean;
}

export function StudioGuideContent({ compact = false }: StudioGuideContentProps) {
  const sections = [
    {
      icon: Video,
      title: '1. Grabación audiovisual y monitoreo en vivo',
      items: [
        'Selecciona tu cámara y micrófono/interfaz en Dispositivos → Audio y Cámaras.',
        'Activa R (Armar) en la pista y pulsa 🎧 / AUTO / MON para monitorear con tus insertos VST3 en tiempo real.',
        'La toma se graba en crudo (RAW) antes de los efectos para proteger tu grabación ante cualquier fallo de plugin.',
      ],
    },
    {
      icon: Music2,
      title: '2. MIDI Nativo Editable Multipista + VSTi',
      items: [
        'En Smart Session → Cargar canción o MIDI, los archivos .mid/.midi se importan por defecto como pistas MIDI editables (sin convertir obligatoriamente a WAV).',
        'Asigna tu VSTi preferido por pista durante la importación o desde la consola de Mezcla.',
        'Pulsa 🎹 Piano Roll en cualquier pista MIDI para editar notas, velocidad, cuantización (1/4–1/16), CC11/CC64/Pitch Bend y exportar de nuevo a .mid.',
      ],
    },
    {
      icon: Sliders,
      title: '3. Consola Unificada, Insertos y Editores VST3',
      items: [
        'Cada canal tiene su propio rack de Insertos (+) con efectos JMC SIGNAL DSP y plugins VST3/VSTi ordenables (▲/▼) y con bypass (B).',
        'Haz clic en UI o doble clic sobre un VST3/VSTi para abrir la interfaz original del fabricante.',
        'Los instrumentos VSTi solo se insertan en pistas MIDI/Instrumento; el bus Master admite efectos de masterización.',
      ],
    },
    {
      icon: Mic,
      title: '4. Controladores MIDI físicos (MIDI LIVE)',
      items: [
        'Conecta uno o varios teclados/baterías electrónicas USB MIDI y selecciona el dispositivo por pista en Dispositivos → MIDI LIVE.',
        'Usa Pánico / All Notes Off en caso de nota colgada; al detener o desconectar un dispositivo, ATLAS libera automáticamente las notas y el pedal sustain (CC64).',
      ],
    },
    {
      icon: HardDrive,
      title: '5. Almacenamiento multiunidad y Exportación',
      items: [
        'Puedes mover proyectos, grabaciones, caché y exportaciones a otra unidad (por ejemplo D: o E:) desde Dispositivos → Almacenamiento.',
        'En Exportar, la vista previa visual muestra la composición en tiempo real; el audio completo (tomas + mezcla + VST3/VSTi) se consolida en la entrega final MP4/WebM/WAV/FLAC o .mid.',
      ],
    },
  ];

  return (
    <div className={compact ? 'space-y-3 text-xs text-zinc-300' : 'space-y-4 text-sm text-zinc-200'} data-testid="studio-guide-content">
      <div className="flex items-center gap-2 text-amber-300">
        <BookOpen className="w-4 h-4 shrink-0" />
        <p className="font-semibold">
          Guía rápida de JMC Studio ATLAS 3.5.2 — Signal Stability &amp; Performance
        </p>
      </div>
      <div className="grid grid-cols-1 gap-2.5">
        {sections.map((sec) => {
          const Icon = sec.icon;
          return (
            <div key={sec.title} className="rounded-lg bg-zinc-900/80 border border-zinc-800 p-3">
              <div className="flex items-center gap-2 font-semibold text-zinc-100 mb-1.5">
                <Icon className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                <span>{sec.title}</span>
              </div>
              <ul className="list-disc pl-4 space-y-1 text-zinc-400">
                {sec.items.map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ul>
            </div>
          );
        })}
      </div>
    </div>
  );
}
