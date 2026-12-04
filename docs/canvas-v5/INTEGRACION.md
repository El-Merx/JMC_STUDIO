# Integración de ATLAS Canvas V5

La rama independiente `engineering/atlas-canvas-v5` parte de `0db7853acf70a6f90c4d4d682ba1674a898f5a9a`, el HEAD de estabilización verificado antes de intervenir. El bundle de recuperación está en `/workspace/scratch/JMC_ATLAS-stabilization-0db7853/stabilization.bundle` y contiene su historial completo. SHA-256 `2152f87b28b8cefe6b8138c5f49323e2e5c2de1473fad1ab7b9d9e47f79e5f11`. Git verificó el bundle y un repositorio separado recuperó la referencia. La rama protegida de Build #82 sigue en `9b82d02e3b8924615d93352de905bfdc1587cd0e`.

El HTML aprobado se conserva byte por byte con SHA-256 `e50545e3482361feec561513ed47f46a2d4046f56252b731edb963d5d04be7e6`. La aplicación React usa los servicios existentes de sesión, reloj, medios, host VST y persistencia. [Referencia](reference/ATLAS_Canvas_V5.html) · [Matriz de controles](MATRIZ-CONTROLES.md)

## Resultados en Linux

- TypeScript, Vite y compilación C++ nativa completados. La suite Node de la primera publicación pasó **253/253** sin omisiones, incluido un nuevo caso de persistencia de rutas VST desactivadas y retiro del catálogo que conserva el archivo físico. Los resultados de captura con UMC1820 se obtuvieron con un dispositivo sintético que reproduce su configuración de canales.
- Chromium verificó 1366×768 a escala 1, 1093×614 a 1,25 y 911×512 a 1,5. La prueba con WebM de 7 segundos y tono de 440 Hz comprobó que el video sigue avanzando y conserva su elemento DOM al alternar Lienzo → Mezcla → Lienzo. También comprobó preconteo voluntario sin grabar, eliminación confirmada de una toma importada y selección independiente del armado, acople de una sola consola, edición Audio/A/V/Video, inserción, reordenación y retiro de efectos del Rack, identidad de la instancia VSTi de referencia creación y deshacer de notas MIDI, y SIGNAL TRACE desde Mezcla con una sola consola. [Registro](evidencia/chromium-linux.txt)
- El recorrido ampliado de Chromium completó escaneo, inserción de VST3 y DSP, edición MIDI, creación de bus y guardado en SQLite. La prueba de permisos MIDI de Electron y la del editor nativo Win32 requieren la corrida Windows. [Recorrido Chromium](evidencia/flujo-chromium-linux.txt)
- El flujo de consulta de mezcla desde Lienzo pasa de dos cambios de espacio para entrar y volver a cero. El espacio permanece en Lienzo al acoplar y plegar la consola. Las dos pulsaciones siguen siendo necesarias con el panel inicialmente cerrado. Otros recorridos carecen aún de una comparativa de clics.

## T-04 y rendimiento

Misma prueba de diez segundos, 48 kHz, 128 muestras, ocho canales de captura, dos instrumentos virtuales de referencia y un inserto VST3 de referencia. Se mantienen los límites de cero XRuns y de 1,867 ms para el p99.

| Ejecución | XRuns | p99 | Resultado |
|---|---:|---:|---|
| Estabilización publicada, suite completa | 3 | Sin cifra registrada | 251/252 |
| Estabilización, corrida aislada | 0 | Sin cifra registrada | Aprobada |
| Canvas, primera suite que llegó a T-04 | 7 | Sin cifra registrada | 252/253 |
| Canvas, corrida aislada con diagnóstico | 0 | 0,082 ms | Aprobada |
| Canvas, suite de primera publicación | 0 | 0,599 ms | 253/253 |
| Canvas, repetición de alcance ampliado | 6 | 1,049 ms | 252/253 |
| Canvas, repetición posterior | 5 | 0,926 ms | 252/253 |
| Canvas en `cb1a6a6` | 6 | 0,671 ms | 252/253 |

En la corrida aislada, el grupo de control de CPU registró cero periodos de limitación. En la suite que pasó registró cinco periodos y unos 269 ms acumulados para todo el contenedor. Esa medición carece de resolución por callback y no atribuye cada XRun a la cuota de CPU. Las dos suites que registraron seis XRuns tuvieron cuatro periodos de limitación y unos 167 ms y 146 ms acumulados, respectivamente. Otra corrida se detuvo antes de T-04 por la autocertificación sintética de Fase 6. Ejecutada aisladamente, esa autocertificación pasó a 256 muestras con cero XRuns y p99 de 0,100 ms. La rama conserva el código nativo de la estabilización. La variación observada impide atribuir una mejora de tiempo real al rediseño. [Mediciones previas de tres VSTi y un FX con codificación concurrente](../auditoria-atlas-412-b82/RESULTADOS.md) · [T-04 aislada](evidencia/t04-aislada-linux.txt) · [Suite que pasó](evidencia/suite-linux.txt) · [Suite con XRuns](evidencia/suite-linux-con-xruns.txt) · [Suite de cb1a6a6](evidencia/suite-linux-cb1a6a6.txt)

