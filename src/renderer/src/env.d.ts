/// <reference types="vite/client" />

// React's profiling build: react-dom/client's API, with <Profiler> timings kept in production.
declare module "react-dom/profiling" {
  export * from "react-dom/client";
}
