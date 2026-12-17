import { contextBridge, ipcRenderer } from "electron";
import type { IncognitoApi } from "@shared/incognito";

const api: IncognitoApi = {
  start: () => ipcRenderer.invoke("incognito:start"),
  send: (text, images) => ipcRenderer.invoke("incognito:send", text, images),
};
contextBridge.exposeInMainWorld("incognito", api);
