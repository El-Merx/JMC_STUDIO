# ATLAS 4.1.3 · Validación física pendiente

El entorno de ingeniería es Linux y utiliza backend sintético, plugins VST3 de referencia y video generado. GitHub Actions cubre Windows/MSVC, Electron y T-04. Quedan pendientes las mediciones en Windows con los dispositivos, controladores y licencias del equipo de producción.

| Equipo o sesión | Prueba física y evidencia |
| --- | --- |
| UMC1820, ASIO, micrófono | Repetir la prueba de loopback del [protocolo físico](../ATLAS_HARDWARE_VALIDATION.md), con los mismos parámetros del equipo. Grabar voz seca y comparar la reverb nativa con MON ON y MON OFF durante reproducción y exportación. Guardar PCM, tasa, búfer, latencias, XRuns y overruns. |
| MANTRA, Ozone y VSTi comerciales | Cargar los presets de la sesión que presentó cortes. Alternar la modalidad de baja latencia a igual búfer y medir latencia física, PDC, XRuns y tiempo de proceso por plugin. Verificar en Signal Trace cada bypass temporal y confirmar sus efectos al reproducir y exportar. |
| GPU NVIDIA e Intel, almacenamiento de sesión | Medir cuatro y ocho videos con originales y proxies, usando el mismo contenido y duración. Registrar GPU y controlador, ruta efectiva de decodificación, cuadros perdidos, seeks, CPU, RAM, VRAM y XRuns. Comparar las mismas condiciones con 4.1.2. |
| Cámaras físicas, SCRCPY, OBS Virtual Camera | Hacer tomas con una referencia común visible y audible. Medir error audiovisual antes y después de calibrar, reabrir el proyecto y verificar persistencia por dispositivo y toma. Comparar el PCM y sus posiciones con la captura de referencia para detectar cualquier desplazamiento. |
| Sesión completa de producción | Comparar el máster reproducido con WAV y PCM de video con instrumentos, grabaciones, todos los insertos activos, buses, envíos, máster y colas. Guardar preset, proyecto y diferencias cuantificadas. |

La evidencia sintética y el instalador de una revisión previa no certifican estos escenarios. La aprobación técnica de la revisión actual sigue pendiente.
