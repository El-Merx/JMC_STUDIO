# ATLAS 4.1.2 · Build #82

## Estado de las fases

**Fase 0 verificada. Fase 1 abierta.** El inventario cubre las 414 entradas rastreadas. De 291 entradas propias de código, pruebas y configuración ejecutable, 14 tienen inspección focalizada registrada y 277 están pendientes de revisión individual. Las 46 entradas de documentación y metadatos se usan como contexto. Las 77 exclusiones corresponden al SDK de terceros, recursos gráficos y salidas generadas. La clasificación se documenta por fila. La matriz muestra dependencias textuales detectadas (imports, includes y require). Las dependencias en ejecución, las API y los vínculos a través de CMake y CI se deben comprobar por módulo. La ausencia de un vínculo textual aporta evidencia limitada sobre código muerto.

El SHA completo coincide con la punta remota de `refs/heads/refactor/atlas-vsti-digital-capture`. `version.json` y `package.json` declaran 4.1.2. La identificación Build #82 proviene del usuario. SHA del árbol `cf127b649f12b3b617c4e3c4b447e53e8f795eb8`.

El bundle externo al checkout pasó `git bundle verify`, restauración a un repositorio bare vacío, comparación del SHA restaurado y `git fsck --full`. SHA-256 del bundle `1822a7ffbb6fb7dc8e92623b4de027b4922cbc6d14670ac182925463fba70c33`. Ruta `/workspace/scratch/JMC_STUDIO-ATLAS-4.1.2-B82/ATLAS-B82.bundle`. Esto preserva el historial Git alcanzable desde la base. El checkout se abrió en HEAD separado y el ref local original `work` quedó en `6c5fec6`. La rama protegida remota sigue disponible. El registro vive en `docs/auditoria-atlas-412-b82/` como archivos de auditoría sin commit.

## Mapa de arquitectura observado

```mermaid
flowchart LR
  E[Electron] --> N[Servidor local Node]
  E --> U[React y estado de sesión]
  U --> W[StudioAudioEngine y AudioWorklets]
  U --> C[unifiedEngineClient]
  U --> M[midiLiveService]
  C --> D[atlas-device-manager]
  M --> S[signal-live-api y signal-live-engine]
  D --> B[unified-engine-bridge]
  S --> B
  B --> G[AudioGraphEngine C++]
  G --> V[Host VST3 unificado]
  G --> H[ASIO WASAPI o backend sintético]
  G --> P[Escritura PCM]
  G --> T[Telemetría y reloj nativo]
  T --> U
  U --> R[MediaRecorder y vistas de video]
  U --> I[IndexedDB y recuperación]
  U --> N
  N --> L[Almacenamiento local y motor Go]
  N --> F[Render FFmpeg]
  N --> Y[Smart Engine y stems Python]
```

El estado de sesión de React, el grafo WebAudio, el estado de rutas del servidor y el grafo C++ tienen ciclos de vida propios. El motor nativo aporta el reloj de reproducción en su modo. La interfaz actualmente inicia y coordina parte del traspaso de clips al grafo. Para reconstruir el flujo completo aún quedan por trazar proyectos, importación, automatización, buses, modos legacy, exportación, distribución, accesibilidad y pruebas de extremo a extremo. CMake y el flujo de Windows producen artefactos nativos y el constructor Go; el entorno de esta auditoría ejecuta las variantes Linux.

## Hallazgos con evidencia localizada

