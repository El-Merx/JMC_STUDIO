# HANDOFF — JMC Studio ATLAS 3.5.4 — UNIFIED WORKFLOW & AUDIO INTEGRITY (`engineering/atlas-native-complete`)

- **Rama**: `engineering/atlas-native-complete` (protegidas intactas: `main`=`6c5fec6d`, `baseline-3.0.1`=`6c5fec6d`, `audit/3.1.0`=`e50e256d`).
- **Respaldo previo**: tag local `backup/pre-354-unified-workflow` (`d8e7a5f`).
- **Candidatos previos preservados**:
  - `3.2.1`..`3.4.0`: Runs `46434526998`..`46534821051`.
  - `3.5.0`: Run `46548897938`, EXE SHA-256 `9F4EEC5146314B672B068AC92C7B511FCDA54F0F19376BE280AC4D745B31B4DF`.
  - `3.5.1` (Signal Stability): Run `46568896720`, EXE SHA-256 `516D9D37479A61BA216BFA2E0986730CC59061E06FF4057AB18694D55FC117FB`.
  - `3.5.2` (Flagship Glass UI): Run `46594180197`, EXE SHA-256 `6508F379295363B94780CF3F78C227CB1D0E22F90EC4F1F79D60417C2B9E9C67` (ZIP SHA-256 `55d5c2de54657e89b3210152d3867534bf6f0776ec0554bcb2abfd0b98122148`).
  - `3.5.3` (Field Fixes): Run `46674122327`, EXE SHA-256 `9CE3C4F6BD428C301A18626F7DD565D46C90EFDB3F2986F6601883E475F2C7A6` (ZIP SHA-256 `07a6d629f74e79414e76bae599afd760ae673d8d2e399d9b3e0e0f70477d8ea6`).
- **Candidato actual `3.5.4 — UNIFIED WORKFLOW & AUDIO INTEGRITY` (commit compilado `310114ac1540aab7f7b26943f6081da66e9e4941` / `310114a`)**:
  - Run verde Windows x64: [`46696494937`](https://github.com/El-Merx/JMC_STUDIO/actions/runs/46696494937) (**100 % verde — 17/17 pasos**).
  - Artefacto instalador: `atlas-3.5.4-candidate-setup-46696494937` (ID `15515435482`, `684,067,900` bytes / `652.4 MiB`).
  - **ZIP SHA-256**: `ced0ae59222257382636b642690640e4be33445a381452c9d446b670fa2fbf4e`.
  - **`JMC_Studio_ATLAS_3.5.4_Setup.exe` SHA-256**: `7024AFCD872520F31990752AF713ABCC3DEBC5613F660DED692EB24B185C09AD`.
  - Evidencias: `atlas-3.5.4-ci-evidence-46696494937` (ID `15515545222`, `13,014,438` bytes, ZIP SHA-256 `083f65f4767ebd369a771d4d0afaa6f92125130f012b7b71658b09f2509da366`).
  - Verificación: `U01–U10` implementados y verificados en CI (4 pistas MIDI+VSTi atómicas, canal de salida + drumMap no destructivo, bus `VIENTOS` real sin fuga a Master, tap digital VSTi, menú contextual de pista, Inspector VSTi inline en Estudio, JMC Browser Drag & Drop en Mezcla/Estudio/Grabación, Setup GUI `-H=windowsgui` sin ventana PowerShell, splash 3.5.4 por tema desde frame 1).
- **Estado**: **GO PARA VALIDACIÓN PRIVADA** / **NO-GO PARA PRODUCCIÓN** (pendiente pruebas físicas con Behringer UMC1820 ASIO, entradas mono 1/2, *Historia Negra* MIDI original, Roland SRX Piano 1, EZdrummer, EZbass, vientos comerciales, M-Vave SMK25, DPI 125%/150% y firma Authenticode).
