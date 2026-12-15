# Browser sandbox

The sandbox runs the real backend in plain Node and serves the UI to any browser, so it can be tested with agent browsers (or by hand) without opening the desktop app.

```sh
npm run sandbox:fake   # scripted fake agent: no tokens, deterministic
npm run sandbox        # real Claude Code sessions; new threads default to Haiku 5.5
# → prints its URL: http://127.0.0.1:4791, or the next free port   (--port to insist on one, --dir to use another data folder)
```

- All sandbox state lives in `.sandbox/`, which is gitignored: the database, a seeded `demo` repository and the worktrees. Delete the folder to start over.
- Several sandboxes can run at once, such as one per worktree. Without `--port` each takes the first port from 4791 up that nothing is listening on, on IPv4 or IPv6, and prints its URL. With `--port` it refuses to start if that port is taken.
- Each data folder is locked to one running sandbox (`.sandbox/sandbox.lock`). A second sandbox in the same checkout refuses to start and names the first one's URL (or says it's still starting); give it its own folder with `npm run sandbox:fake -- --dir .sandbox-<name>`. The lock is an OS file lock, so it's released when the sandbox exits, even if it's killed.
- "Add project" asks for a path with a prompt dialog instead of a folder picker. Opening a folder in Finder, an editor or a terminal only logs what it would run.
- The browser panel shows pages in an iframe, and a stand-in (`src/sandbox/fakeBrowser.ts`) answers the browser tools from the page's HTML: snapshots and link clicks work, screenshots are a placeholder, and it can't run JavaScript. The sandbox serves a demo shop at `/browser-demo/` to browse. Sites that refuse to be framed show blank.
- The alert sound is turned off each time a sandbox starts: agents drive sandboxes in nimis's own browser, where the chime for every fake turn would play while you're working elsewhere. Turn it back on in Settings to test it.
- Vite hot reload works for UI changes. Restart the sandbox after changing backend code (`src/main`, `src/sandbox`).
- Remote access (Settings) works here too, serving the sandbox's UI on its own port with pairing, so the whole flow can be tried in a browser. Its settings and paired devices are in the sandbox's database, not the app's. Hot reload doesn't reach pages opened through it (the console shows the WebSocket refused); reload them by hand.

With `--fake`, threads are also named by a fake title model (`src/sandbox/fakeTitler.ts`), which takes about a second and uses the first few words of the latest message (as many as Name length allows), and the first three for the branch. With "Write headlines with the utility model" on (Settings → Assistant), the same fake writes the assistant's headlines too, as "Model: " and the rule's headline. The fake agent (`src/sandbox/fakeRunner.ts`) acts like a claude.ai plan login, reporting usage limits as turns run. Start it with `npm run sandbox:fake -- --api-key` to act like an API key login instead, which reports no plan usage. It reacts to words in each message:

