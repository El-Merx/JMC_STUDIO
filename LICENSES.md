# Inventario de Licencias y Cumplimiento Legal — JMC Studio ATLAS 3.2.0

Este documento registra las condiciones de licencia vigentes de todos los motores, SDKs, runtimes, códecs, modelos de inteligencia artificial y dependencias distribuidas u opcionales de **JMC Studio ATLAS 3.2.0**, junto con el archivo SBOM verificable [`SBOM.cdx.json`](SBOM.cdx.json) (formato CycloneDX 1.5).

---

## 1. Decisiones Legales de Arquitectura Nativa (§29)

1. **Steinberg VST3 `vst3_pluginterfaces` (`v3.8.1_build_84`) — Licencia MIT**:
   - A partir de VST 3.8+, Steinberg Media Technologies GmbH publica oficialmente las cabeceras de interfaz `vst3_pluginterfaces` bajo **MIT License** (`commit 4f547e8e102b47de4a8b8aaf343c73b700786372`).
   - JMC Studio ATLAS incorpora únicamente `vst3_pluginterfaces` (MIT) junto con su aviso de copyright original en `JMC_Studio_ATLAS/native/vst3/pluginterfaces/LICENSE.txt` y en el paquete instalado (`native/licenses/VST3-PLUGINTERFACES-MIT-LICENSE.txt`). No requiere acuerdo propietario ni impone copyleft GPLv3 sobre el código propio de ATLAS.

2. **JUCE Framework — Evaluado y Descartado por Restricción de Licencia AGPLv3 / Comercial**:
   - JUCE 8 exige licencia **AGPLv3** (incompatible con distribución privada sin publicación íntegra del código fuente derivado) o suscripción comercial de pago.
   - Para evitar costes de licencia no autorizados y obligaciones AGPLv3 (§05, §29, §30), `SIGNAL CORE` (`jmc-signal-engine`) y `SIGNAL HOST` (`jmc-vst3-host`) se implementan directamente en **C++17 estándar** sobre las APIs oficiales del sistema operativo Windows (WASAPI / Media Foundation / WinMM / Win32) y `vst3_pluginterfaces` (MIT).

3. **ASIO — Interoperabilidad COM Clean-Room (Sin Redistribución del SDK Propietario de Steinberg)**:
   - El SDK tradicional de ASIO de Steinberg contiene restricciones contractuales contra la redistribución de sus archivos cabecera originales sin acuerdo firmado.
   - `jmc-signal-engine` NO incluye ni redistribuye archivos del Steinberg ASIO SDK. En Windows x64 descubre controladores registrados por el usuario en `HKLM\SOFTWARE\ASIO` e interactúa mediante interoperabilidad binaria COM (`CoCreateInstance`) en espacio de usuario. Ningún controlador ASIO de terceros se empaqueta con ATLAS.

4. **FFmpeg (`8.1.2` principal y `8.0.1` compatibilidad NVENC API 13.0) — GPL-3.0-or-later (Ejecutable Independiente)**:
   - Los paquetes precompilados `ffmpeg-8.1.2-full_build` y `ffmpeg-8.0.1-full_build` (Gyan Doshi / codexffmpeg) están compilados bajo **GNU General Public License v3.0 or later (GPLv3+)** (`--enable-gpl --enable-version3`, incluyendo `libx264`).
   - JMC Studio ATLAS invoca `ffmpeg.exe` y `ffprobe.exe` **exclusivamente como procesos externos independientes** mediante línea de comandos y tuberías estándar (`child_process.spawn`), sin enlace estático ni dinámico (`DLL`/`libav*`) con el código de ATLAS.
   - Los textos completos de licencia (`LICENSE` / `README.txt`) de cada distribución de FFmpeg se conservan íntegros dentro de `runtime/ffmpeg-8.1.2/` y `runtime/ffmpeg-8.0.1/`. El código fuente exacto correspondiente a dichas compilaciones se encuentra publicado en `https://github.com/GyanD/codexffmpeg/releases` y `https://git.ffmpeg.org/ffmpeg.git`.

---

## 2. Matriz de Runtimes y Componentes Empaquetados (`Setup.exe` / `ZIP`)

