# HANDOFF — JMC Studio ATLAS 3.5.4 / Instalador 3.5.4.1 — INSTALLER RECOVERY (`engineering/atlas-native-complete`)

- **Rama**: `engineering/atlas-native-complete` (protegidas intactas: `main`=`6c5fec6d`, `baseline-3.0.1`=`6c5fec6d`, `audit/3.1.0`=`e50e256d`).
- **Respaldo previo**: tag local `backup/pre-354-unified-workflow` (`d8e7a5f`).
- **Candidatos previos preservados**:
  - `3.2.1`..`3.4.0`: Runs `46434526998`..`46534821051`.
  - `3.5.0`: Run `46548897938`, EXE SHA-256 `9F4EEC5146314B672B068AC92C7B511FCDA54F0F19376BE280AC4D745B31B4DF`.
  - `3.5.1` (Signal Stability): Run `46568896720`, EXE SHA-256 `516D9D37479A61BA216BFA2E0986730CC59061E06FF4057AB18694D55FC117FB`.
  - `3.5.2` (Flagship Glass UI): Run `46594180197`, EXE SHA-256 `6508F379295363B94780CF3F78C227CB1D0E22F90EC4F1F79D60417C2B9E9C67` (ZIP SHA-256 `55d5c2de54657e89b3210152d3867534bf6f0776ec0554bcb2abfd0b98122148`).
  - `3.5.3` (Field Fixes): Run `46674122327`, EXE SHA-256 `9CE3C4F6BD428C301A18626F7DD565D46C90EFDB3F2986F6601883E475F2C7A6` (ZIP SHA-256 `07a6d629f74e79414e76bae599afd760ae673d8d2e399d9b3e0e0f70477d8ea6`).
  - `3.5.4` (Unified Workflow): Run `46696494937`, EXE SHA-256 `7024AFCD872520F31990752AF713ABCC3DEBC5613F660DED692EB24B185C09AD` (ZIP SHA-256 `ced0ae59222257382636b642690640e4be33445a381452c9d446b670fa2fbf4e`).
- **Candidato actual `3.5.4.1 — INSTALLER RECOVERY & DEPLOYMENT INTEGRITY` (commit compilado `5fd9e54325f4f4044e2fc3b3cadfa0f37b057a6b` / `5fd9e54`)**:
  - Run verde Windows x64: [`46712013476`](https://github.com/El-Merx/JMC_STUDIO/actions/runs/46712013476) (**100 % verde — 18/18 pasos**).
  - Artefacto instalador: `atlas-3.5.4.1-candidate-setup-46712013476` (ID `15521249100`, `684,078,995` bytes / `652.4 MiB`).
  - **ZIP SHA-256**: `0dddb1ab7beaec449ee1b30c044f9f7559f25e4ee27d02bc0186f2209e78142e`.
  - **`JMC_Studio_ATLAS_3.5.4.1_Setup.exe` SHA-256**: `3ED97B2A0BCAFDA0B4D47DB779FEBE50B597323C1340736AD9C9C5239A2AD8D3`.
  - Evidencias: `atlas-3.5.4.1-ci-evidence-46712013476` (ID `15522918625`, `13,145,966` bytes, ZIP SHA-256 `f010b22a8b7529e47b927e10dce9fcd6f599c002cf7786221d09591b36abb99d`).
  - Verificación: Hotfix estrictamente limitado al instalador (0 archivos tocados en `JMC_Studio_ATLAS/`). Ventana Win32 inmediata en `Setup.exe`, corrección de crash sin consola (`[Console]::OutputEncoding`) y eliminación de `SW_HIDE`, asistente WinForms Flagship Glass en 3 etapas (logo JMC, progreso real archivo por archivo / Marquee + log en vivo, pantalla explícita `Finalizar` / `Ver registros`), y prueba real interactiva sin `--silent` (`setup-01-bootstrap.png`..`setup-05-upgrade-wizard.png`) + cero consolas visibles.
- **Estado**: **GO PARA VALIDACIÓN PRIVADA** / **NO-GO PARA PRODUCCIÓN** (pendiente validación física en el equipo Windows del propietario y firma Authenticode).
