"""Local beat analysis and MIDI rendering. First use may download dependencies/models; no network audio uploads."""
import sys, json, pathlib, math, hashlib, urllib.request, zipfile, shutil, subprocess, os
from statistics import median

FLUID_URL='https://github.com/FluidSynth/fluidsynth/releases/download/v2.6.3/fluidsynth-v2.6.3-win10-x64-cpp11.zip'
FLUID_HASH='5522023a247de0e7d27c7678733d5abe7a591ef3b5fa400a520b8b50e0ae3791'
SF_URL='https://raw.githubusercontent.com/mrbumpy409/GeneralUser-GS/97049183643d5fc5a9322a69c5b09efb667c6c3a/GeneralUser-GS.sf2'
RATE=44100
GM_FAMILIES=['Piano','Percusión cromática','Órgano','Guitarra','Bajo','Cuerdas','Conjunto','Metales','Vientos','Flautas','Sintetizador lead','Pads','Efectos','Étnico','Percusión','FX']
GM_SPECIAL={24:'Guitarra nylon',25:'Guitarra acústica',26:'Guitarra jazz',27:'Guitarra eléctrica',29:'Guitarra overdrive',30:'Guitarra distorsión',32:'Contrabajo',33:'Bajo eléctrico',34:'Bajo púa',35:'Bajo fretless',56:'Trompeta',57:'Trombón',58:'Tuba',59:'Trompeta con sordina',60:'Corno francés',61:'Metales',64:'Saxofón soprano',65:'Saxofón alto',66:'Saxofón tenor',67:'Saxofón barítono',68:'Oboe',71:'Clarinete',73:'Flauta'}

def download(url,target,limit,digest=None):
    temp=target.with_suffix(target.suffix+'.part'); h=hashlib.sha256(); count=0
    try:
        with urllib.request.urlopen(url,timeout=90) as response, temp.open('wb') as out:
            while data:=response.read(1024*1024):
                count+=len(data)
                if count>limit: raise ValueError('Descarga demasiado grande')
                h.update(data); out.write(data)
        if digest and h.hexdigest()!=digest: raise ValueError('Hash de FluidSynth incorrecto')
        temp.replace(target)
    finally: temp.unlink(missing_ok=True)

def synth_assets(cache):
    folder=cache/'midi-assets';folder.mkdir(exist_ok=True)
    custom=os.environ.get('JMC_FLUIDSYNTH'); sf_custom=os.environ.get('JMC_SOUNDFONT')
    if custom: synth=pathlib.Path(custom).resolve()
    elif os.name=='nt':
        base=folder/'fluid-2.6.3'; found=list(base.rglob('fluidsynth.exe')) if base.exists() else []
        if not found:
            print('Descargando FluidSynth portable oficial (2,6 MB)',flush=True)
            arc=folder/'fluid.zip';download(FLUID_URL,arc,20*1024**2,FLUID_HASH)
            base.mkdir(exist_ok=True)
            with zipfile.ZipFile(arc) as z:
                for item in z.infolist():
                    p=(base/item.filename).resolve()
                    if not p.is_relative_to(base.resolve()):raise ValueError('ZIP inválido')
                z.extractall(base)
            arc.unlink(); found=list(base.rglob('fluidsynth.exe'))
        if not found:raise ValueError('No encontré fluidsynth.exe')
        synth=found[0].resolve()
    else:
        found=shutil.which('fluidsynth')
        if not found: raise ValueError('Instala FluidSynth o define JMC_FLUIDSYNTH con su ruta.')
        synth=pathlib.Path(found)
    sf=pathlib.Path(sf_custom).resolve() if sf_custom else folder/'GeneralUser-GS.sf2'
    expected=os.environ.get('JMC_SOUNDFONT_SHA256','').lower()
    if expected and (len(expected)!=64 or any(c not in '0123456789abcdef' for c in expected)):raise ValueError('SHA-256 del SoundFont inválido')
    if not sf.exists() and not sf_custom:
        if not expected:raise ValueError('Configura JMC_SOUNDFONT con un SF2 local o JMC_SOUNDFONT_SHA256 con un hash independiente verificado.')
        print('Descargando GeneralUser GS (~31 MB)',flush=True);download(SF_URL,sf,60*1024**2,expected)
    if expected:
        with sf.open('rb') as f:
            if hashlib.file_digest(f,'sha256').hexdigest()!=expected:raise ValueError('SHA-256 del SoundFont no coincide')
    with sf.open('rb') as f: header=f.read(12)
    if header[:4]!=b'RIFF' or header[8:]!=b'sfbk':raise ValueError('El SoundFont no es un SF2 válido')
    return synth,sf

