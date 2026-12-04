# Resultados de estabilización y rendimiento

La rama de trabajo parte de Build #82 (`9b82d02e3b8924615d93352de905bfdc1587cd0e`). Su respaldo Git independiente mantiene el SHA-256 registrado. La matriz cubre todas las entradas propias con fichas de revisión lógica estática o inspección focalizada. Los límites y las comprobaciones de plataforma se detallan en [CIERRE-ESTATICO.md](CIERRE-ESTATICO.md).

## Cambios funcionales

- El borrado retira el PCM antes de retirar los medios de la toma. Conserva la mezcla, el ruteo y los plugins del canal de cámara. La eliminación explícita de un canal de audio o instrumento retira su pista nativa, y las cachés introducidas por la sincronización se liberan de forma selectiva.
- La regrabación excluye el PCM y el efecto del Solo de la toma objetivo mientras mantiene el monitor. La sustitución en React ocurre una vez obtenidos los datos. Si falla el PCM o falta video al sustituir una toma audiovisual, la toma anterior sigue disponible. La grabación se inicia en la posición de proyecto indicada y conserva el reloj de dispositivo.
- La preparación nativa recibe el PCM de línea de tiempo una sola vez. Evita reaplicar coordenadas de corte a clips que ya incluyen fades, desplazamientos y huecos. El escritor WAV detecta fallos de escritura y el límite de RIFF antes de presentar una captura truncada como válida.
- El transporte ofrece ensayo sin preconteo, 3-2-1, un compás y dos compases. Inicia desactivado y usa el mapa de tempo y compás disponible para programar los pulsos previos al cursor. El preconteo de grabación conserva su ruta.
- El editor consulta el catálogo compartido. El cache de miniaturas y proxies usa archivos temporales separados antes de publicar su destino. Los informes del renderer toman la versión de la aplicación.

## Rendimiento medido

El motor prepara la línea de eventos MIDI fuera del callback y consulta únicamente el intervalo del bloque. El anillo atómico elimina la carrera de lectura/escritura del tiempo por bloque. Los contadores de callbacks omitidos y frames truncados se exponen junto con los XRuns. Las cargas WAV se escriben por chunks en Node. Los medidores fuera de vista dejan de programarse mediante rAF y el panel de diagnósticos evita consultas solapadas.

Comparación previa/posterior al cambio RT en Linux. Tres instrumentos con 25.000 notas de línea de tiempo por pista y ocho voces activas por instrumento, un ChannelFX de referencia en la entrada vocal, PCM a 48 kHz, 128 muestras y tres repeticiones por condición. La variante de video codifica 720p30 por CPU en otro proceso. El binario previo se guardó antes de las optimizaciones RT, durante la estabilización funcional. No es el binario oficial Windows de Build #82.

| Condición | p99 antes | p99 después | Mediana de ticks CPU del motor antes / después | XRuns totales antes / después |
| --- | ---: | ---: | ---: | ---: |
| Audio | 0,348 ms | 0,112 ms | 20 / 10 | 5 / 4 |
| Audio y codificación concurrente | 0,357 ms | 0,087 ms | 21 / 8 | 1 / 1 |

Los resultados describen ese proyecto sintético. La carga simultánea usa instrumentos y efecto de referencia, sin MANTRA, cámara física, GPU de producción ni controladores ASIO/WASAPI. La evidencia incluye PCM, PDC, RSS y frames de video, pero no mide latencia física ni tiempo individual de MANTRA. La prueba T-04 usa otro escenario de ocho entradas y diez segundos, con puerta estricta de cero XRuns.

Datos crudos [antes](rt-antes.json) y [después](rt-despues.json). Sonda y parámetros en [sonda-captura.mjs](sonda-captura.mjs).

La [propuesta de Estudio](PROPUESTA-ESTUDIO.md) está separada de los cambios de implementación. Su objetivo de cero cambios de espacio en las cinco tareas indicadas queda pendiente de medir en el diseño aprobado.

## Validación de la versión publicada

La versión de aplicación comprobada corresponde a `eb188d718fabfaf71bbcafacca11058926730e05` de `engineering/atlas-b82-stabilization`.

- TypeScript y 26 regresiones focalizadas pasaron. Incluyen exclusión y sustitución selectiva de PCM, conservación de Solo y monitor durante overdub, posición de inicio, VSTi estéreo, preconteo variable y caché. [Ejecución focalizada](pruebas-publicadas-focalizadas.txt)
- Pasaron 251 de 252 casos de la suite Node completa. T-04 reportó tres XRuns y su umbral se mantuvo en cero. El mismo caso, repetido aislado, pasó con cero XRuns. En la suite completa el contenedor reportó cuatro periodos de limitación de CPU y unos 62 ms acumulados. La corrida aislada no reportó limitación. Se trata de observaciones del contenedor entero y no atribuyen cada XRun a esa causa. [Suite Node](pruebas-publicadas-npm.txt) · [Corrida aislada](prueba-publicada-t04.txt)
- El binario nativo Linux se compiló antes de las pruebas. Quedan pendientes la estabilidad sostenida con latencia física, la validación audiovisual de extremo a extremo con cámara, y la reproducción con MANTRA y ASIO/WASAPI en Windows.

Se publicó con `[skip ci]` porque el workflow de Windows construye el instalador para cada push en ramas `engineering/**`. No se generó Setup.exe.
