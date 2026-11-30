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
# Beta 3.0 Native Engine — entrega para validación física

## Cambios sobre el paquete fuente anterior
- Setup.exe Windows x64 autoextraíble, manifiesto SHA-256, actualización en ruta registrada o instalación limpia; construcción automática local antes de sustituir el programa.
- Reutilización de node_modules únicamente cuando coincide el SHA-256 del lockfile, con pruebas; fallback a npm ci online y segundo intento con caché nueva. Dependencias originales sin cambios. Node portable oficial si falta, Electron/FFmpeg mediante mecanismos existentes. Node/npm se usan dentro del instalador, no para abrir el estudio.
- Backup recuperable del programa previo, copia del perfil y JSON; restauración del programa sin sobrescribir datos nuevos. No es respaldo automático de archivos multimedia externos. Rollback automático ante fallo durante sustitución, pendiente de prueba Windows.
- Native Core: inventario MIDI WinMM; consulta del formato compartido WASAPI predeterminado mediante IAudioClient::GetMixFormat y periodos GetDevicePeriod. No abre un stream ni mide latencia real.
- Se conserva System Center, DSP offline WAV, DXGI, MMDevice, inventario ASIO y AMF/CPU del paquete anterior. Informe independiente Diagnostico_JMC.cmd.
- Nombre visible Beta 3.0 Native Engine; identificador npm interno 3.0.1 y lockfile intactos para permitir reutilización. Mismo perfil, puerto, ID de aplicación, formato de proyecto y logo.
- Workflow opcional Windows para compilación y pruebas, sin ejecutar ni publicar (no repositorio conectado). Requiere FFmpeg para pruebas multimedia completas.

## Pruebas efectuadas
65 pruebas lógicas mediante transpilación alternativa; 28 pruebas servidor/arranque/integración, incluidas 6 del nuevo sistema; 5 Go. Repetición de System Center tras añadir WASAPI/MIDI: 6 aprobadas. 65 TS/TSX sin errores sintácticos (TS 5.8.3). Núcleo compilado Windows x64. No equivale a Vite/TypeScript integral ni a ejecución real de Windows.

## Bloqueos
DNS para npm oficial, mirror npmmirror, registry.yarnpkg.com y GitHub no resuelve desde el entorno Linux. No hay paquetes suficientes para Vite. No se rebajan versiones arbitrariamente. No se certifica instalación ni restauración Windows. Setup automatiza el build en Windows; no contiene Electron y dependencias de npm precompiladas. Si no puede resolverlas en Windows, no instalará y dejará el registro de error.

## Estado de alcance
El paquete integra avances funcionales anteriores y el diagnóstico ampliado. No desarrolla aún ASIO/WASAPI streaming, entradas físicas multicanal, host VST3/VSTi, ruteo nativo, FX rack en tiempo real, Vision nativo, edición avanzada o modelos IA nuevos. Consultar ESTADO_REQUISITOS.md y CHECKLIST_BETA_3.0.md. No se sustituye ningún motor actual. Las funciones nuevas no se marcan como operativas en hardware sin pruebas físicas.
