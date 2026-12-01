# HANDOFF — JMC Studio ATLAS 3.5.1 — SIGNAL STABILITY & PERFORMANCE (`engineering/atlas-native-complete`)

- **Rama**: `engineering/atlas-native-complete` (protegidas intactas: `main`=`6c5fec6d`, `baseline-3.0.1`=`6c5fec6d`, `audit/3.1.0`=`e50e256d`).
- **Candidatos previos preservados**:
  - `3.2.1`: Run `46434526998`, EXE SHA-256 `F34DEF7C2453D1560D7D09DBBEC7CD09019715D9FF0E8F0DE87DFD3BA7E3853C`.
  - `3.2.2`: Run `46447032508`, EXE SHA-256 `F746A49D569C5445C0601CC84CC2EE407CED86FC5D885EAFC07DEF1A5963C2DC`.
  - `3.2.3`: Run `46473865344`, EXE SHA-256 `83C624E896BCE9FEACB27924F8FB236D1A34EF78EDBB8D5A426357F24CAE4549`.
  - `3.2.4`: Run `46499511640`, EXE SHA-256 `F70C419E17CFA3EC7DC47D2EB8B2DB8AE73E2F07679B017EC566FAFC04D68749`.
  - `3.3.0`: Run `46512923296`, EXE SHA-256 `41AD03ECF28DDCDE5A4479122395917F5BF89E815D16084C08E62E7BC3ACCFBE`.
  - `3.4.0`: Run `46534821051`, EXE SHA-256 `D543D9D59C52CDB0BA530060F90BE05C830BB91DB8190EF3022F7A8FF8BAB250`.
  - `3.5.0`: Run `46548897938`, EXE SHA-256 `9F4EEC5146314B672B068AC92C7B511FCDA54F0F19376BE280AC4D745B31B4DF` (ZIP SHA-256 `42b0e464dba426ad935ddb0b8033b1dc3943626efc690990cd4b8e16470fe381`).
- **Candidato actual `3.5.1 — SIGNAL STABILITY & PERFORMANCE` (commit compilado `3acc988616e094c932aa1d9adca9b814c32d7594` / `3acc988`)**:
  - Run verde Windows x64: [`46568896720`](https://github.com/El-Merx/JMC_STUDIO/actions/runs/46568896720) (`15m14s`, 100 % verde — 16/16 pasos).
  - Artefacto instalador: `atlas-3.5.1-candidate-setup-46568896720` (ID `15449424989`, `684,079,609` bytes / `652.4 MiB`).
  - **ZIP SHA-256**: `4cf6c6f7656133cc2c7ab58c7f6969c7f97cb3a323160287e62793bc3e0dc6d8`.
  - **`JMC_Studio_ATLAS_3.5.1_Setup.exe` SHA-256**: `516D9D37479A61BA216BFA2E0986730CC59061E06FF4057AB18694D55FC117FB`.
  - Evidencias: `atlas-3.5.1-ci-evidence-46568896720` (ID `15450640924`, `11,351,524` bytes, ZIP SHA-256 `4743c373c58ebbd87f1a87074b59456794ac56078fe5b7feb39bd3bb5b880155`).
  - E2E real Electron `12/12 OK` a `1366×768` + inspección visual directa de las 4 capturas PNG (`e2e-351-home.png`, `e2e-351-record.png`, `e2e-351-edit-midi.png`, `e2e-351-mix.png`): `S01–S11` completos, reloj monotónico con catch-up Windows (`skippedTicks: 0`, `wsDroppedFrames: 0`), framing `JMCP`, AudioWorklet con preroll y crossfade, host VST3 C++17 con negociación de buses y `ProcessContext` real, MIDI nativo de primera clase (Play habilitado con 0 WAVs, clip MIDI visible en Edición), monitoreo vocal continuo `ON`/`AUTO`/`OFF` con latencia honesta separada, inspector oculto por defecto y exportación de diagnóstico técnico sanitizado (TXT + JSON).
- **Estado**: **GO PARA VALIDACIÓN PRIVADA** / **NO-GO PARA PRODUCCIÓN** (pendiente pruebas físicas con Roland SRX Piano 1, EZdrummer, Mantra, UMC1820, M-Vave SMK25, escalado DPI Windows y firma Authenticode).