| Componente | Versión | Licencia SPDX | Modalidad | Uso y Aislamiento |
|---|---|---|---|---|
| **Electron Runtime** | `45.5.0` | `MIT` (con avisos Chromium BSD/MIT/LGPL) | Esencial / Completa | Contenedor de escritorio y nodo servidor local (`ELECTRON_RUN_AS_NODE=1`). Conserva `LICENSE` y `LICENSES.chromium.html` en `runtime/electron/`. |
| **Go Standard Library Runtime** | `1.23.2` / `1.24.x` | `BSD-3-Clause` | Esencial / Completa | Compilado en `jmc-native-core.exe` y `Setup.exe`. Licencia incluida en `native/licenses/GO-LICENSE.txt`. |
| **MinGW-w64 / GCC libstdc++ Runtime** | `13.x` | `GPL-3.0-with-GCC-exception` / `ZPL-2.1` | Esencial / Completa | Excepción oficial GCC Runtime Library Exception que permite enlace estático en binarios propios (`jmc-signal-engine.exe`, `jmc-vst3-host.exe`, plugins de referencia). |
| **Steinberg `vst3_pluginterfaces`** | `3.8.1_build_84` | `MIT` | Esencial / Completa | Cabeceras C++ de protocolo VST3 para `jmc-vst3-host` y plugins de referencia MIT. |
| **JMC Reference VST3 Plugins** (`ChannelFX`, `PolySynth`) | `3.2.0` | `MIT` (Código propio JMC) | Completa / Personalizada | Plugins de referencia propios para verificación de audio, VSTi, GUI `IPlugView` y PDC. Cero plugins comerciales de terceros incluidos. |
| **FFmpeg Principal (Gyan full_build)** | `8.1.2` | `GPL-3.0-or-later` | Esencial / Completa | Proceso CLI independiente de decodificación, composición `filter_complex`, codificación H.264/AAC/FLAC y verificación `ffprobe`. |
| **FFmpeg Compatibilidad NVENC Pascal** | `8.0.1` | `GPL-3.0-or-later` | Completa / Personalizada | Proceso CLI independiente para codificación H.264 NVENC API 13.0 (ej. GTX 1050). |
| **Node.js Built-in SQLite (`node:sqlite`)** | Integrado en Node/Electron | `Public Domain` (SQLite) + `MIT` (Node.js) | Esencial / Completa | Motor embebido de base de datos relacional WAL para `STORAGE ENGINE`. |

---

## 3. Dependencias Frontend Empaquetadas (`dist/`)

Todas las dependencias de producción de `JMC_Studio_ATLAS/package-lock.json` utilizan licencias permisivas compatibles:

| Paquete | Versión | Licencia SPDX | Función |
|---|---|---|---|
| `react` / `react-dom` | `19.0.1` | `MIT` | Interfaz de usuario reactiva de ATLAS Workspace. |
| `lucide-react` | `0.546.0` | `ISC` | Iconografía vectorial técnica del estudio. |
| `@tonejs/midi` | `2.0.28` | `MIT` | Lectura auxiliar de estructuras SMF MIDI en cliente. |
| `tailwindcss` / `@tailwindcss/vite` | `4.3.3` | `MIT` | Hojas de estilo utilitarias compiladas en CSS estático. |
| `vite` / `@vitejs/plugin-react` / `typescript` | `8.3.8` / `6.1.1` / `7.0.2` | `MIT` / `Apache-2.0` | Herramientas exclusivas de compilación en CI (no se distribuyen en el equipo destino). |

El desglose exhaustivo de los 151 paquetes del árbol `package-lock.json` con sus hashes SHA-512 se encuentra en [`SBOM.cdx.json`](SBOM.cdx.json).

---

## 4. Componentes Opcionales Bajo Demanda (Smart Engine & SoundFonts)

Estos componentes **NO** se descargan ni instalan sin acción explícita y consentimiento del usuario, y no son necesarios para las funciones esenciales de grabación, edición, mezcla, DSP, VST3 o exportación:

| Componente Opcional | Versión | Licencia SPDX | Condiciones |
|---|---|---|---|
| **FluidSynth** | `2.6.3` | `LGPL-2.1-or-later` | Ejecutable CLI externo invocado por `music.py` para síntesis SoundFont `.sf2`, verificado por SHA-256. |
| **GeneralUser GS SoundFont** | `1.471` / `2.x` | `GeneralUser GS License` (Permisiva para síntesis musical) | Cargado localmente si el usuario lo configura o descarga con verificación SHA-256. |
| **PyTorch & Torchaudio** | `2.6.0` | `BSD-3-Clause` | Entorno virtual aislado en `%LOCALAPPDATA%\JMCStudio\stems-2\venv`. |
| **Demucs (`htdemucs` / `htdemucs_6s`)** | `4.x` | `MIT` (Meta Platforms) | Separación local de 4 y 6 stems mediante paquete `.whl` verificado por SHA-256. |
| **BS-RoFormer Infer** | Local `.whl` | `MIT` / `Apache-2.0` | Separación avanzada vocal/instrumental mediante paquete local verificado por SHA-256. |
| **Beat This! (`small0`)** | `1.1.0` | `MIT` (CP-JKU) | Detección neuronal opcional de pulsos y compases. |
| **Mido / NumPy / SoundFile** | `1.3.3` / `1.26.x` / `0.12.x` | `MIT` / `BSD-3-Clause` | Procesamiento MIDI y lectura/escritura PCM en el subproceso Python opcional. |

---

## 5. Estado de Firma Digital Authenticode y Microsoft SmartScreen (§29)

- **Estado real actual**: Los ejecutables generados en CI (`JMC_Studio_ATLAS_3.2.0_Setup.exe`, `jmc-native-core.exe`, `jmc-signal-engine.exe`, `jmc-vst3-host.exe`) **NO cuentan con certificado de firma digital Authenticode EV/OV emitido por una Autoridad de Certificación pública**, ya que ello requiere adquirir un certificado comercial o Azure Trusted Signing vinculado a la identidad legal del propietario.
- **No se simula ninguna firma**: No se emplean certificados autofirmados engañosos. En equipos Windows con SmartScreen activo, Windows mostrará el aviso estándar de editor no firmado al ejecutar `Setup.exe`.
- **Verificación criptográfica alternativa provista**: Cada entrega incluye `SHA256SUMS.txt` y verificación interna automática `SHA256_FUENTE.txt` + `SHA256_SCRIPTS.txt` antes de extraer o ejecutar cualquier binario.
