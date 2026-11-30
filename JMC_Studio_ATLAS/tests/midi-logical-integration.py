"""Exercise five full-length logical tracks with 24 channel routes using a simulated synth."""
import sys, pathlib, tempfile, json, importlib.util
from unittest.mock import patch
import numpy as np, soundfile as sf
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[1]/'server'))
import music
spec=importlib.util.spec_from_file_location('midi_test',pathlib.Path(__file__).with_name('midi-large.test.py'))
mod=importlib.util.module_from_spec(spec);spec.loader.exec_module(mod)
with tempfile.TemporaryDirectory() as tmp:
    job=pathlib.Path(tmp);mod.guitar_pro_like(216).save(job/'input.mid')
    def render(args,**kw):
        dest=args[args.index('-F')+1];idx=int(pathlib.Path(dest).stem.split('-')[1]);t=np.arange(22050,dtype=np.float32)/music.RATE;v=np.sin(t*2*np.pi*(100+idx))*0.02
        sf.write(dest,np.column_stack((v,v*.7)),music.RATE,subtype='FLOAT')
    with patch.object(music,'synth_assets',return_value=(job/'fake',job/'fake.sf2')),patch.object(music.subprocess,'run',side_effect=render):music.render_midi(job,job)
    result=json.loads((job/'result.json').read_text());assert result['memoryMode']=='stereo';assert len(result['parts'])==5;assert result['estimatedBytes']<2*1024**3
    guide=sf.info(job/'guide.wav');assert guide.channels==2 and 216<guide.duration<220
    for part in result['parts']:
        info=sf.info(job/(part['key']+'.wav'));assert info.channels==2 and info.frames==guide.frames and info.samplerate==44100 and info.subtype=='PCM_16'
    print('PASS:',len(result['parts']),'stereo tracks + 1 stereo guide;',guide.duration,'s;',result['estimatedBytes']/1024**3,'GiB estimated;',sum(p.stat().st_size for p in job.glob('*.wav'))/1024**2,'MiB WAVs')
