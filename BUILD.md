# Guía de Compilación y Verificación (`BUILD.md`)

## Requisitos (Windows x64 / Linux Dev)
- Node.js `22.16+` / npm `10+`
- Go `1.23+`
- CMake `3.16+` + `g++` (C++17) / MinGW-w64 x86_64
- Python `3.11+` (`numpy`, `soundfile`, `mido`)
- FFmpeg / FFprobe

## Comandos Reproducibles
```bash
# 1. Compilar núcleo Go
cd JMC_Studio_ATLAS/native/core && go test -count=1 ./... && go build -trimpath -ldflags='-s -w' -o ../bin/jmc-native-core .

# 2. Compilar motores C++17 (SIGNAL HOST VST3/VSTi + SIGNAL CORE + 3 reference .vst3)
cd JMC_Studio_ATLAS && node scripts/build-native-cpp.mjs
# (En Linux, para verificar cross-compilación Windows x64: node scripts/build-native-cpp.mjs --cross-win)

# 3. Instalar dependencias bloqueadas, ejecutar todas las pruebas, typecheck y build reproducible
cd JMC_Studio_ATLAS && npm ci && npm run test && npm run lint && npm run verify:build && node scripts/verify-audio-assets.mjs

# 4. Generar CycloneDX SBOM y validar instalador Go
node release/generate-sbom.mjs
cd constructor_setup && go test -tags test ./...
cd tools/nvenc-repair && go test ./...
```
