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

def parse_args(argv):
    import argparse
    parser = argparse.ArgumentParser(description='JMC Studio ATLAS local stem separation')
    parser.add_argument('directory', type=Path)
    parser.add_argument('profile', type=str)
    parser.add_argument('cache', type=Path)
    parser.add_argument('--device', choices=['cpu', 'cuda'], default='cpu')
    parser.add_argument('--segment', type=float, default=None)
    parser.add_argument('--shifts', type=int, default=1)
    return parser.parse_args(argv)

def resolve_runtime_device(torch, requested_device, requested_segment, requested_shifts):
    eff_device = requested_device
    eff_segment = requested_segment
    eff_shifts = max(1, int(requested_shifts or 1))
    if eff_device == 'cuda':
        if not torch.cuda.is_available():
            print('CUDA no disponible en PyTorch; usando CPU seguro.', flush=True)
            eff_device = 'cpu'
        else:
            try:
                vram_mb = torch.cuda.get_device_properties(0).total_memory / (1024 * 1024)
            except Exception:
                vram_mb = 0
            if vram_mb <= 3500:
                eff_segment = min(7.0, eff_segment) if eff_segment is not None else 7.0
                eff_shifts = 1
                print(f'Guardia VRAM activa ({vram_mb:.0f} MB <= 3500 MB): segmentación segura {eff_segment:.0f}s, shifts=1.', flush=True)
            elif eff_segment is None:
                eff_segment = 10.0
    if eff_segment is None:
        eff_segment = 7.0
    return eff_device, eff_segment, eff_shifts

def main():
    import inspect
    args = parse_args(sys.argv[1:])
    directory, profile, cache = args.directory, args.profile, args.cache
    if profile not in PROFILES: raise ValueError('Motor no reconocido')
    import torch
    import torchaudio
    eff_device, eff_segment, eff_shifts = resolve_runtime_device(torch, args.device, args.segment, args.shifts)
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
        print(f'Cargando {name} ({eff_device}, seg={eff_segment:.0f}s, shifts={eff_shifts})',flush=True)
        with DemucsSession(model=name,device=eff_device,cache_dir=cache/'demucs-models') as session:
            print('Separando con Demucs',flush=True)
            infer_kwargs={'sample_rate':44100}
            try:
                sig=inspect.signature(session.infer)
                if 'segment' in sig.parameters: infer_kwargs['segment']=eff_segment
                if 'shifts' in sig.parameters: infer_kwargs['shifts']=eff_shifts
            except Exception:
                pass
            mixture,mapping=session.infer(x,**infer_kwargs)
            stems={k:aligned(mapping[k].detach().cpu().T.contiguous().numpy(),len(signal)) for k in wanted}
    else:
        from bs_roformer.inference import proc_folder
        slug='roformer-model-bs-roformer-sw-by-jarredou' if profile=='roformer6' else 'roformer-model-bs-roformer-mvsep-mega-53-stems'
        inp=directory/'roformer_input'; out=directory/'roformer_output'; inp.mkdir(); out.mkdir()
        sf.write(inp/'song.wav',signal,rate,subtype='FLOAT')
        print(f'Cargando {slug} ({eff_device}); la primera vez descarga el modelo.',flush=True)
        proc_folder(['--model',slug,'--models_dir',str(cache/'roformer-models'),'--input_folder',str(inp),'--store_dir',str(out),'--device',eff_device,'--output_format','wav_float32'])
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
