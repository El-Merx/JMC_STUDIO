# Estado real de Beta 3.0 Native Engine

**Beta 3.0 empaquetada para validación física; no certificada.** Los 30 apartados se utilizan como criterios de aceptación. El trabajo efectivo es una base nativa integrada y una ampliación de exportación; las restantes funciones no se declaran implementadas. No se han completado los criterios 29–30.

| Apartado | Estado | Evidencia o limitación |
|---|---|---|
| 01–04 Alcance y tecnologías | Parcial | Go autónomo para infraestructura, UI existente, FFmpeg. Sin migración total. |
| 05 Respaldo | Comprobado | Respaldo exacto, fuente base 119 archivos, no borrados. No incluye proyectos personales. |
| 06 Native Core | Parcial | Protocolo local y procesos limitados; motores existentes conservados. Faltan orquestación, memoria compartida, reloj maestro y recuperación avanzada. |
| 07 Dependencias | Parcial | No se añadieron paquetes npm. Go runtime en binario, FFmpeg existente. JUCE, VST3 SDK, modelos y licencias aún no resueltos. |
| 08 Signal Engine | Pendiente | Inventario MMDevice/ASIO, WinMM y formato compartido WASAPI predeterminado; no streaming, canales físicos, monitoreo, buffers ni grabación multicanal. |
| 09 FX Rack | Parcial | DSP real offline PCM16, no rack nativo en reproducción/exportación. EQ/gate/reverb existentes conservados. |
| 10 Routing | Pendiente | Buses, sends, returns, grupos, salidas físicas. |
| 11 VST3 | Pendiente | Inventario existente, no host, VSTi, UI ni procesamiento. |
| 12 Vision | Parcial | DXGI inventario y AMF ampliado para render. No captura Media Foundation, composición GPU ni proxies nuevos. |
| 13 Visual FX | Existente sin cambios | Pendiente ampliación, LUT y paridad de render. |
| 14 Smart Engine | Existente sin cambios | Python, MIDI, stems; nuevos modelos, aceleración, audio a MIDI, acordes, gestión de modelos pendientes. |
| 15 Signal Edit | Existente sin cambios | Edición avanzada, MIDI y automatización pendientes de ampliación/validación. |
| 16 Sincronización | Protegida | Pruebas de lógica previas aprobadas; no reloj nativo, falta validación física 3/4 → 4/4. |
| 17 Storage | Existente sin cambios | SQLite, migración, caché y guardado atómico ampliado pendientes. |
| 18 Velocity | Parcial | Diagnóstico y recomendación; perfiles visuales heredados. No optimizaciones medidas equivalentes. |
| 19 System Center | Parcial | UI y reporte; RAM, disco, CPU, DXGI, MMDevice, ASIO registrado y FFmpeg. Windows físico, cámaras, streaming MIDI, NPU, latencia, GPU/VRAM y pruebas de streaming pendientes. |
| 20 Delivery | Parcial | AMD AMF añadido, CPU fallback probado. No 4K, cola, stems individuales ni VST3 en exportación. |
| 21 Workspace II | Parcial | Se integra System Center en ATLAS. Conserva identidad, temas y flujo. Validación visual Electron pendiente. |
| 22–23 Instalador y actualización | Implementación pendiente de prueba Windows | Setup autoextraíble, build local automático, recuperación del programa anterior y respaldo de perfil. No contiene distribución offline precompilada. |
| 24 Seguridad | Parcial | Ruta fija del binario, validación, límites, origen, proceso separado; pruebas locales. Auditoría integral, dependencias y plugins pendientes. |
| 25 Resolución de incidencias | Parcial | Se probó npm sin red/caché y Go compilación cruzada. No se eliminó motor anterior. |
| 26 Regresiones | Parcial | 98 pruebas aprobadas en Linux. Pruebas físicas/Windows y tipos/Vite pendientes. |
| 27 Rendimiento | Pendiente | Prueba sintética CPU disponible, no comparación equivalente de sesiones Windows. |
| 28 Entrega | Parcial | Código fuente completo de desarrollo, núcleo compilado, respaldo y evidencias. Setup.exe y ZIP de instalación generados; construcción Vite en Windows y ejecución pendientes. |
| 29–30 Aceptación | No superada | Instalador disponible para validación; instalación completa condicionada a pruebas y resolución de dependencias en Windows. |

## Incidencias reproducidas
1. El registro npm no resolvió por DNS (`curl: (6) Could not resolve host: registry.npmjs.org`).
2. `npm ci --offline --ignore-scripts --no-audit --no-fund` falló con ENOTCACHED (vite 8.3.8). Se conserva el lockfile. Transpilación alternativa con TypeScript 5.8.3 verificó sintaxis y permitió ejecutar 65 pruebas lógicas, pero no reemplaza compilación y comprobación de tipos completas.
3. Entorno Linux sin Windows, PowerShell, Wine, dispositivos físicos de usuario, GPU operativa, JUCE ni SDK VST3 disponible. Compilación cruzada Go sí produjo ejecutable Windows x64, sin ejecución física.
4. FFmpeg local: NVENC falló por libcuda ausente; QSV por sesión MFX; AMF no existe en el build local; libx264 pasó. La selección AMF → CPU se comprobó mediante codificación real de prueba. No se concluye incompatibilidad del equipo del usuario.

## Decisiones de ingeniería
- Nombre visible Beta 3.0 Native Engine; dependencia interna intacta para reutilización. No crear Preview ni perfil paralelo.
- Go para el primer núcleo autónomo y DSP offline; evaluar C++/JUCE para tiempo real, ASIO y VST3 en entorno apropiado. No se confunde el inventario con el procesamiento.
- Nuevo instalador transaccional construido; pendiente de ejecución física. Preservar instalación y proyectos.
- Mantener motores y formato de sesiones anteriores, sin cambios a archivos audiovisuales personales.
