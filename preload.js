const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronApi', {
  setPreviewUrl: (url) => ipcRenderer.invoke('set-preview-url', { url }),
  setPreviewMode: (mode) => ipcRenderer.invoke('set-preview-mode', { mode }),
  startRecording: (url) => ipcRenderer.invoke('start-recording', { url }),
  stopRecording: () => ipcRenderer.invoke('stop-recording'),
  saveSteps: () => ipcRenderer.invoke('save-steps'),
  getStatus: () => ipcRenderer.invoke('get-status'),
  onRecordingStatus: (callback) => ipcRenderer.on('recording-status', (_event, value) => callback(value)),
  onRecordingFinished: (callback) => ipcRenderer.on('recording-finished', (_event, value) => callback(value)),
  onRecordingSteps: (callback) => ipcRenderer.on('recording-steps', (_event, value) => callback(value)),
  recorderControl: (action) => ipcRenderer.invoke('recorder-control', { action }),
  recordAssertion: (assertionType, value) => ipcRenderer.invoke('record-assertion', { assertionType, value }),
});
