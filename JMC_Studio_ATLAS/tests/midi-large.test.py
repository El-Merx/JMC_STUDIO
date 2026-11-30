import sys, pathlib, tempfile, unittest, json, os
from unittest.mock import patch
import mido, numpy as np, soundfile as sf
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[1]/'server'))
import music

def make_midi(groups,seconds):
    midi=mido.MidiFile(type=1,ticks_per_beat=480)
    tempo=mido.MidiTrack();midi.tracks.append(tempo);tempo.append(mido.MetaMessage('set_tempo',tempo=500000));tempo.append(mido.MetaMessage('set_tempo',tempo=600000,time=480));
    for i in range(groups):
        t=mido.MidiTrack();midi.tracks.append(t);ch=i%16;t.append(mido.Message('program_change',channel=ch,program=i%128));t.append(mido.Message('note_on',channel=ch,note=60,velocity=80));t.append(mido.Message('note_off',channel=ch,note=60,time=round(seconds/0.6*480)))
    return midi
def guitar_pro_like(seconds=216):
    midi=mido.MidiFile(type=1,ticks_per_beat=480)
    tempo=mido.MidiTrack();midi.tracks.append(tempo);tempo.append(mido.MetaMessage('set_tempo',tempo=500000))
    for i,(name,program,channels) in enumerate([('Pipe',27,[0,1,2,3,4,5]),('Will',30,[0,1,2,3,4,5]),('Sebastian',33,[0,1,2,3,4]),('Daniel',56,[0,1,2,3,4,5]),('Santy',0,[9])]):
        t=mido.MidiTrack();midi.tracks.append(t);t.name=name
        for ch in channels:
            t.append(mido.Message('program_change',channel=ch,program=program));t.append(mido.Message('note_on',channel=ch,note=48+i,velocity=80))
        for j,ch in enumerate(channels):t.append(mido.Message('note_off',channel=ch,note=48+i,time=round(seconds*960) if j==0 else 0))
    return midi

