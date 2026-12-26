import {
  AudioInputSource, CreateStartUpPageContainer, DeviceConnectType, type EvenAppBridge,
  OsEventTypeList as E, TextContainerProperty, TextContainerUpgrade,
} from "@evenrealities/even_hub_sdk";
import type { Templates } from "./storage";
import { Conversation, type Ask } from "./conversation";

type Bridge = Pick<EvenAppBridge, "createStartUpPageContainer" | "audioControl" | "textContainerUpgrade" |
  "onDeviceStatusChanged" | "onEvenHubEvent" | "shutDownPageContainer">;

export async function connect(bridge: Bridge, ask: Ask, show: (text: string) => void, host = window, templates?: Templates, learned?: (patterns: Templates) => void, cancelled?: AbortSignal) {
  const target = { containerID: 1, containerName: "nimis" };
  const page = new CreateStartUpPageContainer({
    containerTotalNum: 1,
    textObject: [new TextContainerProperty({
      ...target, xPosition: 0, yPosition: 0, width: 576, height: 288,
      paddingLength: 8, borderWidth: 0, isEventCapture: 1, content: "Nimis\nStarting..."
    })],
  });
  if (await bridge.createStartUpPageContainer(page) !== 0) throw new Error("Display unavailable");

  if (cancelled?.aborted) return;
  let closed = false, online = true, opening = false, operation = 0;
  let state: "Off" | "Checking" | "Starting" | "Active" | "Stopping" | "Stop failed" = "Off";
  let offSince = -Infinity;
  let lastFrame = 0, lastTap = -Infinity, lastLate = -Infinity, requested = 0;
  let latest = "", delivered = "", drawing = 0, lastTick = Date.now();
  let render = 0, pendingSince = 0;
  const conversation = new Conversation(ask, draw, templates, learned);

  // The phone keeps the whole reply. Keep the state line visible on the G2.
  function draw(text: string) {
    show(text);
    const [title, ...body] = text.split("\n");
    const detail = body.join(" ").replace(/\s+/g, " ").trim();
    latest = title + "\n" + (detail.length > 85 ? detail.slice(0, 82) + "..." : detail);
    void flush();
  }

  async function flush() {
    if (drawing || !online || latest === delivered) return;
    const id = drawing = ++render;
    pendingSince = Date.now();
    const content = latest;
    const ok = await bridge.textContainerUpgrade(new TextContainerUpgrade({ ...target, content })).catch(() => false);
    if (drawing !== id) return;
    drawing = 0;
    delivered = ok ? content : "";
    if (!ok && state === "Active") void off("Display failed");
    else if (latest !== content) void flush();
  }

  async function off(reason: string) {
    const id = ++operation;
    requested = Date.now();
    conversation.reset();
    state = "Stopping";
    draw("Stopping mic...\n" + reason);
    const ok = await Promise.race([
      bridge.audioControl(false).catch(() => false),
      new Promise<false>(resolve => setTimeout(() => resolve(false), 5000)),
    ]);
    if (id !== operation) return;
    if (!ok) {
      state = "Stop failed";
      draw(closed ? "Stop unconfirmed. Exit plugin." : "Stop failed  /  Tap to retry\nExit if mic stays on");
    } else if (!opening) {
      state = "Off";
      offSince = Date.now();
      draw("Off  /  Tap to start\n" + reason);
    }
  }

  async function start() {
    const id = ++operation;
    requested = Date.now();
    state = "Starting";
    opening = true;
    draw("Starting  /  Tap to stop\nAllow G2 mic on phone");
    const ok = await bridge.audioControl(true, AudioInputSource.Glasses).catch(() => false);
    opening = false;
    // A cancelled open can take effect after the first stop.
    if (id !== operation) return off("Start cancelled");
    if (!ok) return off("Check mic permission");
    lastFrame = Date.now();
    state = "Active";
    conversation.wait();
  }

  function expired() {
    const now = Date.now();
    return now - lastTick > 5000 || now - lastFrame > 5000;
  }
  function tick() {
    if (drawing && Date.now() - pendingSince > 4000) {
      drawing = 0;
      delivered = "";
      if (state === "Active" || state === "Starting") void off("Display timed out");
    }
    if (state === "Checking" && Date.now() - lastLate > 1000) {
      state = "Off";
      draw("Off  /  Tap to start");
    }
    if (state === "Active" && expired()) void off("Audio paused");
    if (state === "Starting" && Date.now() - requested > 15000) void off("Start timed out");
    if (state === "Stopping" && Date.now() - requested > 5000) {
      state = "Stop failed";
      draw(closed ? "Stop unconfirmed. Exit plugin." : "Stop unconfirmed\nTap to retry or exit");
    }
    lastTick = Date.now();
    void flush();
  }

  bridge.onEvenHubEvent(({ audioEvent, sysEvent, textEvent, jsonData }) => {
    const now = Date.now();
    if (audioEvent?.audioPcm.byteLength) {
      if ((state === "Off" || state === "Checking") && audioEvent.source === AudioInputSource.Glasses) {
        lastLate = now;
        if (now - offSince > 1000) {
          state = "Stop failed";
          draw(closed ? "Audio after stop. Exit plugin." : "Audio after stop!\nTap to retry stop or exit");
        } else if (state !== "Checking") {
          state = "Checking";
          draw("Checking stop...\nWait for Off");
        }
      }
      if (state !== "Active") return;
      if (expired()) return void off("Audio paused");
      lastFrame = now;
      const bytes = audioEvent.audioPcm;
      if (audioEvent.source !== AudioInputSource.Glasses || bytes.length % 2) return void off("Check G2 mic");
      // Never teach or forward speech before the wearer sees the new state.
      const pending = !!drawing || latest !== delivered;
      if (conversation.listening ? !delivered.startsWith("Listening") : pending) return;
      const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
      conversation.feed(Float32Array.from({ length: bytes.length / 2 }, (_, i) => data.getInt16(i * 2, true) / 32768), pending);
      return;
    }
    // The host normally sends system taps (protobuf can omit zero).
    // Only accept an explicit click on our text container as an alternative.
    if (sysEvent?.imuData) return;
    if (!sysEvent && !(textEvent?.containerID === target.containerID && textEvent.eventType === E.CLICK_EVENT)) return;
    if (sysEvent && sysEvent.eventType === undefined &&
        Object.keys(jsonData ?? {}).some(key => !/^event_?source$/i.test(key))) return;
    switch (sysEvent?.eventType ?? E.CLICK_EVENT) {
      case E.CLICK_EVENT:
        if (closed || !online || now - lastTap < 350) return;
        lastTap = now;
        if (state === "Off" && !opening) void start();
        else if (state !== "Stopping") void off("Tap");
        break;
      case E.DOUBLE_CLICK_EVENT:
        void off("Exit").then(() => bridge.shutDownPageContainer(1)).catch(() => {});
        break;
      case E.ABNORMAL_EXIT_EVENT:
      case E.SYSTEM_EXIT_EVENT:
        void off("Exit");
        break;
      case E.FOREGROUND_ENTER_EVENT:
        tick();
        break;
    }
  });
  bridge.onDeviceStatusChanged(({ connectType }) => {
    const connected = connectType === DeviceConnectType.Connected;
    if (online === connected) return;
    online = connected;
    drawing = 0;
    delivered = "";
    void off(online ? "Reconnected" : "Disconnected");
  });
  host.addEventListener("pagehide", () => void off("Page closed"));
  host.setInterval(tick, 1000);
  draw("Off  /  Tap to start\n" + (templates ? "Phrases ready" : "Teach in a quiet room"));
  return async () => {
    closed = true;
    await off("Forgetting");
    return state === "Off";
  };
}
