# HANDOFF — JMC Studio ATLAS 3.4.0 WORKSPACE RECOVERY (`engineering/atlas-native-complete`)

- **Rama**: `engineering/atlas-native-complete` (protegidas intactas: `main`=`6c5fec6d`, `baseline-3.0.1`=`6c5fec6d`, `audit/3.1.0`=`e50e256d`).
- **Candidatos previos preservados**:
  - `3.2.1`: Run `46434526998`, ID `15387502688`, EXE SHA-256 `F34DEF7C2453D1560D7D09DBBEC7CD09019715D9FF0E8F0DE87DFD3BA7E3853C`.
  - `3.2.2`: Run `46447032508`, ID `15392509626`, EXE SHA-256 `F746A49D569C5445C0601CC84CC2EE407CED86FC5D885EAFC07DEF1A5963C2DC`.
  - `3.2.3`: Run `46473865344`, ID `15405751738`, EXE SHA-256 `83C624E896BCE9FEACB27924F8FB236D1A34EF78EDBB8D5A426357F24CAE4549`.
  - `3.2.4`: Run `46499511640`, ID `15417518284`, EXE SHA-256 `F70C419E17CFA3EC7DC47D2EB8B2DB8AE73E2F07679B017EC566FAFC04D68749`.
  - `3.3.0`: Run `46512923296`, ID `15424147602`, EXE SHA-256 `41AD03ECF28DDCDE5A4479122395917F5BF89E815D16084C08E62E7BC3ACCFBE`.
- **Candidato actual `3.4.0 — WORKSPACE RECOVERY` (commit compilado `d504d49`)**:
  - Run verde Windows x64: [`46534821051`](https://github.com/El-Merx/JMC_STUDIO/actions/runs/46534821051) (`14m18s`, 100% verde).
  - Artefacto instalador: `atlas-3.4.0-candidate-setup-46534821051` (ID `15434143068`, `684,051,188` bytes).
  - **ZIP SHA-256**: `7fc015d32d4c8ffa711b9a83a5ec432797fe84b884a31d475ef44d31c94f97b1`.
  - **`JMC_Studio_ATLAS_3.4.0_Setup.exe` SHA-256**: `D543D9D59C52CDB0BA530060F90BE05C830BB91DB8190EF3022F7A8FF8BAB250`.
  - Evidencias: `atlas-3.4.0-ci-evidence-46534821051` (ID `15434118695`, ZIP SHA-256 `e491d02f8f479e7313d4c941f7e01f4776d182127e45869196d63c0d2e477e93`).
  - E2E real Electron `11/11 OK` + inspección visual directa de las 7 capturas PNG (`e2e-340-home.png`, `e2e-340-record.png`, `e2e-340-mix.png`, `e2e-340-edit-clean.png`, `e2e-340-edit-docks.png`, `e2e-340-smart.png`, `e2e-340-export.png`, `e2e-340-dock-trace.png`): cuadrícula 1-col×4-filas a ancho completo (`1024/1024`), docks 0px al cerrarse, consola de Mezcla horizontal con faders y Master visibles (`channelScrollHeight: 329`, `masterHeight: 329`), `RT-01` PCM sink con transporte detenido (`blocksRendered: 75`, `masterPeak: 0.125`), WebMIDI `D01` (`sysexEnabled: false`), Piano Roll, Win32 `HWND 0xa020a`, SQLite WAL.
- **Estado**: **GO PARA VALIDACIÓN PRIVADA** / **NO-GO PARA PRODUCCIÓN** (pendiente pruebas físicas con UMC1820, M-Vave SMK25, binario original de Historia Negra, plugins comerciales y firma Authenticode).
