# JMC Native Core — compilación de desarrollo

Este módulo está integrado mediante HTTP local autorizado. No reemplaza el motor Web Audio, ni carga ASIO/VST3. Los binarios x64 incluidos se compilaron con Go 1.23.2 sin CGO ni librerías descargadas. No requiere Go en el equipo final. El binario Windows no ha sido ejecutado en Windows en esta sesión.

Desde `native/core` con Go 1.23:

```powershell
go test -count=1 -v ./...
$env:CGO_ENABLED='0'; $env:GOOS='windows'; $env:GOARCH='amd64'
go build -trimpath -ldflags='-s -w' -o ../bin/jmc-native-core.exe .
```

En Windows ejecutar el binario con `diagnose` para comprobar los datos reales. La utilidad offline recibe WAV PCM16 por stdin y devuelve otro WAV por stdout; no sustituye al DSP en tiempo real. Los controladores ASIO no se cargan. Se cuenta el registro HKLM\SOFTWARE\ASIO de 64 bits únicamente. MMDevice cuenta endpoints activos, no canales físicos; DXGI enumera adaptadores, no certifica aceleración. Se prueba H.264 con FFmpeg mediante codificación de tres fotogramas. El archivo WAV de salida es PCM16 canónico y no conserva metadatos auxiliares del contenedor.

Documentación de APIs: https://learn.microsoft.com/en-us/windows/win32/coreaudio/enumerating-audio-devices ; https://learn.microsoft.com/en-us/windows/win32/api/sysinfoapi/nf-sysinfoapi-globalmemorystatusex ; https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-getdiskfreespaceexw ; https://learn.microsoft.com/en-us/windows/win32/api/dxgi/nf-dxgi-idxgifactory1-enumadapters1 ; https://learn.microsoft.com/en-us/windows/win32/api/dxgi/nf-dxgi-idxgiadapter1-getdesc1 .

Go runtime: licencia incluida en native/licenses/GO-LICENSE.txt. Se mantienen las dependencias declaradas de Beta 2.0; no se redistribuyen controladores de fabricantes, JUCE, VST3 SDK, modelos IA, FFmpeg ni Electron nuevos en esta entrega. Las licencias y obligaciones de una distribución completa quedan pendientes.