| ID | Gravedad | Evidencia y alcance |
| --- | --- | --- |
| EL-01 | P0 | `App.tsx:2695–2727` libera el grafo WebAudio, revoca la URL y limpia campos React. Reemplaza `mix` por valores por defecto, lo que incumple preservar mezcla y plugins. `StudioAudioEngine.ts:685–691` desconecta exclusivamente nodos locales. El borrado depende de otra sincronización para limpiar clips nativos y esa sincronización descarta el rechazo de `clearAudioClips` en `App.tsx:1368–1369`. No se ha reproducido la secuencia completa desde la interfaz. |
| EL-02 | P0 | `App.tsx:1067–1111` elimina pistas de la lista o limpia la cámara con un subconjunto de campos. Sus peticiones asíncronas pasan por `midiLiveService.ts:566–578` y `signal-live-api.mjs:63–65,112–114`. Las rutas inspeccionadas descargan plugins en `signal-live-engine.mjs:785–798,1148–1166` y dejan intactos los clips de audio. Cuando la pista desaparece del listado, la siguiente sincronización deja de visitarla. El camino de cámara puede descargar instrumentos o inserts que debieran conservarse. |
| RE-01 | P0 | `App.tsx:1300–1303,2426–2431` filtra la pista objetivo y silencia fallos de sincronización antes de overdub. Omitir una pista no modifica sus clips ya cargados. La sonda PCM verifica que siguen sonando ambos impulsos tras actualizar solo el acompañamiento. `clear_audio_clips` borra selectivamente el impulso objetivo conservando la pista y el PCM vecino. `engine_main.cpp:663–676`, `audio_graph.cpp:676–732`. Es una reproducción a nivel de motor con comandos equivalentes a la omisión, con la regrabación audiovisual completa aún pendiente. |
| RE-02 | P0 | `App.tsx:1877–1924,1939–1965` admite resultado de grabación solo audio cuando el video está ausente o demasiado pequeño y reemplaza la toma si hay PCM. El camino no distingue el compromiso de una regrabación A/V del fallback para una captura nueva. `recovery.ts:52–73` serializa campos como PCM paginado y proxy con ciclos propios. La conservación de un respaldo recuperable después de sustituir una toma aún debe verificarse a través de guardado y reapertura. |
| EN-01 | P1 | El selector de cuatro opciones está presente para grabación en `TopTransportBar.tsx:439–458`. Play inicia directamente en las rutas nativa y WebAudio de `App.tsx:1759–1812`. Los puntos de entrada existentes de `startCountIn` se usan para grabación. `StudioAudioEngine.ts:1882–1924` toma el compás y BPM en la posición del cursor y calcula un intervalo fijo para los beats del preconteo. El ensayo con cambios de métrica o tempo dentro del intervalo necesita un calendario por beat. La Beta 3.0.1 ya documenta su selector como grabación; falta localizar una revisión que confirme la funcionalidad histórica específica de ensayo. |
| RT-01 | P0 de rendimiento, evidencia estática | `audio_graph.cpp:691–715,1537–1578` activa una barrera durante cambios estructurales. El callback que la observa pone la salida a cero y retorna antes de registrar tiempo o XRuns. Si la barrera se detecta tras marcar el callback activo, también retorna temprano, en esa rama sin limpiar la salida. El contador actual no representa todos los bloques descartados. Falta medir frecuencia y duración bajo edición y carga real. |
| RT-02 | P0 técnico, evidencia estática | `audio_graph.cpp:1569–1573,1716–1720` escribe desde el callback y copia desde telemetría el mismo buffer circular de `double` sin sincronización de cada dato. `audio_graph.h:461–462`. Hay acceso concurrente a memoria no atómica cuando coincide la escritura con la toma de snapshot. Además se copia y ordena para estimar p99. Verificar con TSan y medir coste antes de usar p99 como criterio de aprobación. |
| RT-03 | P1, evidencia estática | `App.tsx:1332–1366`, `unifiedEngineClient.ts:115–120,216–234`, `atlas-device-manager.mjs:1538–1579`, `audio_graph.cpp:685–709` materializan WAV en frontend, buffer de petición en Node y PCM nativo. La caché del cliente evita volver a subir el mismo AudioBuffer, pero cada región vuelve a cargar el WAV en C++. La ruta localiza los archivos en un directorio temporal común y falta verificar su caducidad y propiedad por sesión. Medir tiempos de Play, RSS, disco y número de regiones antes de cambiar la representación. |

La sonda además comprobó el PDC de 64 muestras con ChannelFX de referencia. En la inspección estática se encontraron recorrido de notas y controles por bloque e invocaciones a instrumentos cargados en `audio_graph.cpp:1180–1272`. Prioridad WASAPI de clase `Pro Audio` y contadores de discontinuidad existen en `win_audio_driver.cpp:706–745`. Esos puntos orientan el perfilado; ningún dato del entorno Cloud atribuye los síntomas físicos a MANTRA, la UMC1820, Chromium o un tamaño de búfer.

## Verificación y métricas

- Linux x86_64, Node 24.22.3, Go 1.23.2, GCC 14 y CMake 3.31.10. Instalación a partir de lockfile, compilación C++ y Go, typecheck, build reproducible y verificación de AudioWorklets completados.
- El servidor arrancó con `JMC_MODELS_DIR` en un directorio escribible, devolvió `4.1.2` en `/api/desktop/status` y sirvió la entrada web. El primer intento mostró que la ruta predeterminada al directorio de modelos del usuario no era apropiada para esta máquina.
- 24 pruebas de audio y transporte, y 15 pruebas transversales, sin fallos ni omisiones en las ejecuciones definitivas. Las primeras incluyen PCM, overdub, PDC y plugins de referencia. Las segundas incluyen arranque, seguridad del servidor local, restauración y PCM segmentado de 60 minutos. El lote de memoria requiere el cargador `tsx` previsto por `package.json`. Pasaron las suites Go del núcleo, instalador con tag `test` y utilidad NVENC.
- En la sonda PCM estéreo a 48 kHz, las muestras a 400 y 800 frames fueron 0.424264 y 0.282843 antes y después de omitir la pista durante la actualización. Tras limpiar solo la pista 1 dieron 0 y 0.282843.
- La sonda de carga usa PolySynth de referencia, ocho voces MIDI por instrumento y un ChannelFX en el canal monitorizado cuando hay instrumentos. Mide el p99 del motor alrededor de una ventana de 1.4 s tras 0.2 s de calentamiento; cada configuración se ejecutó una vez. El p99 del motor usa su anillo de hasta 512 muestras y puede incluir parte del calentamiento. Comparación de configuraciones en la misma base, previa a optimizaciones.

