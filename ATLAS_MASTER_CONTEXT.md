# ATLAS MASTER CONTEXT — JMC STUDIO · ATLAS

> **Última actualización**: 2026-12-01  
> **Rama de ingeniería activa**: `refactor/atlas-unified-core`  
> **Punto de recuperación verificable**: tag `backup/pre-atlas-unified-core` en commit `15cc31c` (`engineering/atlas-native-complete`, incluye `ATLAS 3.5.4` + hotfix instalador `3.5.4.1` certificado en CI Run `46712013476`).  
> **Commit de referencia de auditoría previa**: `310114a` (`ATLAS 3.5.4`, CI Run `46696494937`).  
> **Ramas protegidas (NO modificar ni forzar push)**: `main` (`6c5fec6d`), `baseline-3.0.1` (`6c5fec6d`), `audit/3.1.0` (`e50e256d`).

## 1. Visión y Naturaleza del Producto
**JMC Studio ATLAS** es una estación de trabajo de escritorio comercial para Windows x64 que unifica bajo un solo motor coherente:
- Producción musical multipista, dispositivos ASIO/WASAPI, monitoreo por software, DSP, mezcla, buses e instrumentos virtuales VST3/VSTi (referencia funcional: *Studio One* / *Ableton Live*).
- Grabación y edición audiovisual multicámara (1 a 8 cámaras, 16:9 y 9:16, formas de onda, sincronización A/V, exportación FFmpeg/NVENC/QSV/CPU; referencia funcional: *CapCut*).
- Separación de stems, análisis de BPM/compás, Beat Map e importación MIDI musicalmente fiel (referencia funcional: *Moises AI*).

## 2. Hardware de Validación Principal del Propietario
- **Interfaz de audio**: Behringer U-Phoria UMC1820 (entradas físicas 1..18, salidas principales 1 y 2 hacia audífonos).
- **Micrófonos**: conectados a entradas físicas mono (ej. In 1 / In 2).
- **Controlador MIDI**: M-Vave SMK25 (USB / BLE MIDI).
- **Instrumentos comerciales prioritarios**: Toontrack EZdrummer, Toontrack EZbass, Roland SRX Piano 1, efectos VST3 comerciales.
- **Sistema operativo**: Windows 10/11 x64.

## 3. Reglas Innegociables de Ingeniería
1. **Autoridad única de dispositivos y reloj de audio**: una sola fuente de verdad (`AtlasDeviceManager` + `jmc-signal-engine duplex`) para dispositivo solicitado vs abierto, sample rate, tamaño de buffer, entradas, salidas principales 1/2 y estado real. Nunca reportar ASIO activo si corre WASAPI o WebAudio.
2. **Monitoreo por software obligatorio**: el usuario debe escuchar su voz procesada por ATLAS (EQ, compresión, reverb, VST3) centrada en ambos audífonos sin iniciar grabación. El monitoreo directo de hardware **no** es una solución aceptable.
3. **Regla estricta de Mute/Monitor**: silenciar (`Mute`) una pista **debe silenciar su contribución al Master, incluido el monitoreo**, salvo sistema de Cue explícito.
4. **Mono real**: una entrada física mono se graba como archivo mono válido y se monitorea/panea correctamente en el bus estéreo (centrada por defecto en ambos oídos). Ninguna función posterior puede sobrescribir la configuración mono a estéreo.
5. **VSTi en tiempo real con transporte detenido**: cargar un VSTi y tocar el teclado MIDI debe producir sonido inmediato sin armar grabación ni iniciar reproducción. Los cambios en la GUI nativa del plugin deben propagarse al stream de audio vivo.
6. **Sin colas artificiales de latencia ni salidas WebAudio paralelas en modo ASIO**: eliminar colas innecesarias (`targetFrames = max(512, block*3)`); cuando ASIO/WASAPI dúplex nativo está activo, el audio master sale directamente por la interfaz física.
7. **Estabilidad y honestidad de evidencias**: nunca declarar validación física a partir de CI o plugins de referencia; clasificar cada criterio como `PASS`, `FAIL`, `BLOCKED` o `NOT TESTED`. No publicar ni reemplazar la instalación del usuario sin autorización explícita.

## 4. Correcciones Posteriores a `310114a` Preservadas
Entre `310114a` (`3.5.4`) y `15cc31c` (`3.5.4.1`) se aplicó el hotfix de recuperación del instalador (`f5a28e0..15cc31c`, CI `46712013476`):
- Ventana Win32 inmediata en `constructor_setup/proc_windows.go` y `main.go` (sin `SW_HIDE`).
- Corrección de crash sin consola (`[Console]::OutputEncoding`) y asistente WinForms Flagship Glass en 3 etapas en `Instalar_ATLAS.ps1`.
- Prueba real interactiva GUI sin `--silent` (`release/test-interactive-setup.ps1`).
Todo este bloque permanece intacto y protegido dentro de `refactor/atlas-unified-core`.

## 5. Base Física Aprobada y Recuperación de Integración (`3.5.4.2` — `BUG-008` .. `BUG-017`)
- **Punto de respaldo previo a la recuperación:** tag `backup/pre-unified-core-recovery` (CI `46774978999`, commit `031af7c`, instalador `3.5.4.1`).
- **Base física confirmada y protegida por el propietario:**
  - Selección efectiva de **Behringer UMC1820** y apertura real de **UMC ASIO Driver**.
  - Monitoreo vocal por software operativo **sin retardo perceptible**.
- **Alcance de la recuperación (`0132285`, `75e0118`, `95f337c` + `3.5.4.2`):**
  - Propiedad única de ASIO durante `REC/STOP` (cero reapertura / cero 2.º proceso).
  - Derivación binaria `JMCI` directa desde ASIO hacia cadenas multi-insert VST3 FX (ej. MANTRA).
  - Reloj hardware `JMCK` gobernando `signal-live-engine`, anillo SPSC puro y gate de WebSocket PCM en modo nativo.
  - Hidratación canónica de instancias VSTi (`vstiInstanceId` + `stateBase64`), rescate de buses auxiliares multi-out y desacople de pista MIDI vs cámara armada.
  - Host gráfico Win32 `IPlugView` con Per-Monitor DPI v2, `IPlugViewContentScaleSupport`, `AdjustWindowRectExForDpi` y `WM_DPICHANGED`.
  - Autoridad única de ganancia Master y monitoreo multicanal simultáneo (`slots 0..15`).
  - Diferenciación inequívoca del instalador candidato a **`3.5.4.2`** (app `3.5.4`).

