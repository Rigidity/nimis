import { createRoot } from "react-dom/client";
import type { IncognitoApi } from "@shared/incognito";
import { IncognitoSession } from "./IncognitoSession";
import "./styles.css";

const api = (window as Window & { incognito?: IncognitoApi }).incognito;
if (location.protocol === "file:") {
  document.documentElement.classList.toggle("dark", matchMedia("(prefers-color-scheme: dark)").matches);
  document.addEventListener("dragover", event => event.preventDefault());
  document.addEventListener("drop", event => event.preventDefault());
  const root = createRoot(document.getElementById("root")!);
  if (!api) {
    root.render(
      <main className="space-y-4 p-6">
        <h1 className="text-base font-semibold">Incognito unavailable</h1>
        <p role="alert">The temporary window couldn’t connect to Nimis. No message was sent.</p>
        <button className="rounded-md border px-3 py-2" onClick={() => window.close()}>Close window</button>
      </main>,
    );
  } else {
    root.render(<IncognitoSession api={api} info={undefined} />);
    void Promise.resolve().then(() => api.start()).catch(() => null)
      .then(info => root.render(<IncognitoSession api={api} info={info} />));
  }
}
