// What the performance monitor learns about the nimis process and the machine it runs on. The
// renderer's own measurements (frames, interactions, renders) stay in the renderer (perfMonitor.ts).

/** One process of the app: the main process, the window's renderer, the GPU process, a browser panel's page. */
export interface PerfProcess {
  pid: number;
  /** Electron's process type: Browser (the main process), Tab, GPU, Utility... */
  type: string;
  /** What it is, where that's known: the page a renderer shows, a utility's service name. */
  label: string;
  /** Percent of one core since the last sample. */
  cpu: number;
  /** Working set, in MB. */
  memoryMb: number;
}

export interface MainPerfStats {
  /** When this sample was taken (ms since the epoch). */
  at: number;
  /** How late the main process's event loop ran timers since the last sample, in ms. High numbers mean IPC replies and events waited. */
  eventLoop: { mean: number; p99: number; max: number };
  /** The main process's CPU since the last sample, percent of one core. */
  mainCpu: number;
  /** The main process's heap and resident size, in MB. */
  heapMb: number;
  rssMb: number;
  /** The machine's 1-minute load average and core count: a load well above the cores means everything waits for CPU. */
  load: number;
  cores: number;
  /** Every process of the app, where the host can list them (the Electron app; not the browser sandbox). */
  processes: PerfProcess[] | null;
}