def midi_plan(midi):
    import mido
    if midi.type not in (0,1) or midi.ticks_per_beat<=0:raise ValueError('Usa MIDI tipo 0/1 con PPQ')
    events=[]; groups={}; note_routes=set(); final_tick=0
    for ti,track in enumerate(midi.tracks):
        tick=0; port=0
        for mi,msg in enumerate(track):
            tick+=msg.time; final_tick=max(final_tick,tick)
            if len(events)>=2000000:raise ValueError('El MIDI supera 2 millones de eventos. Exporta una sección más corta.')
            events.append((tick,ti,mi,msg))
            if msg.type=='midi_port':port=msg.port
            if msg.type=='note_on' and msg.velocity>0:
                note_routes.add((ti,port,msg.channel))
                # Type 1 contains logical tracks; type 0 multiplexes them by channel.
                key=(ti,None) if midi.type==1 else (ti,msg.channel)
                groups.setdefault(key,track.name or f'Pista {ti+1}')
    if not groups:raise ValueError('MIDI sin notas')
    print(f'MIDI tipo {midi.type}: {len(midi.tracks)} pistas físicas, {len(note_routes)} rutas pista/puerto/canal con notas, {len(groups)} pistas musicales para render.',flush=True)
    if len(groups)>64:raise ValueError(f'El MIDI contiene {len(groups)} pistas musicales; el máximo es 64.')
    events.sort(key=lambda x:x[:3]); ppq=midi.ticks_per_beat
    tempo_events={0:500000}; meters={0:(4,4)}
    for tick,ti,mi,msg in events:
        if msg.type=='set_tempo':tempo_events[tick]=msg.tempo
        if msg.type=='time_signature':
            if not 1<=msg.numerator<=64 or msg.denominator not in (1,2,4,8,16,32,64):raise ValueError('Compás MIDI fuera del rango admitido')
            meters[tick]=(msg.numerator,msg.denominator)
    if any(v<=0 or not 20<=60e6/v<=400 for v in tempo_events.values()):raise ValueError('Tempo MIDI fuera de rango (20–400 BPM)')
    tempo_changes=sorted(tempo_events.items()); idx=0; last=0; elapsed=0.; tempo=tempo_changes[0][1]
    def seconds(tick):
        nonlocal idx,last,elapsed,tempo
        while idx+1<len(tempo_changes) and tempo_changes[idx+1][0]<=tick:
            tt,nt=tempo_changes[idx+1];elapsed+=mido.tick2second(tt-last,ppq,tempo);last=tt;tempo=nt;idx+=1
        return elapsed+mido.tick2second(tick-last,ppq,tempo)
    # Bound before iterating a maliciously large tick sequence.
    duration=seconds(final_tick)
    if duration<=0 or duration>898 or final_tick//ppq>20000:raise ValueError('MIDI fuera del límite: hasta 14:58 de notas más cola de sonido (15 min de audio), 20.000 pulsos.')
    idx=0;last=0;elapsed=0.;tempo=tempo_changes[0][1]
    # A metric event starts a new bar; repeated identical events do not reset it.
    from fractions import Fraction
    changes=[]
    for tick,signature in sorted(meters.items()):
        if not changes or changes[-1][1]!=signature:changes.append((tick,signature))
    beats=[]; meter_beats=[]; bar=1
    for si,(start,(num,den)) in enumerate(changes):
        end=changes[si+1][0] if si+1<len(changes) else final_tick+1
        step=Fraction(ppq*4,den); tick=Fraction(start); beat=0
        while tick<end and tick<=final_tick:
            if len(beats)>=80000:raise ValueError('Mapa MIDI supera 80.000 pulsos métricos')
            beats.append(seconds(tick));meter_beats.append({'beat':beat,'numerator':num,'denominator':den,'bar':bar,'quarterBpm':60e6/tempo})
            beat+=1;tick+=step
            if beat==num:beat=0;bar+=1
        if beat:bar+=1
    meter=f'{changes[0][1][0]}/{changes[0][1][1]}' 
    bpm=60e6/tempo_events[0]
    if not 20<=bpm<=400 or any(not 20<=60e6/v<=400 for v in tempo_events.values()):raise ValueError('Tempo MIDI fuera de rango (20–400 BPM)')
    return groups,events,final_tick,duration,{'bpm':bpm,'confidence':1,'beatIntervalSec':60/bpm,'phaseOffsetSec':0,'beatTimesSec':beats,'meter':meter,'meterBeats':meter_beats,'downbeatsSec':[t for t,m in zip(beats,meter_beats) if m['beat']==0]}

