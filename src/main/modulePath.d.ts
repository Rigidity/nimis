// electron-vite builds a module imported with `?modulePath` as an entry of its own and gives the
// importer its built path, for worker threads (see speechWorker.ts). Declared here rather than through
// electron-vite/node's types, which would also make process.env.ELECTRON_RENDERER_URL read-only.
declare module "*?modulePath" {
  const path: string;
  export default path;
}
