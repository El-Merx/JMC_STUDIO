/** Non-destructive per-take visual parameters. The same filter chain is used by DOM and Canvas. */
export const visualDefaults={enabled:true,disabledEffects:[] as string[],order:[] as string[],warmth:0,tint:0,shadows:0,midtones:0,highlights:0,redCurve:0,greenCurve:0,blueCurve:0,sharpness:0,grain:0,chroma:0,brightness:100,contrast:100,saturation:100,exposure:0,hue:0,sepia:0,mono:0,blur:0,opacity:100,scale:100,x:0,y:0,rotation:0,cropX:0,cropY:0};
export type VisualFx=typeof visualDefaults;
export const visualRanges={warmth:[-100,100,1],tint:[-100,100,1],shadows:[-100,100,1],midtones:[-100,100,1],highlights:[-100,100,1],redCurve:[-100,100,1],greenCurve:[-100,100,1],blueCurve:[-100,100,1],sharpness:[0,100,1],grain:[0,100,1],chroma:[0,12,.5],brightness:[25,200,1],contrast:[25,200,1],saturation:[0,200,1],exposure:[-2,2,.1],hue:[-180,180,1],sepia:[0,100,1],mono:[0,100,1],blur:[0,8,.5],opacity:[0,100,1],scale:[50,200,1],x:[-50,50,1],y:[-50,50,1],rotation:[-180,180,1],cropX:[0,45,1],cropY:[0,45,1]} as const;
export const visualStageOrder=["balance","tone","curves","sharpness","grain","chroma"] as const;
export function normalizeVisualFx(value:unknown):VisualFx {const out={...visualDefaults};if(!value||typeof value!=='object')return out;const v=value as Partial<VisualFx>;out.enabled=v.enabled!==false;const rawOrder=Array.isArray(v.order)?v.order:[];out.order=[...new Set([...rawOrder.filter(k=>(visualStageOrder as readonly string[]).includes(k)),...visualStageOrder])];out.disabledEffects=Array.isArray(v.disabledEffects)?[...new Set(v.disabledEffects.filter(k=>typeof k==='string'&&Object.hasOwn(visualRanges,k)))]:[];for(const key of Object.keys(visualRanges) as (keyof typeof visualRanges)[]){const n=v[key], [lo,hi]=visualRanges[key];if(typeof n==='number'&&Number.isFinite(n))out[key]=Math.min(hi,Math.max(lo,n));}return out;}
export function effectiveVisualFx(value:unknown):VisualFx{const f=normalizeVisualFx(value);for(const key of f.disabledEffects as (keyof typeof visualRanges)[])f[key]=visualDefaults[key];return f;}
export function hasVisualFx(value:unknown){const f=effectiveVisualFx(value);return f.enabled&&Object.keys(visualRanges).some(k=>f[k as keyof VisualFx]!==visualDefaults[k as keyof VisualFx]);}
export function visualFilter(value:unknown,pixelScale=1,cacheKey?:string,frameIndex=0){const f=effectiveVisualFx(value);if(!f.enabled)return 'none';const parts:string[]=[];const bright=f.brightness/100*2**f.exposure;if(bright!==1)parts.push(`brightness(${bright})`);if(f.contrast!==100)parts.push(`contrast(${f.contrast}%)`);if(f.saturation!==100)parts.push(`saturate(${f.saturation}%)`);if(f.hue)parts.push(`hue-rotate(${f.hue}deg)`);if(f.sepia)parts.push(`sepia(${f.sepia}%)`);if(f.mono)parts.push(`grayscale(${f.mono}%)`);if(f.blur)parts.push(`blur(${f.blur*Math.max(.05,pixelScale)}px)`);const advanced=signalAdvancedFilter(f,pixelScale,cacheKey,frameIndex);if(advanced)parts.push(advanced);return parts.join(' ')||'none';}
export function visualStyle(value:unknown,zoom:number,mirrored:boolean,height=720,trackId?:number,frameIndex=0){if(!hasVisualFx(value))return {};const f=effectiveVisualFx(value);return {filter:visualFilter(f,height/720,trackId===undefined?undefined:`preview-${trackId}`,frameIndex),opacity:f.opacity/100,transform:`translate(${f.x}%, ${f.y}%) rotate(${f.rotation}deg) scale(${zoom*f.scale/100}) scaleX(${mirrored?-1:1})`,clipPath:`inset(${f.cropY}% ${f.cropX}%)`};}
/** Returns false for untouched/bypassed takes so the legacy draw path remains byte-for-byte equivalent. */
export function drawVisualFx(ctx:CanvasRenderingContext2D,v:HTMLVideoElement|VideoFrame,track:{id?:number;visualFx?:VisualFx;zoom?:number;mirrored?:boolean},fit:string,x:number,y:number,w:number,h:number,frameIndex=0){if(!hasVisualFx(track.visualFx))return false;const f=effectiveVisualFx(track.visualFx);ctx.save();try{ctx.beginPath();ctx.rect(x,y,w,h);ctx.clip();ctx.translate(x+w/2+w*f.x/100,y+h/2+h*f.y/100);ctx.rotate(f.rotation*Math.PI/180);const scale=(track.zoom??1)*f.scale/100;ctx.scale(scale*(track.mirrored?-1:1),scale);if(f.cropX>0||f.cropY>0){ctx.beginPath();ctx.rect(-w/2+w*f.cropX/100,-h/2+h*f.cropY/100,w*(1-2*f.cropX/100),h*(1-2*f.cropY/100));ctx.clip();}ctx.globalAlpha=f.opacity/100;ctx.filter=visualFilter(f,h/720,track.id===undefined?undefined:`canvas-${track.id}`,frameIndex);const vw='videoWidth' in v?v.videoWidth:v.displayWidth,vh='videoHeight' in v?v.videoHeight:v.displayHeight;const factor=fit==='contain'?Math.min(w/vw,h/vh):Math.max(w/vw,h/vh);const dw=vw*factor,dh=vh*factor;ctx.drawImage(v,-dw/2,-dh/2,dw,dh);}finally{ctx.restore();}return true;}
export const visualLooks:Record<string,Partial<VisualFx>>={ 'Neutro':{},'Monocromo':{mono:100,contrast:115},'Cinema':{contrast:120,saturation:78,sepia:14},'Vintage':{contrast:85,saturation:72,sepia:45},'Frío':{saturation:85,hue:12},'Suave':{contrast:90,blur:2},'Analógico':{contrast:92,saturation:82,grain:24,chroma:1.5,warmth:15},'Signal Film':{contrast:110,saturation:86,shadows:12,highlights:-12,grain:15,warmth:12},'Neón':{contrast:115,saturation:125,tint:18,chroma:2}};

