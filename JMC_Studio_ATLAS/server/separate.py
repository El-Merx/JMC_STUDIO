"""Local inference. Only canonical non-overlapping groups are exported; Other is residual."""
import sys
from pathlib import Path
import numpy as np
import soundfile as sf

PROFILES = {
    'demucs4': ['vocals','drums','bass'],
    'demucs6': ['vocals','drums','bass','guitar','piano'],
    'roformer6': ['vocals','drums','bass','guitar','piano'],
    'mega7': ['vocals','drums','bass','guitar','piano','wind'],
    'wind': ['wind'], 'trumpet': ['trumpet'], 'saxophone': ['saxophone'], 'trombone': ['trombone'],
}

def aligned(x, length):
    if abs(len(x)-length)>1:
        raise RuntimeError('El modelo devolvió una duración inesperada. No se importaron pistas.')
    if len(x)<length: x=np.pad(x,((0,length-len(x)),(0,0)))
    return x[:length]

def write_stems(directory, signal, rate, stems):
    residual=signal.copy()
    for name,x in stems.items():
        if x.shape!=signal.shape or not np.isfinite(x).all(): raise RuntimeError('Salida inválida: '+name)
        residual-=x
    stems['other']=residual
    peak=max(float(np.max(np.abs(x))) for x in stems.values())
    if not np.isfinite(peak): raise RuntimeError('Salida no finita')
    gain=min(1., .99/max(peak,1e-8))
    for name,x in stems.items():
        sf.write(directory/(name+'.wav'),x*gain,rate,subtype='PCM_24')
    print(f'Listo. Ganancia común: {gain:.5f}',flush=True)

def main():
    directory, profile, cache=Path(sys.argv[1]),sys.argv[2],Path(sys.argv[3])
    if profile not in PROFILES: raise ValueError('Motor no reconocido')
    import torch
    import torchaudio
    audio, rate=sf.read(directory/'input.wav',dtype='float32',always_2d=True)
    if len(audio)==0 or not np.isfinite(audio).all(): raise ValueError('Audio vacío o inválido')
    if audio.shape[1]==1: audio=np.repeat(audio,2,axis=1)
    if audio.shape[1]!=2: raise ValueError('Audio no estéreo')
    x=torch.from_numpy(audio.T.copy())
    if rate!=44100: x=torchaudio.functional.resample(x,rate,44100)
    signal=x.T.contiguous().numpy(); rate=44100
    wanted=PROFILES[profile]
    if profile.startswith('demucs'):
        from demucs_infer import DemucsSession
        name='htdemucs_6s' if profile=='demucs6' else 'htdemucs'
        print('Cargando '+name,flush=True)
        with DemucsSession(model=name,device='cpu',cache_dir=cache/'demucs-models') as session:
            print('Separando con Demucs',flush=True)
            mixture,mapping=session.infer(x,sample_rate=44100)
            stems={k:aligned(mapping[k].detach().cpu().T.contiguous().numpy(),len(signal)) for k in wanted}
    else:
        from bs_roformer.inference import proc_folder
        slug='roformer-model-bs-roformer-sw-by-jarredou' if profile=='roformer6' else 'roformer-model-bs-roformer-mvsep-mega-53-stems'
        inp=directory/'roformer_input'; out=directory/'roformer_output'; inp.mkdir(); out.mkdir()
        sf.write(inp/'song.wav',signal,rate,subtype='FLOAT')
        print('Cargando '+slug+'; la primera vez descarga el modelo.',flush=True)
        proc_folder(['--model',slug,'--models_dir',str(cache/'roformer-models'),'--input_folder',str(inp),'--store_dir',str(out),'--device','cpu','--output_format','wav_float32'])
        stems={}
        for key in wanted:
            aliases=('vocals','vocal') if key=='vocals' else (key,)
            p=next((out/('song_'+a+'.wav') for a in aliases if (out/('song_'+a+'.wav')).is_file()),None)
            if p is None: raise RuntimeError('El modelo no entregó la categoría '+key)
            value,sr=sf.read(p,dtype='float32',always_2d=True)
            if sr!=rate or value.shape[1]!=2: raise RuntimeError('Formato inesperado en '+key)
            stems[key]=aligned(value,len(signal))
        # No sum of overlapping Mega classes (wind/brass/trumpet etc.).
        import shutil
        shutil.rmtree(inp); shutil.rmtree(out)
    write_stems(directory,signal,rate,stems)

if __name__=='__main__': main()
