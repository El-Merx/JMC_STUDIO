# Beta 3.0.1 — Compatibilidad NVENC

- El controlador reportado soporta API 13.0 y FFmpeg principal exige 13.1. No es una falla del audio.
- FFmpeg principal, decodificación, QSV, composición, captura de audio y multiplexado permanecen intactos.
- NVENC prueba el binario principal y luego, si está configurado, el alternativo; si fallan, prueba QSV, AMF y CPU. QSV explícito conserva su ruta original.
- Reparar_NVENC.cmd descarga opcionalmente FFmpeg 8.0.1 full de Gyan (224 MB, hash SHA-256 publicado y contrastado con WinGet), y comprueba codificación real antes de registrar el binario. Solo se usa para codificar fotogramas locales crudos. No cambia drivers ni FFmpeg global. La descarga requiere Internet; si no funciona, no se registra el candidato.
- Fuente: https://github.com/GyanD/codexffmpeg/releases/expanded_assets/8.0.1 ; https://github.com/microsoft/winget-pkgs/blob/master/manifests/g/Gyan/FFmpeg/8.0.1/Gyan.FFmpeg.installer.yaml
- Para revertir la alternativa, cerrar JMC y renombrar nvenc-compat.json en %LOCALAPPDATA%\JMCStudioAtlas. Para revertir el programa, usar Restaurar_Beta_Anterior.cmd.
- Validación: 6 pruebas del exportador aprobadas en Linux (incluido render real CPU con audio, dos pruebas simuladas de elección NVENC). No se ejecutó PowerShell ni codificación NVENC/QSV en Windows. El setup compila automáticamente la interfaz en Windows.
- Checklist: instalar sin desinstalar; comprobar respaldo; aceptar o posponer descarga; comprobar resultado de Reparar_NVENC.cmd; reiniciar; probar Auto, NVIDIA NVENC y QSV manual; comprobar audio y video; comprobar sincronización; confirmar fluidez en Grabación. Si la alternativa no funciona, mantener QSV y enviar registro.

---
# Checklist integral de aceptación — objetivo Beta 3.0

Estado inicial: [x] pruebas concretas ejecutadas; [ ] pendiente. Un resultado local no certifica Windows. No ejecutar este paquete como actualización.

## Respaldo y compilación
- [x] ZIP original intacto y manifiesto de fuente Beta 2.0 verificado.
- [x] Comparación de fuente y archivos protegidos.
- [x] Compilación cruzada nativa Windows x64 PE32+.
- [x] Ejecución del núcleo Linux y pruebas Go (5/5).
- [x] Transpilación de sintaxis TS/TSX (65 archivos, cero diagnósticos).
- [ ] Resolución del lockfile npm.
- [ ] TypeScript integral, Vite build y builds reproducibles.
- [ ] Ejecución nativa Windows y validación de ABI MMDevice/DXGI.
- [ ] Revisión de licencias, firma digital, paquetes redistribuibles.

## Instalación y almacenamiento
- [ ] Setup compilado con runtimes, sin herramientas de desarrollo para el usuario.
- [ ] Instalación limpia, esencial, completa, personalizada; arquitectura y disco.
- [ ] Actualización transaccional sobre Beta 2.0, no nueva instalación paralela.
- [ ] Conservación del registro, icono, perfil, temas, sesiones y directorios.
- [ ] Rollback, desinstalación segura y recuperación ante error de instalación.
- [ ] Biblioteca, recientes, favoritos, etiquetas, carpetas, plantillas, miniaturas, filtros.
- [ ] Autoguardado, restauración, guardado atómico, migración de proyectos.
- [ ] SQLite/caché/proxies/modelos; no duplicar ni borrar originales.

## Grabación, audio y sincronización
- [x] Pruebas de lógica existentes 65/65 (no hardware).
- [ ] Dispositivos USB, ASIO, WASAPI compartido/exclusivo.
- [ ] Selección de entradas/salidas físicas, frecuencia de muestreo y buffer.
- [ ] UMC1820: entradas independientes, multicanal, monitoreo y niveles.
- [ ] Primera toma, segunda toma, 4 y 8 tomas, grabación de audio independiente.
- [ ] Conteo, metrónomo manual/auto, TAP, 3/4 → 4/4, tempo variable.
- [ ] Reloj de muestras, latencia de hardware/FX, deriva A/V, desconexión y recuperación.
- [ ] Paneo, ganancia, mute, solo, master, mezcla de monitoreo.