| Word in the message | What the fake agent does |
| --- | --- |
| `tools` | Calls Bash and Edit in one message, each needing approval in "Ask before tools" mode. In a worktree thread the Edit really adds a line to the worktree's `README.md`, so the Changes panel has something to show. |
| `tool` | Calls Bash. In "Ask before tools" mode this raises an approval card. |
| `patch` | Applies a two-file patch the way Codex threads show one (ApplyPatch, with each file's diff), asking first in "Ask before tools" mode. |
| `question` | Asks two questions (one choice of library, several checks), which ask you in every permission mode, then says what you answered or that you dismissed them. |
| `safety` | Runs two commands that trip Claude Code's safety checks in every mode: a write to a git hook and `rm -rf ~/`. In "Bypass permissions", the "Safety checks in bypass mode" setting answers them (Approve still rejects the second). |
| `agent` | Runs two sub-agents at once: one in the foreground that starts a nested one, and one in the background whose Bash call needs approval in "Ask before tools" mode. The turn ends when the foreground one is done; the background one reports back in a turn of its own. Add `slow` to give yourself time to stop one or move it to the background, or `broken` to make the background one fail. |
| `background` | Runs a Bash command in the background and ends the turn while it runs. About 6 seconds later (30 with `slow`) the command finishes and the session reports it in a turn of its own. |
| `slow` | Takes about 8 seconds, so you can test Stop, the queue and steering (and, with `agent`, stopping a sub-agent or moving it to the background). A message steered into the turn is answered at its end with "Noted while working: …". |
| `fail` | Ends the turn with an error result. |
| `apierror` | Ends the turn with an API error, the way a rate limit or overload does. |
| `crash` | Ends the whole session with an error, like a Claude Code process that dies. |
| `long` | Streams a long markdown reply, for testing streaming and scrolling. |
| `codeonly` | Replies with a code block and nothing else, which has no headline by rule. |
| `silent` | Finishes the turn without replying. |
| `essay` | Streams a reply five times as long, with a code block and a table in each part, for measuring how the window keeps up with a long stream. |
| `link` | Reviews PR octo/demo#12 with `gh pr view`, has a subagent read octo/other#99 (not linked: subagents' reads aren't the thread's), opens PR octo/demo#13 with `gh pr create`, and reads Jira ticket DEMO-7 through the Atlassian MCP, which also teaches nimis the Jira site. Each call needs approval in "Ask before tools" mode. |
| `triage` | Reads issue octo/demo#15 with `gh issue view`, files two issues with `gh issue create`, edits one with `gh issue edit`, comments on #15 with `gh issue comment` and makes a branch for octo/demo#31 with `gh issue develop`. nimis links #15 as reviewing and #31 as implementing, and nothing else. Each call needs approval in "Ask before tools" mode. |
| `mcp` | Calls nimis's own MCP tools through the same code a real session's `nimis` server runs: links octo/demo#21 as "reviewing" (`mcp__nimis__link`), then lists the threads (`mcp__nimis__list_threads`). Each call needs approval in "Ask before tools" mode. |
| `relaunch` | Calls nimis's `relaunch_nimis` tool, which pretends to build (see below), then asks you to approve relaunching in any permission mode; approving only logs. Add `main` to relaunch into main, `worktree` to build the thread's worktree, or `broken` for a build that fails. |
| `draft goal` | In the assistant, propose a two-task goal for the first project. Review it under Settings → Assistant. The first worker asks for approval and the second reports evidence. |
| `notify` | Sends you a phone notification with nimis's `notify_user` tool, as the assistant would. Only the assistant has it, and needs an ntfy topic in Settings → Notifications; the sandbox prints the notification in its terminal rather than sending it. Needs approval in "Ask before tools" mode. |
| `spawn` | Starts two threads through nimis's own MCP tools, as a coordinator would: "Parser work" in a new worktree, working slowly, and "Build check" in the project folder, which calls Bash, watching both (and "Build check" for approvals too); then sends "Build check" a message. When nimis tells it "Build check" waits for an approval, it allows it. Each call needs approval in "Ask before tools" mode. |
| `openpr` | Opens a PR from the thread's branch with `gh pr create`, in a fake GitHub. With `--fake`, the demo repository's `origin` is a local bare repository that nimis takes for octo/demo, where octo/demo#12 and #21 are open PRs, and nimis checks linked PRs every 10 seconds. |
| `mergepr` | Merges the thread's open PR with `gh pr merge`, in the fake GitHub, then reads it back with `gh pr view`. Each call needs approval in "Ask before tools" mode. Once the turn ends, nimis settles the thread if all the PRs it's implementing are done. |
| `closepr` | Closes the thread's open PR with `gh pr close`, the same way. |
| `redci`, `greenci`, `changesreq`, `approvepr`, `conflictpr`, `resolvepr` | Play CI, a reviewer or the base branch on the thread's open PR in the fake GitHub, with no tool call: a new push fails the `test` and `lint` checks, or passes them all; a reviewer requests changes with two comments, or approves; the base moves on and conflicts with the PR, or a new push resolves that. The PR's link shows it after nimis's next look at GitHub (every 10 seconds in the sandbox, and after each turn). A new conflict calls you over to the thread. With "Tell threads about PR problems" on, nimis sends the thread a note about failures, new comments and conflicts. |
| `browse` | Drives the thread's browser with the real browser tools: opens the sandbox's demo shop, reads it, follows its About link and takes a screenshot, each needing approval in "Ask before tools" mode. |
| `/compact` | The whole message: compacts the conversation as Claude Code's `/compact` command does, with no reply. The thread shows "Compacting the conversation…" for a few seconds, then a divider with the context's size before and after. "Compact conversation" in the command palette, and the notice's Compact button, send it. |
| `autocompact` | The context fills up partway through the turn: the session compacts it by itself, as Claude Code does near the limit, and carries on. |
| `bigcontext` | Makes the conversation's context about 140k tokens, past the size at which nimis suggests compacting a thread that has been idle for an hour (its prompt cache has expired). To see the notice without waiting an hour, move the thread's events back two hours in the sandbox's database with `node -e 'new (require("node:sqlite").DatabaseSync)(".sandbox/nimis.db").exec("update events set at = at - 7200000")'` (use your `--dir` folder if you gave one), then reload the page and open the thread. |
| `notitle` | Makes the fake title model fail when it names the thread. |
| `noheadline` | Makes the fake utility model fail when it writes the assistant's headline (with "Write headlines with the utility model" on), so the rule's headline stays. |
| `quiet` | Moves no usage limit by a whole point, so Claude Code sends no usage report for the turn. Every other completed turn adds 4 points to the 5-hour limit and 1 to the weekly one. |
| `burn` | Adds 30 points to the weekly limit instead of 1, to reach the weekly usage at which nimis stops Claude Code's threads (see Settings). The weekly limit starts at 15% and starts over once a turn would take it past 100%, so a third `burn` wraps it round: set the threshold below where two land (75%), or follow them with ordinary turns. |
| anything else | Echoes the message back, with `[image]` for each attached image and the paths of attached files. |

Voice input in the fake sandbox uses a stand-in model (`src/sandbox/fakeSpeech.ts`): the first recording, or the first after choosing another model, pretends to download it for two seconds, and every transcription is a fixed sentence saying how long the recording was and what it was prompted with. Start it with `npm run sandbox:fake -- --speech-fail` to make every download fail halfway, as it would offline, or `--speech-missing` to act as if whisper.cpp isn't installed. `npm run sandbox` runs the real whisper.cpp, with its models in the data folder. The agent browser beside a thread refuses the microphone, which shows the permission error; to record there, stand in a tone for it (`navigator.mediaDevices.getUserMedia = async () => …` returning an oscillator's `MediaStreamAudioDestinationNode` stream), or use Chrome with `--use-fake-device-for-media-stream`.

