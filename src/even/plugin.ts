import {
  AudioInputSource, CreateStartUpPageContainer, DeviceConnectType, type EvenAppBridge,
  OsEventTypeList as E, RebuildPageContainer, StartUpPageCreateResult, TextContainerProperty, TextContainerUpgrade,
} from "@evenrealities/even_hub_sdk";
import { rms } from "../shared/voiceActivity";
import type { Templates } from "./storage";
import { Conversation, LISTENING, type Ask } from "./conversation";

type Bridge = Pick<EvenAppBridge, "createStartUpPageContainer" | "audioControl" | "textContainerUpgrade" |
  "getDeviceInfo" | "rebuildPageContainer" | "onDeviceStatusChanged" | "onEvenHubEvent" | "shutDownPageContainer">;

const target = { containerID: 1, containerName: "nimis" };
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function waitForGlasses(bridge: Bridge, cancelled?: AbortSignal) {
  // A QR scan can arrive while Bluetooth is reconnecting. Startup is one-shot.
  for (let attempt = 0; attempt < 6; attempt++) {
    const device = await Promise.race([bridge.getDeviceInfo().catch(() => null), delay(1200)]);
    if (!device) return false;
    const { isInCase, connectType, isWearing } = device.status;
    if (!isInCase && (connectType === DeviceConnectType.Connected || connectType === DeviceConnectType.None)) return !!isWearing;
    if (attempt === 5) throw new Error("G2 not connected");
    await delay(900);
    if (cancelled?.aborted) return false;
  }
  return false;
}

export async function openDisplay(bridge: Pick<Bridge, "createStartUpPageContainer" | "textContainerUpgrade" | "rebuildPageContainer">, cancelled?: AbortSignal) {
  const page = new CreateStartUpPageContainer({
    containerTotalNum: 1,
    textObject: [new TextContainerProperty({
      ...target, xPosition: 0, yPosition: 0, width: 576, height: 288,
      paddingLength: 8, borderWidth: 0, isEventCapture: 1, content: "Nimis\nStarting..."
    })],
  });
  const result = await bridge.createStartUpPageContainer(page);
  if (result === StartUpPageCreateResult.success || cancelled?.aborted) return;
  // Even can retain this page across a reload (including Teach again). Confirm
  // an update or a complete rebuild before registering any mic controls.
  if (result === StartUpPageCreateResult.invalid) {
    const update = new TextContainerUpgrade({ ...target, content: "Nimis\nConnecting..." });
    if (await bridge.textContainerUpgrade(update).catch(() => false) || cancelled?.aborted) return;
    await delay(900);
    if (cancelled?.aborted || await bridge.rebuildPageContainer(new RebuildPageContainer(page)).catch(() => false)) return;
  }
  throw new Error("Display unavailable");
}

