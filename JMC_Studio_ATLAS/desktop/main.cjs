'use strict';
const {app,BrowserWindow,session,dialog,Menu,ipcMain}=require('electron');
// BUG-004: WebMIDI input is not a Chromium user gesture; allow immediate audio output for live VSTi monitoring on launch.
app.commandLine?.appendSwitch('autoplay-policy','no-user-gesture-required');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),{spawn}=require('node:child_process');
const {randomBytes}=require('node:crypto');
const token=randomBytes(32).toString('hex');
const port=Number(process.env.JMC_ATLAS_PORT||3011);if(!Number.isInteger(port)||port<1024||port>65535)throw Error('Puerto ATLAS inválido');
const origin='http://localhost:'+port, root=path.resolve(__dirname,'..');
if(process.platform==='win32')ipcMain?.handle('atlas:choose-vst-folder',async event=>{
 if(!win||event.sender!==win.webContents||event.senderFrame!==win.webContents.mainFrame||!trusted(event.senderFrame.url))throw Error('Ventana no autorizada.');
 const result=await dialog.showOpenDialog(win,{title:'Carpeta de plugins VST3',properties:['openDirectory']});
 return result.canceled?null:result.filePaths[0]??null;
});
const base=path.join(process.env.LOCALAPPDATA||app.getPath('appData'),'JMCStudioAtlas');fs.mkdirSync(base,{recursive:true});app.setPath('userData',path.join(base,'Profile'));app.setAppUserModelId('JMCStudio.Atlas');
const logDir=path.join(base,'logs');fs.mkdirSync(logDir,{recursive:true});
let buildCommit='unverified';try{buildCommit=JSON.parse(fs.readFileSync(path.join(root,'build-info.json'),'utf8')).commit||buildCommit;}catch{}
let appVersion='4.1.2';try{appVersion=JSON.parse(fs.readFileSync(path.join(root,'version.json'),'utf8')).version||appVersion;}catch{}
const SPLASH_BG={atlas:'#0b0f13','flagship-violet':'#100e18',violet:'#100e18','flagship-gold':'#12100c',warm:'#12100c',forest:'#0c120e',ocean:'#0b1016',rose:'#140d11',ruby:'#140c0f',copper:'#140f0c',aurora:'#0b1310',neon:'#0e120a',midnight:'#0b0e17',obsidian:'#0d0f12',graphite:'#0f1115',slate:'#0d1016',lavender:'#110e17',sand:'#13110d'};
function readSavedTheme(){try{const raw=JSON.parse(fs.readFileSync(path.join(base,'ui-prefs.json'),'utf8'));if(raw&&typeof raw.theme==='string'&&SPLASH_BG[raw.theme])return raw.theme;}catch{}return 'atlas';}
const logSession=String(Date.now())+'-'+randomBytes(4).toString('hex');
const bundled=path.join(root,'runtime','ffmpeg-8.1.2','bin');const bundleEnv=fs.existsSync(path.join(bundled,'ffmpeg.exe'))?{JMC_FFMPEG:path.join(bundled,'ffmpeg.exe'),JMC_FFPROBE:path.join(bundled,'ffprobe.exe'),JMC_FFMPEG_COMPAT:path.join(root,'runtime','ffmpeg-8.0.1','bin','ffmpeg.exe')}:{};
function log(name,data){try{const file=path.join(logDir,logSession+'-'+name);fs.appendFileSync(file,Buffer.isBuffer(data)?data:String(data)+'\n');}catch{}}
// Record actual Chromium acceleration, never force an unsupported GPU/driver.
let gpuLogged=false;
function logGpuFeatures(){
 if(gpuLogged)return;
 try{
  const features=app.getGPUFeatureStatus?.();
  if(!features||!Object.keys(features).length)return;
  gpuLogged=true;
  log('gpu-features.json',JSON.stringify({commit:buildCommit,features,hardwareAcceleration:app.isHardwareAccelerationEnabled?.()??null}));
 }catch(e){log('electron.log','GPU feature query: '+String(e.message||e));}
}
app.on('gpu-info-update',logGpuFeatures);
function status(){return new Promise(resolve=>{const req=http.get({hostname:'127.0.0.1',port,path:'/api/desktop/status',timeout:800},res=>{let body='';res.on('data',v=>{body+=v;if(body.length>16384)req.destroy();});res.on('end',()=>{try{resolve(res.statusCode===200?JSON.parse(body):null)}catch{resolve(null)}});res.on('error',()=>resolve(null));});req.on('timeout',()=>req.destroy());req.on('error',()=>resolve(null));});}
const wait=ms=>new Promise(r=>setTimeout(r,ms));let child=null,win=null,splash=null,closing=false,closeBusy=false,engineReady=false,quitting=false,shutdownPromise=null,shutdownDone=false;
function shutdown(){if(shutdownPromise)return shutdownPromise;shutdownPromise=new Promise(resolve=>{const req=http.request({hostname:'127.0.0.1',port,path:'/api/desktop/shutdown',method:'POST',headers:{'x-jmc-desktop-token':token},timeout:2200},res=>{res.resume();res.on('end',()=>resolve(res.statusCode===200));});req.on('error',()=>resolve(false));req.on('timeout',()=>{req.destroy();resolve(false);});req.end();});return shutdownPromise;}
function trusted(url){try{return new URL(url).origin===origin}catch{return false}}
// Chromium M124+ (BlockMidiByDefault) routes requestMIDIAccess({ sysex: false }) through 'midiSysex' while Blink still enforces sysexEnabled=false.
function allowed(p){return ['media','speaker-selection','fullscreen','midi','midiSysex'].includes(p);}
const SPLASH_MS=Number(process.env.JMC_SPLASH_MS??1200);
const iconFile=path.join(__dirname,'JMC-ATLAS-Beta-2.0.ico');
async function openSplash(){
 const activeTheme=readSavedTheme();
 const bg=SPLASH_BG[activeTheme]||'#0b0f13';
 splash=new BrowserWindow({title:'JMC Studio ATLAS '+appVersion,width:720,height:430,show:false,center:true,frame:false,resizable:false,maximizable:false,minimizable:false,closable:false,skipTaskbar:true,backgroundColor:bg,icon:iconFile,webPreferences:{nodeIntegration:false,contextIsolation:true,sandbox:true,webSecurity:true,backgroundThrottling:false}});
 splash.webContents.setWindowOpenHandler(()=>({action:'deny'}));
 splash.webContents.on('will-navigate',e=>e.preventDefault());
 await splash.loadFile(path.join(__dirname,'startup.html'),{query:{theme:activeTheme,version:appVersion,commit:buildCommit}});
 splash.show();return Date.now();
}
function closeSplash(){if(splash&&!splash.isDestroyed())splash.destroy();splash=null;}
async function launch(){if(win){win.focus();return;}if(!fs.existsSync(path.join(root,'dist/index.html')))throw Error('Compila primero ATLAS.');
 const splashStart=await openSplash();
 child=spawn(process.execPath,[path.join(root,'server','studio.mjs')],{cwd:root,env:{...process.env,...bundleEnv,JMC_BUILD_COMMIT:buildCommit,ELECTRON_RUN_AS_NODE:'1',JMC_DESKTOP_VERSION:appVersion,JMC_DESKTOP_TOKEN:token,JMC_ATLAS_PORT:String(port),JMC_USER_BASE:base},windowsHide:true,stdio:['ignore','pipe','pipe']});let failure;child.on('error',e=>{failure=e;});log('engine.log','ATLAS '+appVersion+' commit '+buildCommit+' server '+path.join(root,'server','studio.mjs'));child.stdout.on('data',v=>log('engine-stdout.log',v));child.stderr.on('data',v=>log('engine-stderr.log',v));child.on('exit',(code,signal)=>log('engine.log',JSON.stringify({code,signal})));
 let ready=false;for(let i=0;i<80;i++){if(failure)throw failure;if(child.exitCode!==null)throw Error('Motor ATLAS no inició; puerto ocupado o error.');const s=await status();if(s?.pid===child.pid&&s.version===appVersion){ready=true;break;}await wait(250);}if(!ready)throw Error('Tiempo de inicio agotado.');engineReady=true;child.on('exit',(code)=>{if(!quitting&&!closing&&engineReady&&win&&!win.isDestroyed()){engineReady=false;log('electron.log','Motor detenido: '+code);dialog.showMessageBox(win,{type:'error',message:'El servidor musical se detuvo. Guarda o respalda la sesión si es posible; cierra y vuelve a abrir ATLAS para recuperar el motor.'}).catch(()=>{});}});
 const ses=session.defaultSession;ses.setPermissionCheckHandler((wc,p,o,d)=>allowed(p,d)&&trusted(o)&&(!wc||trusted(wc.getURL())));ses.setPermissionRequestHandler((wc,p,cb,d)=>cb(allowed(p,d)&&(!wc||trusted(wc.getURL()))&&((d?.requestingUrl&&trusted(d.requestingUrl))||(d?.securityOrigin&&trusted(d.securityOrigin))||(!!wc&&trusted(wc.getURL())))));
 win=new BrowserWindow({title:'JMC Studio ATLAS · WORKSPACE PRO '+appVersion,width:1440,height:900,minWidth:800,minHeight:540,show:false,backgroundColor:SPLASH_BG[readSavedTheme()]||'#0b0f13',icon:iconFile,autoHideMenuBar:true,webPreferences:{preload:path.join(__dirname,'preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true,webSecurity:true,backgroundThrottling:false}});
 Menu.setApplicationMenu(null);win.webContents.setWindowOpenHandler(()=>({action:'deny'}));for(const event of ['will-navigate','will-redirect'])win.webContents.on(event,(e,url)=>{if(!trusted(url))e.preventDefault();});win.webContents.on('render-process-gone',(_e,d)=>log('electron.log',JSON.stringify(d)));
 win.webContents.on('will-prevent-unload',e=>{const answer=dialog.showMessageBoxSync(win,{type:'warning',buttons:['Volver al estudio','Cerrar sin respaldar'],defaultId:0,cancelId:0,message:'Hay cambios sin respaldo o una toma activa. Cerrar puede perder los cambios no guardados.'});if(answer===1)e.preventDefault();else closing=false;});
 win.on('close',e=>{if(closing)return;e.preventDefault();if(closeBusy)return;closeBusy=true;void (async()=>{try{const s=await status();if(s?.active||(!s&&child&&child.exitCode===null)){dialog.showMessageBoxSync(win,{type:'warning',message:'Hay un proceso musical activo o no se pudo verificar su estado. Cancélalo o espera a que termine antes de cerrar ATLAS.'});return;}closing=true;win.close();}finally{closeBusy=false;}})();});
 win.on('closed',()=>{win=null;quitting=true;void shutdown().finally(()=>app.quit());});await win.loadURL(origin);await wait(Math.max(0,SPLASH_MS-(Date.now()-splashStart)));if(!win||win.isDestroyed())return;win.maximize();win.show();closeSplash();logGpuFeatures();}
if(!app.requestSingleInstanceLock())app.quit();else{app.on('second-instance',()=>{if(splash&&!splash.isDestroyed()){splash.focus();}else if(win){if(win.isMinimized())win.restore();win.focus();}});app.whenReady().then(launch).catch(e=>{log('electron.log',String(e.stack||e));dialog.showErrorBox('JMC Studio ATLAS',String(e.message||e));closeSplash();app.quit();});app.on('before-quit',e=>{quitting=true;if(child&&child.exitCode===null&&!shutdownDone){e.preventDefault();void Promise.race([shutdown(),wait(2500)]).finally(()=>{shutdownDone=true;if(child&&child.exitCode===null)child.kill();app.quit();});}else if(child&&child.exitCode===null){child.kill();}});app.on('window-all-closed',()=>{if(!quitting)app.quit();});}