Read aloud in the fake sandbox speaks a soft tone for as long as the text would take to say (`src/sandbox/fakeReadAloud.ts`), so the player has something to play, pause and skip through; the first reading pretends to download the model for two seconds. Start it with `--read-aloud-fail` to make that download fail halfway. `npm run sandbox` runs the real Kokoro, with its model in the data folder.

The fake sandbox also shows Settings → General → Run from a branch, with a build that only pretends (`src/sandbox/fakeRelaunch.ts`): a branch name containing `fail` fails to build, one containing `old` builds code older than the database, and Relaunch only logs. The fake agent's `relaunch` trigger uses the same pretend build through the `relaunch_nimis` tool.

With a disposable Beads-enabled project, send the fake assistant `draft beads goal demo-abc demo-def` (substitute real fixture IDs) to propose a backlog. Fake Beads workers return a REVIEW result. The scheduler and verification use real bd commands, so use only an isolated fixture.

For setup and sync checks use an isolated HOME, a fresh sandbox data folder and a disposable local bare origin. Confirm the demo's origin path first. In Project settings cancel setup once, confirm local setup, enable Read and write, then create a task in Project tasks. Cancel sync once and check that the remote is unchanged. Connect and sync, then check `refs/dolt/data` on the disposable remote. Edit a task and use Sync now to share the change. The fake runner does not fake Beads or Git.
