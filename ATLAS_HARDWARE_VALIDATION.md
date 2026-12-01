# ATLAS HARDWARE VALIDATION PROTOCOL — WINDOWS FÍSICO

> **Objetivo:** Validar en hardware físico real (Windows 10/11 x64 + Behringer UMC1820 + M-Vave SMK25 + audífonos + Toontrack EZdrummer/EZbass) las correcciones implementadas en **ATLAS UNIFIED CORE** antes de autorizar cualquier promoción o publicación.

## 1. Requisitos Previos

- Instalar únicamente el artefacto de pruebas generado desde `refactor/atlas-unified-core` en una carpeta de pruebas o tras respaldar la instalación actual.
- Conectar **Behringer UMC1820** por USB (con driver oficial Behringer **UMC ASIO Driver** instalado).
- Conectar **audífonos** a la salida de audífonos de la UMC1820 y un **micrófono** a la **Entrada 1 (In 1)**.
- Colocar la perilla física **MIX** de la UMC1820 completamente en **PB (Playback)** para validar el **monitoreo por software de ATLAS** (no monitoreo directo por hardware).
- Conectar teclado MIDI **M-Vave SMK25** por USB.
- Tener instalados **Toontrack EZdrummer 3** y/o **Toontrack EZbass** en `C:\Program Files\Common Files\VST3`.

---

## 2. Procedimiento Paso a Paso y Criterios de Aprobación

### Prueba HW-01 · Dispositivo de Audio, Activación Real y Persistencia (`BUG-001`)
1. Abrir **Sistema → Audio y Hardware** → panel **ATLAS Audio Device Manager**.
2. Seleccionar controlador **ASIO x64**, interfaz **UMC ASIO Driver**, `48 kHz`, `128 smp` (y luego probar `64 smp`), salida principal `Out 1/2`.
3. Pulsar **Aplicar y abrir dispositivo**.
4. **Criterio PASS:**
   - El badge cambia a **ACTIVO NATIVO** (verde).
   - «Abierto realmente» muestra el nombre real del driver UMC ASIO, `48000 Hz`, `128 smp` (o `64 smp`), `18in / 20out` (o el conteo real de tu UMC1820).
   - «Puente VSTi→ASIO» muestra **CONECTADO**.
5. Cerrar ATLAS completamente y volver a abrirlo.
6. **Criterio PASS:** La selección (ASIO, UMC1820, 48 kHz, buffer, Out 1/2) se mantiene persistida; nunca aparece `ASIO` como activo si en realidad falló al abrir.
7. Probar fallo controlado: abrir otra app en modo exclusivo sobre el mismo dispositivo o desconectar USB → ATLAS debe reportar **ERROR** o **DESCONECTADO** explícitamente (sin crash y sin fallback silencioso).

### Prueba HW-02 · Calibración Loopback y Latencia Real de Monitoreo Vocal (`BUG-002`)
1. Conectar un cable físico TRS/TS desde **Line Out 1** → **Mic/Line In 1** en la UMC1820 (ganancia moderada, sin clipeo).
2. En **ATLAS Audio Device Manager**, pulsar **Medir loopback** a `128 smp` y luego a `64 smp` (`48 kHz`).
3. Anotar los 3 valores mostrados por separado:
   - **Latencia calculada (2 buf)** (`5.33 ms` @ 128 smp / `2.67 ms` @ 64 smp)
   - **Reportada por driver** (ASIOGetLatencies)
   - **Medida por loopback** (muestras reales y milisegundos)
4. Desconectar cable loopback, reconectar micrófono en **In 1**, activar monitoreo (`MON ON`) en Pista 1 con EQ/Comp/Reverb activados y hablar/cantar por el micrófono.
5. **Criterio PASS:**
   - Latencia medida por loopback ≤ 12 ms a `128 smp` (idealmente 5–9 ms en UMC1820 ASIO) y ≤ 8 ms a `64 smp`.
   - `XRuns = 0` durante 2 minutos continuos.
   - Voz natural sin eco perceptible ni sensación de retardo.

