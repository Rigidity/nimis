import { preview } from "vite";
import { base, build, output } from "./build.mjs";

build(output, base);
const server = await preview({
  configFile: false,
  appType: "mpa",
  base,
  build: { outDir: output },
  preview: { host: "127.0.0.1" },
});
server.printUrls();
