# Recuperación estable de JMC Studio ATLAS

## Base y restauración

La última versión aprobada es ATLAS 4.1.2 en `21e1ad9715d9245069568280038f7593a42360ae`. Este SHA coincide con el respaldo remoto `backup/atlas-canvas-v5-4.1.2-2026-12-04` y con el instalador convencional aprobado. El trabajo se publicó en `engineering/atlas-4.1.2-stable-continuation`. Al iniciar, esa rama ya contenía `a89a56f`, `c07bb22` y `866646b`. Su ancestro común con la rama 4.1.3 rechazada es el commit aprobado. Los tres cambios de continuación tienen identidad de parche propia. Se conservó el checkout original junto con sus documentos de auditoría. [Instalador aprobado](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47351645343/artifacts/15850943876) · [Rama de trabajo](https://github.com/El-Merx/JMC_STUDIO/tree/engineering/atlas-4.1.2-stable-continuation)

Se creó `atlas-4.1.2-approved.bundle` y se restauró en un repositorio bare nuevo. Pasaron `git bundle verify`, la comparación del SHA y `git fsck --full`. SHA-256 del bundle `3d2ec1af76622116aac6e55841f5f79ac3a5b076f86b124df732ef1a2481cce3`. Para recuperar el código, crear un árbol de trabajo separado desde el SHA aprobado o importar el bundle en un repositorio nuevo. Para recuperar una instalación de Windows, cerrar ATLAS, respaldar el perfil y guardar las sesiones editadas como `.jmcp` antes de usar el instalador aprobado. En una instalación actualizada que tenga respaldo transaccional verificado, el asistente `Restaurar_Beta_Anterior.cmd` permite recuperar binarios y decidir si se recupera también el perfil. [Procedimiento de respaldo](../RECOVERY.md)

## Rutas observadas

| Función | Ruta y contrato |
| --- | --- |
| Audio y monitorización | Electron y React configuran el servidor local. El motor C++ unificado procesa ASIO, WASAPI o el backend sintético. El callback conserva el reloj de audio y la toma DRY se escribe antes de los insertos. WebAudio sigue disponible en su ruta de compatibilidad. |
| MIDI y VST3 | El servidor sincroniza clips con el motor nativo. El host VST3 unificado mantiene las instancias de reproducción. La exportación usa el render de archivo existente del supervisor VST3 en un proceso independiente. |
| Ruteo y DSP | Los canales conservan el rack y la configuración persistida. El motor mezcla buses y aplica PDC. El render PCM existente consume la sesión de exportación y entrega una mezcla estéreo al exportador de video. |
| Video y proyectos | CANVAS V presenta las tomas con el reloj del audio como referencia. El ajuste de imagen se guarda por toma. La aplicación conserva los medios originales y la recuperación vía IndexedDB y almacenamiento del servidor. |
| Codificación | FFmpeg recibe los medios originales y el PCM del máster. Los encoders candidatos se prueban con fotogramas reales antes de seleccionarse. |

## Estado de las correcciones

| Punto | Hallazgo y cambio | Evidencia y brecha |
| --- | --- | --- |
| 1. Exportación del máster | El render previo podía sustituir el PCM leído por bloques por el VSTi de la misma pista y actualizar los parámetros de su instancia activa. Se suman ambas fuentes antes del efecto externo, se respetan los clips editados y la automatización usa tiempo de proyecto. El host exporta con una captura de solo lectura del estado y reintenta en otro proceso con ritmo real cuando el render offline falla. Se conservan canal, expresión y valores MIDI previos al rango cuando el plugin los expone por `IMidiMapping`. | El test combina cuatro fuentes PCM, dos instancias reales PolySynth y ChannelFX. Comprueba impulsos alineados, paneo, expresión CC11, preservación del estado y presencia de ambos instrumentos en el AAC de un MP4 de cuatro cuadros. Usa señales deterministas y ventanas RMS alejadas del ataque y del límite de cuadro. Umbral de presencia 0,01 RMS. Quedan pendientes la equivalencia con el máster nativo en una sesión real, la interacción entre insertos ordenados y la compresión o el limitador de máster heredados, la prueba física con piano y batería comerciales, el historial completo de efectos al empezar en un rango, las colas al final, los cambios de programa MIDI y una tolerancia para plugins no deterministas. |
| 2. VST3 | La continuación anterior ya cacheaba módulos, ajustaba activación de buses y señalaba silencio al procesador. El cambio nuevo aísla el render de exportación. Se mantuvo el ciclo de vida de playback en tiempo real, incluido el camino de compatibilidad. | Escaneo de bundles y pruebas Linux con efectos, VSTi, estados, PDC e instancias distintas. Quedan pendientes mediciones específicas de MANTRA y Ozone, presets e interfaces en Windows y una comparación física de rendimiento. |
| 3. Monitorización | El código de la continuación separa la salida monitorizada, la captura DRY y el audio de clips. Usa DSP con parámetros atómicos y conserva la política ASIO de la rama. | La prueba PCM confirma efectos con MON apagado y T-04 captura ocho canales con dos VSTi y un ChannelFX. El criterio de cero XRuns no fue repetible en Cloud. Quedan pendientes la UMC1820, la voz y los controladores Windows físicos. No se han activado bypass automáticos ni cambios de búfer. |
| 4. Vista previa | La función pasada a cada mosaico anulaba la memoización en cada actualización del cursor. Los modos permiten mantener calidad completa, reducir capas forzadas o reducir el costo de filtros de presentación. Automático usa la presentación completa con hasta cuatro tomas y la equilibrada con más tomas. | Chromium abrió CANVAS V, importó una toma A/V y conservó la URL original en los cuatro modos. La prueba con URLs Blob sostuvo ocho fuentes durante los 60 s en ambas variantes. Quedan pendientes el perfil completo de React, GPU y VRAM y la comparación prolongada con material de cámara en Windows. |
| 5. Sincronía de imagen | La compensación se calculaba por separado en vista previa y en las dos rutas de video. Se comparte el desplazamiento y se añadió calibración por palmada desde el cursor. La calibración cambia exclusivamente la imagen de esa toma y conserva la opción de ajuste firmado en milisegundos por cámara. | Se verificaron resultados sintéticos de +110 ms y −25 ms y se rechazó una señal con dos picos de amplitud comparable. Se conservaron muestras PCM, reloj y desplazamientos de audio. Quedan pendientes la precisión física con SCRCPY, OBS Virtual Camera y cámaras y la evaluación de deriva. |
| 6. Hardware | La ruta VELOCITY podía seguir seleccionando el mismo encoder tras un fallo en el trabajo real. Ahora reutiliza las fuentes para reintentar en CPU e informa el motivo. Los presupuestos de FFmpeg usan los núcleos disponibles al proceso. | FFmpeg produjo un MP4 por CPU tras un fallo simulado de NVENC. Las pruebas reales de apertura en Cloud detectaron CPU operativo y NVENC, QSV y AMF indisponibles. Pendiente verificar decodificación acelerada y rendimiento en NVIDIA e Intel físicos. |
| 7. JMC SIGNAL FX | La perilla rápida reconstruía el rack poniendo todos los DSP delante de los VST. Cambia ahora exclusivamente el slot seleccionado y mantiene cada insert en su posición. La rama ya aportaba los siete DSP por canal inicialmente apagados y el panel contextual ofrece los parámetros del catálogo. | Reverb real sobre PCM con MON apagado, bypass y conservación de canales vecinos. Falta validar los siete procesadores de extremo a extremo con voz y VSTi en Windows, así como presets, restauración física y paridad completa máster/exportación. |

## Commits y reversión

| Commit | Archivos o área |
| --- | --- |
| `fad7f74`, `d3f6255` | `App.tsx`, renderizador PCM, puente VST y supervisor VST3. El segundo commit preserva explícitamente las instancias del modo de reproducción anterior. |
| `9cb4bc4` | `ChannelInsertRack.tsx` y `MixerPanel.tsx`. |
| `07bc543` | `avAlign.ts`, `avRange.ts`, ambas rutas de video y los controles de sincronización existentes. |
| `5c1ddca` | `App.tsx` y `VideoTile.tsx`. |
| `625b681` | FFmpeg, VELOCITY, System Center y diagnóstico de exportación. |
| `99aa25e` | CI separa las verificaciones de Windows del empaquetado de la rama de continuación. Empaquetar requiere lanzamiento manual con `package_installer` y puertas de audio superadas. |
| `84f2435`, `7f08c08` | Expresión MIDI por rango y prueba MP4 real con los bundles VST3. |

Revertir el commit responsable con `git revert <commit>`. Cuando se retire exportación y se quieran retirar también sus pruebas dependientes, revertir en orden inverso desde `7f08c08` y `84f2435`. No se reescribió el historial ni se modificó el respaldo remoto.

## Comparativas y pruebas

En Linux, T-04 se ejecutó tres veces por revisión con 48 kHz, 128 muestras, ocho canales de grabación, dos VSTi y un efecto VST3. El umbral original es p99 inferior a 1,867 ms, cero XRuns y cero overruns.

| Métrica | 4.1.2 aprobada | Continuación |
| --- | --- | --- |
| p99 por corrida (ms) | 0,142 / 0,168 / 0,179 | 0,105 / 0,059 / 0,057 |
| XRuns por corrida | 4 / 0 / 0 | 1 / 0 / 5 |
| Overruns por corrida | 0 / 0 / 0 | 0 / 0 / 0 |
| Canales capturados por corrida | 8 | 8 |

El primer lote de la ejecución paralela con Python disponible dio 134/135 en la base y 142/143 en la continuación. En ambas falló la aserción de reanudar una nota sostenida al quitar Mute en BUG-004. La misma prueba pasó 3/3 veces aislada para cada revisión. La corrida anterior en la base también registró una aserción de cantidad de bloques capturados en U01. Su prueba aislada pasó en ambas revisiones. Las aserciones se conservaron. La suite completa de la revisión entregada pasó 266/266 sin omisiones al ejecutar los mismos casos en serie. T-04 pasó en esa corrida con p99 de 0,193 ms, cero XRuns y cero overruns. Una corrida diagnóstica con el perfil por etapa registró un XRun de 3,228 ms de pared y 2,810 ms CPU. El tramo medido de PDC ocupó 2,079 ms en ese bloque y el plugin individual más costoso ocupó 0,130 ms. Una sola muestra no identifica la causa de los cortes físicos.

En Chromium Linux se reprodujo una fuente H.264 de 720p a 30 FPS durante 60 s por grupo. La sonda comparable utiliza elementos de video con el estilo de composición previo y con el modo Automático. Un proceso de compilación y pruebas coincidió con parte del muestreo. Esta variante carga ocho URLs HTTP distintas en el mismo host, por lo que la conexión limita la comparación con los Blob de la aplicación. Los resultados no sirven para atribuir diferencias pequeñas al cambio de estilos.

| Videos | Preparación antes / después (s) | Descartados antes / después | Avance mínimo antes / después (s) |
| --- | --- | --- | --- |
| 4 | 1,34 / 1,48 | 12 / 78 | 60,00 / 59,84 |
| 6 | 1,46 / 1,40 | 14 / 33 | 59,99 / 59,98 |
| 8 | 16,24 / 16,69 | 143 / 120 | 15,94 / 15,75 |

La sonda HTTP mostró dos fuentes detenidas cerca de 16 s. Al repetir con URLs Blob, las ocho fuentes avanzaron al menos 59,98 s en ambas variantes. Se observaron 29,99/30,00 FPS efectivos, 27/16 descartes en total y 0,892/0,937 s de preparación. La comparación queda acotada a un solo par de muestreos de 60 s con video sintético compartido. Falta medir CPU, RAM, GPU, VRAM y estabilidad de audio simultáneo bajo las mismas condiciones en el equipo de referencia.

Pasaron la integración VST3, MP4 y hardware, el typecheck, la construcción reproducible de Vite, las suites Go y el arranque con Chromium. El ejecutable nativo de referencia confirmó editor abierto y cerrado, estado capturado y restaurado y señal de salida del instrumento y del efecto. Los controles de dispositivo, MIDI, ASIO, captura y exportación comercial físicos quedan separados de esa evidencia automatizada. La ejecución de GitHub Actions del código entregado pasó el conjunto Node, la compilación Windows x64, Electron desde el código fuente y las tres repeticiones T-04 tanto en Linux como en Windows. Los pasos de empaquetado e instalación quedaron excluidos de esa ejecución. [Validación del primer conjunto](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47933722672) · [Validación del código entregado](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47934367632) · [Evidencia Linux](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47934367632/artifacts/16110568297) · [Evidencia Windows](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47934367632/artifacts/16111667110)

## Reproducción de las comprobaciones locales

Con las dependencias de Node, el núcleo Go, el motor C++, Python científico y FFmpeg disponibles, ejecutar desde `JMC_Studio_ATLAS`:

```sh
npm run lint
npm run verify:build
node --import tsx --test tests/atlas-412-controlled-fixes.test.mjs tests/vst3-host.test.mjs
node --test tests/native-render.test.mjs tests/system-center.test.mjs
JMC_PROFILE_CALLBACK_CPU=0 JMC_T04_DURATION_SEC=10 node --test --test-name-pattern='^T-04:' tests/phase5-certification-suite.test.mjs
```

El test de MP4 genera sus propias cuatro fuentes y carga los plugins de referencia compilados. Para el perfil por etapa, repetir T-04 con `JMC_PROFILE_CALLBACK_CPU=1` y conservar ese resultado separado de la puerta normal. La versión de la revisión de código comprobada es `7f08c0862ca0c4d408373131c2af7a249a4e5006`.

## Estado del instalador

El instalador 4.1.4 y su enlace de distribución quedan pendientes. La compilación local sigue identificada como ATLAS 4.1.2. La siguiente tarea es repetir T-04 con la UMC1820 en Windows a 48 kHz y 128 muestras, conservando el registro crudo de XRuns y los tiempos por etapa. Sobre el mismo equipo falta medir 4/6/8 tomas y exportar la sesión física con los plugins definitivos. El empaquetado y la validación de actualización, instalación y restauración corresponden a la revisión que supere esas pruebas.
