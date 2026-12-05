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

## Continuación · Pistas DSP, VST3 y sincronización

Rama publicada en [GitHub](https://github.com/El-Merx/JMC_STUDIO/tree/engineering/atlas-4.1.3-performance-audio-fidelity). La rama de respaldo sigue en `21e1ad9715d9245069568280038f7593a42360ae`.

| Commit | Resultado | Evidencia |
| --- | --- | --- |
| `8a19438` | CI de la rama valida Linux y Windows con T‑04 original. Los pasos que construyen, prueban y publican el instalador están deshabilitados para esta rama de ingeniería. | La primera publicación activó el flujo heredado. Se canceló antes de empaquetar. [Ejecución inicial](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47435778849) |
| `aea3cd2` | Rack DSP nativo de canal después del punto de captura seca. Siete efectos disponibles y apagados en canales nuevos. Predelay y decay se aplican en C++ y en el renderer offline. El PCM de exportación usa los clips ya editados, su posición y su frecuencia de muestreo. Un VST3 activo ausente causa un error explícito. La calibración visual se puede guardar por cámara y las búsquedas correctivas de video se espacian. | Pruebas de reverb con monitor apagado, desplazamiento medido de 960 muestras para 20 ms, bypass, calibración solo de imagen, render del máster y audio VSTi extraído de dos MP4. [CI](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47436677250) |
| `8e0f255` | El monitor de entrada nativo conserva los VST3 del canal para la reproducción. Los parámetros físicos de los efectos se convierten al formato normalizado de VST3. El modo de baja latencia omite temporalmente insertos que superan dos bloques en escucha de entrada con el transporte detenido o en la pista excluida de la reproducción durante grabación. Signal Trace registra esas omisiones. | ChannelFX medido a −6,02 dB con el monitor apagado. El plugin de latencia de referencia se omite solamente en el monitor y conserva sus 128 muestras de retraso en el bounce. [CI del código de producción](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47437440737) |

Chromium local pasó Canvas a tres tamaños, navegación, continuidad de reproducción al cambiar de espacio, eliminación confirmada, reordenamiento de insertos y retención del VSTi de referencia. El fixture de navegador usa un video sintético. La suite de regresión en serie del código de producción reportó 260 pruebas aprobadas y una fallida. El caso fallido fue T‑04 con 2 xruns y cero overruns. Pasaron también TypeScript, compilación C++ y dos builds de Vite reproducibles.

### Seguimiento de rendimiento

| Ejecución local | XRuns | P99 de bloque (ms) | Overruns |
| --- | ---: | ---: | ---: |
| Rack DSP, dedicada 1 | 0 | 0,325 | 0 |
| Rack DSP, dedicada 2 | 0 | 0,042 | 0 |
| Rack DSP, dedicada 3 | 1 | 0,025 | 0 |
| VST3 y baja latencia, dedicada 1 | 1 | 0,129 | 0 |
| VST3 y baja latencia, dedicada 2 | 0 | 0,031 | 0 |
| VST3 y baja latencia, dedicada 3 | 0 | 0,033 | 0 |
| VST3 y baja latencia, suite | 2 | 0,404 | 0 |
| VST3 y baja latencia, diagnóstico con perfil CPU | 1 | 0,609 | 0 |

En el xrun perfilado, el callback tardó 8,588 ms de pared y 8,588 ms de CPU. La etapa residual de mezcla de pistas registró 8,565 ms y el plugin individual con mayor tiempo medido registró 0,0025 ms. El agregado de etapa orienta la siguiente medición. Estas corridas usan plugins de referencia y no establecen la causa de los cortes con MANTRA u Ozone ni una mejora general de rendimiento.

### Pendiente para cerrar 4.1.3

- Paridad integral entre el renderer offline y la reproducción nativa, incluido orden mixto de insertos, envíos, estados, automatización, todos los mensajes MIDI y colas. Verificar también el fallback de render en tiempo real.
- Optimización audiovisual medida con cuatro y ocho tomas, decodificación GPU, proxies y calidad adaptativa. Falta cuantificar el efecto de espaciar los seeks en el equipo del usuario.
- Pruebas físicas separadas en Windows: MANTRA, Ozone, latencia y estabilidad con UMC1820/ASIO, grabación multipista, GPU Intel/NVIDIA, cámaras físicas, SCRCPY y OBS Virtual Camera. El ajuste guardado por dispositivo complementa la estimación audiovisual existente y requiere comprobarse con palmadas en esas fuentes.
- Mantener el umbral original de T‑04 y el bloqueo de empaquetado hasta superar las pruebas de liberación. La versión de producto sigue siendo 4.1.2 durante el desarrollo.

### Medición audiovisual reproducible

El commit `6f0f034` valida las tomas de prueba simultáneas con `JMC_CANVAS_MULTI=1` y deja de aplicar el ajuste de la cámara anterior cuando se importa un archivo. Se comparó el mismo fixture VP8 de 1280×720 y 30 FPS durante 2,5 s por escenario, con el perfil Balanced y Chromium headless en el mismo entorno. Los contadores de cuadros son del navegador y el p95 corresponde al intervalo entre callbacks de composición.

| Videos | Base: seeks / descartes / p95 | Rama: seeks / descartes / p95 |
| --- | ---: | ---: |
| 4 | 0 / 4 / 16,8 ms | 0 / 12 / 33,3 ms |
| 8 | 8 / 16 / 16,7 ms | 0 / 0 / 16,8 ms |

La corrida de ocho tomas registró menos búsquedas y cuadros descartados. La de cuatro empeoró. Una muestra corta por condición no permite concluir una mejora global. El banco se puede repetir con el mismo archivo usando `JMC_CANVAS_FIXTURE=/ruta/a/toma.webm JMC_CANVAS_MULTI=1 node tests/canvas-ui.mjs`, con el servidor local y Chromium CDP ya iniciados. No se midió decodificación NVIDIA/Intel ni se usaron proxies.

### Estado de las verificaciones publicadas

- La ejecución de `8e0f255` completó MSVC, las regresiones y las tres corridas originales de T‑04 en Linux y Windows. GitHub marcó como omitidos el armado y la subida del instalador. [Resultados](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47437440737)
- `8b38d53` conserva el canal MIDI de cada nota y el remapeo explícito de pista. El pedal se aplica por canal y puerto de origen. Pasaron las pruebas de exportación con el VSTi real y el caso de dos canales con sustain independiente. [CI de la revisión publicada](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47438465541)
- La última regresión local de Node ejecutó 263 casos. Pasaron 262 y falló T‑04 con 2 xruns, cero overruns y p99 de 0,270 ms. Se conservó el umbral de cero xruns.
- La prueba de impulso, con el monitor apagado, cubre los 20 procesadores del rack C++. Todos produjeron señal finita y modificaron la salida al activarse con su señal de prueba. La suite existente verifica por separado los 20 procesadores del render JavaScript.
- GitHub Actions completó en verde la revisión de producción `8b38d53`. Pasaron MSVC, la suite de Node, TypeScript, los builds reproducibles, Go, Python y las tres corridas T‑04 con los umbrales originales en cada sistema. Los pasos de armado y subida de Setup.exe quedaron omitidos. La cobertura local posterior de los 20 DSP nativos amplía la prueba sin cambiar el código de producción. [Ejecución final](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47438465541)

## Continuación · Controles SIGNAL FX y EQ de exportación

Se detectaron dos defectos estáticos concretos: el editor de insertos truncaba los parámetros a cuatro y aplicaba rangos genéricos (por ejemplo, feedback 0–100 en vez de 0–0,9); la conversión de EQ heredado a DSP offline usaba claves lowGainDb/midGainDb/highGainDb, mientras el procesador consume lowGain/midGain/highGain. Esta revisión conecta las perillas al catálogo real, añade mezcla dry/wet y restauración por dispositivo, conserva activación independiente y corrige las claves de EQ. Se añadieron pruebas de controles y respuesta PCM. La ejecución de CI está pendiente; no se declara paridad integral ni se autoriza empaquetado.

## Continuación · PCM y VSTi en el mismo canal

La revisión 697ae77 superó MSVC, Node, Python, Go, TypeScript, builds reproducibles y T-04 (tres corridas por sistema). [CI](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47440872596). La integración gráfica estaba omitida por condición de rama. Se encontró que el motor C++ ejecutaba la lectura de clips solo dentro de TrackKind::Audio. Se movió la suma PCM al punto común posterior a la captura digital VSTi y anterior a los insertos, manteniendo sin cambios los offsets, transporte y captura dry. Se añadió una prueba de impulso PCM y nota de PolySynth en un canal único. Se habilitó la integración Electron desde fuente en la rama de ingeniería (no el empaquetado) y se adaptó su expectativa al número real de insertos iniciales, con prueba del control Q. Pendiente nueva CI y mediciones físicas. El orden mixto de insertos nativo, envíos y rendimiento de video no se consideran cerrados.

## Continuación · Curvas de mezcla y carga visual

La revisión ec541d1 superó Linux y Windows, incluyendo las tres corridas originales T-04 y la integración Electron desde fuente. [CI](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47442516532).

Se detectó que el render offline aplicaba una curva lineal a buses (e interpretaba 1 como unidad) mientras el motor nativo utiliza faderToGain; los envíos de 1 % se interpretaban como 100 %. Se unificaron los cálculos y se añadió una prueba PCM de ganancias y envíos. La grabación nativa respeta ahora la frecuencia de actualización visual del perfil ORIGIN y corrige segmentos de video movidos sin modificar el reloj del audio. El modo de cámara seleccionada suspende solo decodificadores ocultos con PCM independiente y los recupera escalonadamente desde el reloj audible. El bucle nativo vuelve a lanzar las cámaras tras recuarlas. Se conserva la continuidad del transporte entre espacios. Pendiente CI de este commit, medición audiovisual real 4/8 y validación física. No se ha generado Setup.exe ni se declara resuelto el orden mixto de insertos.

## Continuación · Orden de insertos de pista y carga PCM

El commit 1107267 pasó Linux, Windows, Electron desde fuente y las tres corridas T-04 originales por sistema ([CI](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47444513357)). La entrega instalable sigue bloqueada. Se detectó que C++ ejecutaba todos los insertos VST3 antes de los DSP de pista, independientemente del orden visual, y que App aún excluía los canales instrumentales de la carga/limpieza PCM. Se añadió una representación de posiciones DSP relativa a los slots VST existentes, sin duplicar instancias ni realizar asignaciones en el callback, y un constructor compartido de orden para ambos tipos de inserto. Se eliminó la exclusión de clips PCM por tipo de canal. Prueba nueva con ChannelFX y saturación no conmutativa, reordenación y rechazo de posiciones inválidas. La nueva CI debe validar estos cambios. Aún no se certifica el orden del renderer offline de pista, la sincronización de VST FX en canales instrumentales, dry/wet VST nativo ni la paridad integral del máster. No se modifican reloj ni puntos de captura seca; no se genera Setup.

## Continuación · Orden canónico en exportación de pistas

La captura del máster entrega el arreglo canónico de insertos al renderer. Las pistas con VST3 activo procesan la cadena mixta en el orden solicitado, conservan el tap de fuente pre-rack y la compensación de latencia de los procesadores realmente ejecutados. Las pistas solo DSP conservan el camino de procesamiento por bloques. Los envíos pre-FX y detectores sidechain del camino asíncrono leen la fuente antes de efectos. Se añadió una comparación PCM con ChannelFX real y saturación en ambos órdenes. No se certifica todavía la paridad completa entre algoritmos DSP C++/JS, el ajuste dry/wet VST en reproducción nativa, las colas de efectos ni el fallback en tiempo real. Esta revisión requiere CI; no se autoriza empaquetado.

## Corrección de CI · Contrato de parámetros DSP

Las ejecuciones 47464682338 y 47464977510 fallaron en TypeScript con TS2322 en trackRackOrder.ts: se había restringido incorrectamente el tipo de parámetros a números, mientras SignalDspSlot admite número, texto y booleano. Se deriva el tipo directamente del modelo canónico, sin alterar el payload ni el comportamiento del motor. En 47464977510 pasaron las pruebas Node, incluida la nueva regresión de orden mixto nativo, y las tres corridas T-04 de Windows y Linux. Falta validar TypeScript, Vite y Electron en la nueva revisión. No se genera instalador.

## Corrección de CI · Arranque Electron

La ejecución [47465869965](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47465869965) confirmó la corrección TS2322: Node, TypeScript, Vite, C++, Go, MIDI Python y las seis corridas T-04 pasaron. Electron falló antes de registrar la primera comprobación gráfica con `Execution context was destroyed`. La prueba se conectaba al primer target HTTP y ejecutaba inmediatamente una evaluación con awaitPromise. Se añadió una espera inicial acotada que exige tres lecturas consecutivas del mismo documento completo con el workspace y Home montados, tolerando únicamente errores de destrucción de contexto durante ese sondeo de solo lectura. No se cambia código de producción ni se relajan las comprobaciones posteriores. La causa exacta de la navegación no está demostrada; la nueva CI debe confirmar si este ajuste elimina la carrera de arranque. Instalador bloqueado.

## Corrección de CI · Disponibilidad del servidor local en prueba de seguridad

La ejecución [47466851890](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47466851890) falló antes de Electron: `server-security.test.cjs` obtuvo `undefined` en lugar de HTTP 200 durante la espera inicial. T-04 pasó en ambos sistemas (tres corridas cada uno). La prueba original agotaba aproximadamente dos segundos de sondeo y descartaba la salida del servidor hijo, por lo que la causa exacta (arranque lento o salida prematura) no se puede demostrar con esos logs. Se añadió una espera acotada de 20 s, timeout por petición y diagnóstico de salida/errores del hijo; únicamente se reintentan errores de conexión durante disponibilidad inicial. Si el servidor responde un estado HTTP inesperado o termina, la prueba sigue fallando. Se conservan todas las comprobaciones de seguridad, sin cambios al servidor de producción ni al instalador. Pendiente nueva CI de seguridad y Electron.

## Continuación · Presupuesto de decodificación y diagnóstico GPU

La revisión 235bc35 superó todas las pruebas de ingeniería, incluidas seguridad y Electron desde fuente ([CI](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47467556661)). Se detectó que la sincronización de clips desplazados corregía la deriva fuera del presupuesto de seeks de la composición. Se comparte ahora el límite temporal entre correcciones continuas ordinarias y de clips movidos con PCM independiente, conservando los cambios reales de región y la ruta de audio. Se evita preparar/iniciar por temporizador cámaras ocultas en modo toma individual. El desktop registra el estado real de aceleración de Chromium (gpu-features.json en logs), sin imponer switches de GPU. El benchmark de 4/8 admite muestras y repeticiones configurables (JMC_CANVAS_SAMPLE_MS y JMC_CANVAS_REPETITIONS); requiere una toma suficientemente larga, no acepta muestras interrumpidas por cambio de visibilidad/perfil. Prueba unitaria del presupuesto añadida. Pendiente nueva CI y medición reproducible prolongada, no se afirma una mejora cuantificada ni aceleración GPU efectiva en el equipo físico. No se cambia el audio, el motor de exportación ni se genera Setup.exe.

## Continuación · Dry/wet VST3 en pista nativa

Base 26e4def aprobada en [CI 47469050887](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47469050887). Se corrigió la omisión del dry/wet en el camino C++ de insertos de pista: el control de sesión aplica el valor inicial y sus cambios, el motor alinea la rama seca con la latencia declarada del plugin y mezcla ambos canales con memoria reservada fuera del callback. A 0% se omite el procesamiento y su latencia, a 100% se conserva la ruta wet; no se sustituye la instancia. Prueba ampliada con ChannelFX real, impulsos y valores 0/50/100, monitor apagado y PDC. Falta CI, evaluación de cambios bruscos y validación física de plugins pesados; no se certifica todavía toda la paridad del máster ni se genera instalador.

## Continuación · Integridad y memoria de exportación streaming

Se corrigió la pérdida de contrapresión en el fast path sin VST: la función async descartaba las promesas del escritor mientras reutilizaba sus buffers. El mismo generador DSP por bloques alimenta ahora el consumidor síncrono o asíncrono, esperando cada escritura antes de reutilizar memoria. Las rutas con VST de pista o máster respetan skipOutputBuffer, evitando la copia adicional de salida estéreo completa; el procesamiento de plugins aún puede requerir PCM de sesión y no se afirma O(blockSize) integral para VST. Se comprueban offsets, muestras y medidores idénticos entre salida completa y streaming, error de escritura y cancelación, en tres rutas con un host de prueba determinista. Pendiente CI. El commit previo f0471b5 (dry/wet VST3 nativo) está en validación 47471359741. No se modifica el reloj, la captura original ni el instalador.

## Continuación · Benchmark audiovisual sostenido en Electron Windows

El dry/wet nativo (f0471b5) superó ambos jobs de [CI 47471359741](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47471359741). Se incorpora un modo de medición independiente en el ejecutable Electron real, con perfil desechable y la misma instalación de código fuente. La CI genera una toma VP8/Opus 720p30 de 30 s y mide tres corridas continuas de 12 s para 4 y 8 cámaras. Registra descartes absolutos y relativos, seeks, avance de cada cámara, intervalos rAF y heap JS, distinguiendo los callbacks de renderer de los cuadros de video. Usa software decode (--disable-gpu) para una línea base reproducible en CI; no representa el hardware físico ni comprueba aceleración GPU. No impone umbrales de rendimiento sin medición comparable, pero exige continuidad de reproducción y contadores válidos. Conserva el E2E funcional y T-04 completos. Reporte separado electron-multivideo-benchmark.json. Pendiente CI y comparación con baseline en condiciones equivalentes; no se genera Setup.

## Continuación · Estados VST de pista y aislamiento de exportación

Base 16f4941, con benchmark Electron prolongado pendiente en [CI 47472255794](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47472255794). El endpoint de captura de estado anteriormente solo consultaba buses/máster; se amplía a VSTi y FX de pista mediante la identidad de la ruta activa, el PID propietario y el slot real. La exportación captura esos estados cuando están disponibles y conserva los persistidos cuando no hay ruta activa. El renderer VST utiliza ahora instancias HTTP temporales sin asociación con el motor nativo, eliminadas al finalizar o cancelar, evitando rehidratar/reemplazar el plugin del músico. Las instancias temporales no superponen parámetros por defecto sobre un preset capturado. Se añaden pruebas de identidad de ruta y render PCM de un estado real de ChannelFX (-6 dB), conservación del original y limpieza. Pendiente CI. No se certifican todavía todas las automatizaciones, colas, mensajes MIDI, comportamiento de MANTRA/Ozone ni fallback realtime. Se conserva CANVAS V y no se genera Setup.

## Continuación · Memoria de ruteo offline de buses

En la ruta de exportación con VST de bus o máster, cada bus reservaba dos buffers temporales de tamaño de sesión únicamente para compensar el retardo y sumar al destino. Los commits 8c8cd4f y ec98315 reutilizan dos buffers de tamaño de bloque, mantienen la línea de retardo entre bloques y liberan referencias a los acumuladores de los buses ya evaluados en orden topológico. Se añade cancelación durante la suma y una regresión PCM estéreo con buses paralelos, bus silenciado, bus padre, latencia de 173 muestras y bloques de 64/512 muestras. La prueba emplea un host determinista; no constituye validación de plugins comerciales. Queda pendiente CI y medición de memoria real: aún existen acumuladores de sesión y buffers propios de VST. No se declara render O(blockSize) integral, paridad completa ni se autoriza empaquetado. Se preservan CANVAS V y el respaldo 4.1.2.

## Preparación de entrega instalable 4.1.3

La revisión 121961c pasó ambos jobs, T-04 3/3 por sistema, integración Electron y benchmark sintético prolongado ([CI](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47474258294)). A petición expresa del usuario se prepara el instalador convencional 4.1.3, con numeración coherente en aplicación, payload, registro, asistente, SBOM y pruebas. La rama de ingeniería solo habilita empaquetado mediante solicitud explícita y después de superar las compuertas Linux y Windows; el archivo se publica después de verificar payload, instalación, rollback y E2E instalado. Se añade además el bypass de efectos a 0% wet y el error explícito ante un efecto activo faltante en el puente de exportación. La liberación física sigue pendiente: UMC1820/ASIO, MANTRA, Ozone, GPU NVIDIA/Intel, SCRCPY/OBS y sesión real. Tampoco se declara implementado el fallback realtime universal, la equivalencia de todos los mensajes MIDI, colas ni la paridad absoluta de los dos grafos. El instalador, si CI lo produce, es una actualización convencional para validación física, no una certificación de todos los defectos. El respaldo 4.1.2 queda intacto.

## Continuación · Exportación por rango y fallback VST3 en tiempo real

La exportación por rango del grafo SIGNAL ahora procesa el historial desde el inicio del proyecto y copia solo la ventana solicitada mediante el sink por bloques; los medidores se calculan sobre la ventana final. Esto conserva el estado de instrumentos y efectos previo al corte sin retener una segunda salida completa, aunque los VST y buses aún pueden materializar PCM del historial. Prueba determinista de comparación con un recorte del render completo. El host VST3 reintenta únicamente un rechazo explícito de setupProcessing offline en modo kRealtime, con pacing por reloj monotónico, aislamiento y límite de tiempo; no reintenta crashes ni bloqueos. Se añade prueba de decisión de fallback y render real de referencia, y se registra el modo de render en la respuesta HTTP. Se evitan colisiones de archivos MIDI temporales. Esta revisión requiere CI y pruebas físicas; no certifica soporte universal de plugins, colas completas de efectos al final de exportación ni equivalencia absoluta de grafos. GPU física, MANTRA/Ozone, SCRCPY/OBS y UMC1820 siguen pendientes de validación. Solo la última revisión aprobada debe distribuirse; no usar artefactos de revisiones anteriores.

## Continuación · Vista previa adaptativa con proxies

Se añade un modo optativo en el monitor CANVAS V que prepara proxies cuando el transporte está detenido y hay al menos cuatro cámaras con audio PCM independiente. Cada derivado conserva la duración verificada, no lleva audio y queda limitado a 854×480, 128 MiB por archivo y 256 MiB de caché cliente. Se procesa uno a la vez, se cancela al iniciar el transporte y se mantienen los originales en caso de error. En Windows FFmpeg intenta D3D11VA, con retorno a CPU si falla; no se promete aceleración en hardware no medido. La exportación continúa utilizando los medios originales. Se incluye prueba FFmpeg de resolución, duración, número de cuadros y conservación del archivo fuente. Pendientes CI y prueba física prolongada con cuatro/ocho tomas; no se afirma que el modo adaptativo resuelva todas las caídas de cuadros. El ajuste original continúa como predeterminado para conservar compatibilidad. Solo distribuir la última compilación aprobada de 4.1.3.

## Corrección de contrato de versión de pruebas

La primera ejecución de empaquetado 47476283129 detectó expectativas de versión 4.1.2 obsoletas en unified-core-recovery y unified-workflow-354. Se actualizan las dos comprobaciones y la expectativa de versión HTTP de server-security a 4.1.3, sin eliminar aserciones ni cambiar umbrales. Sigue siendo obligatorio superar CI y las pruebas del instalador. Solo distribuir el artefacto de la última revisión aprobada.

## Corrección de numeración MIDI y título HTML

CI 47477093431 superó Linux y llegó hasta la suite midi-native-324 en Windows; falló por una expectativa fija de versión 4.1.2. Se conserva íntegra la comprobación de seguridad WebMIDI y se actualizan sus aserciones de versión y el título de index.html a 4.1.3. Nueva CI obligatoria antes de publicar el instalador. No se alteran umbrales ni se omiten pruebas.

## Corrección de prueba de despliegue instalado

CI [47477969544](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47477969544) superó las suites Node, TypeScript, Vite, C++, Go, MIDI, Electron desde fuente y T-04, construyó Setup.exe y verificó 238 archivos del payload por SHA-256. La instalación inicial completó el despliegue y verificó los binarios. Falló en smoke-deploy.ps1 al cerrar Electron antes de registrar el éxito de arranque. Se encontró que la comprobación del HTML aún exigía la expresión regular 4\\.1\\.2; su excepción podía quedar oculta por un fallo posterior de cierre en finally. Se actualiza a 4.1.3, se validan binarios antes de abrir el proceso, se espera de forma acotada la ventana y se conserva el error original de arranque si también falla el cierre. No se omite la comprobación de cierre limpio ni se altera el motor o el instalador. Nueva CI requerida para confirmar la causa y completar rollback, E2E instalado y asistente interactivo. No hay todavía artefacto de instalador publicado.

## Reanudación · Máster de sesiones MIDI y PCM

La base remota `306e4be` incluye `1f6c945` y `f542257`. La ejecución [47479280127](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47479280127) pasó los gates originales de T-04 en Linux y Windows, Electron desde fuente, el ensayo sintético 4/8 cámaras, instalación limpia, rollback, E2E instalado y el asistente interactivo. GitHub registra un artefacto de Setup para esa revisión. Es una evidencia de la base y precede a los cambios de esta sección.

Se corrigieron dos causas de omisión del máster. El botón WAV exigía video, incluso con PCM o VSTi reproducibles. Además, el alcance completo podía terminar al finalizar la guía o las cámaras, antes de una toma PCM situada más tarde. El cuadro de exportación ofrece ahora la sesión completa por defecto, conserva la opción de limitarse a las tomas y permite generar el WAV sin video. El inicio de pista más su ajuste se aplica a la exportación VSTi, la duración MIDI del proyecto, el transporte nativo y la actualización desde Piano Roll. Los eventos MIDI preparados por el servidor se posicionan en muestras de proyecto, incluidos los controles. El audio grabado, el reloj de hardware y la calibración de video conservan sus rutas.

Se amplían las pruebas de intervalo completo, PolySynth nativo y offset de exportación, y se añade una comprobación Electron del botón WAV en una sesión MIDI. Las pruebas de liberación se ejecutan en GitHub sobre el commit de esta sección, con empaquetado deshabilitado mientras quedan pendientes los criterios integrales. La validación física está separada en [atlas-4.1.3-validacion-fisica.md](atlas-4.1.3-validacion-fisica.md).

## Continuación · Controles MIDI de exportación y duración de proxies

`3dc9985` superó 55/55 pruebas dirigidas en Linux, incluida la ruta PCM de los plugins de referencia y los MP4 compuestos. Pasaron MSVC en la base anterior, y localmente TypeScript, C++, Go y dos builds Vite reproducibles. La revisión se publicó y activó [CI 47511692794](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47511692794).

La primera regresión completa descubrió que FFmpeg 7.1.5 generaba un proxy de 0,966667 s para una fuente de 1 s con 30 cuadros. Con el filtro de escala y la normalización de timestamps de FFmpeg, el resultado medido conserva 1,000000 s y los 30 cuadros. Se mantuvo la prueba original de duración. Otra corrida de la suite registró una intermitencia en el pico de monitoreo VSTi (0,01577 frente a 0,05) en BUG-004. El comportamiento ya había pasado en la corrida anterior. Los criterios de esa prueba y los de T-04 siguen intactos.

El exportador ahora transmite CC, pitch bend y presión de canal al host VST3, con posición por bloque, canal de salida y valores anteriores al inicio cuando se corta un rango. El host usa IMidiMapping del plugin. Se mantiene la expansión previa de sustain por puerto y canal. La prueba con PolySynth verifica la caída y recuperación de RMS al modificar CC11 y el aumento de frecuencia tras pitch bend. Quedan pendientes Program Change, presión polifónica, paridad completa de sustain entre grafos, automatización de plugins y colas.

## Evidencia de la revisión 64974cf

- 21/21 pruebas dirigidas del host VST3, grafo nativo y render de video. La regresión Linux por grupos ejecutó 278 casos. System Center pasó 6/6 al repetirlo con rutas locales escribibles para modelos y biblioteca, tras constatar que su servidor no había podido crear el directorio de modelos predeterminado. El resultado consolidado es 277/278 con T-04 pendiente. C++ nativo, TypeScript, Go y Vite verificados.
- T-04 de la suite local registró un XRun, cero overruns y p99 de 0,143 ms. Las tres repeticiones dedicadas registraron 0/1/1 XRuns, cero overruns, ocho WAV por corrida y p99 de 0,118/0,104/0,082 ms. La corrida adicional con perfil de CPU registró cero XRuns y p99 de 0,452 ms, por lo que no capturó la causa de un incumplimiento. Se mantuvieron el búfer de 128 muestras, la duración de 10 s y los umbrales originales. El job Linux pasó las tres repeticiones en [CI 47511941466](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47511941466).
- El respaldo remoto 4.1.2 sigue en `21e1ad9715d9245069568280038f7593a42360ae`. El bundle 4.1.2-B82 local pasó `sha256sum -c SHA256SUMS`.

### Coste de decodificación por CPU

Comparación en Linux con FFmpeg 7.1.5, tres repeticiones por cantidad de fuentes y perfil, alternando el orden. Fixture H.264 `testsrc2` de 1280×720, 30 FPS y 12 s, frente al proxy 854×480 del generador de producción. Se abrieron 4 u 8 entradas independientes del mismo archivo con dos hilos de decodificación por entrada, `-map i:v:0` por cada una y salida `-f null -`. Se tomó la mediana de `ffmpeg -benchmark`. Original y proxy conservaron 360 cuadros y 12,000 s. El tamaño bajó de 3.573.160 a 781.038 bytes.

| Fuentes | Tiempo CPU acumulado original → proxy | Tiempo de pared original → proxy | RSS pico original → proxy |
| ---: | ---: | ---: | ---: |
| 4 | 3,894 → 1,639 s | 1,912 → 0,795 s | 125.196 → 82.752 KiB |
| 8 | 7,891 → 3,148 s | 3,975 → 1,556 s | 209.040 → 136.128 KiB |

Estos resultados miden el coste de decodificar archivos completos sin pacing ni composición. No incluyen el coste inicial de generar el proxy ni miden la reproducción en la GPU, el uso de VRAM o los XRuns de audio bajo carga visual.

### Entrega secuencial de proxies en CANVAS V

En Chromium, la segunda solicitud de cuatro proxies recibió HTTP 409 después de que el navegador había consumido la respuesta anterior. El servidor retenía la exclusión durante la transferencia y la eliminación asíncrona del directorio. Se libera cuando terminan FFmpeg, la inspección y la validación del archivo, antes de entregar los bytes. La limpieza sigue ligada a cada archivo y solo un codificador de proxies puede estar activo. Pasó la prueba dirigida de dos solicitudes consecutivas por HTTP. El SHA validado anteriormente `3dc9985` superó ambos jobs en [CI 47511692794](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47511692794).

### Reproducción en CANVAS V después de c7ad4c2

En Chromium Linux sin GPU, la revisión sirvió los 12 proxies solicitados con HTTP 200. Las cuatro y las ocho tomas usaron 854 px de ancho al activar el modo adaptativo y 1280 px en el modo original. Se compararon dos ventanas de 6 s por escenario, con perfil Balanced y el mismo fixture VP8/Opus de 720p30. El banco registró estos contadores por corrida.

| Tomas | Modo | Cuadros descartados | Seeks | p95 del intervalo rAF |
| ---: | --- | --- | --- | --- |
| 4 | Original | 37 / 27 | 16 / 12 | 33,3 / 16,8 ms |
| 4 | Adaptativo | 0 / 16 | 0 / 0 | 33,4 / 33,4 ms |
| 8 | Original | 44 / 67 | 26 / 22 | 33,4 / 33,3 ms |
| 8 | Adaptativo | 70 / 24 | 5 / 0 | 33,4 / 33,4 ms |

Bajaron las búsquedas correctivas. Los cuadros descartados variaron entre corridas y el p95 de composición no mejoró sistemáticamente. Los contadores de cuadros pueden incluir decodificación posterior a un seek. La medición requiere ampliación con GPU física, más repeticiones y carga de audio real.

La revisión de código `64974cf` cerró ambos jobs en verde, incluida integración Electron, el benchmark Windows de cuatro y ocho cámaras y las seis corridas T-04 entre Linux y Windows. `c7ad4c2` activó [CI 47512545527](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47512545527) con empaquetado deshabilitado. [Resultados de 64974cf](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47511941466)

### Trabajo pendiente para cerrar la entrega

El grafo C++ enruta cada pista a un único bus de salida o al máster. El render offline evalúa además envíos auxiliares y sidechain. La equivalencia integral exige llevar ambos a una ruta compartida o implementar y medir los mismos taps, ganancias y compensaciones en el grafo nativo. Quedan también pendientes colas, automatización de plugins y eventos MIDI sin representación común. Las mediciones de latencia y carga de MANTRA/Ozone, la calibración visual con dispositivos reales y la regresión audiovisual física siguen en el [protocolo separado](atlas-4.1.3-validacion-fisica.md). Estos puntos mantienen bloqueado el instalador de liberación.

La revisión `c7ad4c2` completó los 278 casos Node en Linux por grupos, incluida una repetición del grupo de almacenamiento sin la variable global `JMC_LIBRARY_DIR`, que había hecho que el fixture de migración leyera la biblioteca compartida de las demás pruebas. T-04 de esa regresión pasó con cero XRuns, cero overruns, ocho WAV y p99 de 0,076 ms. Las cuatro suites MIDI Python también pasaron con las versiones de dependencias que usa CI.

Resultado final de CI para `c7ad4c2`: Linux y Windows en verde. Pasaron MSVC, las regresiones, TypeScript, los builds reproducibles, MIDI Python, Electron desde fuente, el ensayo sostenido de cuatro y ocho cámaras y las tres corridas T-04 originales por sistema. Los pasos de empaquetado quedaron omitidos. [GitHub Actions](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47512545527)

## Paridad del máster · Envíos, sidechain y automatización de mezcla

La reproducción nativa incorpora envíos pre y post al mismo retorno configurado en exportación. Cada envío mantiene su propio historial PDC. El tap pre toma la fuente antes de los insertos. El post aplica el volumen antes del paneo de la salida directa. El detector sidechain del compresor nativo lee la fuente mono pre-insertos del mismo bloque, incluso si la pista que actúa como llave se evalúa después o está silenciada en la mezcla. La automatización nativa de volumen y paneo se evalúa sobre el tiempo de proyecto, con curvas lineal, suave y escalonada.

La exportación de sesión completa permite añadir una cola de 0 a 30 s. La misma ventana se usa para WAV y video, y el grafo procesa el decaimiento durante ese intervalo. La opción queda en 0 s por defecto para preservar la duración de las exportaciones existentes. Se comprueban por PCM los taps, la coincidencia de impulsos a través de un retorno de 64 muestras, el sidechain con llave silenciada y la automatización. La regresión offline comprueba una repetición real de delay después del final de la fuente.

La revisión solicita un instalador de ingeniería condicionado a CI. La paridad integral con sidechain y automatización de parámetros en plugins VST3 comerciales, y la aprobación física con los dispositivos de producción, siguen pendientes. El [protocolo físico](atlas-4.1.3-validacion-fisica.md) contiene la evidencia que falta.

### Comparación PCM directa entre motores

Al comparar el WAV nativo y la exportación del mismo grafo se detectó que el paneo nativo usa ganancia de potencia constante, mientras que el renderer anterior normalizaba el centro a ganancia unitaria. La exportación de un proyecto bajo el motor nativo usa ahora su ley de paneo, su curva de techo y su formato activo de bloques y frecuencia. La prueba compara 2.400 muestras por canal de un grafo que incluye envío post, sidechain y automatización y exige una diferencia absoluta inferior a 0,000001. La comparación pasa. Se activa empaquetado de esta revisión mediante los gates existentes.

Validación local de `66a0d28`: TypeScript y dos builds reproducibles aprobados. La suite por grupos ejecutó 282 casos, con 281 aprobados. T-04 en suite registró dos XRuns, cero overruns y p99 de 0,141 ms. Las tres repeticiones dedicadas del mismo binario nativo pasaron con cero XRuns y ocho WAV. Se mantuvieron los umbrales originales. El empaquetado de esta revisión está en [CI 47515051072](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47515051072). La ejecución intermedia `83a36ec` se canceló tras publicar el ajuste de paneo y la comparación PCM directa.

`66a0d28` superó T-04 en Linux y Windows, MSVC, las regresiones, Electron, la instalación limpia, la actualización y reversión, y el asistente interactivo. GitHub publicó el [ZIP con Setup.exe, SHA-256 del ejecutable y SBOM](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47515051072/artifacts/15930314830). GitHub registra el SHA-256 del ZIP como `6355ab2bd732ac97bf9b5786f725c85ac6dd5956c1920343eace3602113f90ad`. Las pruebas con hardware y plugins comerciales siguen en [validación física](atlas-4.1.3-validacion-fisica.md).