/** SVG filter graph shared by the video element and Canvas 2D. One definition per take and surface. */
const signalFilterCache=new Map<string,{signature:string;filter:SVGFilterElement}>();
const signalSvgNS='http://www.w3.org/2000/svg';
export function signalToneTable(shadows:number,midtones:number,highlights:number){return Array.from({length:17},(_,i)=>{const x=i/16;const delta=(shadows/100*Math.max(0,1-Math.abs(x-.2)/.32)+midtones/100*Math.max(0,1-Math.abs(x-.5)/.4)+highlights/100*Math.max(0,1-Math.abs(x-.8)/.32))*.24;return Math.max(0,Math.min(1,x+delta));});}
export function signalAdvancedFilter(f:VisualFx,pixelScale=1,cacheKey?:string,frameIndex=0){
 const active=f.warmth||f.tint||f.shadows||f.midtones||f.highlights||f.redCurve||f.greenCurve||f.blueCurve||f.sharpness||f.grain||f.chroma;
 if(!active||typeof document==='undefined')return '';
 const grainSeed=f.grain?17+(Math.abs(Math.floor(frameIndex))%97):17;
 const keys=['warmth','tint','shadows','midtones','highlights','redCurve','greenCurve','blueCurve','sharpness','grain','chroma'] as const;
 const signature=JSON.stringify([f.order,keys.map(k=>f[k]),Math.round(pixelScale*100)/100,grainSeed]);
 const key=cacheKey??'temporary';const id='jmc-signal-u4-'+key.replace(/[^a-zA-Z0-9_-]/g,'_');
 let entry=signalFilterCache.get(key);if(entry?.signature===signature)return `url(#${id})`;
 let defs=document.querySelector<SVGDefsElement>('svg > defs#jmc-signal-u4-defs');if(!defs){const svg=document.createElementNS(signalSvgNS,'svg');svg.setAttribute('width','0');svg.setAttribute('height','0');svg.setAttribute('aria-hidden','true');svg.style.cssText='position:absolute;width:0;height:0;pointer-events:none';defs=document.createElementNS(signalSvgNS,'defs');defs.id='jmc-signal-u4-defs';svg.append(defs);document.body.append(svg);}
 const filter=entry?.filter??document.createElementNS(signalSvgNS,'filter');filter.id=id;filter.setAttribute('color-interpolation-filters','sRGB');filter.setAttribute('x','0%');filter.setAttribute('y','0%');filter.setAttribute('width','100%');filter.setAttribute('height','100%');filter.replaceChildren();
 const el=(tag:string,attrs:Record<string,string|number>,parent:Element=filter)=>{const n=document.createElementNS(signalSvgNS,tag);for(const [k,v] of Object.entries(attrs))n.setAttribute(k,String(v));parent.append(n);return n;};
 let input='SourceGraphic',i=0;const result=()=>`s${++i}`;
 for(const stage of f.order){let next=result();
  if(stage==='balance'&&(f.warmth||f.tint)){const w=f.warmth/100*.28,t=f.tint/100*.20;el('feColorMatrix',{in:input,type:'matrix',values:`${1+w+t*.4} 0 0 0 0 0 ${1-t} 0 0 0 0 0 ${1-w+t*.4} 0 0 0 0 0 1 0`,result:next});}
  else if(stage==='tone'&&(f.shadows||f.midtones||f.highlights)){const node=el('feComponentTransfer',{in:input,result:next});const table=signalToneTable(f.shadows,f.midtones,f.highlights).join(' ');for(const ch of ['R','G','B'])el('feFunc'+ch,{type:'table',tableValues:table},node);}
  else if(stage==='curves'&&(f.redCurve||f.greenCurve||f.blueCurve)){const node=el('feComponentTransfer',{in:input,result:next});for(const [ch,v] of [['R',f.redCurve],['G',f.greenCurve],['B',f.blueCurve]] as const)el('feFunc'+ch,{type:'gamma',amplitude:1,exponent:2**(-v/100),offset:0},node);}
  else if(stage==='sharpness'&&f.sharpness){const k=f.sharpness/100*.7;el('feConvolveMatrix',{in:input,order:3,kernelMatrix:`0 ${-k} 0 ${-k} ${1+4*k} ${-k} 0 ${-k} 0`,divisor:1,edgeMode:'duplicate',preserveAlpha:'true',result:next});}
  else if(stage==='grain'&&f.grain){const noise=result(),gray=result(),opacity=result();el('feTurbulence',{type:'fractalNoise',baseFrequency:Math.min(.9,.68/Math.max(.5,pixelScale)),numOctaves:2,seed:grainSeed,result:noise});el('feColorMatrix',{in:noise,type:'saturate',values:0,result:gray});const transfer=el('feComponentTransfer',{in:gray,result:opacity});el('feFuncA',{type:'linear',slope:f.grain/100*.55},transfer);el('feBlend',{in:input,in2:opacity,mode:'soft-light',result:next});}
  else if(stage==='chroma'&&f.chroma){const red=result(),green=result(),blue=result(),ro=result(),bo=result(),rg=result();const d=f.chroma*Math.max(.1,pixelScale);el('feColorMatrix',{in:input,type:'matrix',values:'1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0',result:red});el('feColorMatrix',{in:input,type:'matrix',values:'0 0 0 0 0 0 1 0 0 0 0 0 0 0 0 0 0 0 1 0',result:green});el('feColorMatrix',{in:input,type:'matrix',values:'0 0 0 0 0 0 0 0 0 0 0 0 1 0 0 0 0 0 1 0',result:blue});el('feOffset',{in:red,dx:d,dy:0,result:ro});el('feOffset',{in:blue,dx:-d,dy:0,result:bo});el('feComposite',{in:ro,in2:green,operator:'arithmetic',k2:1,k3:1,result:rg});el('feComposite',{in:rg,in2:bo,operator:'arithmetic',k2:1,k3:1,result:next});}
  else continue;input=next;
 }
 if(!entry)defs.append(filter);signalFilterCache.set(key,{signature,filter});return `url(#${id})`;
}

