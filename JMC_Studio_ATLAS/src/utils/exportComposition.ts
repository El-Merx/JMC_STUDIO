import {drawVisualFx} from './visualFx';
import {clipSourceTime,clipRegions} from './clipEditing';
import type { AspectRatio, ExportAspectRatio, ExportVisualSettings, GridTemplate, TrackState } from '../types/studio';
import { computeCoverCrop, getGridRects, type TileRect } from './gridLayout';

export const outputAspect = (session: AspectRatio, visual: ExportVisualSettings): ExportAspectRatio =>
  visual.outputAspect && visual.outputAspect !== 'session' ? visual.outputAspect : session;

export function orderedVideoTracks(tracks:TrackState[],visual:ExportVisualSettings){const cameras=tracks.filter(t=>!t.audioOnly);const order=Array.isArray(visual.tileOrder)?visual.tileOrder:[];const rank=(id:number)=>{const i=order.indexOf(id);return i<0?1000:i;};return [...cameras].sort((a,b)=>rank(a.id)-rank(b.id));}
export function hasVisualContent(t:TrackState){return !!t.videoUrl&&t.durationSec>0&&clipRegions(t.durationSec,t.clipRegions).length>0;}
export function swapTiles(tracks:TrackState[],visual:ExportVisualSettings,a:number,b:number){const ids=orderedVideoTracks(tracks,visual).map(t=>t.id),i=ids.indexOf(a),j=ids.indexOf(b);if(i<0||j<0)return ids;[ids[i],ids[j]]=[ids[j],ids[i]];return ids;}
export interface CompositionTile extends TileRect { track: TrackState | undefined; }
export function reorderComposition(tiles:CompositionTile[],tracks:TrackState[],visual:ExportVisualSettings,a:number,b:number):Partial<ExportVisualSettings>{const ids=tiles.flatMap(t=>t.track?[t.track.id]:[]),i=ids.indexOf(a),j=ids.indexOf(b);if(i<0||j<0||a===b)return {};const first=ids[0];[ids[i],ids[j]]=[ids[j],ids[i]];return {tileOrder:[...ids,...tracks.filter(t=>!t.audioOnly&&!ids.includes(t.id)).map(t=>t.id)],...(visual.layout==='focus'&&(first===a||first===b)?{featuredTrackId:first===a?b:a}:{})};}

