# JMC Studio · ATLAS — objetivo Beta 3.0 Native Engine

**Estado: Beta 3.0 empaquetada para validación física, no certificada.** Setup automatiza el build en Windows y conserva programa anterior. El respaldo Beta 2.0 no cambia. Consultar LEER_INSTALACION_BETA_3.0.txt y CAMBIOS_BETA_3.0.md.

## Implementación efectiva
- `native/core`: ejecutable Go nativo con diagnóstico RAM/disco, inventario MMDevice, DXGI y conteo de registros ASIO de 64 bits. Windows x64 compilado; Linux x64 ejecutado. En Windows faltan las pruebas físicas. Go fue elegido por permitir un binario autónomo y compilación cruzada sin descargar SDKs; no sustituye la futura implementación de audio C++/JUCE.
- `server/system-center.mjs`: protocolo JSON v1, validación de campos, timeout y salida acotada. El ejecutable se resuelve en una ruta fija. Si no responde, no se activa un motor falso. El reporte recomienda un perfil visual sin modificarlo automáticamente.
- `SystemCenter.tsx`: diagnóstico bajo demanda y exportación JSON; estados reales de motores y codificadores.
- `NativeWavTool.tsx`: utilidad offline local, no destructiva, WAV PCM16 mono/estéreo, máximo 16 MiB, ganancia, HPF de primer orden y compresor enlazado por pico con ataque 10 ms/release 100 ms. No es un rack DSP de reproducción, ni un limitador true-peak. La salida es un nuevo WAV PCM16; puede recortar si se excede el margen. Sin transferencia externa ni cambios sobre la sesión.
- `native-render.mjs`: opción AMD AMF, prueba de codificación real y alternativa CPU. NVENC, Quick Sync y CPU anteriores permanecen disponibles; prueba con FFmpeg local confirmó CPU y fallback, no aceleración AMD/NVIDIA/Intel.
- El servidor comprueba Host, origen y cabecera local, restringe parámetros, limita bytes/tiempo y serializa diagnósticos y trabajos musicales/render. No modifica controladores, archivos originales ni datos personales.

## Cómo se validó
- Base: 65 pruebas de lógica + 22 de servidor y arranque, sin fallos.
- Código modificado: 65 de lógica, 28 de servidor/arranque/integración (incluye 6 nuevas), 5 Go, sin fallos. Total 98; la compilación TS alternativa no constituye chequeo completo de tipos. 65 TS/TSX transpilados con TS 5.8.3 sin diagnósticos de sintaxis.
- Se hizo compilación cruzada del ejecutable Windows x64 y comprobación de formato PE32+. La ejecución de este binario y del instalador en Windows, ASIO/WASAPI real, GPU física, cámaras, sincronización física, latencia y sesión completa quedan pendientes.
- npm ci --offline --ignore-scripts falla ENOTCACHED para vite-8.3.8.tgz. La consulta al registro npm falla por DNS. No hay caché de paquetes suficiente para compilar Electron/Vite. No se cambiaron versiones ni lockfile. Setup.exe y ZIP automatizan la compilación en Windows; no se ha verificado el build completo aquí.
- No se ha ejecutado una auditoría completa de seguridad ni una medición equivalente Windows antes/después. Los resultados FFmpeg sintéticos son locales, no predicen rendimiento del equipo del usuario.

## Reproducción por un ingeniero, no instrucciones de instalación del usuario
En un entorno Windows x64 de compilación que pueda resolver las dependencias originales: revisar `native/BUILD.md`; instalar dependencias de desarrollo con el lockfile, ejecutar `npm run test`, `npm run lint`, `npm run verify:build`, ejecutar pruebas Windows y revisión de integración. No declarar estable hasta verificar el entorno Windows, la actualización y la restauración. El nuevo instalador incluye compilación automática, respaldo y actualización. No se requiere que el usuario instale herramientas de desarrollo para una futura distribución compilada.