def track_routes(midi):
    """Note-bearing (port, channel) pairs per track, excluding control-only tracks."""
    routes={}
    for ti,track in enumerate(midi.tracks):
        port=0; active=set()
        for msg in track:
            if msg.type=='midi_port':port=msg.port
            elif msg.type=='note_on' and msg.velocity>0:active.add((port,msg.channel))
        routes[ti]=active
    return routes

def split_midi(midi,events,group,end,routes=None):
    import mido
    ti,ch=group; routes=track_routes(midi) if routes is None else routes
    active={r for r in routes[ti] if ch is None or r[1]==ch}
    if len({port for port,_ in active})>1:
        raise ValueError('Una pista musical usa varios puertos MIDI. El render local aún no admite varios puertos dentro de una misma pista.')
    # Each output is a separate synthesizer instance. Preserve all channels on a
    # type-1 musical track, rather than creating one WAV per auxiliary channel.
    # A control-only track may carry shared setup for this exact port/channel;
    # never borrow programs or controllers from other note-bearing tracks.
    out=mido.MidiFile(type=0,ticks_per_beat=midi.ticks_per_beat); tr=mido.MidiTrack();out.tracks.append(tr); last=0; ports={}
    for tick,track,mi,msg in events:
        if msg.type=='midi_port':ports[track]=msg.port
        if msg.is_meta:keep=msg.type in ('set_tempo','time_signature','key_signature')
        elif (ports.get(track,0),getattr(msg,'channel',-1)) not in active:keep=False
        elif msg.type in ('note_on','note_off','polytouch'):keep=track==ti
        else:keep=(track==ti or not routes[track]) and msg.type in ('program_change','control_change','pitchwheel','aftertouch')
        if keep:tr.append(msg.copy(time=tick-last));last=tick
    tr.append(mido.MetaMessage('end_of_track',time=end-last)); return out

