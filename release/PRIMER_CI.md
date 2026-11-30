# Primer CI Windows (no es instalación en el PC)
1. Crea un repositorio PRIVADO vacío en GitHub, sin README automático. Nunca subas Profile, IndexedDB, medios, configs locales o tokens. Este expediente contiene sólo fuentes y evidencia sintética/diagnóstica; el respaldo histórico es separado.
2. Extrae el ZIP en una carpeta de trabajo. Si Git está instalado, abre una terminal allí (no compila ni instala JMC):
   git clone repositorio.bundle JMC-ATLAS
   cd JMC-ATLAS
   git remote remove origin
   git remote add origin https://github.com/TU-USUARIO/TU-REPOSITORIO.git
   git push -u origin main --tags
   Autentica mediante GitHub; no pegues secretos en el chat. Alternativamente conecta GitHub en ChatGPT y habilita el repositorio, sujeto a permisos reales de escritura/Actions. La carpeta REPOSITORIO es copia exacta sin historial; el bundle conserva historial, recomendado.
3. En GitHub, Actions > ATLAS 3.1.0 Windows x64 consolidated engineering > Run workflow > main. El push también dispara CI. No ejecuta npm en tu computador.
4. Abre el run y descarga el artefacto atlas-3.1.0-ci-evidence-... incluso si falla. Comparte el enlace o ZIP de evidencias. CI no publica un Setup de distribución mientras P0-P2 sigan abiertos. El candidato, si llega a ensamblarse, queda en el runner durante smoke. La publicación del único instalador final debe habilitarse en un commit posterior revisado después de cerrar integración y verificaciones.
5. Antes de cualquier actualización física posterior, guarda las sesiones, cierra ATLAS y verifica un respaldo externo del directorio del programa, %LOCALAPPDATA%\JMCStudioAtlas completo, %LOCALAPPDATA%\JMCStudio si contiene recursos opcionales y todos los archivos multimedia externos. No borres el respaldo Beta 2.0. No subas estos datos personales a GitHub.

## Benchmark (ingeniería, no requisito del usuario final)
Desde JMC_Studio_ATLAS en una estación de QA con toolchain y Electron/FFmpeg precompilados verificados: define JMC_BENCH_ELECTRON, JMC_FFMPEG, JMC_FFPROBE y JMC_FFMPEG_COMPAT con rutas absolutas y ejecuta `node --import tsx experiments/benchmark.mjs <carpeta-nueva>`. `--smoke` usa 2 s/480p30 CPU. La matriz completa usa 39 s/1080p30 y 60/3 corridas. Conserva benchmark.json, logs, outputs. No se exige ejecutar esto al usuario en su PC personal; el CI smoke no requiere GPU. Para mediciones físicas equivalentes el benchmark deberá empaquetarse como utilidad precompilada o integrarse en diagnóstico sin instalar herramientas de desarrollo. Esa entrega está pendiente.

## Único checklist físico (sólo después de una entrega CI válida)
- [ ] Respaldo verificado y prueba de instalación limpia en entorno desechable sin red ni npm/tsc/Vite; actualización sobre el mismo perfil 3.0.1 y rollback recuperan un proyecto antiguo y uno editado.
- [ ] GTX 1050 API 13.0: NVENC compatible efectivo, sin advertencia 13.1 falsa; QSV y fallback funcionan; misma duración, audio y video.
- [ ] Benchmark comparativo de la misma sesión de 3 tomas, 1080p30 y 60, Estudio, 3 repeticiones NVENC/QSV (CPU control). Registra tiempos y RAM/VRAM; meta P1 ≥15 FPS a 60, paridad y sin regresión A/V; no comparar FPS de salida desiguales.
- [ ] UMC1820: prueba musical con guía batería silenciada, 3/4→4/4, cambio de BPM, TAP en Play/Pausa, conteo 3-2-1, overdub, paneo centro y mute/solo, intervalo y exportación con audio. Revisa sincronía inicio/mitad/final y fluidez de Grabación.
