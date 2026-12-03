# Continuidad de la auditoría de Build #82

Revisión sobre `9b82d02e3b8924615d93352de905bfdc1587cd0e` en la rama local `engineering/atlas-b82-stabilization`. Se reutilizó el informe inicial y se verificó el SHA-256 del bundle independiente. El inventario de la base continúa siendo de 414 entradas.

## Cobertura

Se procesaron las 277 entradas pendientes de forma individual para verificar su identidad Git, extraer puntos de entrada y referencias y localizar operaciones que merecen revisión de comportamiento. Esbuild comprobó la sintaxis de 180 fuentes JavaScript y TypeScript. El parser de Python comprobó ocho fuentes y se validaron cinco JSON. Para las otras 84 entradas, esta pasada se limita a lectura, huella y extracción de referencias. Las salidas por archivo están en `analisis-estatico.jsonl`. Se resolvieron 488 referencias internas de origen a destino, con los cruces entre módulos en `interdependencias.tsv`. El análisis textual incluye comentarios y literales de pruebas. Las referencias dinámicas y los comandos de compilación se interpretan en la revisión contextual.

La matriz conserva la evidencia inicial y distingue análisis estático automatizado de inspección focalizada. La revisión funcional exhaustiva aún está abierta. Los archivos que pasaron el analizador no se dan por revisados en profundidad.

## Hallazgos nuevos y alcance

| ID | Severidad | Estado y evidencia |
| --- | --- | --- |
| CAP-01 | Alta | Confirmado por lectura. `native/engine/disk_writer.h:195–210,249–259` incrementa `framesWritten` por frames solicitados, incluso ante un `fwrite` parcial. Puede finalizar una toma con un encabezado y un resultado de captura que declaran más muestras de las escritas. La sonda con almacenamiento operativo comprobó encabezado y tamaño reales. La ruta de fallo por disco aún requiere una prueba. |
| CAP-02 | Alta | Confirmado por lectura. `native/engine/disk_writer.h:94–116` limita el tamaño declarado del chunk RIFF, mientras `drainOnce` sigue escribiendo. A 48 kHz estéreo Float32 se cruza el límite en unas 3 h 6 min. Falta establecer en qué puntos una toma se limita o segmenta antes de llegar allí. |
| RT-04 | Alta | Reproducido en Linux. La puerta T-04 de `tests/phase5-certification-suite.test.mjs:211–273` reportó 12 XRuns en la suite configurada y 2 en una corrida aislada. Son 10 s, ocho entradas sintéticas armadas, dos PolySynth y un ChannelFX a 48 kHz / 128 muestras. La prueba evalúa un acumulado que también incluye el tiempo de arranque antes de iniciar la grabación. La evidencia establece que falla el umbral de la prueba; no permite atribuir el exceso al plugin, al disco o al planificador. |
| RT-05 | Media | Confirmado por lectura. `src/components/VuMeter.tsx:100–104,170–175` reprograma cada medidor oculto en cada rAF mientras el componente permanezca montado. El dibujo se omite. Falta medir efecto agregado. `SignalTracePanel.tsx:101–124` consulta telemetría nativa adicional a la de la aplicación y su intervalo admite consultas simultáneas cuando una tarda más de 400 ms. |
| RT-06 | Media | El guard en `server/signal-live-ws.mjs:110–125` bloquea PCM de salida hacia WebAudio bajo propietario nativo. La entrada legacy en `163–187` convierte PCM de llegada a dos arrays. Debe comprobarse si algún cliente sigue usando esa ruta con propietario nativo. La coexistencia de tres implementaciones de render y captura no demuestra ejecución simultánea. |
| UX-01 | Media | Confirmado por lectura. `TrackTimeline.tsx:17–19` mantiene una carga y catálogo privados, mientras `usePluginCatalog.ts:36–104` ofrece caché compartida. `TrackTimeline.tsx:26–27` descarta selección e historiales al cambiar el número de notas MIDI de cualquier pista. Verificar con edición de una pista vecina y catálogo actualizado. |
| IO-01 | Media | Reproducido en Cloud. El test FLAC devolvió 503 con el directorio predeterminado de logs del agente. `render-telemetry.mjs:9–12` crea el directorio de log antes de iniciar FFmpeg. Con `JMC_RENDER_LOG_DIR` escribible, la suite pasó el caso FLAC y exportaciones. Se confirmó una dependencia operacional de la telemetría; queda por decidir el comportamiento ante pérdida de capacidad de escribir logs durante un trabajo real. |
| OBS-01 | Baja | Confirmado por lectura. `public/origin-runtime.js` exporta resultados con un identificador fijo de ATLAS 3.2.0 aunque el producto declara 4.1.2 en HTML y paquetes. Puede mezclar evidencia de distintas versiones. Los trabajos de benchmark de exportación reutilizan un WAV premexclado y no representan carga de grabación. |

