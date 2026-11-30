# Arquitectura de Seguridad y Auditoría Defensiva — JMC Studio ATLAS 3.2.0

Este documento detalla el modelo de amenazas, los controles de seguridad implementados y las evidencias de verificación de **JMC Studio ATLAS 3.2.0** conforme al apartado **29. SEGURIDAD, LICENCIAS Y ESTABILIDAD**.

---

## 1. Contenedor Electron y Aislamiento del Renderer

En [`JMC_Studio_ATLAS/desktop/main.cjs`](JMC_Studio_ATLAS/desktop/main.cjs):

- **`nodeIntegration: false`**: El renderer de React no tiene acceso directo a APIs de Node.js ni al sistema de archivos.
- **`contextIsolation: true` y `sandbox: true`**: Aplicados tanto a la ventana de apertura (`startup.html`) como a la ventana principal del estudio.
- **`webSecurity: true`**: Se mantiene estrictamente la política de mismo origen (`http://localhost:<puerto>`).
- **Bloqueo de navegación externa y ventanas emergentes**:
  - `setWindowOpenHandler(() => ({ action: 'deny' }))` bloquea aperturas arbitrarias.
  - Los eventos `will-navigate` y `will-redirect` cancelan cualquier destino fuera de `http://localhost:<puerto>`.
- **Control estricto de permisos de sesión (`setPermissionCheckHandler` / `setPermissionRequestHandler`)**:
  - Solo se autorizan permisos explícitamente requeridos por una estación audiovisual (`media`, `speaker-selection`, `fullscreen`, `midi`) y únicamente cuando el origen verificado coincide con `http://localhost:<puerto>`.

---

## 2. Servidor Local (`127.0.0.1`), Tokens, Origen y CSP

En [`JMC_Studio_ATLAS/server/studio.mjs`](JMC_Studio_ATLAS/server/studio.mjs):

- **Enlace exclusivo a Loopback**: `server.listen(port, '127.0.0.1')` impide exposición en interfaces de red LAN/Wi-Fi.
- **Protección contra DNS Rebinding**: Validación estricta de cabecera `Host` contra lista blanca exacta `{'localhost:<port>', '127.0.0.1:<port>'}`. Cualquier otro `Host` recibe `HTTP 403`.
- **Protección CSRF y Validación de Origen**:
  - No se emiten cabeceras CORS permisivas (`Access-Control-Allow-Origin`).
  - Todas las rutas funcionales exigen cabecera personalizada `X-JMC-Studio: 1` y, si existe cabecera `Origin`, exigen coincidencia exacta con `http://<host>`.
  - En ejecución de escritorio Electron, se inyecta adicionalmente una cookie de sesión efímera `HttpOnly; SameSite=Strict` (`jmc_atlas_session`) generada criptográficamente con 256 bits de entropía por sesión para autenticar al proceso cliente frente a otros procesos locales no autorizados.
- **Cierre autenticado en tiempo constante**:
  - `POST /api/desktop/shutdown` valida `X-JMC-Desktop-Token` mediante comparación en tiempo constante (`crypto.timingSafeEqual`) y rechaza el apagado (`HTTP 409`) si hay renders o procesos activos.
- **Content Security Policy (CSP)**:
  - `startup.html`: `default-src 'none'; img-src 'self'; style-src 'unsafe-inline';`
  - Estudio principal: `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob: data:; font-src 'self' data:; worker-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'` junto con `X-Content-Type-Options: nosniff`.
  - Los `AudioWorklet` se compilan y verifican como recursos `same-origin` mediante `scripts/verify-audio-assets.mjs`.

---

## 3. Prevención de Path Traversal, Inyección de Comandos y DoS

