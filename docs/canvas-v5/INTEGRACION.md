# Integración de ATLAS Canvas V5

La rama independiente `engineering/atlas-canvas-v5` parte de `0db7853acf70a6f90c4d4d682ba1674a898f5a9a`, el HEAD de estabilización verificado antes de intervenir. El bundle de recuperación está en `/workspace/scratch/JMC_ATLAS-stabilization-0db7853/stabilization.bundle` y contiene su historial completo. SHA-256 `2152f87b28b8cefe6b8138c5f49323e2e5c2de1473fad1ab7b9d9e47f79e5f11`. Git verificó el bundle y un repositorio separado recuperó la referencia. La rama protegida de Build #82 sigue en `9b82d02e3b8924615d93352de905bfdc1587cd0e`.

El HTML aprobado se conserva byte por byte con SHA-256 `e50545e3482361feec561513ed47f46a2d4046f56252b731edb963d5d04be7e6`. La aplicación React usa los servicios existentes de sesión, reloj, medios, host VST y persistencia. [Referencia](reference/ATLAS_Canvas_V5.html) · [Matriz de controles](MATRIZ-CONTROLES.md)

## Resultados en Linux

- TypeScript, Vite y compilación C++ nativa completados. La suite Node final pasó **253/253** sin omisiones, incluido un nuevo caso de persistencia de rutas VST desactivadas y retiro del catálogo que conserva el archivo físico. Los resultados de captura con UMC1820 se obtuvieron con un dispositivo sintético que reproduce su configuración de canales.
- Chromium verificó 1366×768 a escala 1, 1093×614 a 1,25 y 911×512 a 1,5. La prueba con WebM de 7 segundos y tono de 440 Hz comprobó que el video sigue avanzando y conserva su elemento DOM al alternar Lienzo → Mezcla → Lienzo. También comprobó selección independiente del armado, acople de una sola consola, edición Audio/A/V/Video, inserción y orden del Rack y creación y deshacer de notas MIDI. [Registro](evidencia/chromium-linux.txt)
- El flujo de consulta de mezcla desde Lienzo pasa de dos cambios de espacio para entrar y volver a cero. El espacio permanece en Lienzo al acoplar y plegar la consola. Las dos pulsaciones siguen siendo necesarias con el panel inicialmente cerrado. Otros recorridos carecen aún de una comparativa de clics.

## T-04 y rendimiento

Misma prueba de diez segundos, 48 kHz, 128 muestras, ocho canales de captura, dos instrumentos virtuales de referencia y un inserto VST3 de referencia. El límite sigue en cero XRuns; el p99 admisible sigue en 1,867 ms.

| Ejecución | XRuns | p99 | Resultado |
|---|---:|---:|---|
| Estabilización publicada, suite completa | 3 | Sin cifra registrada | 251/252 |
| Estabilización, corrida aislada | 0 | Sin cifra registrada | Aprobada |
| Canvas, primera suite que llegó a T-04 | 7 | Sin cifra registrada | 252/253 |
| Canvas, corrida aislada con diagnóstico | 0 | 0,082 ms | Aprobada |
| Canvas, suite final | 0 | 0,599 ms | 253/253 |

En la corrida aislada, el grupo de control de CPU registró cero periodos de limitación. En la suite final registró cinco periodos y unos 269 ms acumulados para todo el contenedor. Esa medición carece de resolución por callback y no atribuye cada XRun a la cuota de CPU. La rama conserva el código nativo de la estabilización. La variación observada impide atribuir una mejora de tiempo real al rediseño. [Mediciones previas de tres VSTi y un FX con codificación concurrente](../auditoria-atlas-412-b82/RESULTADOS.md) · [T-04 aislada](evidencia/t04-aislada-linux.txt) · [Suite final](evidencia/suite-linux.txt)

## Verificación pendiente

- La prueba de Windows desde código fuente usa Electron y el motor MSVC. El push de Canvas activa esa validación. El instalador queda reservado para una ejecución explícita de CI después de validar el mismo código.
- Faltan la prueba física de MANTRA, ASIO/WASAPI, UMC1820 y cámara, la latencia de extremo a extremo y la confirmación de identidad de VSTi durante todas las operaciones del Rack.
- Las cadenas de bus y Máster se configuran para el render de mezcla existente. Falta conectarlas a la monitorización nativa en directo y conservar orden mixto DSP/VST3 entre grupos.
- Falta completar y verificar el recorrido único de abrir, cargar plugins, grabar, reemplazar, editar, mezclar, guardar, reabrir y exportar en Windows. La vista A/V conserva los controles especializados de canal VSTi/FX del editor anterior. Su integración completa en un único inspector contextual queda pendiente.
