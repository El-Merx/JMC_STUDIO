"""CI-only deployable payload. No JS source/dev toolchain ships in the installed app."""
import argparse, hashlib, json, pathlib, shutil, zipfile
ROOT=pathlib.Path(__file__).resolve().parents[1]
APP=ROOT/'JMC_Studio_ATLAS'
OUT=ROOT/'.ci-output'

def sha(p):
    with p.open('rb') as f:return hashlib.file_digest(f,'sha256').hexdigest()

def manifest(d):
    return ''.join(f'{sha(p)}  {p.relative_to(d).as_posix()}\n' for p in sorted(d.rglob('*')) if p.is_file())

def main():
    parser=argparse.ArgumentParser();parser.add_argument('--commit',required=True);a=parser.parse_args()
    import re
    if not re.fullmatch(r'[0-9a-f]{40}',a.commit):raise SystemExit('Commit inválido')
    stage=OUT/'payload';dest=stage/'JMC_Studio_ATLAS'
    if stage.exists():raise SystemExit('Staging must be empty')
    dest.mkdir(parents=True)
    for d in ('dist','desktop','public','server','native/licenses'):
        shutil.copytree(APP/d,dest/d,ignore=shutil.ignore_patterns('__pycache__','*.pyc'))
    (dest/'native/bin').mkdir(parents=True);shutil.copy2(APP/'native/bin/jmc-native-core.exe',dest/'native/bin/jmc-native-core.exe')
    (dest/'scripts').mkdir();
    for n in ('Uninstall.ps1','MusicConfig.ps1','Diagnostico.ps1'):
        shutil.copy2(APP/'scripts'/n,dest/'scripts'/n)
    for n in ('Configurar_Musica_ATLAS.cmd','Diagnostico_JMC.cmd'):
        shutil.copy2(APP/n,dest/n)
    shutil.copytree(OUT/'runtime',dest/'runtime')
    shutil.copy2(OUT/'runtime-verified.json',dest/'runtime-verified.json')
    metadata={'name':'jmc-studio-atlas','version':'3.1.0','private':True,'type':'module'}
    (dest/'package.json').write_text(json.dumps(metadata)+'\n',encoding='utf8')
    build={'version':'3.1.0','commit':a.commit,'precompiled':True,'platform':'windows-x64'}
    (dest/'build-info.json').write_text(json.dumps(build)+'\n',encoding='utf8')
    for n in ('Instalar_ATLAS.ps1','Restaurar_Beta_Anterior.ps1','Restaurar_Beta_Anterior.cmd','Snapshot.ps1'):
        shutil.copy2(ROOT/n,stage/n)
    (stage/'SHA256_FUENTE.txt').write_text(manifest(dest),encoding='utf8')
    # Zip deterministic ordering and timestamps; executable hashes are verified again at deploy.
    zpath=ROOT/'constructor_setup/payload.zip'
    with zipfile.ZipFile(zpath,'w',compression=zipfile.ZIP_DEFLATED,compresslevel=5,allowZip64=True) as z:
        for p in sorted(stage.rglob('*')):
            if p.is_file():
                info=zipfile.ZipInfo(p.relative_to(stage).as_posix(),(2020,1,1,0,0,0));info.compress_type=zipfile.ZIP_DEFLATED
                with p.open('rb') as inp,z.open(info,'w',force_zip64=True) as out:shutil.copyfileobj(inp,out,1024*1024)
    print('Payload SHA256',sha(zpath),'files',len(list(dest.rglob('*'))))
if __name__=='__main__':main()