class MidiTests(unittest.TestCase):
    def test_large_plan(self):
        groups,events,end,duration,grid=music.midi_plan(make_midi(36,420));self.assertEqual(len(groups),36);self.assertGreater(duration,300);self.assertEqual(grid['bpm'],120);self.assertAlmostEqual(grid['beatTimesSec'][2],1.1)
    def test_limit(self):
        with self.assertRaisesRegex(ValueError,'máximo es 64'):music.midi_plan(make_midi(65,1))
    def test_memory_guard(self):
        with tempfile.TemporaryDirectory() as d:
            job=pathlib.Path(d);make_midi(64,800).save(job/'input.mid')
            with self.assertRaisesRegex(ValueError,'límite 2 GiB'):music.render_midi(job,job)
    def test_blockwise_mix_and_padding(self):
        with tempfile.TemporaryDirectory() as d:
            job=pathlib.Path(d);make_midi(3,2).save(job/'input.mid')
            def render(args,**kw):
                dest=args[args.index('-F')+1];i=int(pathlib.Path(dest).stem.split('-')[1]); x=np.full((70000,2),.35*i,dtype=np.float32);sf.write(dest,x,music.RATE,subtype='FLOAT')
            with patch.object(music,'synth_assets',return_value=(job/'fake',job/'fake.sf2')),patch.object(music.subprocess,'run',side_effect=render):music.render_midi(job,job)
            data=json.loads((job/'result.json').read_text());self.assertEqual(len(data['parts']),3)
            mix,rate=sf.read(job/'guide.wav',dtype='float32');parts=[sf.read(job/(p['key']+'.wav'),dtype='float32')[0] for p in data['parts']];self.assertTrue(all(x.shape==mix.shape for x in parts));self.assertLess(np.max(np.abs(sum(parts)-mix)),.00015);self.assertEqual(float(np.max(np.abs(mix[70000:]))),0);self.assertFalse((job/'mix.pcm').exists())
    def test_compact_budget_for_reported_case(self):
        mode,size=music.midi_memory_plan(216,24)
        self.assertEqual(mode,'compact-mono');self.assertLess(size,2*1024**3);self.assertAlmostEqual(size/1024**3,1.476,places=3)
        self.assertEqual(music.midi_memory_plan(60,24)[0],'stereo')
    def test_compact_render_keeps_guide_stereo(self):
        with tempfile.TemporaryDirectory() as d:
            job=pathlib.Path(d);make_midi(3,2).save(job/'input.mid')
            def render(args,**kw):
                dest=args[args.index('-F')+1];i=int(pathlib.Path(dest).stem.split('-')[1]);x=np.tile(np.array([.1*i,.2*i],dtype=np.float32),(70000,1));sf.write(dest,x,music.RATE,subtype='FLOAT')
            with patch.object(music,'midi_memory_plan',return_value=('compact-mono',100)),patch.object(music,'synth_assets',return_value=(job/'fake',job/'fake.sf2')),patch.object(music.subprocess,'run',side_effect=render):music.render_midi(job,job)
            data=json.loads((job/'result.json').read_text());self.assertEqual(data['memoryMode'],'compact-mono');self.assertEqual(len(data['parts']),3)
            mix,rate=sf.read(job/'guide.wav',dtype='float32');parts=[sf.read(job/(p['key']+'.wav'),dtype='float32')[0] for p in data['parts']]
            self.assertEqual(rate,44100);self.assertEqual(mix.shape[1],2);self.assertTrue(all(x.ndim==1 and len(x)==len(mix) for x in parts));self.assertTrue(all(p['channels']==1 and 'MONO' in p['name'] for p in data['parts']))
            self.assertLess(np.max(np.abs(sum(parts)-mix.mean(axis=1))),.00015);self.assertFalse((job/'mix.pcm').exists());self.assertEqual(data['grid']['bpm'],120)
    def test_guitar_pro_like_five_tracks_24_channels(self):
        midi=guitar_pro_like()
        groups,events,end,duration,grid=music.midi_plan(midi)
        routes=music.track_routes(midi)
        self.assertEqual(sum(map(len,routes.values())),24);self.assertEqual(len(groups),5)
        self.assertEqual(music.midi_memory_plan(duration,len(groups))[0],'stereo')
        self.assertAlmostEqual(duration,216);self.assertEqual(grid['bpm'],120)
        for i,(group,name) in enumerate(groups.items()):
            rendered=music.split_midi(midi,events,group,end,routes); msgs=rendered.tracks[0]
            notes=[m for m in msgs if m.type=='note_on' and m.velocity>0]
            self.assertEqual({m.note for m in notes},{48+i});self.assertEqual(len(notes),len(routes[i+1]))
            self.assertEqual({m.program for m in msgs if m.type=='program_change'},{[27,30,33,56,0][i]})
            label,drums,channels=music.instrument_label(rendered,name,*group)
            self.assertIn(name,label);self.assertEqual(drums,i==4);self.assertEqual(channels,len(notes))
    def test_type_zero_splits_channels(self):
        midi=mido.MidiFile(type=0);t=mido.MidiTrack();midi.tracks.append(t);t.name='Combined'
        for ch in (0,4,9):t.append(mido.Message('note_on',channel=ch,note=60+ch,velocity=80));t.append(mido.Message('note_off',channel=ch,note=60+ch,time=480))
        groups,events,end,_,_=music.midi_plan(midi);self.assertEqual(len(groups),3)
        for group in groups:
            notes=[m for m in music.split_midi(midi,events,group,end).tracks[0] if m.type=='note_on'];self.assertEqual([m.channel for m in notes],[group[1]])
    def test_control_only_track_and_shared_channel_isolation(self):
        midi=make_midi(2,1);midi.tracks[2][0].channel=0;midi.tracks[2][1].channel=0;midi.tracks[2][2].channel=0
        midi.tracks[1].name='Same';midi.tracks[2].name='Same'
        control=mido.MidiTrack();midi.tracks.append(control);control.append(mido.Message('control_change',channel=0,control=7,value=99))
        groups,events,end,_,_=music.midi_plan(midi);self.assertEqual(len(groups),2)
        for i,group in enumerate(groups):
            msgs=music.split_midi(midi,events,group,end).tracks[0];self.assertEqual([m.program for m in msgs if m.type=='program_change'],[i]);self.assertEqual([m.value for m in msgs if m.type=='control_change'],[99])
    def test_port_scopes_controls_and_rejects_mixed_port_track(self):
        midi=make_midi(1,1);track=midi.tracks[1];track.insert(0,mido.MetaMessage('midi_port',port=2));control=mido.MidiTrack();midi.tracks.append(control);control.append(mido.Message('control_change',channel=0,control=7,value=25));control.append(mido.MetaMessage('midi_port',port=2));control.append(mido.Message('control_change',channel=0,control=7,value=100))
        groups,events,end,_,_=music.midi_plan(midi);msgs=music.split_midi(midi,events,next(iter(groups)),end).tracks[0];self.assertEqual([m.value for m in msgs if m.type=='control_change'],[100])
        track.append(mido.MetaMessage('midi_port',port=3));track.append(mido.Message('note_on',channel=0,note=60,velocity=80));track.append(mido.Message('note_off',channel=0,note=60,time=480))
        groups,events,end,_,_=music.midi_plan(midi)
        with self.assertRaisesRegex(ValueError,'varios puertos'):music.split_midi(midi,events,next(iter(groups)),end)
if __name__=='__main__':unittest.main()
