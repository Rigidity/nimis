# Development

Commands, layout and tooling for working on Nimis itself.

In a checkout whose packages npm installed, delete `node_modules` before the first `pnpm install`. pnpm leaves some of npm's packages in place.

Put arguments straight after a command, as in `pnpm test src/main/db.test.ts`. Unlike npm, pnpm passes a `--` before them on to the script.

pnpm refuses a package published in the last day, in CI and when Nimis updates itself too. `pnpm add <package>@<version>` lists one you ask for exactly in `pnpm-workspace.yaml`, so commit that file with `pnpm-lock.yaml`.

| Command | What it does |
| --- | --- |
| `pnpm run sandbox:fake` | Serve the UI at the printed URL with a scripted agent that uses no tokens. |
| `pnpm run sandbox` | Run the browser sandbox with real agent sessions. |
| `pnpm run typecheck` | Check TypeScript across the app. |
| `pnpm run test:all` | Run the macOS and Linux packaging tests and, if they pass, the Vitest suite. Exits non-zero if either fails. Cases for another platform are skipped. Extra arguments go to Vitest, e.g. `--maxWorkers=2`. |
| `pnpm test` | Run the Vitest suite, outside CI with at most 4 workers at low priority. Add file paths to run only those, e.g. `src/main/db.test.ts`. `VITEST_MAX_WORKERS` overrides the limit, so leave it unset. Each run keeps its temporary files in one `nimis-run-<pid>-*` folder and deletes it at the end. If a run is killed, a later run deletes its folder after an hour. |
| `node --test test/mac*.test.mjs` | Exercise macOS signing, replacement and rollback in temporary directories with mocked launches. |
| `NIMIS_TEST_PACKAGE=1 pnpm test src/test/packagedMac.test.ts` | Package the last commit as a Mac app in a temporary folder, start it with its own profile and quit it. It opens a window, so it's skipped unless asked for. CI's macOS job always runs it. |
| `node --test test/linux*.test.mjs` | Exercise the Linux package's checksum, replacement and recovery in temporary directories. CI also installs, updates and rolls back a real AppImage on `main` and on PRs that change packaging (see [the workflow](../.github/workflows/linux-package.yml)). |
| `pnpm run package:linux` | Build the AppImage and its checksum in `dist/linux/app` without installing it. |
| `pnpm run package:mac` | Build and sign `dist/mac/Nimis.app` without installing it. |
| `pnpm run build` | Build the desktop app into `out/`. |
| `pnpm run relaunch my-branch` | Build a remote branch in `~/.nimis/app` and restart nimis using your existing database. |

The [browser sandbox guide](../src/sandbox/README.md) lists fake agent triggers and test options. Sandbox data lives in `.sandbox/`, separate from the desktop app.

The Electron backend lives in `src/main/`. The React UI in `src/renderer/` talks to it through `src/preload/`, with shared types in `src/shared/`.

## Prompts

[Review Nimis prompts](../PROMPTS.md) in one place. Edit the linked source and run `pnpm run prompts` to refresh it. For new prompts, add a rendering with synthetic inputs in [the generator](../scripts/prompts.ts) or surround inline source with standalone `// @prompt Short title` and `// @endprompt` comments outside the string. The test suite checks the generated file.

## Measure assistant usage locally

Run `pnpm run --silent efficiency` to print aggregate JSON from a read-only snapshot of the desktop database. Append `/path/to/nimis.db` to inspect another database. The command runs on demand, contacts no providers and writes no history. It scans retained events, so deleting a thread removes its contribution. In-flight work, turns without results and separate calls such as title generation are absent.

- **Coordination** uses the assistant thread as a proxy. Workers include every other thread, including independent work. Before the first recorded assistant handoff, the session model prefix identifies the provider when recognized. Failed and interrupted results count toward usage. Reported steps use Claude’s turn count or Codex request updates (minimum one per normal Codex result). The assistant percentage requires complete step counts. Steps vary in size and cannot establish a share of tokens or spend.
- **Overlap** estimates concurrency from result time and reported duration within one provider. It counts both sides. Unknown durations and activity outside nimis can hide overlap.
- **Cost** sums direct per-turn API list prices in USD where available, with the subset lacking plan snapshots shown separately. Actual charges and API-key use cannot be inferred. Estimated weekly points sum only existing calibrated shares, with coverage shown. Missing values stay null.
- **Throughput** uses the first automatic settlement recording each distinct merged implementation PR. Cross-provider duplicates go to unknown. Only observations in the interval (start excluded, end included) whose implementing thread last returned a successful plan-stamped result in that interval qualify. Manual settlements and unlinked work are missed. Settlement can lag a merge. This measures recorded outcomes, without verifying authorship, checks or approvals.
- **Weekly spans** use shared provider snapshots at their report times. Changed reset times, falling meters and missing or invalid readings break the series. Ratios require at least three percentage points of movement to limit rounding noise. Snapshots can be cached or partial, and shared usage includes concurrent and external work. Compare like workloads within a provider.
