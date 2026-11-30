// Disposable benchmark harness, not an alternate product profile.
const {app,BrowserWindow}=require('electron');
const url=process.argv.find(a=>/^http:\/\/127\.0\.0\.1:\d+\/$/.test(a));
if(!url)throw Error('Missing local benchmark URL');
app.setPath('userData',process.env.JMC_BENCH_PROFILE);
app.whenReady().then(()=>{const w=new BrowserWindow({show:false,webPreferences:{nodeIntegration:false,contextIsolation:true,backgroundThrottling:false}});w.loadURL(url);w.webContents.on('render-process-gone',(_e,d)=>{console.error(d);app.exit(2);});});
