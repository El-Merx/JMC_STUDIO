# Revisión lógica de la base 4.1.2 Build #82

Base 9b82d02e3b8924615d93352de905bfdc1587cd0e. Continuación de 0c4dd3e. Se recorrieron los 221 archivos de la cola comparando el blob base y examinando puntos de entrada, condiciones, transiciones y operaciones con efectos. El análisis de JavaScript y TypeScript extrajo del AST operaciones asíncronas, estados, timers, callbacks, capturas vacías y pruebas. Para los demás lenguajes se contrastaron declaraciones, asignaciones, rutas de plataforma y consumidores. Las fichas son evidencia de revisión estática, junto con las lecturas focalizadas y las suites base. No certifican cada comportamiento ni implican lectura manual línea por línea.

| Área | Contrato y decisión |
| --- | --- |
| Captura y reproducción | Un cuadro conserva su canal al borrar la toma. C++ debe retirar el clip aun cuando deje de estar en el listado o esté excluido de overdub. La aplicación distingue medios previos y nuevos antes de sustituirlos. Ver EL-01/02 y RE-01/02. |
| Editor | CL-01: clipEditing produce PCM de línea de tiempo con ganancia, fades y huecos. App sincroniza esa salida a C++ y vuelve a aplicar coordenadas fuente. Un clip movido puede perder muestras o leerse dos veces con offsets incompatibles. El corte total debe conservar silencio. |
| Tempo y MIDI | El mapa SMF en Python y TypeScript conserva tempo y compás por beat. C++ consume posiciones de muestra. La física, el sintetizador y el preroll de ensayo tienen ciclos de vida distintos; no deben compartir órdenes de grabación. Ver EN-01. |
| DSP y plugins | Se mantienen host separado, SIGNAL y C++ unificado para usos distintos: escaneo aislado, fallback, render o monitor nativo. La coexistencia no prueba instancias duplicadas. Priorizar RT-01/02/03/04/06 antes de consolidar. |
| Dispositivos | ASIO, WASAPI y sintético comparten salida del grafo. Prioridades y notificaciones cambian según driver. El periodo teórico y p99 no son latencia física. El reloj interpolado depende de la época y frescura de telemetría. |
| Persistencia | IndexedDB y SQLite conservan proyectos, WAV paginado y adjuntos. La toma final debe validarse antes de sustituir la anterior. El escritor C++ contabiliza escritura parcial como completa y limita el encabezado RIFF sin limitar la escritura. Ver CAP-01/02. |
| Video | Render paralelo, VP8 secuencial, Canvas y FFmpeg tienen condiciones de entrada distintas. VID-01: vision-proxies.mjs hace visible el destino final mientras FFmpeg escribe y usa existencia como indicador de caché. Falta prueba de concurrencia. |
| Interfaz | Catálogo, selección, mixer y editor tienen zonas de estado propias. La estructura nueva debe reutilizar las operaciones existentes y separar visibilidad de montaje. Ver UX-01 y RT-05. |
| CI y entrega | El empaquetado y rollback realizan verificación de manifiesto y pruebas Windows. El guion Electron posterior al despliegue no forma parte de npm test. Los resultados disponibles no validan el instalador ni hardware Windows. |

El alcance de código quedó cubierto en 70 archivos focalizados y 221 de revisión lógica estática. El análisis de rutas dinámicas, el hardware, las pruebas físicas y los riesgos sin reproducción se detallan en CONTINUIDAD.md. Los archivos externos, de contexto y generados mantienen su clasificación. La evidencia individual y las ubicaciones están en cobertura.tsv y revision-logica.jsonl.

Para regenerar la extracción desde la base, usar Node y el script analizar-logica.mjs con JMC_AUDIT_TYPESCRIPT apuntando a TypeScript 5.9.3. El compilador de la aplicación permanece intacto.
