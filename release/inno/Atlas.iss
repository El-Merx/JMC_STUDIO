; ATLAS Hybrid Native Core: Inno wizard front-end.
; The inner deployment executable owns all installed files, shortcuts,
; registration, verified manifests, transaction rollback and user data.
; Inno must never write into or register a second uninstaller for that tree.
#ifndef AtlasVersion
  #define AtlasVersion "4.1.8"
#endif
#ifndef AtlasCore
  #error Specify /DAtlasCore=absolute-path-to-verified-deployment-executable
#endif
#ifndef AtlasOutput
  #error Specify /DAtlasOutput=absolute-output-directory
#endif
#ifndef AtlasName
  #define AtlasName "JMC_Studio_ATLAS_" + AtlasVersion + "_Setup"
#endif

[Setup]
AppId={{D5F3F535-CCF6-49D4-9B83-5CE9C71F694C}
AppName=JMC Studio ATLAS
AppVersion={#AtlasVersion}
AppPublisher=JMC Studio
DefaultDirName={code:DefaultAtlasDir}
UsePreviousAppDir=no
DisableDirPage=no
DisableProgramGroupPage=yes
CreateAppDir=no
Uninstallable=no
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
MinVersion=10.0
WizardStyle=modern
DisableWelcomePage=no
CloseApplications=no
RestartApplications=no
AllowCancelDuringInstall=no
SetupLogging=yes
OutputDir={#AtlasOutput}
OutputBaseFilename={#AtlasName}
SetupIconFile=..\..\JMC_Studio_ATLAS\desktop\JMC.ico
Compression=lzma2/fast
SolidCompression=no

[Languages]
Name: "spanish"; MessagesFile: "compiler:Languages\Spanish.isl"

[Files]
Source: "{#AtlasCore}"; DestDir: "{tmp}"; DestName: "atlas-deploy.exe"; Flags: dontcopy nocompression

[Code]
var
  TargetPage: TInputDirWizardPage;
  ModePage: TInputOptionWizardPage;
  UpgradeDir: String;
  RunningDeploy: Boolean;
  Deployed: Boolean;

function DefaultAtlasDir(Param: String): String;
begin
  Result := ExpandConstant('{localappdata}\Programs\JMC Studio ATLAS');
  RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\JMCStudioAtlas', 'InstallLocation', Result);
  if Result = '' then
    Result := ExpandConstant('{localappdata}\Programs\JMC Studio ATLAS');
end;

procedure InitializeWizard;
var
  Mode: String;
begin
  UpgradeDir := '';
  RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\JMCStudioAtlas', 'InstallLocation', UpgradeDir);
  { Custom page rather than Inno-managed app directory: the core owns the tree. }
  TargetPage := CreateInputDirPage(wpWelcome, 'Ubicación de instalación',
    'Selecciona la carpeta del estudio',
    'Los proyectos y las configuraciones se conservan por separado.',
    False, '');
  TargetPage.Add('Carpeta del programa:');
  if UpgradeDir <> '' then begin
    TargetPage.Values[0] := UpgradeDir;
    TargetPage.Edits[0].Enabled := False;
    TargetPage.Buttons[0].Enabled := False;
  end else
    TargetPage.Values[0] := ExpandConstant('{param:DIR|{localappdata}\Programs\JMC Studio ATLAS}');
  ModePage := CreateInputOptionPage(TargetPage.ID, 'Modalidad de instalación',
    'Selecciona los componentes',
    'Completa incluye compatibilidad NVENC, plugins de referencia y herramientas SMART.',
    True, False);
  ModePage.Add('Completa (recomendada)');
  ModePage.Add('Esencial');
  Mode := Lowercase(ExpandConstant('{param:ATLASMODE|complete}'));
  if Mode = 'essential' then ModePage.SelectedValueIndex := 1
  else ModePage.SelectedValueIndex := 0;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
begin
  Result := True;
  if CurPageID = TargetPage.ID then begin
    if (Trim(TargetPage.Values[0]) = '') or (Pos('"', TargetPage.Values[0]) <> 0) then begin
      MsgBox('Selecciona una carpeta válida.', mbError, MB_OK);
      Result := False;
    end;
  end;
end;

function UpdateReadyMemo(Space, NewLine, MemoUserInfoInfo, MemoDirInfo,
  MemoTypeInfo, MemoComponentsInfo, MemoGroupInfo, MemoTasksInfo: String): String;
begin
  Result := 'Carpeta:' + NewLine + Space + TargetPage.Values[0] + NewLine + NewLine +
    'Modalidad:' + NewLine + Space + 'Completa' + NewLine;
  if ModePage.SelectedValueIndex = 1 then
    Result := 'Carpeta:' + NewLine + Space + TargetPage.Values[0] + NewLine + NewLine + 'Modalidad: Esencial';
  if UpgradeDir <> '' then
    Result := Result + NewLine + NewLine + 'Actualización con respaldo y restauración verificada.';
end;

procedure CancelButtonClick(CurPageID: Integer; var Cancel, Confirm: Boolean);
begin
  if RunningDeploy then begin
    Cancel := False;
    Confirm := False;
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Params, Target, Staging, Mode: String;
  ExitCode: Integer;
begin
  Result := '';
  NeedsRestart := False;
  if Deployed then Exit;
  Target := TargetPage.Values[0];
  if UpgradeDir <> '' then Target := UpgradeDir;
  Staging := ExpandConstant('{param:ATLASSTAGING|}');
  if (Target = '') or (Pos('"', Target) <> 0) or (Pos('"', Staging) <> 0) then begin
    Result := 'Ruta de instalación o preparación inválida.';
    Exit;
  end;
  if ModePage.SelectedValueIndex = 1 then Mode := 'essential'
  else Mode := 'complete';
  Params := '--silent --mode=' + Mode + ' "--target=' + Target + '"';
  if Staging <> '' then Params := Params + ' "--staging=' + Staging + '"';
  RunningDeploy := True;
  try
    ExtractTemporaryFile('atlas-deploy.exe');
    Log('Executing verified ATLAS transaction core.');
    if not Exec(ExpandConstant('{tmp}\atlas-deploy.exe'), Params, ExpandConstant('{tmp}'),
      SW_HIDE, ewWaitUntilTerminated, ExitCode) then begin
      Result := 'No se pudo iniciar el componente de instalación: ' + SysErrorMessage(ExitCode);
    end else if ExitCode <> 0 then begin
      Result := 'La instalación no pudo completarse (código ' + IntToStr(ExitCode) +
        '). Consulta JMCStudioAtlas-SetupLogs en AppData local.';
    end else begin
      Deployed := True;
      Log('ATLAS transaction completed successfully.');
    end;
  finally
    RunningDeploy := False;
  end;
end;