export function compositionTiles(tracks: TrackState[], template: GridTemplate, aspect: ExportAspectRatio, width: number, height: number, visual: ExportVisualSettings): CompositionTile[] {
  tracks = orderedVideoTracks(tracks,visual);
  if(visual.hideEmpty!==false)tracks=tracks.filter(hasVisualContent);
  const scale = Math.max(.65, Math.min(2.2, Math.min(width,height)/720));
  const gap = Math.max(0, Math.min(40, Math.round((visual.gapPx ?? 8)*scale)));
  const inset = visual.frameStyle === 'ska_checker' ? Math.max(12,Math.round(16*scale)) : 0;
  const layout = visual.layout==='original'||!visual.layout ? (visual.hideEmpty!==false&&tracks.length!==template?'balanced':'original') : visual.layout;
  if(layout === 'original') return getGridRects(template, aspect === '9:16'?'9:16':'16:9',width,height,gap,inset).map(r=>({...r,track:tracks[r.index]}));
  let items = visual.hideEmpty===false?tracks:tracks.filter(hasVisualContent);
  if(!items.length) items = tracks.slice(0,template);
  if(!items.length) return [];
  if(layout==='focus') {
    const main = items.find(t=>t.id===visual.featuredTrackId) ?? items[0];
    items = [main,...items.filter(t=>t.id!==main.id)];
  }
  const n=items.length, x=gap, y=inset+gap, w=width-gap*2, h=height-2*(inset+gap);
  const rect=(i:number,rx:number,ry:number,rw:number,rh:number):CompositionTile=>({index:i,track:items[i],x:Math.round(rx),y:Math.round(ry),width:Math.max(1,Math.round(rx+rw)-Math.round(rx)),height:Math.max(1,Math.round(ry+rh)-Math.round(ry))});
  if(n===1) return [rect(0,x,y,w,h)];
  if(layout==='focus') {
    // Feature one performer; keep the remaining thumbnails in a balanced row/column grid.
    const vertical=aspect==='9:16';
    const mainW=vertical?w:Math.round((w-gap)*.64), mainH=vertical?Math.round((h-gap)*.60):h;
    const tiles=[rect(0,x,y,mainW,mainH)];
    const sx=vertical?x:x+mainW+gap, sy=vertical?y+mainH+gap:y;
    const sw=vertical?w:w-mainW-gap, sh=vertical?h-mainH-gap:h;
    const cols=vertical?Math.min(n-1,3):(n-1>4?2:1), rows=Math.ceil((n-1)/cols);
    const th=(sh-gap*(rows-1))/rows;
    for(let r=0,i=1;r<rows;r++) {const count=Math.min(cols,n-i), tw=(sw-gap*(count-1))/count;for(let c=0;c<count;c++,i++) tiles.push(rect(i,sx+c*(tw+gap),sy+r*(th+gap),tw,th));}
    return tiles;
  }
  const cols=layout==='strip'?(aspect==='9:16'?1:n):aspect==='9:16'?Math.min(2,n):Math.min(n, n>4?3:2);
  const rows=Math.ceil(n/cols), th=(h-gap*(rows-1))/rows;
  const tiles:CompositionTile[]=[];
  for(let r=0,i=0;r<rows;r++){ const count=Math.min(cols,n-i), tw=(w-gap*(count-1))/count; for(let c=0;c<count;c++,i++) tiles.push(rect(i,x+c*(tw+gap),y+r*(th+gap),tw,th)); }
  return tiles;
}

