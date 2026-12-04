# Rack mixto y T‑04

Código probado en `8bf3929`. Se verificaron los SHA-256 de los bundles de Build #82 y estabilización. GitHub conserva la rama protegida en `9b82d02e3b8924615d93352de905bfdc1587cd0e`.

## T‑04 en Linux

Dispositivo sintético a 48 kHz y 128 muestras, dos VSTi de referencia, un ChannelFX y ocho WAV simultáneos. Cada corrida duró 10 s. Presupuesto de 2,667 ms, cero XRuns, cero overruns y p99 inferior a 1,867 ms. Cada corrida registró cero overruns y guardó entre 480.000 y 480.128 muestras en cada uno de los ocho WAV.

| Binario | Perfil CPU | XRuns por corrida | p99 por corrida, ms |
| --- | --- | --- | --- |
| `f5c9149`, copia PDC original | Sí | 7 / 2 | 0,338 / 0,410 |
| `d505454`, copia por segmentos | Sí | 0 / 0 / 2 | 0,105 / 0,115 / 0,190 |
| `8bf3929`, integración | Sí | 4 / 1 / 1 | 0,502 / 0,318 / 0,092 |
| `8bf3929`, integración | Desactivado | 1 / 3 / 1 | 0,235 / 0,132 / 0,119 |
| `a8474a7`, copia escalar para segmentos cortos | Desactivado | 1 / 3 / 0 | 0,171 / 0,079 / 0,165 |

- La etapa PDC acumuló 3,086 ms de CPU en un callback de 3,125 ms antes del cambio y 3,346 ms en uno de 3,432 ms después. Otra corrida de integración registró 5,398 ms de CPU, con 2,768 ms en captura y 2,597 ms en salida Máster. En una tercera el reloj avanzó 3,198 ms con 1,978 ms de CPU. Los buses y el Rack de Máster estaban vacíos en T‑04.
- El temporizador mide intervalos de CPU del hilo y suma las llamadas de cada etapa. Una sonda diagnóstica adicional midió 15 lecturas del reloj de CPU de más de 0,1 ms de reloj, con máximo de 1,890 ms durante una corrida que terminó con cero XRuns. Es una fuente potencial de distorsión del perfil. Las corridas con la sonda y el perfil desactivados también incumplieron el umbral.
- El perfil antiguo de 4,323 ms no capturó tiempos por etapa. Las mediciones actuales reproducen varios tipos de incumplimiento y no aíslan una sola operación para aquel callback. La copia por tramos produjo PCM idéntico al bucle original al cruzar el anillo con retardos de 1, 17, 64, 128, 4096, 32768 y 65535 muestras. La mejora de p99 en el ensayo intermedio no basta para acreditar estabilidad.
- El microbenchmark detectó un coste adicional en segmentos de una muestra. `a8474a7` conserva la copia escalar cuando los cursores están a menos de 16 muestras. Con bloques de 128, la mediana a un retardo de 64 pasó de 188,8 a 43,1 ns. A un retardo de una muestra pasó de 193,4 a 158,8 ns. La comparación de PCM siguió siendo exacta y regresión nativa pasó 5/5 en Linux.
- Una prueba adicional con tres PolySynth, ChannelFX, DSP en bus y Máster y codificación VP8 externa concurrente a 1280×720 y 30 fps registró cero XRuns, cero overruns y p99 de 0,324 ms. El archivo VP8 contiene 360 cuadros. Esta carga sintética aislada complementa las repeticiones de T‑04.

## Rack mixto

- Linux compiló el motor nativo y aprobó 5/5 pruebas de fase 3, 8/8 de aceptación y DSP, y el chequeo TypeScript. La fase 3 comprobó orden DSP/VST3 en tiempo real, parámetros, mezcla al 0 %, estado de bus y Máster, PDC, bypass y conservación del rack ante un efecto incompatible.
- Los 20 DSP produjeron PCM dentro de una diferencia absoluta de `2,99e-8` frente al renderizador, a 48 kHz, sobre 8192 muestras estéreo, con parámetros por defecto y mezcla al 65 %. La prueba de impulso comprueba que la mezcla paralela del limitador alinea la señal seca y húmeda en la muestra 64.
- El estado opaco de ChannelFX en bus y Máster se restauró en un proceso nuevo. El pico de salida se mantuvo en 0,0222192 y la latencia acumulada en 128 muestras.
- Windows #90 pasó en `8bf3929`, incluidos MSVC, Node, Python y Electron. La regresión de Windows exige un HWND real por inserto y conserva el mismo HWND al reordenar la cadena. El ajuste de cursores posterior se probó en Linux. [Validación Windows #90](https://github.com/El-Merx/JMC_STUDIO/actions/runs/47324144300)
- La prueba de PDC usa latencias fijas. Queda pendiente comprobar el recálculo del grafo cuando un efecto cambia la latencia durante la reproducción mediante `kLatencyChanged`.

La puerta de instalación sigue cerrada por T‑04. Quedan pendientes las pruebas físicas con MANTRA, ASIO/UMC1820, WASAPI y cámara.
