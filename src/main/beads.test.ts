import { isolatedBeads } from "../test/isolatedBeads";
import { cpSync, existsSync, unlinkSync, symlinkSync, mkdirSync, statSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { makeProject, makeRepo, sh, waitFor } from "../test/helpers";
import { Beads, taskDigest } from "./beads";
import { beadSetup } from "./beadSetup";
import { nimisMcp } from "./mcp";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function fixture() {
  const { backend, project, dir, repo, statusOf } = await makeProject();
  const thread = await backend.createThread({ projectId: project.id, workspace: "worktree", prompt: "hello" });
  await waitFor(() => statusOf(thread.id) === "idle", "first turn");
  const tools = nimisMcp(backend, thread.id);
  const root = join(repo, ".beads");
  const log = join(dir, "commands");
  const enable = (beads: "off" | "read" | "write") => backend.updateProject(project.id, { beads });
  vi.stubEnv("BEADS_DIR", "/wrong");
  vi.stubEnv("BD_DB", "/wrong");
  vi.stubEnv("BEADS_DOLT_SHARED_SERVER", "true");
  vi.stubEnv("BD_DOLT_AUTO_PUSH", "true");
  vi.stubEnv("BD_ROUTING_MODE", "auto");
  vi.stubEnv("BD_ROUTING_DEFAULT", "/wrong");
  vi.stubEnv("PATH", dir);
  const init = () => {
    mkdirSync(root);
    mkdirSync(join(root, "embeddeddolt", "demo", ".dolt"), { recursive: true });
    writeFileSync(join(root, "metadata.json"), JSON.stringify({ dolt_mode: "embedded", dolt_database: "demo" }));
  };
  const install = () => writeFileSync(join(dir, "bd"), `#!/bin/sh
[ "$BEADS_DIR" -ef "$PWD/.beads" ] && [ -z "$BD_DB" ] || exit 9
[ -z "$BEADS_DOLT_SHARED_SERVER$BD_DOLT_SHARED_SERVER" ] && [ "$BD_DOLT_AUTO_PUSH" = false ] && [ "$BD_NO_REMOTE_ADOPT" = 1 ] || exit 10
case " $* " in *" --sandbox "*) ;; *) exit 11 ;; esac
# Without both overrides, a contributor configuration would use another store.
if [ "$BD_ROUTING_MODE" != explicit ] || [ "$BD_ROUTING_DEFAULT" != . ]; then
  echo '[{"id":"other-1","title":"Foreign","status":"open"}]'
  exit 0
fi
if [ "$1" = config ] && [ -f "${log}.gate" ] && [ -f "${log}.listed" ]; then
  : > "${log}.waiting"
  while [ -f "${log}.gate" ]; do /bin/sleep 0.02; done
fi
if [ "$1" = list ] && [ -f "${log}.gate" ]; then : > "${log}.listed"; fi
if [ "$1" = show ] && [ -f "${log}.removed" ]; then echo '[{"id":"app-1","title":"First","status":"open","revision":"-42"}]'; exit 0; fi
if [ "$1" = config ]; then echo '{"key":"dolt.shared-server","value":""}'; exit 0; fi
echo "$@" >> "${log}"
if [ "$1" = show ]; then
  while [ -f "${log}.show" ]; do /bin/sleep 0.02; done
fi
case "$1" in
ready) echo '[{"id":"_app-1.1","title":"Child","status":"open","dependencies":[{"issue_id":"_app-1.1","depends_on_id":"app-1","type":"parent-child"}]}]' ;;
show|list) echo '[{"id":"app-1","title":"First","status":"open","revision":"-42","dependencies":[{"id":"app-2","dependency_type":"blocks"}]},{"id":"app-2","title":"Second","status":"open","dependencies":[{"id":"app-1","dependency_type":"parent-child"}]}]' ;;
blocked)
  if [ "$2" = --flags ]; then
    while [ -f "${log}.hold" ]; do /bin/sleep 0.02; done
    echo '[{"id":"app-1","is_blocked":false}]'; exit
  fi
  echo '[{"id":"app-1","title":"First","status":"open","blocked_by":["app-2"]}]' ;;
create) echo '{"id":"app-3","title":"Third","status":"open"}' ;;
update)
  if [ "$3" = --status=closed ]; then echo '[{"id":"app-1","title":"First","status":"closed"}]'; exit; fi
  if [ "$2" = app-2 ]; then echo "already claimed" >&2; exit 1; fi
  echo '[{"id":"app-1","title":"First","status":"in_progress"}]' ;;
dep)
  if [ "$2" = remove ]; then : > "${log}.removed"; fi
  if [ "$3" = app-2 ]; then echo '{"error":"dependency cycle"}'; exit 1; fi
  echo '{"status":"added","issue_id":"app-1","depends_on_id":"app-2"}' ;;
*) exit 1 ;;
esac`, { mode: 0o755 });
  return { backend, project, thread, tools, enable, init, install, root, log, commands: () => readFileSync(log, "utf8") };
}

it("previews the SQL-safe prefix bd uses for numeric checkout names", async () => {
  const { project, dir } = await makeProject();
  const path = join(dir, "2026-app");
  mkdirSync(join(path, ".git"), { recursive: true });
  expect(await beadSetup({ ...project, path })).toMatchObject({ state: "available", prefix: "bd_2026-app" });
});

it.each(["close", "remove_dependency"])("holds the store from show through %s against queued clients", async action => {
  const t = await fixture();
  t.init();
  t.install();
  const project = () => ({ ...t.project, beads: "write" as const });
  const bd = new Beads(project);
  const task = { id: "app-1", title: "First", status: "open" };
  writeFileSync(t.log + ".show", "");
  const write = action === "close"
    ? bd.edit({ action, id: task.id, revision: "-42", digest: taskDigest(task) })
    : bd.mutate({ action: "remove_dependency", id: task.id, dependsOn: "app-2" }, t.thread.id);
  try {
    await waitFor(() => existsSync(t.log) && t.commands().includes("show app-1"), "task check");
    const peer = new Beads(project).list("ready");
    unlinkSync(t.log + ".show");
    await Promise.all([write, peer]);
    const calls = t.commands().trim().split("\n").map(line => line.split(" ")[0]);
    expect(calls.slice(-2)).toEqual([action === "close" ? "update" : "dep", "ready"]);
  } finally {
    if (existsSync(t.log + ".show")) unlinkSync(t.log + ".show");
  }
});

it("excludes other Nimis commands from the final blocker check through closure", async () => {
  const t = await fixture();
  t.init();
  t.install();
  const bd = new Beads(() => ({ ...t.project, beads: "write" }));
  writeFileSync(t.log + ".hold", "");
  const close = bd.mutate({ action: "close", id: "app-1" }, t.thread.id);
  try {
    await waitFor(() => existsSync(t.log) && t.commands().includes("blocked --flags"), "flag check");
    const queued = bd.list("ready");
    unlinkSync(t.log + ".hold");
    await Promise.all([close, queued]);
    expect(t.commands().trim().split("\n").map(line => line.split(" ")[0])).toEqual(["list", "show", "blocked", "update", "ready"]);
  } finally {
    if (existsSync(t.log + ".hold")) unlinkSync(t.log + ".hold");
  }
});

it("aborts a queued ownership check without letting a later command overtake the holder", async () => {
  const t = await fixture();
  t.init();
  t.install();
  const project = vi.fn(() => t.project);
  const bd = new Beads(project);
  const first = bd.list("ready");
  const controller = new AbortController();
  const queued = bd.show("app-1", controller.signal);
  controller.abort();
  await expect(queued).rejects.toMatchObject({ name: "AbortError" });
  project.mockClear();
  const last = bd.list("blocked");
  await Promise.resolve();
  expect(project).toHaveBeenCalledOnce(); // lock lookup only, no spawn yet
  await Promise.all([first, last]);
  expect(t.commands().trim().split("\n").map(line => line.split(" ")[0])).toEqual(["ready", "blocked"]);
});

it("defaults off, diagnoses setup, limits read access and rechecks stale tools", async () => {
  const t = await fixture();
  const names = () => t.tools.server().tools.map(tool => tool.name);
  expect(names()).not.toContain("list_beads");
  const ready = () => t.backend.listBeads(t.thread.id, "ready");
  await expect(ready()).rejects.toThrow(/disabled/);
  t.enable("read");
  expect(names()).toContain("list_beads");
  expect(names()).not.toContain("change_bead");
  await expect(ready()).rejects.toThrow(/initialized/);
  t.init();
  await expect(ready()).rejects.toThrow(/find bd/);
  t.install();
  expect(await ready()).toMatchObject([{ id: "_app-1.1", dependencies: [{ id: "app-1", dependency_type: "parent-child" }] }]);
  expect(await t.backend.listBeads(t.thread.id, "blocked")).toMatchObject([{ blocked_by: ["app-2"] }]);
  expect(t.commands()).toContain("ready --limit=50 --json --readonly");
  await t.backend.linkBead(t.thread.id, "app-1");
  expect(await t.backend.listBeads(t.thread.id, "linked")).toMatchObject([{ id: "app-1" }]);
  await t.backend.linkBead(t.thread.id, null);
  expect(t.backend.getThread(t.thread.id)?.beadId).toBeNull();
  t.enable("write");
  const stale = t.tools.server().tools.find(tool => tool.name === "change_bead")!;
  expect(stale.readOnly).toBeFalsy();
  // Revoke precisely during the configuration check before the final update.
  writeFileSync(t.log + ".gate", "");
  const pending = stale.run({ change: { action: "claim", id: "app-1" } }, {});
  try {
    await waitFor(() => existsSync(t.log + ".waiting"), "write preflight");
    t.enable("read");
  } finally { unlinkSync(t.log + ".gate"); }
  expect((await pending).isError).toBe(true);
  expect(t.commands()).not.toMatch(/^update /m);
  expect(t.backend.getThread(t.thread.id)?.beadId).toBeNull();
  expect((await stale.run({ change: { action: "close", id: "app-1" } }, {})).isError).toBe(true);
  writeFileSync(join(t.root, "redirect"), "/wrong");
  await expect(ready()).rejects.toThrow(/redirect/);
  t.enable("off");
  expect((await t.tools.call("list_beads", { view: "linked" })).isError).toBe(true);
});

it("binds worktree calls to the project, claims for the caller and preserves edge direction", async () => {
  const t = await fixture();
  t.enable("write");
  t.init();
  t.install();
  expect(t.tools.server().tools.map(tool => tool.name).filter(name => name.includes("bead")).sort())
    .toEqual(["change_bead", "link_bead", "list_beads", "show_bead"]);
  const mutate = (change: object) => t.tools.call("change_bead", { change });
  for (const id of ["--help", "../other", "other-1"]) {
    expect((await mutate({ action: "claim", id })).isError).toBe(true);
  }
  expect(t.commands()).not.toContain("update");
  expect(t.backend.getThread(t.thread.id)?.beadId).toBeNull();
  const claim = { action: "claim", id: "app-1" };
  expect((await t.tools.call("change_bead", { change: claim }, { signal: AbortSignal.abort() })).isError).toBe(true);
  expect((await mutate(claim)).isError).toBeFalsy();
  expect(t.backend.getThread(t.thread.id)?.beadId).toBe("app-1");
  const conflict = await mutate({ action: "claim", id: "app-2" });
  expect(conflict.isError).toBe(true);
  expect(conflict.content[0].text).toContain("already claimed");
  expect(t.backend.getThread(t.thread.id)?.beadId).toBe("app-1");
  expect(t.commands()).toContain("update app-1 --claim --actor=nimis-" + t.thread.id);
  expect((await mutate({ action: "add_dependency", id: "app-1", dependsOn: "other-1" })).isError).toBe(true);
  expect((await mutate({ action: "remove_dependency", id: "app-2", dependsOn: "app-1" })).isError).toBe(true);
  expect(t.commands()).not.toMatch(/^dep /m);
  const duplicate = await mutate({ action: "add_dependency", id: "app-1", dependsOn: "app-2" });
  expect(duplicate.content[0].text).toContain("unchanged");
  const cycle = await mutate({ action: "add_dependency", id: "app-2", dependsOn: "app-1" });
  expect(cycle.isError).toBe(true);
  expect(cycle.content[0].text).toContain("dependency cycle");
  for (const action of ["remove", "add"]) {
    expect((await mutate({ action: action + "_dependency", id: "app-1", dependsOn: "app-2" })).isError).toBeFalsy();
    expect(t.commands()).toContain("list --all --id=app-1,app-2");
    expect(t.commands()).toContain("dep " + action + " app-1 app-2");
  }
  expect((await mutate({ action: "create", title: "--help" })).isError).toBeFalsy();
  expect(t.commands()).toContain("create --repo=. --title=--help");
  expect((await mutate({ action: "close", id: "app-1" })).isError).toBeFalsy();
  expect(t.commands()).toContain("update app-1 --status=closed --if-revision=-42");
});

it("protects project task writes, stale revisions and existing thread links", async () => {
  const t = await fixture();
  t.init();
  t.install();
  const p = t.project.id;
  const edit = { action: "edit", id: "app-1", title: "New title", priority: 1, revision: "-42" } as const;
  await expect(t.backend.projectBeads(p, "ready")).rejects.toThrow(/Enable/);
  t.enable("read");
  expect((await t.backend.projectBeads(p, "recent"))[0].id).toBe("app-1");
  expect((await t.backend.projectBead(p, edit.id)).revision).toBe("-42");
  await expect(t.backend.editBead(p, edit)).rejects.toThrow(/disabled/);
  await expect(t.backend.linkBead(t.thread.id, edit.id, undefined, "different")).rejects.toThrow(/Thread changed/);
  await t.backend.linkBead(t.thread.id, edit.id, undefined, p);
  await expect(t.backend.linkBead(t.thread.id, "app-2", undefined, p)).rejects.toThrow(/Thread changed/);
  t.enable("write");
  await expect(t.backend.editBead(p, { ...edit, revision: "43" })).rejects.toThrow(/changed/);
  const pending = t.backend.editBead(p, edit);
  t.enable("read");
  await expect(pending).rejects.toThrow(/disabled/);
  expect(t.commands()).not.toMatch(/^update/m);
  t.enable("write");
  await t.backend.editBead(p, edit);
  expect(t.commands()).toContain("update app-1 --title=New title --priority=1 --if-revision=-42");
  const task = await t.backend.projectBead(p, edit.id);
  const close = { action: "close", id: edit.id, revision: "-42", digest: task.digest } as const;
  const prior = taskDigest({ ...task, acceptance_criteria: "Original criteria" });
  await expect(t.backend.editBead(p, { ...close, digest: prior })).rejects.toThrow(/changed/);
  expect(t.commands()).not.toContain("--status=closed");
  await t.backend.editBead(p, close);
  expect(t.commands()).toContain("update app-1 --status=closed --if-revision=-42 --actor=nimis-user");
  expect(t.backend.getThread(t.thread.id)?.beadId).toBe(edit.id);
});

it("requires explicit confirmation, a supported checkout and an installed CLI", async () => {
  const t = await fixture();
  const id = t.project.id;
  const status = await t.backend.beadSetup(id);
  if (status.state !== "available") throw new Error("Expected uninitialized checkout");
  expect(status.cli).toBeNull();
  const confirm = { checkout: status.checkout, prefix: status.prefix, confirmed: true } as const;
  await expect(t.backend.initializeBeads(id, confirm)).rejects.toThrow(/find bd/);
  t.install();
  await expect(t.backend.initializeBeads(id, { ...confirm, confirmed: false as true })).rejects.toThrow(/Review setup/);
  await expect(t.backend.initializeBeads(id, { ...confirm, checkout: "stale" })).rejects.toThrow(/Review setup/);
  expect(t.tools.server().tools.some(t => /setup|initialize|sync_beads/.test(t.name))).toBe(false);
  expect(existsSync(t.root)).toBe(false);
  symlinkSync(t.project.path, t.root);
  expect((await t.backend.beadSetup(id)).state).toBe("unsupported");
  await expect(t.backend.initializeBeads(id, confirm)).rejects.toThrow(/unavailable/);
});

it.each([{ dolt_mode: "server" }, { dolt_server_host: "shared" }, { dolt_mode: "embedded", dolt_data_dir: "/shared" }])(
  "blocks shared stores before commands or sync (%j)", async config => {
    const t = await fixture();
    t.init();
    t.enable("write");
    t.install();
    writeFileSync(join(t.root, "metadata.json"), JSON.stringify({ ...config, dolt_database: "demo" }));
    await expect(t.backend.changeBead(t.thread.id, { action: "close", id: "app-1" })).rejects.toThrow(/standalone/);
    await expect(t.backend.beadSyncStatus(t.project.id)).rejects.toThrow(/standalone/);
  });

it("does not treat cloned metadata as an initialized embedded database", async () => {
  const t = await fixture();
  t.init();
  writeFileSync(join(t.root, "metadata.json"), JSON.stringify({ dolt_mode: "embedded", dolt_database: "missing" }));
  expect((await t.backend.beadSetup(t.project.id)).state).toBe("unsupported");
  t.enable("write");
  await expect(t.backend.projectBeads(t.project.id, "recent")).rejects.toThrow(/Incomplete/);
});

it("rejects a linked checkout, protects existing ignore rules and reports CLI failure", async () => {
  const { repo, dir, backend, project } = await makeProject();
  sh(repo, "worktree", "add", "--detach", join(dir, "linked"), "HEAD");
  const linked = await backend.addProject(join(dir, "linked"));
  expect((await backend.beadSetup(linked.id)).state).toBe("unsupported");
  const status = await backend.beadSetup(project.id);
  if (status.state !== "available") throw new Error("Expected uninitialized checkout");
  const confirm = { checkout: status.checkout, prefix: status.prefix, confirmed: true } as const;
  writeFileSync(join(dir, "bd"), '#!/bin/sh\nif [ "$1" = --version ]; then echo "bd version 1.4.0"; else exit 1; fi', { mode: 0o755 });
  vi.stubEnv("PATH", dir + ":" + process.env.PATH);
  writeFileSync(join(repo, ".gitignore"), "# Beads / Dolt files (added by bd init)");
  await expect(backend.initializeBeads(project.id, confirm)).rejects.toThrow(/previous/);
  writeFileSync(join(repo, ".gitignore"), "cache");
  writeFileSync(join(repo, ".git/config.lock"), "");
  await expect(backend.initializeBeads(project.id, confirm)).rejects.toThrow(/locked/);
  unlinkSync(join(repo, ".git/config.lock"));
  vi.stubEnv("HOME", dir);
  vi.stubEnv("XDG_CONFIG_HOME", dir);
  writeFileSync(join(dir, "bd"), `#!/bin/sh
[ "$HOME" != "${dir}" ] && [ "$HOME" = "$XDG_CONFIG_HOME" ] && [ "$GIT_CONFIG_GLOBAL" = /dev/null ] || exit 1
if [ "$1" = --version ]; then echo "bd version 1.4.0"; exit 0; fi
exit 1`);
  await expect(backend.initializeBeads(project.id, confirm)).rejects.toThrow(/partial/);
  writeFileSync(join(dir, "bd"), '#!/bin/sh\nif [ "$1" = --version ]; then echo "bd version 1.4.0"; fi\nexit 0');
  await expect(backend.initializeBeads(project.id, confirm)).rejects.toThrow(/maintainer/);
  expect((await backend.beadSetup(project.id)).state).toBe("available");
  expect(backend.listProjects()[0].beads).toBe("off");
});

it.runIf(process.env.NIMIS_TEST_BD === "1")("manages real project tasks and rejects stale edits", async () => {
  const { dir, repo, backend, project } = await makeProject();
  const peer = join(dir, "peer");
  vi.stubEnv("BD_ROUTING_DEFAULT", peer);
  vi.stubEnv("BD_ROUTING_MODE", "auto");
  const run = isolatedBeads(dir, repo);
  const p = project.id;
  try {
    const remote = join(dir, "remote.git");
    sh(repo, "clone", "--bare", ".", remote);
    sh(repo, "remote", "add", "origin", "file://" + remote);
    sh(repo, "remote", "add", "upstream", remote);
    writeFileSync(join(repo, "staged"), "keep");
    sh(repo, "add", "staged");
    const snapshot = () => [sh(repo, "rev-parse", "HEAD"), sh(repo, "write-tree"), sh(repo, "status", "--short")];
    const before = snapshot();
    const status = await backend.beadSetup(p);
    if (status.state !== "available") throw new Error("Expected uninitialized checkout");
    const confirm = { checkout: status.checkout, prefix: status.prefix, confirmed: true } as const;
    const init = backend.initializeBeads(p, confirm);
    await expect(backend.initializeBeads(p, confirm)).rejects.toThrow(/started/);
    await init;
    expect(sh(repo, "config", "--local", "beads.role")).toBe("maintainer");
    expect(readFileSync(join(repo, ".beads/config.yaml"), "utf8")).not.toContain(".beads-planning");
    await expect(backend.initializeBeads(p, confirm)).rejects.toThrow(/unavailable/);
    expect(snapshot()).toEqual(before);
    expect(backend.listProjects()[0].beads).toBe("off");
    await expect(backend.beadSyncStatus(p)).rejects.toThrow(/write/);
    expect(existsSync(join(repo, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(repo, ".git/hooks/pre-commit"))).toBe(false);
    expect((await backend.beadSetup(p)).state).toBe("initialized");
    backend.updateProject(p, { beads: "write" });
    const { id } = await backend.editBead(p, { action: "create", title: "Check examples", priority: 2 });
    expect(await backend.projectBeads(p, "recent")).toMatchObject([{ id, priority: 2 }]);
    const first = await backend.projectBead(p, id);
    const edit = { action: "edit", id, revision: first.revision!, title: "Check every example", priority: 1 } as const;
    await backend.editBead(p, edit);
    await expect(backend.editBead(p, { ...edit, title: "Stale" })).rejects.toThrow(/changed/);
    await expect(backend.editBead(p, { action: "close", id, revision: first.revision!, digest: first.digest })).rejects.toThrow(/changed/);
    const updated = await backend.projectBead(p, id);
    expect(updated).toMatchObject({ id, title: edit.title, priority: 1, status: "open" });
    await backend.editBead(p, { action: "close", id, revision: updated.revision!, digest: updated.digest });
    expect((await backend.projectBead(p, id)).status).toBe("closed");
    const remoteData = () => sh(remote, "for-each-ref", "refs/dolt/data");
    // Simulate an existing project that tracks config alongside staged work.
    sh(repo, "add", "-f", ".beads/config.yaml");
    const staged = snapshot();
    sh(repo, "remote", "set-url", "origin", "git@example.invalid:team/test.git");
    await expect(backend.beadSyncStatus(p)).rejects.toThrow(/explicit ssh/);
    for (const [url, destination] of [
      ["https://example.invalid/test.git", "https://example.invalid/test.git"],
      ["git@github.com:example/test.git", "ssh://git@github.com/example/test.git"],
    ]) {
      sh(repo, "remote", "set-url", "origin", url);
      expect((await backend.beadSyncStatus(p)).destination).toBe(destination);
    }
    const config = join(dir, "isolated-home", ".gitconfig");
    const decoy = join(dir, "decoy.git");
    sh(repo, "clone", "--bare", ".", decoy);
    sh(repo, "config", "--file", config, "url.file://" + decoy + ".pushInsteadOf", "ssh://git@github.com/");
    vi.stubEnv("GIT_CONFIG_GLOBAL", config);
    await expect(backend.beadSyncStatus(p)).rejects.toThrow(/rewrites/);
    sh(repo, "remote", "set-url", "origin", remote);
    sh(repo, "config", "--file", config, "url.file://" + decoy + ".pushInsteadOf", "file://" + remote);
    await expect(backend.beadSyncStatus(p)).rejects.toThrow(/rewrites/);
    expect(sh(decoy, "for-each-ref", "refs/dolt/data")).toBe("");
    writeFileSync(config, "");
    sh(repo, "remote", "set-url", "origin", "file://" + remote);
    const initial = await backend.beadSyncStatus(p);
    expect(initial).toMatchObject({ connected: false, destination: "file://" + remote });
    expect(remoteData()).toBe("");
    await expect(backend.syncBeads(p, { ...initial, confirmed: true, destination: "wrong" })).rejects.toThrow(/changed/);
    expect(remoteData()).toBe("");
    await expect(backend.syncBeads(p, { ...initial, confirmed: false as true })).rejects.toThrow(/changed/);
    await expect(backend.syncBeads(p, initial as typeof initial & { confirmed: true })).rejects.toThrow(/changed/);
    expect(await backend.beadSyncStatus(p)).toEqual(initial);
    expect(remoteData()).toBe("");
    vi.stubEnv("BD_NO_PUSH", "true");
    await expect(backend.syncBeads(p, { ...initial, confirmed: true })).rejects.toThrow(/not shared/);
    expect(remoteData()).toBe("");
    expect(snapshot()).toEqual(staged);
    vi.stubEnv("BD_NO_PUSH", "");
    const retry = await backend.beadSyncStatus(p);
    expect(retry.connected).toBe(true);
    await backend.syncBeads(p, { ...retry, confirmed: true });
    expect(snapshot()).toEqual(staged);
    sh(repo, "reset", "--", ".beads/config.yaml");
    const published = remoteData();
    expect(published).toContain("refs/dolt/data");
    // Another local database must never be joined to existing history implicitly.
    run("dolt", "remote", "remove", "nimis");
    await expect(backend.syncBeads(p, { ...initial, confirmed: true })).rejects.toThrow(/already has/);
    run("dolt", "remote", "add", "nimis", "git+" + initial.destination, "--allow-git-origin");
    const connected = await backend.beadSyncStatus(p);
    expect(connected.connected).toBe(true);
    const db = JSON.parse(readFileSync(join(repo, ".beads/metadata.json"), "utf8")).dolt_database;
    const state = join(repo, ".beads/embeddeddolt", db, ".dolt/repo_state.json");
    const original = readFileSync(state, "utf8");
    const custom = JSON.parse(original);
    custom.remotes.nimis.params.git_ref = "refs/heads/issue-data";
    writeFileSync(state, JSON.stringify(custom));
    await expect(backend.syncBeads(p, { ...connected, confirmed: true })).rejects.toThrow(/data ref/);
    expect(sh(remote, "for-each-ref", "refs/heads/issue-data")).toBe("");
    writeFileSync(state, original);
    await backend.editBead(p, { action: "create", title: "Later", priority: 1 });
    expect(remoteData()).toBe(published);
    run("config", "set", "no-push", "true");
    await expect(backend.syncBeads(p, { ...connected, confirmed: true })).rejects.toThrow(/not shared/);
    expect(remoteData()).toBe(published);
    run("config", "set", "no-push", "false");
    await backend.syncBeads(p, { ...connected, confirmed: true });
    expect(remoteData()).not.toBe(published);
    // Seed a second checkout at exactly the same history, then pull a peer's task.
    sh(repo, "clone", remote, peer);
    cpSync(join(repo, ".beads"), join(peer, ".beads"), { recursive: true });
    const peerProject = await backend.addProject(peer);
    backend.updateProject(peerProject.id, { beads: "write" });
    // bd can override even explicitly embedded metadata through this setting.
    writeFileSync(join(peer, ".beads/config.local.yaml"), "dolt.shared-server: true\n");
    // Deliberately point the backend at the wrong checkout. The raw fixture
    // helpers below still run with their own explicit local defaults.
    await expect(backend.editBead(peerProject.id, { action: "create", title: "Refuse shared", priority: 2 })).rejects.toThrow(/shared-server/);
    expect(existsSync(join(peer, ".beads/dolt-server-config.yaml"))).toBe(false);
    writeFileSync(join(peer, ".beads/config.local.yaml"), "dolt.shared-server: false\n");
    vi.stubEnv("BD_ROUTING_MODE", "auto");
    vi.stubEnv("BD_ROUTING_DEFAULT", repo);
    const other = await backend.editBead(peerProject.id, { action: "create", title: "Peer task", priority: 2 });
    vi.stubEnv("BD_ROUTING_MODE", "explicit");
    vi.stubEnv("BD_ROUTING_DEFAULT", ".");
    expect((await backend.projectBead(peerProject.id, other.id)).title).toBe("Peer task");
    await expect(backend.projectBead(p, other.id)).rejects.toThrow(/No local/);
    const local = run("create", "--title=Only here", "--silent").trim();
    expect((await backend.projectBead(p, local)).title).toBe("Only here");
    await expect(backend.projectBead(peerProject.id, local)).rejects.toThrow(/No local/);
    const peerSync = await backend.beadSyncStatus(peerProject.id);
    expect(peerSync.destination).toBe(initial.destination);
    const publishing = backend.syncBeads(peerProject.id, { ...peerSync, confirmed: true });
    await expect(backend.syncBeads(p, { ...connected, confirmed: true })).rejects.toThrow(/Another Beads sync/);
    await publishing;
    await backend.syncBeads(p, { ...connected, confirmed: true });
    expect((await backend.projectBead(p, other.id)).title).toBe("Peer task");
    // Concurrent edits to a field can be auto-resolved. A collision of
    // independently created IDs requires human reconciliation.
    const collision = "--id=" + status.prefix + "-99999";
    run("create", collision, "--title=Local");
    vi.stubEnv("BEADS_DIR", join(peer, ".beads"));
    run("create", collision, "--title=Peer");
    vi.stubEnv("BEADS_DIR", join(repo, ".beads"));
    await backend.syncBeads(peerProject.id, { ...peerSync, confirmed: true });
    const latest = remoteData();
    await expect(backend.syncBeads(p, { ...connected, confirmed: true })).rejects.toThrow(/conflicting/);
    expect(remoteData()).toBe(latest);
    expect(sh(remote, "rev-parse", "main")).toBe(before[0]);
    expect(snapshot()).toEqual(before);
    sh(repo, "remote", "set-url", "--push", "origin", join(dir, "other.git"));
    await expect(backend.syncBeads(p, { ...connected, confirmed: true })).rejects.toThrow(/matching/);
    backend.updateProject(p, { beads: "read" });
    await expect(backend.syncBeads(p, { ...connected, confirmed: true })).rejects.toThrow(/write/);
  } finally { backend.shutdown(); }
}, 300000);

it.runIf(process.env.NIMIS_TEST_BD === "1")("reports conflicting ignore rules without editing them", async () => {
  const { dir, repo, backend, project } = await makeProject();
  isolatedBeads(dir, repo);
  try {
    const ignore = join(repo, ".gitignore");
    writeFileSync(ignore, "!.beads/\n");
    const state = await backend.beadSetup(project.id);
    if (state.state !== "available") throw new Error("Expected uninitialized checkout");
    await expect(backend.initializeBeads(project.id, { ...state, confirmed: true })).rejects.toThrow(/visible to Git/);
    expect(readFileSync(ignore, "utf8")).toBe("!.beads/\n");
    expect(backend.listProjects()[0].beads).toBe("off");
  } finally { backend.shutdown(); }
}, 90000);

it.runIf(process.env.NIMIS_TEST_BD === "1")("shares a project and restores fresh clones from Dolt over a stale export", async () => {
  const { dir, backend } = await makeProject();
  const repo = makeRepo(join(dir, "example-team"));
  const project = await backend.addProject(repo);
  isolatedBeads(dir, repo);
  const remote = join(dir, "remote.git");
  sh(repo, "clone", "--bare", ".", remote);
  sh(repo, "remote", "add", "origin", "file://" + remote);
  writeFileSync(join(repo, "AGENTS.md"), "Repository rules");
  sh(repo, "add", "AGENTS.md");
  const before = [sh(repo, "rev-parse", "HEAD"), sh(repo, "write-tree")];
  const setup = await backend.beadSetup(project.id);
  if (setup.state !== "available") throw new Error("Expected available");
  await backend.initializeBeads(project.id, { ...setup, mode: "shared", confirmed: true });
  expect([sh(repo, "rev-parse", "HEAD"), sh(repo, "write-tree")]).toEqual(before);
  expect(readFileSync(join(repo, "AGENTS.md"), "utf8")).toBe("Repository rules");
  expect(statSync(join(repo, ".beads/hooks/pre-commit")).mode & 0o111).toBe(0);
  expect(sh(repo, "check-ignore", ".beads.gate.lock")).toBe(".beads.gate.lock");
  backend.updateProject(project.id, { beads: "write" });
  const old = await backend.editBead(project.id, { action: "create", title: "Already done", priority: 2 });
  expect(old.id).toMatch(/^example-team-/);
  expect(JSON.parse(readFileSync(join(repo, ".beads/metadata.json"), "utf8")).dolt_database).toBe("example_team");
  expect(readFileSync(join(repo, ".beads/issues.jsonl"), "utf8")).toContain(old.id);
  sh(repo, "add", ".beads", "CLAUDE.md");
  sh(repo, "commit", "-m", "Shared metadata");
  const clone = join(dir, "clone");
  sh(repo, "clone", ".", clone);
  sh(clone, "remote", "set-url", "origin", "file://" + remote);
  const peer = await backend.addProject(clone);
  const state = await backend.beadSetup(peer.id);
  if (state.state !== "clone") throw new Error("Expected clone");
  const restore = { ...state, mode: "restore", confirmed: true } as const;
  await expect(backend.initializeBeads(peer.id, restore)).rejects.toThrow(/history/);
  const stale = await backend.projectBead(project.id, old.id);
  await backend.editBead(project.id, { action: "close", id: old.id, revision: stale.revision!, digest: stale.digest });
  const task = await backend.editBead(project.id, { action: "create", title: "Live task", priority: 2 });

  await backend.syncBeads(project.id, { ...await backend.beadSyncStatus(project.id), confirmed: true });
  const history = sh(remote, "rev-parse", "refs/dolt/data");
  await backend.initializeBeads(peer.id, restore);
  expect(sh(remote, "rev-parse", "refs/dolt/data")).toBe(history);
  expect(sh(clone, "status", "--porcelain", "-uall")).toBe("");
  expect((await backend.beadSetup(peer.id)).state).toBe("initialized");
  backend.updateProject(peer.id, { beads: "write" });
  expect((await backend.projectBead(peer.id, old.id)).status).toBe("closed");
  expect(await backend.projectBeads(peer.id, "ready")).toMatchObject([{ id: task.id }]);
  expect(sh(clone, "status", "--porcelain", "-uall")).toBe("");
  expect((await backend.beadSyncStatus(peer.id)).connected).toBe(true);
  const beads = new Beads(() => ({ ...peer, beads: "write" }));
  await beads.mutate({ action: "claim", id: task.id }, "fixture");
  await beads.mutate({ action: "close", id: task.id }, "fixture");
  expect((await beads.show(task.id)).status).toBe("closed");
  expect(sh(clone, "status", "--porcelain", "-uall")).not.toContain(".beads.gate.lock");
}, 180000);

it("rejects a changed origin before restoring tracked embedded metadata", async () => {
  const project = await makeProject();
  const t = { ...project, root: join(project.repo, ".beads") };
  vi.stubEnv("PATH", project.dir + ":" + process.env.PATH);
  writeFileSync(join(project.dir, "bd"), "#!/bin/sh\nexit 1", { mode: 0o755 });
  mkdirSync(t.root);
  writeFileSync(join(t.root, "metadata.json"), JSON.stringify({ backend: "dolt", dolt_mode: "embedded", dolt_database: "gs" }));
  writeFileSync(join(t.root, "config.yaml"), "export:\n    auto: true\n");
  sh(t.project.path, "add", ".beads");
  sh(t.project.path, "remote", "add", "origin", "git@github.com:example/project.git");
  const status = await t.backend.beadSetup(t.project.id);
  if (status.state !== "clone") throw new Error("Expected clone");
  expect(status.destination).toBe("ssh://git@github.com/example/project.git");
  sh(t.project.path, "remote", "set-url", "origin", "git@github.com:example/other.git");
  await expect(t.backend.initializeBeads(t.project.id, { ...status, mode: "restore", confirmed: true })).rejects.toThrow(/origin again/);
  expect(existsSync(join(t.root, "embeddeddolt"))).toBe(false);
});

it.each([".beads/", "hooks/"])("refuses team setup with ignored files (%s)", async rule => {
  const { backend, project, repo, dir } = await makeProject();
  vi.stubEnv("PATH", dir + ":" + process.env.PATH);
  writeFileSync(join(dir, "bd"), "#!/bin/sh\nexit 1", { mode: 0o755 });
  writeFileSync(join(repo, ".git/info/exclude"), rule + "\n");
  const status = await backend.beadSetup(project.id);
  if (status.state !== "available") throw new Error("Expected available");
  await expect(backend.initializeBeads(project.id, { ...status, mode: "shared", confirmed: true })).rejects.toThrow(/ignores team/);
  expect(existsSync(join(repo, ".beads"))).toBe(false);
});