## DSP, Routing, VST3
- [x] DSP offline PCM16: ganancia, DC, compresión, formatos inválidos y original intacto.
- [x] Integración HTTP y autorización DSP; prueba de muestras.
- [ ] Interfaz offline visible y usable en Electron Windows.
- [ ] DSP nativo en tiempo real: EQ, compresor, gate, de-esser, limitador, reverb, delay, modulación, saturación, filtros, FFT, LUFS.
- [ ] Cadenas, bypass, dry/wet, presets, automatización, guardar y restaurar, exportación idéntica.
- [ ] Buses, grupos, envíos, retornos, pre/post fader, salidas, prevención de realimentación.
- [ ] VST3: escaneo aislado, cargar plugin, UI, estado, presets, procesamiento real, PDC, exportación, fallo aislado.
- [ ] VSTi con pista MIDI, notas, automatización y reproducción.

## Video y edición
- [ ] Cámaras, resolución/FPS, desconexión, grabación directa a disco.
- [ ] Cuadrículas 1/2/3/4/5/6/8, 16:9 y 9:16, monitor y composición.
- [ ] Decodificación GPU, proxies, caché, fluidez 8 videos, memoria.
- [ ] Efectos independientes: exposición, balance, RGB, curvas, LUT, grano, VHS, glitch, transformaciones, comparación y presets.
- [ ] Originales intactos; paridad de preview/exportación.
- [ ] Edición audio: ondas, arrastre, recorte, split, fundidos, undo/redo, zoom Ctrl+rueda, marcas, loop, imán, ajustes finos.
- [ ] Video sin timeline redundante; sincronización y pistas guía independientes.

## Smart Session
- [ ] Separar stems, clasificar y seleccionar modelos reales, batería, BPM, compás, variaciones.
- [ ] MIDI multipista pesado, edición MIDI, tonalidad, acordes, secciones, audio a MIDI mono/polifónico.
- [ ] Ruido, aislamiento, limpieza; CPU/GPU/NPU con ejecución de modelo real.
- [ ] Integridad, descarga, cancelación, reanudación, licencias y almacenamiento de modelos.

## System Center y rendimiento
- [x] Linux: memoria, CPU, espacio de disco, reporte y ruta de error controlada.
- [x] HTTP: Host/origen/cabecera local, parámetros y límites básicos.
- [ ] Windows: CPU/RAM/disco, DXGI, entradas/salidas MMDevice, registros ASIO, reporte JSON.
- [ ] GPU, VRAM, hardware de usuario, cámaras, MIDI, latencia, buffers, ASIO funcional, IA local.
- [ ] Comparar Beta 2.0 y objetivo Beta 3.0 con mismos proyectos y hardware (arranque frío/caliente, RAM, CPU/GPU, 8 cámaras, multicanal, IA, exportación, sesiones largas).
- [ ] Perfiles Performance/Balanced/Studio/Custom y calidad final independiente.

## Exportación
- [x] FFmpeg integración sintética CPU: MP4 CFR, audio estéreo, dos fuentes, cancelación y limpieza.
- [x] Prueba de selección AMD AMF y fallback CPU cuando no existe.
- [ ] Prueba física NVENC/QSV/AMF, detección real, codificación y decodificación por resolución.
- [ ] 1080p/1440p/4K, 24/30/60 fps, MP4/WAV/MIDI, pistas y stems, intervalos, cola, marca de agua y efectos.
- [ ] Coincidencia de previsualización, audio y video, duración, bitrate y sincronización final.

## Interfaz y regresiones
- [x] 28/28 pruebas servidor/arranque/integración local.
- [ ] Inicio, biblioteca, Grabación, Mezcla, Edición Audio/Video/Sync, Smart, Export, Configuración, System Center.
- [ ] Logo, icono de escritorio, temas, animación, Inicio predeterminado.
- [ ] Escalado Windows, 1280×720 hasta 4K, paneles, navegación, medidores, atajos, cambio durante reproducción.
- [ ] Sesión musical completa, guardar/cerrar/reabrir/recuperar; todos los efectos y exportaciones.
- [ ] Auditoría de seguridad integral y aceptación de lanzamiento.

## Instalación y recuperación (nueva entrega)
- [ ] Abrir Setup.exe (PE x64, no firmado).
- [ ] Instalación limpia sin Node preinstalado (descarga automática).
- [ ] Actualizar sobre Beta 2.0 sin desinstalar.
- [ ] Confirmar reutilización de dependencias con lockfile idéntico.
- [ ] Verificar fallback npm online y caché nueva si falla.
- [ ] Confirmar que un fallo de build no reemplaza el programa.
- [ ] Verificar carpeta de backup y data-snapshot.
- [ ] Restaurar programa sin sobrescribir proyectos recientes.
- [ ] System Center: MIDI WinMM entradas/salidas.
- [ ] System Center: WASAPI formato compartido entrada/salida y periodo.
- [ ] Diagnostico_JMC.cmd: exportar JSON independiente.
- [ ] Revisar logs y verificar identidad Beta 3.0.
