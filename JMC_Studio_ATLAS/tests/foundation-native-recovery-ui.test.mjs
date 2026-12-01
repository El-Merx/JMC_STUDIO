import test from 'node:test';
import assert from 'node:assert/strict';
import {parseNativeMonoWav,appendNativeTakeTracks} from '../src/utils/nativeTakeRecovery.ts';
import {createDefaultMixSettings} from '../src/types/studio.ts';
function wav(rate,values){
 const n=values.length*3,b=Buffer.alloc(44+n+n%2);
 b.write('RIFF',0);b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);
 b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(rate,24);b.writeUInt32LE(rate*3,28);
 b.writeUInt16LE(3,32);b.writeUInt16LE(24,34);b.write('data',36);b.writeUInt32LE(n,40);
 values.forEach((v,i)=>b.writeIntLE(v,44+i*3,3));return b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength);
}
test('Native mono PCM24 parser preserves exact source rate, odd padding and signed samples',()=>{
 const raw=wav(44100,[-8388608,0,4194304]);
 const parsed=parseNativeMonoWav(raw,{frames:3,sampleRate:44100});
 assert.equal(parsed.sampleRate,44100);assert.equal(parsed.frames,3);assert.deepEqual([...parsed.pcm],[-1,0,.5]);
 assert.throws(()=>parseNativeMonoWav(raw,{frames:3,sampleRate:48000}),/no coincide/);
 assert.throws(()=>parseNativeMonoWav(raw.slice(0,-1)),/Formato/);
});
test('Native take import never replaces a prior recording on the same physical channel',()=>{
 const previous={id:27,name:'Original',audioOnly:true,mix:createDefaultMixSettings(),inputRoute:{deviceId:'ASIO',leftChannel:0,rightChannel:0,mono:true},audioBuffer:{duration:1},startSec:5};
 const next=appendNativeTakeTracks([previous],[{channel:0,blob:new Blob(),audioBuffer:{duration:2},videoUrl:'blob:new'}],{backend:'asio',device:'ASIO',startSec:12,recordedAt:123,recovered:true});
 assert.equal(next.length,2);assert.equal(next[0],previous);assert.equal(next[1].id,28);
 assert.equal(next[1].startSec,12);assert.equal(next[1].inputRoute.leftChannel,0);assert.equal(next[1].durationSec,2);
});
