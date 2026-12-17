// Both source rewriting and launching belong exclusively to the disposable hosted job.
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { join, sep } from "node:path";

const env = process.env;
assert.equal(process.platform, "darwin");
assert.equal(env.GITHUB_ACTIONS, "true");
assert.equal(env.RUNNER_ENVIRONMENT, "github-hosted");
export const state = realpathSync(env.NIMIS_SMOKE_DIR);
const root = realpathSync(join(state, ".."));
assert(root.startsWith(realpathSync(env.RUNNER_TEMP) + sep + "incognito."));
assert.equal(realpathSync("."), join(root, "source"));
assert.equal(realpathSync(env.HOME), join(root, "home"));
assert.equal(state, join(root, "state"));