| Búfer (muestras) | Presupuesto ms | p99 ms, vacío | p99 ms, 3 VSTi + FX | p99 ms, 12 VSTi + FX |
| ---: | ---: | ---: | ---: | ---: |
| 64 | 1.333 | 0.028 | 0.099 | 0.115 |
| 128 | 2.667 | 0.001 | 0.163 | 0.173 |
| 256 | 5.333 | 0.002 | 0.228 | 0.371 |
| 512 | 10.667 | 0.006 | 0.397 | 0.595 |

El contador reportó un XRun con 12 VSTi/64 y otro con 3 VSTi/128, y cero overruns en esta corrida. La sonda no mide latencia física, tiempo por instancia, CPU/GPU/RAM de la sesión completa, navegador ni codificación en paralelo. Los valores se conservan como línea base exploratoria, con la limitación de instrumentación RT-02. Scripts y salida en este directorio.

## Plan propuesto para después de cerrar Fase 1

1. **Completar la revisión fuente por fuente.** Resolver estados pendientes de la matriz, mapear los contratos vivos entre módulos y verificar alcance de rutas legacy. Cubrir proyecto abierto, instrumento y fuente, ensayo, toma, edición, mezcla, guardado, reapertura y exportación. Revisar el historial para diferenciar funciones retiradas y controles con otro ámbito. Registrar línea y prueba por hallazgo.
2. **Separar las dos operaciones de audio crítico.** Usar una operación de borrado confirmada por el motor que retire únicamente los clips de la toma para cámaras y distinga eliminar el canal completo. Para regrabar, excluir temporalmente el clip objetivo del motor sin alterar su monitorización o la fuente VSTi. Preparar y validar nuevos medios antes del compromiso, impedir escrituras asíncronas obsoletas y restaurar la toma anterior al cancelar o fallar. Asegurar coherencia con persistencia, cachés y editor. Pruebas de señales diferentes por toma, borrado con pista vecina, rollback, repetición, fallos, plugins y reapertura.
3. **Recuperar el ensayo voluntario.** Selector en transporte para Sin preconteo, 3-2-1, Un compás y Dos compases. El valor inicial es Sin preconteo. Usar el cursor, mapas de tempo y compás y las anclas del transporte del backend activo. Verificar Stop y Play durante el preconteo, cursor intermedio, loop, mapa variable y ausencia de cambios en armar, capturar y persistir.
4. **Medir antes de optimizar.** Separar tiempo por instancias de efectos e instrumentos, latencia/PDC, bloque silenciado por edición, underruns y overruns. Comparar repeticiones a 64/128/256/512 con cargas crecientes, video y tamaños de proyecto documentados. Contrastar Windows ASIO/WASAPI con perfiles sintéticos y con plugins de prueba. Medir memoria, procesos, GPU, IPC y frecuencia de medidores. Evaluar congelación reversible con el bounce existente, MIDI y estado VST restaurables y PDC coherente. El campo `isFrozen` persistido por sí solo no demuestra el flujo.
5. **Presentar el espacio integrado antes de cambiar la UI.** Mantener el transporte fijo. Usar el Browser Universal como panel lateral plegable, monitor y línea de tiempo en el centro y un inspector para la selección compartida. Acoplar el mezclador inferior y conservar acceso al plugin desde su canal. Mostrar fuente y destino junto a Grabar. Partir de los docks existentes `AtlasBrowserDock`, `AtlasBottomDock` e inspector, con controles enlazados al mismo estado. Validar un flujo habitual desde un espacio, cambios de foco por teclado, resolución estrecha y recuento de pasos frente a la versión base.
6. **Certificación y release.** Un commit y pruebas por fase de implementación. Ejecutar la validación transversal y construir Windows x64 únicamente al cierre. Verificar PCM, A/V, motores, persistencia, liberación de recursos, instalación y actualización. MANTRA, Behringer UMC1820, MIDI físico, ASIO/WASAPI físicos y el instalador quedan pendientes en Windows. `Setup.exe` se entrega tras la aprobación técnica.
