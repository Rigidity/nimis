// Runs before every test file: isolate tests from the user's own git and shell configuration,
// and remove the temporary folders they create.

import { afterAll } from "vitest";
import { removeTempDirs } from "./helpers";

Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "nimis test",
  GIT_AUTHOR_EMAIL: "test@localhost",
  GIT_COMMITTER_NAME: "nimis test",
  GIT_COMMITTER_EMAIL: "test@localhost",
  // Setup scripts run through $SHELL -l; keep the user's profile out of tests.
  SHELL: "/bin/sh",
});

afterAll(removeTempDirs);