export interface CubeLut3D {
 title: string;
 size: number;
 domainMin: [number, number, number];
 domainMax: [number, number, number];
 data: Float32Array; // size^3 * 3 (RGB)
}

/** Parse standard Adobe/Iridas .cube 3D LUT text. */
export function parseCubeLut(text: string): CubeLut3D {
 let title = 'Untitled LUT';
 let size = 0;
 const domainMin: [number, number, number] = [0, 0, 0];
 const domainMax: [number, number, number] = [1, 1, 1];
 const entries: number[] = [];
 for (const raw of text.split(/\r?\n/)) {
  const line = raw.trim();
  if (!line || line.startsWith('#')) continue;
  if (line.startsWith('TITLE')) { title = line.slice(5).trim().replace(/^"|"$/g, '') || title; continue; }
  if (line.startsWith('LUT_3D_SIZE')) { size = parseInt(line.split(/\s+/)[1] || '0', 10); continue; }
  if (line.startsWith('DOMAIN_MIN')) { const p = line.split(/\s+/).slice(1).map(Number); if (p.length === 3 && p.every(Number.isFinite)) { domainMin[0]=p[0]; domainMin[1]=p[1]; domainMin[2]=p[2]; } continue; }
  if (line.startsWith('DOMAIN_MAX')) { const p = line.split(/\s+/).slice(1).map(Number); if (p.length === 3 && p.every(Number.isFinite)) { domainMax[0]=p[0]; domainMax[1]=p[1]; domainMax[2]=p[2]; } continue; }
  const parts = line.split(/\s+/).map(Number);
  if (parts.length === 3 && parts.every(Number.isFinite)) entries.push(parts[0], parts[1], parts[2]);
 }
 if (!Number.isInteger(size) || size < 2 || size > 65) throw new Error(`LUT_3D_SIZE inválido: ${size}`);
 if (entries.length !== size * size * size * 3) throw new Error(`Datos .cube incompletos: ${entries.length / 3} vs ${size ** 3}`);
 return { title, size, domainMin, domainMax, data: new Float32Array(entries) };
}

