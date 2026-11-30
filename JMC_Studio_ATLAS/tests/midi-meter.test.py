import sys,pathlib,unittest,mido
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[1]/'server'))
import music
class MeterTest(unittest.TestCase):
 def grid(self, changes, end=480*12, tempos=None):
  m=mido.MidiFile(type=1,ticks_per_beat=480);t=m.add_track();events=[(tick,mido.MetaMessage('time_signature',numerator=n,denominator=d)) for tick,n,d in changes]+[(tick,mido.MetaMessage('set_tempo',tempo=tempo)) for tick,tempo in (tempos or [(0,375000)])];prev=0
  for tick,msg in sorted(events,key=lambda x:x[0]):t.append(msg.copy(time=tick-prev));prev=tick
  t=m.add_track();t.append(mido.Message('note_on',note=60,velocity=80));t.append(mido.Message('note_off',note=60,time=end));return music.midi_plan(m)[4]
 def test_pickup(self):
  g=self.grid([(0,3,4),(1440,4,4)]);self.assertEqual([m['beat'] for m in g['meterBeats'][:8]],[0,1,2,0,1,2,3,0]);self.assertEqual(g['downbeatsSec'][:3],[0,1.125,2.625]);self.assertEqual(g['bpm'],160)
 def test_default_and_fixed(self):
  for changes in ([],[(0,4,4)],[(0,4,4),(960,4,4)]):
   g=self.grid(changes);self.assertEqual(g['downbeatsSec'][:3],[0,1.5,3]);self.assertEqual(g['meter'],'4/4')
 def test_six_eight_and_tempo(self):
  g=self.grid([(0,6,8),(1440,4,4)],tempos=[(0,500000),(1440,600000)]);self.assertEqual(g['beatTimesSec'][:8],[0,.25,.5,.75,1.,1.25,1.5,2.1]);self.assertEqual(g['meterBeats'][6]['beat'],0);self.assertEqual(g['meterBeats'][6]['quarterBpm'],100)
 def test_later_changes(self):
  g=self.grid([(0,4,4),(1920,3,4),(3360,5,4)]);self.assertEqual([m['numerator'] for m in g['meterBeats'][:9]],[4]*4+[3]*3+[5]*2);self.assertEqual(g['downbeatsSec'][:3],[0,1.5,2.625])
if __name__=='__main__':unittest.main()