### Prueba HW-03 · Monitoreo Mono-a-Estéreo en Ambos Oídos y Grabación Mono Real (`BUG-003`)
1. Con micrófono en **In 1** y modo `Mono Izquierda` (predeterminado), activar monitoreo con `Pan = C (0)`.
   - **PASS:** Voz exactamente centrada en ambos oídos (L = R).
2. Mover `Pan` a **L100 (`-1.0`)** → solo oído izquierdo. Mover a **R100 (`+1.0`)** → solo oído derecho. Devolver a **Centro (`0.0`)**.
3. Activar **Mute** en la pista → **PASS:** silencio total inmediato en audífonos. Quitar Mute → monitoreo regresa limpio.
4. Grabar 5 segundos de voz y detener.
   - **PASS:** La toma grabada conserva audio mono limpio (sin duplicación defectuosa ni paneo impreso destructivamente) y al reproducir suena centrada.

### Prueba HW-04 · Instrumentos Virtuales en Vivo con Transporte Detenido (`BUG-004`)
1. Sin pulsar Play ni Record (transporte **DETENIDO**), crear pista de instrumento MIDI y asignar un instrumento VSTi (ej. `PolySynth`, Roland SRX Piano 1, EZdrummer, EZbass).
2. Tocar notas en el teclado **M-Vave SMK25** inmediatamente (sin hacer clic adicional en el reproductor).
3. **Criterio PASS:**
   - Suena inmediatamente al presionar teclas con transporte detenido.
   - Los medidores de pista y Master responden en tiempo real.
   - Al cambiar preset o parámetros en la ventana nativa del plugin VSTi, el cambio se escucha **en vivo** sin reiniciar la pista.
   - Al activar **Mute**, el monitoreo del instrumento se silencia totalmente.
   - Al poner `MON OFF`, no suena en vivo; al volver a `MON ON` o `AUTO` con la pista seleccionada/armada, vuelve a sonar.
   - Probar cantar por el micrófono **simultáneamente** mientras se toca el teclado MIDI → ambos suenan juntos en el Master sin cortes.

### Prueba HW-05 · Compatibilidad Comercial Toontrack EZdrummer / EZbass (`BUG-005`)
1. Escanear plugins VST3 y cargar **EZdrummer 3** en Pista Instrumento 1.
2. Cargar **EZbass** en Pista Instrumento 2.
3. Abrir las ventanas nativas Win32 (`IPlugView`) de ambos plugins, cambiar kit/preset, tocar en vivo con M-Vave SMK25, grabar un pasaje MIDI y reproducirlo en bucle.
4. **Criterio PASS:**
   - Carga completa sin timeout (`≤ 45 s`) ni error en `activateBus` / `setActive`.
   - GUI nativa abre, responde y sincroniza estado (`0xFFFFFFFC`) al motor en vivo.
   - Cero bloqueos, cero notas pegadas al pulsar Stop/Panic.

### Prueba HW-06 · Menú de Tres Puntos (`⋮`) del Mezclador (`BUG-006`)
1. Abrir el espacio **Mezcla** con 6+ pistas y en modo **Compacto**.
2. Hacer clic en `⋮` de la primera pista, una pista intermedia y la última pista pegada al borde derecho (y probar clic derecho sobre el canal).
3. **Criterio PASS:**
   - El menú completo se muestra flotando sobre toda la consola, sin recortes horizontales ni verticales.
   - `Escape` cierra el menú; flechas `↑`/`↓` navegan ítems; clic fuera o scroll horizontal cierra el menú limpiamente.

---

## 3. Exportación de Evidencia Física

Al concluir las pruebas, pulsar **Exportar informe técnico** en **Sistema → Audio y Hardware** para generar `atlas-audio-diagnostics-*.json` y adjuntarlo junto con el resultado (`PASS`/`FAIL`) de HW-01 a HW-06 para emitir la decisión final **GO / NO-GO PARA PRODUCCIÓN**.
