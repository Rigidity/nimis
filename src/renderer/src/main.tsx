import { Profiler, StrictMode } from "react";
// The profiling build, so <Profiler>s report timings in the built app too, for the performance monitor.
import { createRoot } from "react-dom/profiling";
import { ServerForms } from "./ServerForms";
import { App } from "./App";
import { ErrorBoundary } from "./ErrorBoundary";
import { syncAnimationPhases } from "./animationSync";
import { startAppearance } from "./appearance";
import { httpBridge } from "./httpBridge";
import { withPairedThreads } from "./pairedApi";
import { installPerfMonitor, onProfilerRender } from "./perfMonitor";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import "./styles.css";

// In Electron the preload script provides the backend's calls; in a browser they go over HTTP. Either way
// the ones about linked computers' threads go to those computers.
window.nimis = withPairedThreads(window.nimisHost ?? httpBridge());

// Before the first paint, in the theme this device last showed.
startAppearance();

// A file dropped anywhere but a composer would otherwise open in place of the app. The composers
// take drops themselves, and say so by handling the event first.
for (const type of ["dragover", "drop"] as const) {
  document.addEventListener(type, (e) => {
    if (e.defaultPrevented || !e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "none";
  });
}

// Spinners, pulses and shimmers step together, so the window changes about 10 times a second
// however many of them run (see animationSync.ts).
syncAnimationPhases(document);

// Before the app renders, so the monitor's event listener runs first and can time the others.
installPerfMonitor();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary>
      <TooltipProvider delayDuration={400}>
        <Profiler id="app" onRender={onProfilerRender}>
          <App />
          <ServerForms />
        </Profiler>
        <Toaster
          position="bottom-right"
          offset={{ right: "calc(24px + env(safe-area-inset-right))", bottom: "calc(24px + env(safe-area-inset-bottom))" }}
          mobileOffset={{ bottom: "calc(16px + env(safe-area-inset-bottom))" }}
        />
      </TooltipProvider>
    </ErrorBoundary>
  </StrictMode>,
);