export function paintComposition(ctx:CanvasRenderingContext2D, width:number,height:number, tiles:CompositionTile[], visual:ExportVisualSettings, videos:ReadonlyMap<number,HTMLVideoElement|VideoFrame>, logo?:HTMLImageElement|null, projectTime=0) {
  const s=Math.max(.65,Math.min(2.2,Math.min(width,height)/720));
  const radius=Math.max(0,Math.min(40,(visual.borderRadiusPx??8)*s));
  const background=visual.borderColor||'#090A0C';
  const inset=visual.frameStyle==='ska_checker'?Math.max(12,Math.round(16*s)):0;
  const round=(x:number,y:number,w:number,h:number,r:number)=>{ctx.beginPath();ctx.roundRect(x,y,Math.max(1,w),Math.max(1,h),Math.max(0,Math.min(r,w/2,h/2)));};
  ctx.fillStyle=background;ctx.fillRect(0,0,width,height);
  if(inset){const square=Math.max(6,Math.round(inset/2));for(const y of [0,height-inset])for(let r=0;r<2;r++)for(let c=0;c<Math.ceil(width/square);c++){ctx.fillStyle=(r+c)%2?'#090A0C':'#F4F4F5';ctx.fillRect(c*square,y+r*square,square,Math.min(square,inset-r*square));}}
  for(const tile of tiles){
    const {x,y,width:w,height:h,track}=tile;
    const v=track? videos.get(track.id):undefined;
    ctx.save();round(x,y,w,h,radius);ctx.clip();ctx.fillStyle='#161b21';ctx.fillRect(x,y,w,h);
    if(v&&track&&clipSourceTime(track,projectTime)!==null&&('videoWidth' in v?v.readyState>=2&&v.videoWidth>0:v.displayWidth>0)){
      const vw='videoWidth' in v?v.videoWidth:v.displayWidth,vh='videoHeight' in v?v.videoHeight:v.displayHeight;
      const fit=visual.fit==='track'||!visual.fit?track.fitMode:visual.fit;
      if(!drawVisualFx(ctx,v,track,fit,x,y,w,h)){
      if(track.mirrored){ctx.translate(x+w,y);ctx.scale(-1,1);}
      const dx=track.mirrored?0:x, dy=track.mirrored?0:y;
      if(fit==='contain'){
        const factor=Math.min(w/vw,h/vh)*(track.zoom??1), dw=vw*factor,dh=vh*factor;
        ctx.drawImage(v,dx+(w-dw)/2,dy+(h-dh)/2,dw,dh);
      }else{const crop=computeCoverCrop(vw,vh,w,h,track.zoom??1);ctx.drawImage(v,crop.sx,crop.sy,crop.sw,crop.sh,dx,dy,w,h);}
      }
    }else{
      ctx.fillStyle='#8f9ba9';ctx.font=`500 ${Math.min(w/9,Math.max(14,22*s))}px sans-serif`;ctx.textAlign='center';ctx.textBaseline='middle';ctx.fillText(track?.name||'Pista',x+w/2,y+h/2,Math.max(1,w-12*s));
    }
    ctx.restore();
    if(visual.frameStyle==='outline'||visual.frameStyle==='metal_rivets'){
      ctx.save();round(x+1,y+1,w-2,h-2,radius);ctx.strokeStyle=visual.frameStyle==='metal_rivets'?'#b9a269':'rgba(255,255,255,.5)';ctx.lineWidth=Math.max(1,2*s);ctx.stroke();
      if(visual.frameStyle==='metal_rivets'){ctx.fillStyle='#D4D4D8';const pad=Math.min(w/4,h/4,10*s);for(const [cx,cy] of [[x+pad,y+pad],[x+w-pad,y+pad],[x+pad,y+h-pad],[x+w-pad,y+h-pad]]){ctx.beginPath();ctx.arc(cx,cy,2.5*s,0,Math.PI*2);ctx.fill();}}ctx.restore();
    }
    if(visual.showTrackNames&&track){ctx.save();round(x,y,w,h,radius);ctx.clip();const size=Math.min(w/9,Math.max(12,17*s)),pad=8*s;ctx.font=`600 ${size}px sans-serif`;const bw=Math.min(w-2*pad,ctx.measureText(track.name).width+2*pad);if(bw>0){ctx.fillStyle='rgba(12,16,20,.82)';round(x+pad,y+h-size-3*pad,bw,size+2*pad,5*s);ctx.fill();ctx.fillStyle='#fff';ctx.textBaseline='middle';ctx.textAlign='left';ctx.fillText(track.name,x+2*pad,y+h-size/2-2*pad,Math.max(1,bw-2*pad));}ctx.restore();}
  }
  const title=(visual.watermarkTitle??'').trim();
  if(title){ctx.save();const size=Math.max(14,24*s),pad=12*s;ctx.font=`600 ${size}px sans-serif`;const bw=Math.min(width-4*pad,ctx.measureText(title).width+2*pad),bh=size+2*pad;const x=(width-bw)/2,y=visual.titlePosition==='top'?inset+pad:height-inset-pad-bh;ctx.fillStyle='rgba(10,14,18,.86)';round(x,y,bw,bh,7*s);ctx.fill();ctx.fillStyle='#fff';ctx.textAlign='center';ctx.textBaseline='middle';ctx.fillText(title,width/2,y+bh/2,Math.max(1,bw-2*pad));ctx.restore();}
  if(visual.showLogo&&logo&&logo.complete&&logo.naturalWidth){const z=Math.min(width,height)*.14,pad=12*s,zh=z*logo.naturalHeight/logo.naturalWidth;ctx.save();ctx.globalAlpha=.95;ctx.drawImage(logo,width-z-pad,inset+pad,z,zh);ctx.restore();}
}
export function loadCompositionLogo():Promise<HTMLImageElement|null>{return new Promise(resolve=>{const image=new Image();const timer=window.setTimeout(()=>resolve(null),1500);image.onload=()=>{window.clearTimeout(timer);resolve(image);};image.onerror=()=>{window.clearTimeout(timer);resolve(null);};image.src='/jmc-watermark.png';});}