def instrument_label(rendered,name,ti,ch):
    programs={}; used={}; channels=set()
    for msg in rendered.tracks[0]:
        if msg.type=='program_change':programs[msg.channel]=msg.program
        elif msg.type=='note_on' and msg.velocity>0:
            channels.add(msg.channel);used.setdefault(msg.channel,programs.get(msg.channel,0))
    drums=channels=={9}
    instruments={GM_SPECIAL.get(p,GM_FAMILIES[p//8]) for c,p in used.items() if c!=9}
    if drums: instrument='Batería'
    elif len(instruments)==1 and 9 not in channels:instrument=next(iter(instruments))
    else:instrument='Multicanal'
    # Keep the original name first, but always identify percussion for the UI.
    if drums:label='Batería'+(' · '+name if name.lower()!='batería' else '')
    elif name.startswith('Pista '):label=f'{name} · {instrument}'
    elif name.lower()==instrument.lower():label=name
    else:label=f'{name} · {instrument}'
    label+=f' · P{ti+1}'+(f' C{ch+1}' if ch is not None else '')
    return label,drums,len(channels)

def midi_memory_plan(duration, tracks, budget=2*1024**3):
    # Include decoded float32 at 48 kHz and retained PCM16 WAVs, with a stereo guide.
    frames=math.ceil((duration+1.5)*RATE)
    per_channel=math.ceil((duration+1.5)*48000)*4+frames*2
    stereo=per_channel*2*(tracks+1)
    compact=per_channel*(tracks+2)
    if stereo<=budget: return 'stereo',stereo
    if compact<=budget: return 'compact-mono',compact
    raise ValueError(f'MIDI: {tracks} pistas, {duration/60:.1f} min; incluso en modo mono compacto ocuparía aprox. {compact/1024**3:.2f} GiB (límite 2 GiB). Divide el archivo o reduce sus pistas.')

def render_midi(job,cache):
    import mido, numpy as np, soundfile as sf
    midi=mido.MidiFile(job/'input.mid');groups,events,end,duration,grid=midi_plan(midi)
    routes=track_routes(midi)
    for ti,ch in groups:
        if len({port for port,c in routes[ti] if ch is None or c==ch})>1:
            raise ValueError('Una pista musical usa varios puertos MIDI. El render local aún no admite varios puertos dentro de una misma pista.')
    frames=math.ceil((duration+1.5)*RATE)
    mode,estimated=midi_memory_plan(duration,len(groups))
    compact=mode=='compact-mono'
    channels=1 if compact else 2
    disk_need=frames*8*(len(groups)+2)+frames*4+64*1024**2
    if shutil.disk_usage(job).free<disk_need:raise ValueError(f'Espacio insuficiente para render MIDI: reserva al menos {disk_need/1024**3:.2f} GiB en la unidad del motor.')
    print(f'MIDI: {len(groups)} pistas · {duration/60:.1f} min · {mode} · memoria estimada {estimated/1024**3:.2f} GiB',flush=True)
    synth,bank=synth_assets(cache); mix=np.memmap(job/'mix.pcm',mode='w+',dtype=np.float32,shape=(frames,2));mix[:]=0;result=[]
    block=65536
    part_peak=1.
    # Render individual tracks with shared timeline. No per-stem normalization.
    for k,(group,name) in enumerate(groups.items()):
        ti,ch=group;key=f'midi-{k+1}';infile=job/(key+'.mid');wav=job/(key+'.wav')
        rendered=split_midi(midi,events,group,end,routes); rendered.save(infile)
        label,drums,midi_channels=instrument_label(rendered,name,ti,ch)
        print(f'Render MIDI {k+1}/{len(groups)}: {name}',flush=True)
        subprocess.run([str(synth),'-ni','-g','0.25','-r',str(RATE),'-F',str(wav),'-T','wav','-O','float',str(bank),str(infile)],cwd=synth.parent,check=True,timeout=max(180,int(duration*2)),stdout=subprocess.DEVNULL)
        padded=job/(key+'.fixed.wav')
        with sf.SoundFile(wav) as audio, sf.SoundFile(padded,'w',samplerate=RATE,channels=channels,subtype='FLOAT') as out:
            if audio.samplerate!=RATE or audio.channels!=2:raise ValueError('Formato MIDI renderizado inesperado')
            for pos in range(0,frames,block):
                size=min(block,frames-pos);chunk=audio.read(size,dtype='float32',always_2d=True)
                if len(chunk)<size:chunk=np.pad(chunk,((0,size-len(chunk)),(0,0)))
                mix[pos:pos+size]+=chunk
                part=chunk.mean(axis=1,keepdims=True) if compact else chunk
                part_peak=max(part_peak,float(np.max(np.abs(part))))
                out.write(part)
        padded.replace(wav);infile.unlink()
        result.append({'key':key,'name':label+(' · MONO' if compact else ''),'drums':drums,'channels':channels,'midiChannels':midi_channels,'sourceTrack':ti+1,'sourceName':name})
    peak=max(part_peak,max(float(np.max(np.abs(mix[pos:pos+block]))) for pos in range(0,frames,block)))
    for k,part in enumerate(result):
        print(f'Preparando WAV {k+1}/{len(result)}',flush=True)
        wav=job/(part['key']+'.wav');temp=job/(part['key']+'.pcm16.wav')
        with sf.SoundFile(wav) as audio,sf.SoundFile(temp,'w',samplerate=RATE,channels=channels,subtype='PCM_16') as out:
            for chunk in audio.blocks(blocksize=block,dtype='float32',always_2d=True):out.write(chunk/peak)
        temp.replace(wav)
    with sf.SoundFile(job/'guide.wav','w',samplerate=RATE,channels=2,subtype='PCM_16') as out:
        for pos in range(0,frames,block):out.write(mix[pos:pos+block]/peak)
    mix.flush();mix._mmap.close();del mix
    try:(job/'mix.pcm').unlink()
    except OSError as exc:print('Aviso: temporal MIDI pendiente de limpieza: '+str(exc),file=sys.stderr,flush=True)
    (job/'result.json').write_text(json.dumps({'grid':grid,'parts':result,'duration':frames/RATE,'memoryMode':mode,'estimatedBytes':estimated,'midiFormat':midi.type,'sourceTrackCount':len(midi.tracks),'noteRouteCount':sum(map(len,routes.values()))},ensure_ascii=False),encoding='utf-8')

def detect(job):
    from beat_this.inference import File2Beats
    import numpy as np, soundfile as sf
    info=sf.info(job/'input.wav');duration=info.duration
    if duration<=0 or duration>300.1:raise ValueError('Usa una canción de hasta cinco minutos')
    print('Analizando pulsos con Beat This! small0',flush=True)
    beats,downbeats=File2Beats(checkpoint_path='small0',device='cpu',dbn=False)(str(job/'input.wav'))
    times=[float(x) for x in beats if math.isfinite(float(x)) and 0<=float(x)<=duration]
    if len(times)<8 or any(b<=a for a,b in zip(times,times[1:])):raise ValueError('No se encontró un mapa de pulsos suficiente')
    period=median(b-a for a,b in zip(times,times[1:]));bpm=60/period
    if not 40<=bpm<=240:raise ValueError('Pulso fuera de rango; corrige el BPM manualmente')
    grid={'bpm':round(bpm,2),'confidence':0,'confidenceMeasured':False,'beatIntervalSec':period,'phaseOffsetSec':times[0],'beatTimesSec':times,'downbeatsSec':[float(x) for x in downbeats if math.isfinite(float(x)) and 0<=float(x)<=duration]}
    (job/'result.json').write_text(json.dumps({'grid':grid}),encoding='utf-8')

if __name__=='__main__':
    job,mode,cache=pathlib.Path(sys.argv[1]),sys.argv[2],pathlib.Path(sys.argv[3]);cache.mkdir(parents=True,exist_ok=True)
    try:
        if mode=='midi':render_midi(job,cache)
        elif mode=='tempo':detect(job)
        else:raise ValueError('Modo desconocido')
    except (ValueError, OSError, RuntimeError, subprocess.SubprocessError) as exc:
        print(str(exc),file=sys.stderr,flush=True);sys.exit(1)
