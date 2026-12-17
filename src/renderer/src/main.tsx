import { Profiler, StrictMode } from "react";
// The profiling build, so <Profiler>s report timings in the built app too, for the performance monitor.
import { createRoot } from "react-dom/profiling";
import { ServerForms } from "./ServerForms";
import { App } from "./App";
import { ErrorBoundary } from "./ErrorBoundary";
import { syncAnimationPhases } from "./animationSync";
import { installHttpBridge } from "./httpBridge";
import { installPerfMonitor, onProfilerRender } from "./perfMonitor";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import "./styles.css";

// In Electron the preload script provides window.nimis; in the browser sandbox it goes over HTTP.
if (!window.nimis) installHttpBridge();

// Follow the system appearance: shadcn's dark theme hangs off a `.dark` class on <html>.
const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
const applyTheme = () => document.documentElement.classList.toggle("dark", darkQuery.matches);
applyTheme();
darkQuery.addEventListener("change", applyTheme);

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
