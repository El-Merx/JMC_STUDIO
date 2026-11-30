# Arquitectura de Audio, DSP y Ruteo (`SIGNAL CORE`, `SIGNAL DSP`, `SIGNAL ROUTING`) — JMC Studio ATLAS 3.2.0

Este documento detalla la arquitectura híbrida de baja latencia de **JMC Studio ATLAS 3.2.0** conforme a los apartados **09, 10, 11, 12, 18 y 21**.

---

## 1. Arquitectura Híbrida de Dos Capas sin Recolección de Basura en el Hilo Crítico

Siguiendo las reglas estrictas del apartado **09** (*"No utilices callbacks de Go con recolector de basura como núcleo de audio de tiempo real. No introduzcas asignaciones, escrituras de disco, llamadas de red ni bloqueos innecesarios dentro del hilo crítico de audio"*):

```mermaid
flowchart TD
    subgraph NativeCpp["SIGNAL CORE Nativo (C++17: jmc-signal-engine)"]
        ASIO["ASIO 64-bit COM Host\n(ej. Behringer UMC1820 Ch 1..18)"]
        WASAPI["WASAPI Shared & Exclusive\n(MMCSS 'Pro Audio' Event-Driven)"]
        RING["Lock-Free Atomic SPSC Ring Buffers\n(0 malloc, 0 mutex, 0 I/O en callback)"]
        DISK["Hilo Dedicado de Escritura Multicanal WAV\n(Direct-to-Disk Pistas 1..N)"]
        MIDI_NATIVE["WinMM Hardware MIDI In/Out"]
        ASIO --> RING
        WASAPI --> RING
        RING --> DISK
    end

    subgraph WebWorklet["Motor Interactivo & Fallback Verificado (Web Audio + AudioWorklet)"]
        CAPTURE["cuadra-pcm-capture Worklet\n(Pool preasignado + Matriz Multicanal 1..32)"]
        DSP["SIGNAL DSP Rack (20 Procesadores + 5 Medidores)\nParametric/Graphic EQ, Comp, True-Peak Limiter, Gate,\nDe-Esser, Transient, M/S, Reverb, Delay, Chorus, LUFS"]
        ROUTER["SIGNAL ROUTING (DAG + PDC Exacto)\nCanales Mono/ST -> Buses/Subgrupos -> Aux Pre/Post\nSidechain -> Master"]
        OFFLINE["OfflineMixRenderer (Bloques de 4096 muestras)\nWAV 16-bit TPDF / 24-bit / 32f + FLAC + Stems"]
        CAPTURE --> DSP --> ROUTER --> OFFLINE
    end

    DISK -->|"Importación alineada al reloj de muestras"| DSP
    MIDI_NATIVE -->|"Notas / CC / PitchBend / Sustain"| ROUTER
```

---

## 2. SIGNAL CORE y Grabación Multicanal (Behringer UMC1820)

- **Backends Soportados**:
  1. **ASIO Nativo (`jmc-signal-engine`)**: Descubrimiento de controladores registrados en `HKLM\SOFTWARE\ASIO`, enumeración real de canales físicos de entrada y salida, selección de frecuencia (`44.1 / 48 / 88.2 / 96 kHz`) y tamaño de buffer, y captura simultánea sin bloqueos hacia anillos SPSC.
  2. **WASAPI Exclusivo y Compartido (`jmc-signal-engine`)**: Negociación real de formato (`IAudioClient::IsFormatSupported`), hilos registrados en MMCSS `"Pro Audio"`, medición de periodo mínimo/predeterminado, contadores de `underruns`/`overruns`, protección contra clipping y detección de desconexión de dispositivos.
  3. **Web Audio + `AudioWorklet` Multicanal (`StudioAudioEngine.ts`)**: Sonda real de canales discretos (`u1-input-probe.mjs` hasta 32 canales), selección independiente de entrada física por canal/pista, armado simultáneo multipista (ej. 8 entradas de una banda en UMC1820) y protección automática contra acoples (`feedbackProtection`) durante monitorización.
- **Independencia Audio / Video**: La cantidad de pistas de audio, acompañamiento, stems e instrumentos MIDI/VSTi es completamente independiente de los `1..8` cuadros de cámara del escenario.

---

