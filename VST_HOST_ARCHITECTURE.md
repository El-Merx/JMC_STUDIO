# JMC STUDIO · ATLAS 3.5.4.3 — VST3 HOST ARCHITECTURE & ENGINEERING DECISION

## 1. Evaluación de alternativas de Host VST3 (Sección 15)
| Alternativa | Descripción | Licencia / Riesgo legal | Decisión |
|---|---|---|---|
| **Alternativa A** | Host out-of-process basado en interfaces Steinberg VST3 SDK (MIT) endurecido por ATLAS | **MIT** (compatible comercialmente sin contaminación copyleft) | **SELECCIONADA (junto con C)** |
| **Alternativa B** | Integración directa de `JUCE` (`VST3PluginFormat`) | **GPLv3** (requiere licencia comercial de pago JUCE para software propietario cerrado; prohibido introducir GPLv3 sin autorización explícita) | **DESCARTADA por licencia** (referenciada solo a nivel de contrato técnico de especificación VST3) |
| **Alternativa C** | Refactorización estructural del host actual `jmc-vst3-host` alineando ciclo de vida, colas multipunto, `restartComponent` y ACK binario de estado | **MIT**, 100% aislamiento out-of-process, 0 regresiones de empaquetado Windows | **IMPLEMENTADA EN 3.5.4.3** |

## 2. Causas raíz corregidas en `jmc-vst3-host` y `server/vst-host.mjs`
1. **Orden de ciclo de vida y restauración de estado (`host_core.h`, `main.cpp`)**:
   - En 3.5.4.2, `--state-in` y `0xFFFFFFFC` llamaban `comp->setState()` **después** de `setActive(true)` / `setProcessing(true)` y descartaban el valor de retorno y el mensaje de error.
   - En 3.5.4.3, `Hosted::load()` aplica `initialState` **antes** de `setActive(true)` (contrato oficial Steinberg `audiohost`/`editorhost`).
   - En recarga viva (`0xFFFFFFFC`), `Hosted::setState()` suspende ordenadamente (`setProcessing(false)` → `setActive(false)`), aplica `comp->setState` + `ctrl->setComponentState` + `ctrl->setState`, procesa `kIoChanged`/`kReloadComponent` si el plugin lo solicita, reactiva (`setActive(true)` → `setProcessing(true)`) y devuelve un **ACK binario explícito** (`0xFFFFFFFC | u32 ok | u32 errLen | utf8 err`).
2. **Eliminación de falso `stateHydrated: true` (`vst-host.mjs`, `signal-live-engine.mjs`)**:
   - `setStateBase64()` ahora devuelve una `Promise<{ ok, accepted, error }>` esperando el ACK binario `0xFFFFFFFC`.
   - `signal-live-engine.mjs` y `SignalTracePanel.tsx` reportan `stateAccepted` y `stateError` reales del host, nunca `Boolean(stateBase64)`.
3. **Colas multipunto con offset por muestra (`ParamQueue`, `ParamChanges`)**:
   - Reemplazado el `ParamQueue` de 1 solo punto en `offset = 0` por una cola ordenada multipunto que preserva todos los cambios CC / PitchBend / Aftertouch intra-bloque con su `sampleOffset` exacto.
4. **Manejo real de `IComponentHandler::restartComponent(flags)`**:
   - `ComponentHandler` acumula atómicamente `restartFlags`; `Hosted::handlePendingRestart()` ejecuta entre bloques la suspensión, renegociación de buses (`kIoChanged`/`kReloadComponent`), realojamiento de buffers y reactivación segura.

## 3. Banco de pruebas VST3 independiente (`scripts/vst3-lab.mjs`)
Para certificar plugins comerciales directamente en Windows (Roland SRX PIANO 2, EZdrummer 3, EZbass, Superior Drummer 3, MANTRA, SWAM) fuera de la UI:
```bash
node JMC_Studio_ATLAS/scripts/vst3-lab.mjs --plugin "C:\Program Files\Common Files\VST3\Roland\SRX PIANO.vst3" --sr 48000 --block 128 --note 60 --out-wav srx_test.wav
```
Reporta JSON estructurado por etapa (`info`, `streamProcess`, `stateRejectCheck`, pico/RMS, muestras no finitas y buses activos).