export async function connect(bridge: Bridge, ask: Ask, show: (text: string) => void, host = window, templates?: Templates, learned?: (patterns: Templates) => void, cancelled?: AbortSignal, meter?: (level: number) => void) {
  let seenWorn = await waitForGlasses(bridge, cancelled);
  if (cancelled?.aborted) return;
  await openDisplay(bridge, cancelled);
  if (cancelled?.aborted) return;
  let closed = false, online = true, opening = false, operation = 0;
  let foreground = true, removed = false;
  let state: "Off" | "Checking" | "Starting" | "Active" | "Stopping" | "Stop failed" = "Off";
  let offSince = -Infinity;
  let lastFrame = 0, lastTap = -Infinity, lastLate = -Infinity, requested = 0;
  let latest = "", full = "", delivered = "", drawing = 0, lastTick = Date.now();
  let render = 0, pendingSince = 0;
  const conversation = new Conversation(ask, draw, templates, learned);

  // The phone keeps the whole reply. Keep the state line visible on the G2.
  function draw(text: string) {
    full = text;
    const [title, ...body] = text.split("\n");
    const detail = body.join(" ").replace(/\s+/g, " ").trim();
    latest = title + "\n" + (detail.length > 85 ? detail.slice(0, 82).replace(/[\uD800-\uDBFF]$/, "") + "..." : detail);
    if (drawing || latest !== delivered) {
      if (title === startPrompt) show("Off  /  Updating G2 display\nIf this stalls, reconnect glasses and reopen plugin.");
      else if (state === "Active") show(title + "\nWait for G2 display");
      else show(text);
    } else show(text);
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
    if (ok && latest === content) show(full);
    if (!ok && state === "Active") void off("Display failed");
    else if (latest !== content) void flush();
  }

  const startPrompt = "Off  /  Tap temple to start";
  function showOff(reason = "") {
    if (closed) draw("Off  /  Check phone");
    else if (!online) draw("Off  /  Disconnected\nReconnect G2");
    else if (removed) draw("Off  /  Put on G2");
    else if (!foreground) draw("Off  /  Reopen plugin");
    else draw(startPrompt + (reason ? "\n" + reason : ""));
  }

  function stopFailed(message = "Stop unconfirmed") {
    state = "Stop failed";
    if (closed || !foreground) draw(message + ". Exit plugin.");
    else if (!online) draw(message + "\nReconnect G2 or exit");
    else draw(message + "\nTap to retry stop or exit");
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
    if (!ok) return stopFailed();
    if (!opening) {
      state = "Off";
      offSince = Date.now();
      showOff(reason);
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
      showOff();
    }
    if (state === "Active" && expired()) void off("Audio paused");
    if (state === "Starting" && Date.now() - requested > 15000) void off("Start timed out");
    if (state === "Stopping" && Date.now() - requested > 5000) stopFailed();
    lastTick = Date.now();
    void flush();
  }

  bridge.onEvenHubEvent(({ audioEvent, sysEvent, textEvent, jsonData }) => {
    const now = Date.now();
    if (audioEvent?.audioPcm.byteLength) {
      if ((state === "Off" || state === "Checking") && audioEvent.source === AudioInputSource.Glasses) {
        lastLate = now;
        if (now - offSince > 1000) {
          stopFailed("Audio after stop");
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
      if (!conversation.listening && pending) return;
      const local = conversation.listening && !delivered.startsWith(LISTENING);
      const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
      const pcm = Float32Array.from({ length: bytes.length / 2 }, (_, i) => data.getInt16(i * 2, true) / 32768);
      if (meter && delivered.includes("Teach ")) meter(rms(pcm));
      conversation.feed(pcm,
        local ? "local" : pending ? "pending" : "ready");
      return;
    }
    // Both the system and the captured text container can report lifecycle
    // changes. Only system taps may omit the zero-valued event type.
    if (sysEvent?.imuData) return;
    if (sysEvent && sysEvent.eventType === undefined &&
        Object.keys(jsonData ?? {}).some(key => !/^event_?source$/i.test(key))) return;
    switch (sysEvent ? sysEvent.eventType ?? E.CLICK_EVENT : textEvent?.eventType) {
      case E.CLICK_EVENT:
        if (!sysEvent && textEvent?.containerID !== target.containerID) return;
        if (closed || !online || now - lastTap < 350) return;
        lastTap = now;
        if (state === "Off") {
          // A second tap against stale "Tap for Off" must never reopen the mic.
          if (!opening && foreground && !removed && !drawing && latest === delivered && delivered.startsWith(startPrompt)) void start();
        } else if (state !== "Stopping") void off("Tap");
        break;
      case E.DOUBLE_CLICK_EVENT:
        foreground = false;
        void off("Exit").then(() => bridge.shutDownPageContainer(1)).catch(() => {});
        break;
      case E.ABNORMAL_EXIT_EVENT:
      case E.SYSTEM_EXIT_EVENT:
      case E.FOREGROUND_EXIT_EVENT:
        foreground = false;
        void off("Exit");
        break;
      case E.FOREGROUND_ENTER_EVENT:
        foreground = true;
        if (state === "Off") showOff();
        else if (state === "Stop failed") stopFailed();
        tick();
        break;
    }
  });
  bridge.onDeviceStatusChanged(({ connectType, isWearing, isInCase }) => {
    const connected = connectType === DeviceConnectType.Connected;
    // The SDK also reports false when the host omits wear status. Only
    // infer removal after a positive reading, or a trip to the case.
    const wasRemoved = removed;
    if (isWearing) seenWorn = true;
    removed = !!isInCase || (seenWorn && !isWearing);
    if (online === connected) {
      if (removed && !wasRemoved) void off("Glasses removed");
      else if (!removed && wasRemoved && state === "Off") showOff();
      return;
    }
    online = connected;
    drawing = 0;
    delivered = "";
    void off(online ? "Reconnected" : "Disconnected");
  });
  host.addEventListener("pagehide", () => {
    foreground = false;
    void off("Page closed");
  });
  host.setInterval(tick, 1000);
  showOff(templates ? "Phrases ready" : "Teach in a quiet room");
  return async () => {
    closed = true;
    await off("Forgetting");
    return state === "Off";
  };
}
