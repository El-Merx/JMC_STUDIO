# Procedimiento de Respaldo, Actualización y Recuperación — JMC Studio ATLAS 3.2.0

Este documento establece el protocolo verificable para respaldar datos reales antes de actualizar, ejecutar actualizaciones seguras desde **Beta 3.0.1** o **3.1.0**, y realizar rollback completo o recuperación de sesiones conforme a los apartados **20, 27 y 28**.

---

## 1. Puntos de Restauración en Repositorio Git

- **Rama estable protegida (`main`)**: `6c5fec6d085ee2b83b0957ce054db93564b61ae7` (Beta 3.0.1 + reparación NVENC). Intacta.
- **Rama de referencia (`baseline-3.0.1`)**: `6c5fec6d085ee2b83b0957ce054db93564b61ae7`. Intacta.
- **Base de ingeniería 3.1.0 (`audit/3.1.0`)**: `e50e256d1266325391c21eecd36e9e13531baed8`. Etiquetada localmente como `restore-point/audit-3.1.0-e50e256`.
- **Rama de integración consolidada 3.2.0**: `engineering/atlas-native-complete`.

---

## 2. Respaldo Verificable Previo en el Equipo Físico del Propietario (Antes de Actualizar)

Antes de ejecutar `JMC_Studio_ATLAS_3.2.0_Setup.exe` sobre el equipo de producción (HP Pavilion Gaming 15), ejecuta el respaldo externo verificable por SHA-256:

1. Cierra completamente **JMC Studio ATLAS** y verifica que no haya exportaciones ni separaciones de stems en curso.
2. Ejecuta [`Respaldar_Proyectos_ATLAS.cmd`](Respaldar_Proyectos_ATLAS.cmd) (incluido en el ZIP de instalación y en la raíz del proyecto) o desde PowerShell 5.1:
   ```powershell
   powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File .\Respaldar_Proyectos_ATLAS.ps1 -Destination "D:\Respaldos_ATLAS\Pre_3.2.0"
   ```
3. El script:
   - Comprueba que ningún proceso de ATLAS esté abierto.
   - Verifica espacio libre suficiente en la unidad de destino.
   - Copia íntegramente `%LOCALAPPDATA%\JMCStudioAtlas` (`Profile`, `IndexedDB`, proyectos, preferencias, temas, presets, `nvenc-compat.json`, `Library` y grabaciones administradas).
   - Calcula y compara el manifiesto SHA-256 antes, después y en la copia (`JMCStudioAtlas.sha256`), emitiendo `backup-info.json`.

---

## 3. Qué Protege Automáticamente el Instalador Durante la Actualización (`3.0.1` / `3.1.0` → `3.2.0`)

Cuando `JMC_Studio_ATLAS_3.2.0_Setup.exe` detecta una instalación previa registrada en `HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\JMCStudioAtlas`:

1. Verifica `SHA256_FUENTE.txt` y `SHA256_SCRIPTS.txt` sobre todos los archivos extraídos antes de tocar el sistema.
2. Verifica que el espacio libre cubra la nueva versión más el respaldo completo de binarios y perfil.
3. Crea un directorio de respaldo transaccional `<CarpetaPadre>\.atlas-backup-<fecha>-<id>\`:
   - `data-snapshot\` + `data-snapshot.sha256`: copia verificada bit a bit de `%LOCALAPPDATA%\JMCStudioAtlas`.
   - `program\` + `program.sha256`: binarios exactos de la versión anterior (`3.0.1` o `3.1.0`).
   - `shortcuts\` y `restore.json`: accesos directos y entradas de registro exactas de la versión anterior.
4. Registra la ruta del respaldo activo en `%LOCALAPPDATA%\JMCStudioAtlas\ultimo-respaldo.txt`.
5. Si ocurre cualquier fallo o interrupción durante el despliegue, el bloque `catch` revierte automáticamente los movimientos de carpetas, accesos directos y registro, dejando intacta la instalación previa.

---

## 4. Procedimiento de Rollback a la Versión Anterior (`Restaurar_Beta_Anterior.cmd`)

Si deseas volver a la versión anterior tras actualizar:

1. Cierra JMC Studio ATLAS.
2. Haz doble clic en `Restaurar_Beta_Anterior.cmd` dentro de la carpeta instalada (`%LOCALAPPDATA%\Programs\JMC Studio ATLAS\Restaurar_Beta_Anterior.cmd`) o dentro de la carpeta `.atlas-backup-*`.
3. Selecciona:
   - **Restaurar programa anterior (`Sí`)**: Apartará los binarios `3.2.0` en `programa-posterior-<id>` y restaurará los binarios anteriores verificados por `program.sha256`.
   - **Restaurar perfil anterior (`Sí` / `No`)**:
     - Si eliges **`No`**, conservarás el perfil actual con todas las sesiones nuevas o editadas.
     - Si eliges **`Sí`**, restaurará el snapshot exacto previo a la actualización (`data-snapshot.sha256`) **SIN BORRAR tus sesiones nuevas**, las cuales quedan resguardadas íntegras en `%LOCALAPPDATA%\JMCStudioAtlas-post-rollback-<id>`.

En modo desatendido / línea de comandos:
```powershell
powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File "<ruta-backup>\Restaurar_Beta_Anterior.ps1" -Silent -RestoreProfile
```

---

## 5. Recuperación Ante Cierres Inesperados de Sesión y Medios Faltantes

1. **Autoguardado y Recuperación de Sesión (`RecoveryPanel` + `SQLite Journal`)**:
   - ATLAS guarda instantáneas automáticas cada 15 segundos de inactividad de transporte (en anillo doble `latest` / `previous` en IndexedDB `jmc_recovery_v1` y en el diario transaccional `journal_entries` de SQLite WAL).
   - Al reabrir tras un cierre abrupto, el autoguardado permanece en pausa preventiva hasta que el usuario elija **Restaurar instantánea** o **Continuar sin recuperar**, evitando sobrescribir la copia de emergencia.
2. ** Historial de Versiones y Paquetes Portables (`.jmcp`)**:
   - Desde la **Biblioteca de Proyectos**, cualquier sesión puede exportarse a un archivo autónomo `.jmcp` (ZIP con manifiesto SHA-256 de todos sus medios) o restaurarse a una versión previa guardada en `project_versions`.
3. **Relocalización de Medios Faltantes**:
   - Si un archivo multimedia referenciado en disco fue movido, el verificador de integridad (`Verificar integridad`) identifica el hash SHA-256 esperado y permite relocalizar el archivo sin perder clips, automatizaciones, cadenas FX ni ajustes de mezcla.
