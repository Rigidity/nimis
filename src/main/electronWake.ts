import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { BrowserWindow, dialog } from "electron";
import { WakeAlarm } from "./wake";
import { linuxAlarmAudio, macAlarmAudio } from "./wakeAudio";
import { wakePage } from "./wakePage";

const linux = process.platform === "linux";
/** Whether this computer can ring. */
export const canRing = linux || process.platform === "darwin";

/** `speak` speaks a phrase as a WAV file, where the system has no voice of its own. `acknowledged` hears that the user stopped an alarm. */
export const createWakeAlarm = (speak: (phrase: string) => Promise<Uint8Array>, acknowledged?: () => void) => new WakeAlarm({
  acknowledged,
  audio: (signal) => linux ? linuxAlarmAudio(signal, promisify(execFile), speak) : macAlarmAudio(signal, promisify(execFile)),
  async open(stop, failed, signal, test) {
    const win = new BrowserWindow({
      width: 450, height: 330, minWidth: 330, minHeight: 285, show: false,
      alwaysOnTop: true, minimizable: false, fullscreenable: false, autoHideMenuBar: true,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    win.once("closed", stop);
    const failure = () => {
      if (win.isDestroyed()) return;
      failed();
      if (!win.isDestroyed()) win.destroy();
      dialog.showErrorBox("Wake-up alarm unavailable", "The alarm window stopped working. Sound has stopped.");
    };
    signal.addEventListener("abort", () => {
      if (!win.isDestroyed()) win.destroy();
    }, { once: true });
    win.once("unresponsive", failure);
    win.webContents.once("render-process-gone", failure);
    win.webContents.on("will-navigate", (event) => event.preventDefault());
    try {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      await win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(wakePage));
    } catch (error) {
      failure();
      throw error;
    }
    let previous = "";
    win.webContents.on("did-finish-load", () => {
      if (previous) void win.webContents.executeJavaScript(previous).catch(failure);
    });
    return {
      update(requests, audioFailed) {
        if (win.isDestroyed()) return;
        const messages = requests.map((r) => r.thread + "\n" + r.message).join("\n\n");
        const status = audioFailed
          ? `Sound failed. ${linux ? "Check the sound output, and that paplay is installed. " : ""}Retrying in a few seconds.`
          : test ? "No phone notification. Press Escape to stop." : "Repeats until stopped. Check your computer’s sound output if silent.";
        const script = `document.getElementById("messages").textContent = ${JSON.stringify(messages)};
          document.getElementById("status").textContent = ${JSON.stringify(status)};`;
        if (script === previous) return;
        previous = script;
        void win.webContents.executeJavaScript(script).catch(failure);
        win.show();
      },
      close() {
        if (!win.isDestroyed()) win.destroy();
      },
    };
  },
});
