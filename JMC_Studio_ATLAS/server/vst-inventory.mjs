import path from 'node:path';
import { readdir, lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
export function standardVstRoots(env=process.env,platform=process.platform){
 if(platform==='win32')return [...new Set([env.CommonProgramFiles&&path.win32.join(env.CommonProgramFiles,'VST3'),env['CommonProgramFiles(x86)']&&path.win32.join(env['CommonProgramFiles(x86)'],'VST3'),env.LOCALAPPDATA&&path.win32.join(env.LOCALAPPDATA,'Programs','Common','VST3'),env.JMC_VST3_DIR].filter(Boolean))];
 if(platform==='darwin')return ['/Library/Audio/Plug-Ins/VST3',path.join(homedir(),'Library/Audio/Plug-Ins/VST3'),env.JMC_VST3_DIR].filter(Boolean);
 return ['/usr/lib/vst3','/usr/local/lib/vst3',path.join(homedir(),'.vst3'),env.JMC_VST3_DIR].filter(Boolean);
}
export function validateVstFolder(folder,platform=process.platform){if(!folder)return null;if(typeof folder!=='string'||folder.length>512||folder.includes('\0'))throw Error('Ruta no válida.');if(platform==='win32'&&!/^[A-Za-z]:[\\/]/.test(folder))throw Error('Utiliza una ruta local absoluta, no una ruta de red.');if(platform!=='win32'&&!path.isAbsolute(folder))throw Error('Utiliza una ruta local absoluta.');return path.resolve(folder);}
export async function inventoryVst(roots,{maxEntries=8000,maxDepth=8,maxPlugins=600}={}){
 const plugins=[],errors=[],visited=new Set(),normalized=[...new Set(roots.filter(Boolean).map(r=>path.resolve(r)))];let count=0,truncated=false;
 async function walk(dir,depth){if(depth>maxDepth){truncated=true;return;}if(count>=maxEntries||plugins.length>=maxPlugins){truncated=true;return;}const key=process.platform==='win32'?dir.toLowerCase():dir;if(visited.has(key))return;visited.add(key);let entries;try{const info=await lstat(dir);if(!info.isDirectory()||info.isSymbolicLink())return;entries=await readdir(dir,{withFileTypes:true});}catch(e){if(depth===0&&e.code!=='ENOENT')errors.push('No se pudo leer: '+dir);return;}
 for(const entry of entries){if(++count>maxEntries||plugins.length>=maxPlugins){truncated=true;break;}if(entry.isSymbolicLink())continue;const p=path.join(dir,entry.name);if(entry.name.toLowerCase().endsWith('.vst3')&&(entry.isDirectory()||entry.isFile())){plugins.push({name:entry.name.slice(0,-5),path:p,kind:entry.isDirectory()?'Paquete':'Archivo'});continue;}if(entry.isDirectory())await walk(p,depth+1);}}
 for(const root of normalized)await walk(root,0);plugins.sort((a,b)=>a.name.localeCompare(b.name));return {roots:normalized,plugins,errors,truncated};
}
