import { createRoot } from "react-dom/client";
import type { IncognitoApi } from "@shared/incognito";
import { IncognitoSession } from "./IncognitoSession";
import "./styles.css";

const api = (window as Window & { incognito?: IncognitoApi }).incognito;
const inset = navigator.userAgent.includes("Macintosh");
if (location.protocol === "file:") {
  document.documentElement.classList.toggle("dark", matchMedia("(prefers-color-scheme: dark)").matches);
  document.addEventListener("dragover", event => event.preventDefault());
  document.addEventListener("drop", event => event.preventDefault());
  const root = createRoot(document.getElementById("root")!);
  if (!api) {
    root.render(
      <main className={inset ? "drag space-y-4 p-6 pt-12" : "space-y-4 p-6"}>
        <h1 className="text-base font-semibold">Incognito unavailable</h1>
        <p role="alert">Incognito couldn’t connect to Nimis. No message was sent. Close the Nimis window to dismiss it.</p>
      </main>,
    );
  } else {
    root.render(<IncognitoSession api={api} info={undefined} inset={inset} />);
    void Promise.resolve().then(() => api.start()).catch(() => null)
      .then(info => root.render(<IncognitoSession api={api} info={info} inset={inset} />));
  }
}
