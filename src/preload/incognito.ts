import { contextBridge, ipcRenderer } from "electron";
import type { IncognitoApi } from "@shared/incognito";

const api: IncognitoApi = {
  start: () => ipcRenderer.invoke("incognito:start"),
  send: (text, images, assistantId) => ipcRenderer.invoke("incognito:send", text, images, assistantId),
  close: () => ipcRenderer.invoke("incognito:close"),
};
contextBridge.exposeInMainWorld("incognito", api);
