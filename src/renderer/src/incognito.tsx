import { createRoot } from "react-dom/client";
import type { IncognitoApi } from "@shared/incognito";
import { IncognitoSession } from "./IncognitoSession";
import "./styles.css";

const api = (window as Window & { incognito?: IncognitoApi }).incognito;
if (api) {
  document.documentElement.classList.toggle("dark", matchMedia("(prefers-color-scheme: dark)").matches);
  document.addEventListener("dragover", event => event.preventDefault());
  document.addEventListener("drop", event => event.preventDefault());
  const root = createRoot(document.getElementById("root")!);
  root.render(<IncognitoSession api={api} info={undefined} />);
  void api.start().catch(() => null).then(info => root.render(<IncognitoSession api={api} info={info} />));
}