- **Cero ejecución mediante shell interpolada**: Todos los subprocesos (`ffmpeg`, `ffprobe`, `jmc-native-core`, `jmc-signal-engine`, `jmc-vst3-host`, `python`, `fluidsynth`) se lanzan con `spawn` / `execFile` pasando vectores de argumentos tipados, sin `shell: true` ni concatenación de cadenas de comando.
- **Aislamiento de secretos de entorno**: `JMC_DESKTOP_TOKEN` y `JMC_STUDIO_SESSION_TOKEN` se limpian (`''`) en el entorno heredado por todos los subprocesos secundarios (`ffmpeg`, `ffprobe`, `python`, `jmc-native-core`, `jmc-signal-engine`, `jmc-vst3-host`).
- **Aislamiento de decodificación FFmpeg 8.0.1 NVENC**:
  - Cuando se activa el binario alternativo `ffmpeg-8.0.1` para compatibilidad NVENC API 13.0, **nunca** demuxa ni decodifica medios subidos por el usuario: `ffmpeg-8.1.2` decodifica y compone los fotogramas (con `-protocol_whitelist file,pipe` y `-format_whitelist` restringida) y transfiere únicamente video crudo local al codificador `8.0.1`.
- **Protección contra agotamiento de disco y memoria en subidas**:
  - `receiveFile` y `upload` abren archivos temporales exclusivos (`wx`) y abortan inmediatamente la lectura del stream devolviendo `HTTP 413` y eliminando el archivo parcial apenas se supera el límite autorizado.
- **Protección Zip-Slip y Symlinks**:
  - `constructor_setup/main.go`, `storage-engine.mjs` (`.jmcp`), `tools/nvenc-repair`, `Snapshot.ps1` y `vst-inventory.mjs` rechazan rutas relativas ascendentes (`..`), rutas absolutas, unidades externas y enlaces simbólicos (`ReparsePoint` / `os.ModeSymlink`).

---

## 4. Aislamiento de Plugins Externos VST3 (`SIGNAL HOST`)

Los plugins VST3 de terceros contienen código nativo arbitrario (`DLL`/`.vst3`). Para proteger las sesiones musicales:

1. **Escaneo fuera de proceso**: Cada archivo `.vst3` se inspecciona en un proceso efímero independiente (`jmc-vst3-host scan`) con watchdog de tiempo máximo (`8 s`). Si un plugin defectuoso provoca violación de acceso (`SEGV` / `0xC0000005`) o bloqueo infinito, el fallo queda contenido sin afectar al servidor ni a Electron.
2. **Lista negra reversible**: Los plugins que fallan el escaneo se registran en `vst3-blacklist.json` con el motivo técnico exacto, evitando bloqueos repetidos y permitiendo al usuario rehabilitarlos cuando actualice el plugin.
3. **Procesamiento supervisado y sanitización de señal**: El worker fuera de proceso aplica watchdog por bloque y limpia muestras inválidas (`NaN` / `±Inf`) antes de que puedan corromper el bus Master o los oídos del usuario.

---

## 5. Integridad de Cadena de Suministro y SBOM

- **Hashes SHA-256 fijados en repositorio (`release/runtime-lock.json`)**:
  - Electron `45.5.0`, FFmpeg `8.1.2` y FFmpeg `8.0.1` se verifican criptográficamente por SHA-256 en cada ejecución (incluidos aciertos de caché).
  - Los modelos opcionales de `Model Manager`, FluidSynth y ruedas locales Demucs/RoFormer exigen verificación SHA-256 de 64 dígitos hexadecimales antes de activarse.
- **Compilaciones reproducibles verificadas en CI**:
  - Doble compilación de Go (`jmc-native-core.exe`) con comparación de hash idéntico.
  - Doble compilación de Vite (`npm run verify:build`) con comparación SHA-256 de todos los artefactos en `dist/`.
  - Manifiestos `SHA256_FUENTE.txt` y `SHA256_SCRIPTS.txt` verificados por `Setup.exe` antes de ejecutar PowerShell y reverificados tras copiar al directorio de staging.
- **SBOM**: Generado de forma determinista mediante [`release/generate-sbom.mjs`](release/generate-sbom.mjs) en [`SBOM.cdx.json`](SBOM.cdx.json).
- **Privacidad de telemetría e informes**: Todos los registros permanecen exclusivamente en disco local (`%LOCALAPPDATA%\JMCStudioAtlas\logs` y `%LOCALAPPDATA%\JMCStudioAtlas-SetupLogs`). La exportación JSON de `System Center` redacta nombres de usuario del sistema y tokens locales.
