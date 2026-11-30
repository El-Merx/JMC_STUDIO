# Arquitectura de SIGNAL HOST (VST3, VSTi, GUI Nativa y PDC) — JMC Studio ATLAS 3.2.0

Este documento describe la arquitectura técnica real del módulo **SIGNAL HOST** conforme al apartado **08. SIGNAL HOST — VST3, VSTi Y PLUGINS EXTERNOS**.

---

## 1. Visión General y Aislamiento Fuera de Proceso

El alojamiento de plugins externos nunca se ejecuta dentro del proceso principal de Electron ni dentro del servidor HTTP Node.js:

```mermaid
flowchart LR
    UI["ATLAS Workspace (React)\nSignalHostPanel + MixerPanel"] <-->|"HTTP / JSON Loopback"| SV["Node Supervisor\nserver/vst-host.mjs"]
    SV -->|"Proceso efímero aislado\n(timeout 8s)"| SC["jmc-vst3-host scan\n(C++17 + vst3_pluginterfaces MIT)"]
    SV <-->|"NDJSON + Pipes PCM/MIDI\nWatchdog supervisado"| WK["jmc-vst3-host worker / process-wav\n(C++17 Audio & MIDI Host)"]
    SV -->|"Ventana nativa Win32 HWND\nDPI Per-Monitor v2"| ED["jmc-vst3-host editor\n(IPlugView + IPlugFrame)"]
    WK --> FX["VST3 Effects (IComponent / IAudioProcessor)\nMain + Aux Sidechain"]
    WK --> VSTI["VSTi Instruments\n16-ch MIDI Events + Audio Out"]
```

---

## 2. Componentes Técnicos

### 2.1 Escáner Aislado y Administrador de Plugins (`jmc-vst3-host scan` + `server/vst-host.mjs`)
- Inspecciona paquetes `.vst3` en los directorios estándar del sistema (`%CommonProgramFiles%\VST3`, `%LOCALAPPDATA%\Programs\Common\VST3`, `/usr/lib/vst3`, `~/.vst3`) más carpetas locales personalizadas validadas.
- Ejecuta un proceso hijo dedicado por cada plugin nuevo o modificado (caché incremental por `mtime` y tamaño en `vst3-scan-cache.json`).
- Carga el módulo binario (`Contents/x86_64-win/*.vst3` o `Contents/x86_64-linux/*.so`), invoca `ModuleEntry`/`InitDll` y `GetPluginFactory`, e interroga `PFactoryInfo`, `PClassInfo2`, `IComponent`, `IAudioProcessor` e `IEditController`.
- Extrae: UID único de 128 bits, fabricante, versión, categoría/subcategorías (`Fx`, `Instrument|Synth`, `Instrument|Drum`), buses de entrada/salida (incluyendo `kAux` sidechain), lista completa de parámetros (`ParameterInfo`), latencia inicial en muestras (`getLatencySamples()`), y soporte de interfaz gráfica (`createView("editor")`).
- **Lista negra reversible (`vst3-blacklist.json`)**: Si un plugin provoca crash o supera el timeout, se aísla automáticamente registrando el código de salida y permitiendo al usuario rehabilitarlo bajo demanda.

### 2.2 Procesamiento Real de Efectos e Instrumentos Virtuales (VSTi)
- **Efectos VST3**: Soportados en canales individuales, pistas de instrumentos/MIDI, buses de grupo, retornos auxiliares y canal Master. Soporta mono, estéreo, entrada auxiliar **Sidechain (`kAux`)**, Dry/Wet, Bypass, reordenamiento y automatización con precisión de muestra (`IParameterChanges` / `IParamValueQueue`).
- **Instrumentos Virtuales VSTi**: Reciben eventos `Vst::Event` (`kNoteOnEvent`, `kNoteOffEvent`, `kPolyPressureEvent` aftertouch) y controladores mapeados (`IMidiMapping` para Pitch Bend, Sustain CC64, Modulación CC1, Expresión CC11 y cambios de programa) tanto desde clips MIDI del Piano Roll como desde controladores físicos USB/Bluetooth. Soportan **Freeze / Unfreeze** a audio de 32 bits flotantes para liberar CPU en equipos moderados.

### 2.3 Interfaces Gráficas Originales (`IPlugView`) y Panel Genérico Alternativo
- En Windows x64, `jmc-vst3-host editor` crea una ventana nativa `HWND` vinculada con conciencia de escalado DPI (`DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2`), conecta `IPlugView::attached(hwnd, "HWND")`, soporta redimensionamiento dinámico (`IPlugFrame::resizeView`), teclado, ratón, persistencia de coordenadas (`windowBounds`) y sincronización bidireccional de parámetros (`IComponentHandler::performEdit`).
- Cuando un plugin no expone vista personalizada (`hasEditor === false`) o en entornos sin escritorio gráfico, `SignalHostPanel` presenta automáticamente el **Editor Genérico de Parámetros** con todos los controles reportados por `IEditController`.

### 2.4 Compensación Real de Latencia de Plugins (PDC)
- Cada instancia VST3 declara su latencia exacta en muestras (`IAudioProcessor::getLatencySamples()`) y notifica cambios dinámicos mediante `IComponentHandler::restartComponent(kLatencyChanged)`.
- `signalRoutingGraph.ts` combina las latencias de inserciones DSP y plugins VST3 a través de todo el grafo dirigido acíclico (canales, envíos paralelos, subgrupos, sidechains y Master), aplicando líneas de retardo exactas en las ramas más rápidas y compensando la referencia temporal de video para impedir cualquier desfase audiovisual.

### 2.5 Persistencia Segura y Proyectos con Plugins Ausentes
- Se persiste el estado binario completo (`IComponent::getState` / `IEditController::getState` en base64) junto con el mapa de parámetros normalizados, UID, versión, posición en el rack, bypass, automatización y ruteo MIDI.
- Si se abre una sesión en un equipo donde falta un plugin VST3, `missingOnSystem: true` conserva intacto todo su estado binario y configuración en bypass seguro sin borrar ningún dato al volver a guardar el proyecto.