La sonda de tres PolySynth con 25.000 notas por pista y un ChannelFX de referencia se repitió tres veces por condición a 128 muestras. Hubo 64 muestras de PDC en todas las corridas y 120 cuadros en cada codificación concurrente.

| Condición | p99 mediano en estabilización / Canvas | Ticks CPU medianos del motor | XRuns totales |
|---|---:|---:|---:|
| Audio | 0,112 / 0,132 ms | 10 / 9 | 4 / 0 |
| Audio y codificación 720p30 | 0,087 / 0,082 ms | 8 / 9 | 1 / 1 |

Las cifras están dentro de la variación de las corridas de un mismo motor. [Sonda y comparativa de estabilización](../auditoria-atlas-412-b82/RESULTADOS.md) · [Datos de Canvas](evidencia/tres-vsti-fx-linux.json)

## Verificación pendiente

- La primera CI Windows completó compilación MSVC, Node y Python. Falló el recorrido de Electron desde código fuente. Los endpoints de descarga del log y del artefacto respondieron HTTP 403. La segunda corrida confirmó mediante su anotación que la prueba medía la fila interior de 47 px. La comprobación ahora mide la cabecera completa de 48 px y se verificó localmente. [Segunda ejecución Windows](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47256367625) [Primera ejecución Windows](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47255553643)
- La tercera ejecución Windows superó la geometría y se detuvo al verificar ChannelFX en la pista 1. La prueba ahora selecciona esa pista antes de añadir el efecto desde el Browser. Chromium verificó ese flujo y la conservación de la selección entre vistas. [Tercera ejecución Windows](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47257069170)
- La cuarta ejecución Windows completó el escaneo y la inserción de ChannelFX y DSP en el canal indicado. El siguiente paso buscaba el antiguo botón de Inspector en la consola. La prueba ahora abre el Inspector desde la navegación lateral y verifica su cierre desde el panel. [Cuarta ejecución Windows](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47257843940)
- Faltan la prueba física de MANTRA, ASIO/WASAPI, UMC1820 y cámara, la latencia de extremo a extremo y ampliar la comprobación de identidad de VSTi a presets, bypass y GUI nativa.
- El estado actualizado de las cadenas de bus y Máster se detalla en el cierre técnico.
- Falta completar y verificar el recorrido único de abrir, cargar plugins, grabar, reemplazar, editar, mezclar, guardar, reabrir y exportar en Windows. El acceso al Rack desde Edición A/V conserva el canal seleccionado.

## Cierre técnico

- Windows en `dd6d96a` aprobó Electron desde código fuente, incluidos permisos Web MIDI y edición VST3 Win32 en la instancia de referencia. El instalador quedó fuera de esa corrida. [GitHub Actions](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47258543164)
- Windows aprobó MSVC, la suite Node y Electron con el grafo VST3 de bus y Máster integrado. La corrida en `5b9d9eb` también aprobó la reapertura del proyecto, la restauración de ChannelFX y el clip MIDI. [Integración nativa](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47318275357) · [Reapertura en Electron](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47319006254)
- Los efectos VST3 de buses y Máster usan el grafo nativo. La prueba aplica un ChannelFX en cada destino, mide una reducción de nivel de 0,5 y 0,25 y comprueba 128 muestras acumuladas de latencia, bypass efectivo y conservación de la cadena si se rechaza una edición. Máster procesa la mezcla antes de añadir el metrónomo. El límite actual es de ocho efectos por destino. [Pruebas focalizadas](evidencia/cierre-focalizado-linux.txt)
- Chromium guardó y reabrió una sesión con ChannelFX y un clip MIDI. Las raíces VST personalizadas sobreviven al reinicio del catálogo y desactivar o retirar una raíz conserva los archivos. [Reapertura](evidencia/reapertura-chromium.txt)
- Chromium importó la muestra WebM, la reprodujo con preconteo, cambió de espacio durante la reproducción y la exportó. FFprobe verificó 210 cuadros VP8 a 1280×720, 7 s y Opus estéreo a 48 kHz. El pico de audio fue −19,4 dBFS. [Exportación sintética](evidencia/exportacion-chromium.txt)
- Con el perfil temporal habilitado en Linux, T-04 registró un XRun a 128 muestras, cero overruns y un p99 de 0,159 ms. El callback incumplido duró 6,304 ms de reloj y consumió 4,323 ms de CPU del hilo. El presupuesto era 2,667 ms. Los contadores de limitación de cuota se mantuvieron en 13 periodos y 75.066 µs a lo largo de la prueba. La medición descarta atribuir ese caso exclusivamente a la cuota del contenedor y deja pendiente identificar la operación costosa. [Medición](evidencia/t04-cpu-linux.txt)

En `8bf3929` el grafo nativo procesa los 20 DSP de JMC en cadenas mixtas de bus y Máster. El editor y la captura de los presets VST3 apuntan al mismo destino e identificador que procesa el audio. La exportación respeta el orden de la cadena guardada. La medición posterior y las limitaciones se registran en [T‑04 y rack mixto](evidencia/cierre-tecnico-dsp-t04.md).

El recorrido físico de captura, regrabación y exportación con MANTRA, ASIO/WASAPI, UMC1820 y cámara requiere el equipo real. El umbral de cero XRuns permanece vigente.