La lectura del PDC confirma preasignación y límite de 65.535 muestras por línea. El contador actual del motor no distingue bloques silenciados por cambios estructurales de sobrepasos de tiempo, y el muestreo p99 tiene la carrera descrita en RT-02. Cualquier comparación posterior necesita estadísticas separadas por causa, confirmación del periodo efectivo, deltas por ventana y repeticiones. La prueba de carga aislada usa el reloj del backend sintético. El rendimiento de ASIO/WASAPI, MANTRA, cámara física, latencia de ida y vuelta y GPU de producción sigue sin validar.

## Línea base adicional

Con variables locales escribibles, `npm test` ejecutó 247 casos: 246 pasaron y falló T-04. La corrida aislada volvió a fallar T-04. Los logs se conservaron con resultados y aserciones. No se cambiaron umbrales, tamaños de búfer ni configuraciones de los tests.

`sonda-captura.mjs` ejercitó tres PolySynth, un ChannelFX de referencia en una entrada monitorizada y grabación PCM Float32 mono a 48 kHz. La mitad de las corridas ejecutó además codificación H.264 por CPU de video sintético 720p30 en un proceso FFmpeg simultáneo. Cada caso validó WAV, longitud, señal útil, 64 muestras PDC y actividad de los tres instrumentos. Los casos con video produjeron 120 cuadros. La sonda registra p99 del motor, deltas de XRuns, overruns, frames, ticks CPU y RSS del proceso nativo.

| Búfer | PCM solo p99 ms | PCM + codificación p99 ms | XRuns solo / con video |
| ---: | ---: | ---: | ---: |
| 64 | 0.071 | 0.022 | 0 / 0 |
| 128 | 0.107 | 0.067 | 1 / 0 |
| 256 | 1.210 | 0.145 | 0 / 0 |
| 512 | 3.002 | 0.897 | 0 / 0 |

Son corridas únicas de alrededor de cuatro segundos por caso. Los resultados aportan una línea base sintética con competencia por CPU. No prueban que codificar video beneficie al callback. La sonda no mide sincronización de dos pistas físicas, captura de cámara, reproducción a través del navegador ni carga de MANTRA. No hay medidas posteriores a una optimización.

## Reproducción de la continuidad

Desde `JMC_Studio_ATLAS`:

```bash
jmc_test_root=/workspace/scratch/jmc-b82-baseline
mkdir -p "$jmc_test_root"/{render,profile,models}
export LOCALAPPDATA="$jmc_test_root" JMC_MODELS_DIR="$jmc_test_root/models"
export JMC_RENDER_LOG_DIR="$jmc_test_root/render" JMC_USER_BASE="$jmc_test_root/profile"
npm test
node --test --test-name-pattern='T-04:' tests/phase5-certification-suite.test.mjs
```

Desde la raíz tras compilar los nativos, con FFmpeg y FFprobe disponibles:

```bash
node docs/auditoria-atlas-412-b82/sonda-captura.mjs
```

## Condición para avanzar

Cerrar la revisión lógica que la matriz aún marca como pendiente. Para estabilización, deben existir pruebas independientes de borrar una toma y regrabarla con clips diferenciados, verificando toma vecina, plugins, ajustes, fallo de cámara, rollback y relanzar Play. Para optimización, repetir las ventanas con contadores fiables y añadir carga representativa de video y hardware cuando esté disponible. La redistribución visual y Setup.exe quedan fuera de este avance.

### Contratos de transporte y captura

La prueba directa de `sessionPlaybackPlan` confirmó que una pista objetivo con Solo activo deja de aportar su propio clip y sigue excluyendo a la pista vecina del cómputo de audibilidad. Sin la pista objetivo en la lista, la pista vecina vuelve a ser audible. La decisión de producto pendiente es si el Solo de monitorización del objetivo debe conservarse en overdub a la vez que su clip previo queda excluido. Cubrir el comportamiento en las rutas nativa y WebAudio.

`recordingStart` devuelve 0 con una pista solo audio sin `videoUrl` y cursor en 2 s. El parámetro sólo considera la URL de video pese al contrato documentado para medios existentes. El caso importa para las tomas nativas que finalizan exclusivamente en WAV y dejan `videoUrl=null`.

Los worklets de captura WebAudio tienen pools separados. El de pistas informa frames perdidos cuando se agota el pool, y el del master aborta la exportación al detectar discontinuidad o agotamiento. El motor C++ escribe PCM por su propio anillo en hilo dedicado. Estos modos tienen contratos diferentes de error y persistencia. Validar los tres antes de unificar decisiones de finalización de captura.

### Evidencia de plataforma

Las cuatro suites Python MIDI de CI terminaron en Linux con los pins de CI. Cubren mapas variables y WAV lógicos o compactos con síntesis simulada. `go vet` pasó para los tres módulos Go en Linux y para instalador y reparador NVENC con destino Windows. En el núcleo Go para Windows, el analizador reportó conversiones `unsafe.Pointer` en las llamadas COM/DXGI. Esas advertencias requieren contrastar el contrato ABI y una ejecución Windows antes de clasificarlas como defectos. No se produjo ejecutable de instalación.
