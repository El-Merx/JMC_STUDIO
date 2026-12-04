'use strict';
const { contextBridge, ipcRenderer } = require('electron');

if (process.platform === 'win32') {
  contextBridge.exposeInMainWorld('atlasDesktop', {
    chooseVstFolder: () => ipcRenderer.invoke('atlas:choose-vst-folder'),
  });
}
