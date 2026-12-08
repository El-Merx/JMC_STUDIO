// Ensure CSP-compatible same-origin worklet files are present in the production bundle.
import {readdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
const dir=process.argv[2]||'dist/assets';
const files=await readdir(dir);// Master export now uses the offline graph, not the retired master-capture worklet.
const names=['pcm-capture-worklet','precision-dsp-worklet','live-vst-output-worklet','u1-input-probe'];
for(const name of names){const file=files.find(f=>f.startsWith(name+'-')&&/\.(?:m?js)$/.test(f));if(!file)throw Error('Falta procesador separado: '+name);const body=await readFile(join(dir,file),'utf8');if(!body.includes('registerProcessor('))throw Error('Procesador inválido: '+file);const bundles=files.filter(f=>f.startsWith('index-')&&f.endsWith('.js'));let linked=false;for(const b of bundles){if((await readFile(join(dir,b),'utf8')).includes(file))linked=true;}if(!linked)throw Error('Procesador no referenciado por el bundle principal: '+file);console.log('OK procesador same-origin: '+file);}
