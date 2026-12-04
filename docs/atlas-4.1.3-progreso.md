# ATLAS 4.1.3 · Progreso de ingeniería

Base de trabajo `21e1ad9715d9245069568280038f7593a42360ae`, verificada en `engineering/atlas-canvas-v5`. La rama remota de respaldo `backup/atlas-canvas-v5-4.1.2-2026-12-04` apunta al mismo commit. El trabajo se realiza en `engineering/atlas-4.1.3-performance-audio-fidelity`.

## Fase 1 · Mezcla de exportación

La exportación WAV y las dos rutas de video solicitan PCM a `StudioAudioEngine.captureMasterPcm`. Se corrigieron defectos reproducibles en la ruta offline. La sesión con los dispositivos y plugins del reporte inicial sigue pendiente de reproducción.

| Incidencia | Causa comprobada | Estado |
| --- | --- | --- |
| MIDI desplazado o ausente del rango seleccionado | El puente descontaba el inicio del rango directamente de la nota local e ignoraba el inicio de su pista. | Corregido y probado con el PolySynth de referencia a través de la API real. |
| Grabación omitida cuando el canal también rinde MIDI | El resultado del sintetizador sustituía el lector PCM del canal. | Corregido. La prueba verifica señal de ambas fuentes antes de codificar. |
| Instrumento activo ausente del sistema | El puente devolvía silencio cuando la asignación persistida marcaba el plugin como ausente. | Se informa el nombre de la pista y del plugin cuando el rango necesita el instrumento. |
| Automatización de volumen y paneo por rango | Los bloques usaban tiempo relativo a la exportación y la ruta con VST de bus o máster omitía la evaluación. | Corregido. La prueba comprueba que la automatización en el tiempo de proyecto se aplica con un VST3 real en el máster. |
| Solo fuera del rango | Excluir un canal sin fuente en el intervalo podía quitar su solo de la evaluación. | La selección offline conserva la audibilidad calculada sobre la sesión completa. |
| Paridad completa con el máster de reproducción | La exportación offline usa una ruta distinta del motor nativo de monitorización. | Pendientes la equivalencia de los dos grafos, los eventos MIDI además de notas y sustain, las colas y el fallback en tiempo real para VST3 incompatibles con el render offline. |

## Verificación en Linux

- C++ nativo y los plugins de referencia compilados. Go 1.23.2 verificado por SHA‑256, pruebas del núcleo Go y compilación del ejecutable correctas.
- TypeScript, dos builds Vite reproducibles y comprobación de AudioWorklets pasaron. El servidor entregó la interfaz, el informe del núcleo y el inventario con ChannelFX y PolySynth.
- 258 pruebas de Node pasaron en serie con los grupos del script del repositorio. La ejecución concurrente anterior mostró intermitencia en la prueba de monitorización VSTi. Las cuatro suites MIDI de Python pasaron.
- El caso ampliado de aceptación verifica el PCM de sesión completa y por rango, y decodifica los dos MP4 resultantes para comprobar que llevan señal del VSTi. Usa cuadros sintéticos y render CPU. La sesión audiovisual física de cuatro tomas con instrumentos y plugins comerciales sigue pendiente.

### T-04 · Motor sintético, 10 s por corrida

Umbrales originales de CI. Ocho entradas, dos VSTi, un VST3, 48 kHz y 128 muestras por bloque. Se midió el mismo binario nativo antes y después, porque los cambios de esta fase afectan al render offline de frontend. La diferencia entre corridas representa variación observada del entorno y no una mejora del tiempo real.

| Corrida | Base, xruns / p99 (ms) | Rama, xruns / p99 (ms) |
| --- | ---: | ---: |
| 1 | 2 / 0.085 | 0 / 0.138 |
| 2 | 1 / 0.100 | 0 / 0.088 |
| 3 | 0 / 0.068 | 0 / 0.128 |

Cero overruns y ocho WAV por corrida. La base pasó 1/3. La rama pasó 3/3 en la repetición dedicada y también pasó T-04 dentro de la suite en serie. El caso sintético usa el controlador de prueba y no mide latencia en ASIO ni el rendimiento de MANTRA u Ozone.

## Pendientes de implementación y liberación

- **Fases 2 y 3.** El rack nativo ordenado existente se configura para buses y máster. La ruta de pista nativa usa un camino separado para insertos VST3 y la sincronización del monitor no instala el rack DSP del canal. Falta llevar los insertos del canal a la ruta compartida de clips, VSTi y monitor, conservando la toma dry. Después se deben verificar los controles y presets de SIGNAL FX y medir el costo de plugins individuales con datos físicos.
- **Fase 4.** Pendientes la evaluación de decodificación/composición de cuatro y ocho cuadros, la selección adaptativa y las mediciones de deriva y desfase por dispositivo. El código existente conserva el ajuste visual de cada toma. Falta validar y extender la calibración con SCRCPY y OBS Virtual Camera.
- **Fase 5.** Pendientes sesión integral real, MANTRA, Ozone, UMC1820, ASIO, Windows/MSVC, GPU NVIDIA/Intel, Electron en Windows y revisión visual. El instalador 4.1.3 queda condicionado al cumplimiento de los criterios de liberación.

La configuración de instalación y arranque de Linux quedó guardada como borrador del entorno en la nube. La definición inicial del repositorio sigue apuntando a `main`; la sesión de trabajo actual usa la rama local de ingeniería. Revisar y publicar son acciones separadas de la validación de esta instancia.
