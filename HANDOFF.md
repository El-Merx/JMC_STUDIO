# HANDOFF — JMC Studio ATLAS 3.5.3 — FIELD FIXES / MIDI & METRIC INTEGRITY (`engineering/atlas-native-complete`)

- **Rama**: `engineering/atlas-native-complete` (protegidas intactas: `main`=`6c5fec6d`, `baseline-3.0.1`=`6c5fec6d`, `audit/3.1.0`=`e50e256d`).
- **Respaldo previo**: tag local `backup/pre-353-field-fixes` (`7346bf0`).
- **Candidatos previos preservados**:
  - `3.2.1`..`3.4.0`: Runs `46434526998`..`46534821051`.
  - `3.5.0`: Run `46548897938`, EXE SHA-256 `9F4EEC5146314B672B068AC92C7B511FCDA54F0F19376BE280AC4D745B31B4DF`.
  - `3.5.1` (Signal Stability): Run `46568896720`, EXE SHA-256 `516D9D37479A61BA216BFA2E0986730CC59061E06FF4057AB18694D55FC117FB`.
  - `3.5.2` (Flagship Glass UI): Run `46594180197`, EXE SHA-256 `6508F379295363B94780CF3F78C227CB1D0E22F90EC4F1F79D60417C2B9E9C67` (ZIP SHA-256 `55d5c2de54657e89b3210152d3867534bf6f0776ec0554bcb2abfd0b98122148`).
- **Candidato actual `3.5.3 — FIELD FIXES / MIDI & METRIC INTEGRITY` (commit compilado `0676d4cd6810e1f131bab924dd9b64ffddbf11c0` / `0676d4c`)**:
  - Run verde Windows x64: [`46674122327`](https://github.com/El-Merx/JMC_STUDIO/actions/runs/46674122327) (**100 % verde — 16/16 pasos**).
  - Artefacto instalador: `atlas-3.5.3-candidate-setup-46674122327` (ID `15501534777`, `684,087,883` bytes / `652.4 MiB`).
  - **ZIP SHA-256**: `07a6d629f74e79414e76bae599afd760ae673d8d2e399d9b3e0e0f70477d8ea6`.
  - **`JMC_Studio_ATLAS_3.5.3_Setup.exe` SHA-256**: `9CE3C4F6BD428C301A18626F7DD565D46C90EFDB3F2986F6601883E475F2C7A6`.
  - Evidencias: `atlas-3.5.3-ci-evidence-46674122327` (ID `15501589373`, `12,331,125` bytes, ZIP SHA-256 `fad767caa6ec0d044fa2fa67c6492f02a73946db1f5c99ac16cc8492b9f967b7`).
  - Verificación: `F01` 7 botones visibles sin clipping en `1366×768` y `1024×600`, `F02` `AUTO/MANUAL` visible y mapa métrico `3/4 → 4/4` / `4/4→2/4→4/4` / `6/8` exacto, `F03` 3 pistas MIDI+VSTi simultáneas (Ch 1/2/10) + suma de buses multisalida en `host_core.h`, `F04` apertura automática de GUI nativa al insertar, `F05` continuidad natural de colas tras Note Off y CC64.
- **Estado**: **GO PARA VALIDACIÓN PRIVADA** / **NO-GO PARA PRODUCCIÓN** (pendiente pruebas físicas con *Historia Negra* MIDI original, Roland SRX Piano 1, EZdrummer, bajo comercial, UMC1820, M-Vave SMK25, DPI 125%/150% y firma Authenticode).
