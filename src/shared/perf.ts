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

/** One Node process's event loop, CPU and memory since the last sample. */
export interface LoopSample {
  /** How late the event loop ran timers, in ms. High numbers mean whatever this process does (calls, events, input) waited. */
  eventLoop: { mean: number; p99: number; max: number };
  /** Percent of one core. */
  cpu: number;
  heapMb: number;
  rssMb: number;
}

export interface MainPerfStats {
  /** When this sample was taken (ms since the epoch). */
  at: number;
  /**
   * The main process: in the app, the one whose thread also passes input to the window and puts its
   * frames on screen, so a late event loop here is lag the user feels. In the sandbox, its one process.
   */
  main: LoopSample;
  /** The backend's own process, in the app; null where the backend runs in the main process (the sandbox). */
  backend: LoopSample | null;
  /** The machine's 1-minute load average and core count: a load well above the cores means everything waits for CPU. */
  load: number;
  cores: number;
  /** Every process of the app, where the host can list them (the Electron app; not the browser sandbox). */
  processes: PerfProcess[] | null;
}