/** Trilinear 3D LUT interpolation over RGBA byte buffer (in-place). */
export function applyCubeLutToRgba(rgba: Uint8ClampedArray, lut: CubeLut3D, strength = 1): void {
 const s = Math.max(0, Math.min(1, strength));
 if (s <= 0) return;
 const N = lut.size;
 const maxI = N - 1;
 const d = lut.data;
 const [minR, minG, minB] = lut.domainMin;
 const spanR = Math.max(1e-6, lut.domainMax[0] - minR);
 const spanG = Math.max(1e-6, lut.domainMax[1] - minG);
 const spanB = Math.max(1e-6, lut.domainMax[2] - minB);
 const idx = (r: number, g: number, b: number) => ((b * N + g) * N + r) * 3;
 for (let i = 0; i < rgba.length; i += 4) {
  const rn = Math.max(0, Math.min(1, (rgba[i] / 255 - minR) / spanR)) * maxI;
  const gn = Math.max(0, Math.min(1, (rgba[i + 1] / 255 - minG) / spanG)) * maxI;
  const bn = Math.max(0, Math.min(1, (rgba[i + 2] / 255 - minB) / spanB)) * maxI;
  const r0 = Math.floor(rn), g0 = Math.floor(gn), b0 = Math.floor(bn);
  const r1 = Math.min(maxI, r0 + 1), g1 = Math.min(maxI, g0 + 1), b1 = Math.min(maxI, b0 + 1);
  const fr = rn - r0, fg = gn - g0, fb = bn - b0;
  for (let c = 0; c < 3; c++) {
   const c000 = d[idx(r0, g0, b0) + c], c100 = d[idx(r1, g0, b0) + c];
   const c010 = d[idx(r0, g1, b0) + c], c110 = d[idx(r1, g1, b0) + c];
   const c001 = d[idx(r0, g0, b1) + c], c101 = d[idx(r1, g0, b1) + c];
   const c011 = d[idx(r0, g1, b1) + c], c111 = d[idx(r1, g1, b1) + c];
   const c00 = c000 + (c100 - c000) * fr, c10 = c010 + (c110 - c010) * fr;
   const c01 = c001 + (c101 - c001) * fr, c11 = c011 + (c111 - c011) * fr;
   const c0 = c00 + (c10 - c00) * fg, c1 = c01 + (c11 - c01) * fg;
   const mapped = (c0 + (c1 - c0) * fb) * 255;
   rgba[i + c] = Math.max(0, Math.min(255, Math.round(rgba[i + c] * (1 - s) + mapped * s)));
  }
 }
}