## 3. SIGNAL DSP — Colección de 20 Procesadores y 5 Medidores de Precisión

Implementados con paridad matemática entre escucha y renderizado en [`src/audio/signalDspRack.ts`](JMC_Studio_ATLAS/src/audio/signalDspRack.ts) y [`src/audio/lufsCorrelationMeter.ts`](JMC_Studio_ATLAS/src/audio/lufsCorrelationMeter.ts):

- **Filtros y Ecualización**: EQ Paramétrico (6 bandas RBJ), EQ Gráfico (10 bandas ISO `31.5 Hz – 16 kHz`), Filtro Pasaaltos Butterworth (12/24 dB/oct), Filtro Pasabajos Butterworth (12/24 dB/oct).
- **Dinámica**: Compresor (Peak/RMS, Knee, Makeup, Dry/Wet paralelo y entrada **Sidechain**), Limitador Brickwall Lookahead True-Peak (con reporte exacto de muestras de lookahead a PDC), Noise Gate (con retención e histéresis de `-3 dB`), Expander, De-Esser (`4–10 kHz`), Transient Shaper (control independiente de Ataque y Sustain).
- **Espacio, Modulación y Color**: Reverb algorítmica/convolución estéreo, Delay estéreo/ping-pong sincronizable a BPM, Chorus estéreo en cuadratura, Flanger, Phaser de 6 etapas, Saturación armónica con sobremuestreo 2x, Distorsión/Overdrive.
- **Imagen Estéreo y Utilidad**: Procesador Mid/Side (`0–200%` + Bass Mono), Control de Fase (`Ø` L/R independiente + ajuste fino en muestras), Ganancia suavizada.
- **Medición Profesional**: Analizador de Espectro FFT de 80 bandas logarítmicas + curva de respuesta compuesta, Medidor de Correlación de Fase Estéreo (`-1..+1`), Medidor Sample Peak y **True-Peak 4x (`dBTP`)**, RMS, y sonoridad **ITU-R BS.1770-4 (`Momentary`, `Short-Term`, `Integrated LUFS` y `LRA`)**.
- **Gestión del Rack**: Reordenamiento libre, Dry/Wet, Bypass, Presets de fábrica y de usuario, Copiar/Pegar, **Comparación instantánea A/B**, Automatización temporal y persistencia completa.

---

## 4. SIGNAL ROUTING y Compensación Total de Latencia (PDC)

Implementado en [`src/audio/signalRoutingGraph.ts`](JMC_Studio_ATLAS/src/audio/signalRoutingGraph.ts):

- **Topología flexible**: Canales mono/estéreo → Buses / Grupos / Subgrupos anidables (*Bus Batería*, *Bus Bajo*, *Bus Guitarras*, *Bus Voces*, *Bus Vientos*, *Bus MIDI*, *Bus Acompañamientos*) → Salidas físicas / Mezclas de monitorización → Master, más **Envíos Auxiliares Pre-Fader y Post-Fader**, **Retornos Auxiliares** y **Sidechain**.
- **Prevención matemática de realimentación**: Validación topológica DAG que detecta y bloquea cualquier ciclo inválido antes de instanciar conexiones de audio.
- **PDC de Grafo Completo**: Calcula la latencia acumulada máxima en cada nodo sumador considerando inserciones `Signal DSP` (ej. limitador lookahead) y plugins `VST3`/`VSTi`, insertando retardos exactos en muestras en las ramas paralelas más cortas para garantizar alineación de fase de `0 muestras`.

---

## 5. Sesiones Prolongadas (30–60 Minutos) y Exportación Offline Rápida

1. **Eliminación de bloqueo 1x y sonido en altavoces al exportar**: `offlineMixRenderer.ts` procesa la sesión completa por bloques de `4096` muestras fuera de tiempo real (con fallback en tiempo real cuando un plugin externo lo requiera), sin reproducir la mezcla por los altavoces durante la exportación.
2. **Eliminación de materialización masiva de `AudioBuffer`**: `sampleEditedTrackWindow` evalúa regiones recortadas, desplazadas y fundidos cruzados (`crossfades`) directamente sobre ventanas paginadas sin reservar buffers silenciosos de cientos de MiB, permitiendo sesiones de **30 a 60 minutos con 4 a 8+ capas** y frecuencias de `96 kHz` con memoria acotada.
