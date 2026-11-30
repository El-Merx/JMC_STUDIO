type Profile={name:string;hz:number;motion:boolean};
type OriginApi={getProfile():Profile;setProfile(v:Partial<Profile>):Profile;meterInterval():number;peaks(buffer:AudioBuffer,count:number,compute:(data:Float32Array,count:number)=>Float32Array):Float32Array;getStartup():Record<string,number|null>;createBenchmark(cb:(v:any)=>void):{stop():void;cancel():void};download(v:any):void};
export const origin=()=> (globalThis as typeof globalThis & {JMCOrigin?:OriginApi}).JMCOrigin;
