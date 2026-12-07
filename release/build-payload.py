"""CI-only deployable payload for JMC Studio ATLAS 4.1.4. No JS source/dev toolchain ships in the installed app."""
import argparse, hashlib, json, pathlib, re, shutil, zipfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
APP = ROOT / 'JMC_Studio_ATLAS'
OUT = ROOT / '.ci-output'
VERSION = '4.1.4'


def sha(p: pathlib.Path) -> str:
    with p.open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def manifest(d: pathlib.Path) -> str:
    return ''.join(
        f'{sha(p)}  {p.relative_to(d).as_posix()}\n'
        for p in sorted(d.rglob('*'))
        if p.is_file()
    )


def manifest_files(base: pathlib.Path, names: tuple[str, ...]) -> str:
    return ''.join(f'{sha(base / n)}  {n}\n' for n in sorted(names) if (base / n).is_file())


def write_deterministic_zip(src_dir: pathlib.Path, zip_path: pathlib.Path) -> None:
    zip_path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(zip_path, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=5, allowZip64=True) as z:
        for p in sorted(src_dir.rglob('*')):
            if p.is_file():
                info = zipfile.ZipInfo(p.relative_to(src_dir).as_posix(), (2020, 1, 1, 0, 0, 0))
                info.compress_type = zipfile.ZIP_DEFLATED
                with p.open('rb') as inp, z.open(info, 'w', force_zip64=True) as out:
                    shutil.copyfileobj(inp, out, 1024 * 1024)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--commit', required=True)
    a = parser.parse_args()
    if not re.fullmatch(r'[0-9a-f]{40}', a.commit):
        raise SystemExit('Commit invalido')
    stage = OUT / 'payload'
    dest = stage / 'JMC_Studio_ATLAS'
    if stage.exists():
        raise SystemExit('Staging must be empty')
    dest.mkdir(parents=True)

    for d in ('dist', 'desktop', 'public', 'server', 'native/licenses'):
        shutil.copytree(APP / d, dest / d, ignore=shutil.ignore_patterns('__pycache__', '*.pyc'))

    # Copy MIT VST3 SDK license notice when vendored
    vst_license = APP / 'native/vst3/pluginterfaces/LICENSE.txt'
    if vst_license.is_file():
        shutil.copy2(vst_license, dest / 'native/licenses/VST3-PLUGINTERFACES-MIT-LICENSE.txt')

    # Copy precompiled native binaries (Go core + Unified C++ Audio Engine + VST3 Scanner + legacy compat)
    (dest / 'native/bin').mkdir(parents=True, exist_ok=True)
    for exe in (
        'jmc-native-core.exe',
        'jmc-audio-engine.exe',
        'jmc-vst3-scanner.exe',
        'jmc-vst3-unified-test.exe',
        'jmc-signal-engine.exe',
        'jmc-vst3-host.exe',
    ):
        src_exe = APP / 'native/bin' / exe
        if exe in ('jmc-native-core.exe', 'jmc-audio-engine.exe', 'jmc-vst3-scanner.exe', 'jmc-vst3-host.exe', 'jmc-vst3-unified-test.exe') and not src_exe.is_file():
            raise SystemExit(f'Missing required native binary: {src_exe}')
        if src_exe.is_file():
            shutil.copy2(src_exe, dest / 'native/bin' / exe)

    # Ship the MIT reference plugins used to verify the installed host.
    bundles_src = APP / 'native/vst3/bundles'
    for bundle in ('JMC_Reference_PolySynth.vst3', 'JMC_Reference_ChannelFX.vst3'):
        if not (bundles_src / bundle).is_dir():
            raise SystemExit(f'Missing required reference VST3 bundle: {bundle}')
    if bundles_src.is_dir():
        bundles_dst = dest / 'native/vst3/bundles'
        bundles_dst.mkdir(parents=True, exist_ok=True)
        for bundle in sorted(bundles_src.iterdir()):
            if 'Fault' in bundle.name or 'fault' in bundle.name:
                continue
            if bundle.is_dir() and bundle.name.lower().endswith('.vst3'):
                shutil.copytree(bundle, bundles_dst / bundle.name)

    (dest / 'scripts').mkdir(exist_ok=True)
    for n in ('Uninstall.ps1', 'MusicConfig.ps1', 'Diagnostico.ps1', 'certify-atlas-physical.mjs'):
        if (APP / 'scripts' / n).is_file():
            shutil.copy2(APP / 'scripts' / n, dest / 'scripts' / n)
    for n in ('Configurar_Musica_ATLAS.cmd', 'Diagnostico_JMC.cmd', 'Diagnostico_ATLAS.cmd'):
        if (APP / n).is_file():
            shutil.copy2(APP / n, dest / n)

    shutil.copytree(OUT / 'runtime', dest / 'runtime')
    shutil.copy2(OUT / 'runtime-verified.json', dest / 'runtime-verified.json')

    for doc_name in ('SBOM.cdx.json', 'LICENSES.md', 'RECOVERY.md'):
        doc_path = ROOT / doc_name
        if doc_path.is_file():
            shutil.copy2(doc_path, dest / doc_name)

    metadata = {'name': 'jmc-studio-atlas', 'version': VERSION, 'private': True, 'type': 'module'}
    (dest / 'package.json').write_text(json.dumps(metadata) + '\n', encoding='utf8')
    build = {'version': VERSION, 'commit': a.commit, 'precompiled': True, 'platform': 'windows-x64'}
    (dest / 'build-info.json').write_text(json.dumps(build) + '\n', encoding='utf8')
    if (APP / 'version.json').is_file():
        shutil.copy2(APP / 'version.json', dest / 'version.json')

    root_scripts = (
        'Instalar_ATLAS.ps1',
        'Restaurar_Beta_Anterior.ps1',
        'Restaurar_Beta_Anterior.cmd',
        'Snapshot.ps1',
        'Respaldar_Proyectos_ATLAS.ps1',
        'Respaldar_Proyectos_ATLAS.cmd',
    )
    for n in root_scripts:
        if (ROOT / n).is_file():
            shutil.copy2(ROOT / n, stage / n)

    (stage / 'SHA256_FUENTE.txt').write_text(manifest(dest), encoding='utf8')
    (stage / 'SHA256_SCRIPTS.txt').write_text(manifest_files(stage, root_scripts), encoding='utf8')

    # 1. Embedded payload for Setup.exe
    zpath = ROOT / 'constructor_setup/payload.zip'
    write_deterministic_zip(stage, zpath)

    # 2. Standalone complete Windows x64 installation ZIP (Deliverable B)
    standalone_zip = OUT / f'JMC_Studio_ATLAS_{VERSION}_Windows_x64.zip'
    shutil.copy2(zpath, standalone_zip)

    file_count = sum(1 for p in dest.rglob('*') if p.is_file())
    print('Payload SHA256', sha(zpath), 'files', file_count)
    print('Standalone ZIP', standalone_zip, 'SHA256', sha(standalone_zip))


if __name__ == '__main__':
    main()
