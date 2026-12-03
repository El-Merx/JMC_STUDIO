# Reproducción de las comprobaciones Linux

Base `9b82d02e3b8924615d93352de905bfdc1587cd0e`. Desde `JMC_Studio_ATLAS`, con Node 24 y CMake disponibles:

```bash
npm ci
npm run lint
npm run verify:build
node scripts/verify-audio-assets.mjs
node scripts/build-native-cpp.mjs --if-missing
node --import tsx --test src/utils/sessionPlayback.test.ts src/utils/goldenTransport.test.ts tests/phase3-unified-engine.test.mjs tests/atlas-412-unification.test.mjs tests/atlas-411-unified-integration.test.mjs tests/atlas-41-p3-transport-capture.test.mjs
node --import tsx --test tests/startup.test.cjs tests/server-security.test.cjs tests/storage-engine.test.mjs tests/long-session-memory.test.mjs
```

Desde la raíz, después de compilar el motor:

```bash
node docs/auditoria-atlas-412-b82/sonda-motor.mjs
(cd JMC_Studio_ATLAS/native/core && go test -count=1 ./...)
(cd constructor_setup && go test -count=1 -tags test ./...)
(cd tools/nvenc-repair && go test -count=1 ./...)
```

`sonda-motor.mjs` usa el backend sintético en un proceso separado por escenario. La comprobación PCM produce archivos temporales de dos canales y los elimina al finalizar. Las pruebas de referencia incluyen una ruta de efecto vocal, con ChannelFX de prueba. Los dispositivos y plugins Windows se registran como pendientes de validación.

## Verificación del respaldo

Sustituir las rutas si se mueve el bundle. Restaurar siempre en un directorio nuevo.

```bash
bundle_dir=/workspace/scratch/JMC_STUDIO-ATLAS-4.1.2-B82
(cd "$bundle_dir" && sha256sum -c SHA256SUMS)
restored=$(mktemp -d)/atlas.git
git init --bare "$restored"
git -C "$restored" fetch "$bundle_dir/ATLAS-B82.bundle" refs/remotes/origin/refactor/atlas-vsti-digital-capture:refs/heads/refactor/atlas-vsti-digital-capture
test "$(git -C "$restored" rev-parse refs/heads/refactor/atlas-vsti-digital-capture)" = 9b82d02e3b8924615d93352de905bfdc1587cd0e
git -C "$restored" fsck --full --no-reflogs 9b82d02e3b8924615d93352de905bfdc1587cd0e
```
