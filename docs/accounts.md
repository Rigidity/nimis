# Several accounts

Nimis uses the sign-in Claude Code or Codex already has on this computer. If you have more than one subscription with a provider, such as one for work and one of your own, you can add the others and choose what runs on which.

Check that each provider's terms, and your organization's rules, allow how you use your accounts. Nimis keeps them apart. It doesn't move work to another account because one has run out.

## Add an account

1. In **Settings → General → Providers**, choose **Add Claude Code account** or **Add Codex account** and name it.
2. Run the command Nimis shows in your own terminal, and sign in there to the account you want. `claude` has to be installed as a command there. For Codex, the app is enough. If your browser is still signed in to another account, sign out there first or use a private window. Nimis never sees your password or sign-in, and your existing sign-in isn't changed.
3. Choose **Check sign-in**. Nimis asks Claude Code or Codex who is signed in, without sending a message.

Nothing runs on an account until its check passes. Nimis refuses an account that's already listed, an API key, a cloud provider or gateway, and one it can't tell from the others: no work is sent there. Added accounts are for Anthropic's or OpenAI's own servers. A custom server address, custom headers or another sign-in folder in Claude Code's settings or your environment are ignored there. With another server in the Codex settings of the account, Nimis refuses it and sends no work. It also needs `cli_auth_credentials_store = "file"` to stay in that account's `config.toml`. Settings your organization manages still come first, and a proxy you use applies as it does to your existing sign-in.

Each added account has a folder of its own in `~/.nimis/accounts`, with its own settings, instructions (`CLAUDE.md` or `AGENTS.md`), skills, MCP servers, hooks and permission rules. **Yours from the existing sign-in don't apply there.** Set up what you need in that folder. A repository's own files still apply.

## Which account a thread uses

New threads, schedules and workers are on **Automatic** unless you pick an account. Tick **Automatic** in Settings on accounts that may do the same work. A new thread goes to the ticked one with the fewest threads working. If that's even, it goes to the first in the list. With several accounts and none ticked, Automatic starts nothing, so pick one yourself.

- **An added account starts unticked**, so nothing goes there until you say so. Leave it unticked to keep its work apart.
- **A thread stays on its account for good**, through restarts, queued messages, forks and side chats. To use another account, start a new thread. The existing sign-in is whoever Claude Code or Codex is signed in as in your terminal, so signing in to another account there changes whose account its threads use, whatever you've called it in Nimis.
- **Workers follow the thread that starts them.** If you picked its account, or that account is unticked, its workers on that provider run there too. Otherwise they're on Automatic.
- **Schedules a thread's agent sets up** follow that thread in the same way, also when an assistant starts the worker, unless you pick an account for the schedule.
- **Work on the other provider** uses that provider's own accounts, on Automatic. Nimis doesn't know which Claude Code account belongs with which Codex account. Work that comes back to the first provider returns to the account it came from if you picked that one or left it unticked. Otherwise it's on Automatic again. A thread you switch back is always on the account it had.
- **Suggestions and answers** on your dashboard start threads the way workers of the thread they came from would, even once that one is deleted.
- **Names and summaries** for a thread use the account its work is on with their model's provider, or that provider's existing sign-in if it has none there.
- **Agents** see the usage of the account they run on and of those their work could go to. An agent that may read or message your other threads still can, whatever account they're on.
- **Assistants and [imported sessions](conversations.md#importing-a-claude-code-session)** always use the existing sign-in.

How much of a plan is left doesn't count. When a provider refuses a turn because an account is out of usage, the turn fails as it does with one account. Nimis doesn't retry it on another.

## Usage

The meter at the top shows the average of each provider's accounts, for each limit separately. Point at it, or tap it on a phone, to see every account with its own limits, reset times and last update. The number takes on the warning color of whichever account is fullest, for any limit. The average covers the accounts that are on. If the usage of one of those isn't known, it's left out, and **1 of 2** shows how many are counted.

**Stop a provider's work near its weekly limit** is one percentage, applied to each account by itself. An account that reaches it stops, with its threads and queues. Others carry on, and Automatic leaves the stopped one out of new threads. If every account Automatic can use is stopped, nothing new starts, and Nimis says why.

**Usage history** can show one Claude Code account at a time. For Codex, the plan limits are listed by account, and the token counts cover all of them together.

## Turn off, sign in again or remove

In the menu beside an account:

- **Turn off** stops its threads at once. After turning it on again, send your last message again to go on. For the existing sign-in, that's assistants too. Queued messages wait for you to choose **Resume**. Follow-ups that come due meanwhile are paused, and schedules set to it don't run.
- **Check sign-in** shows the command again, for when it's signed out. An account stays the one you first signed in to, organization included. To use another one, add it as an account of its own. If you first signed in to the wrong one, remove the account and add it again.
- **Remove** stops its threads for good, though you can still read them. A schedule set to use it won't run until you pick another. Anything they suggested has to be started again in a new thread. The folder stays on your computer, still signed in. Nimis shows the command that signs it out.

If an account turns out to be signed out, or signed in as someone else, Nimis sends nothing, stops the account's threads and leaves it out until you check its sign-in again. It asks before each session, side chat, name and usage read, so a session that's already running is only stopped at the next of those. Once it's signed in as before and checked, send your last message again. If a project's own Claude Code settings bring in an API key or another provider, only its threads fail there.

## Phones and linked computers

A paired phone shows the accounts and can start a thread on one, but adding and changing them works only on the computer itself. Accounts and sign-ins are never shared between [linked computers](linked-devices.md). A thread started on another computer from here uses Automatic there, and so does one that work there starts back here.

## Known limits

- A thread can't move to another account of the same provider.
- Nimis doesn't check who the existing sign-in is, except when you check an added account. Sign in there to an account you've also added, and both work, but its usage counts twice in the average until you sign back.
- Versions of Nimis from before accounts don't know them. If you go back to one, it runs every thread on the existing sign-in, and gives that the conversation of a Claude Code thread from an added account. Don't continue those threads there. It also puts a schedule you set to an account back on Automatic when it runs or changes it, so pick the account again afterwards.
- Codex keeps an added account's sign-in in a file in its folder, readable only by your user. If your organization requires the system keyring, Nimis refuses the account.
- Codex threads in Plan mode and Codex side chats can't read Codex's existing sign-in or the folders of added accounts, except that a thread in Plan mode can read its own account's folder, apart from the sign-in. In the other modes, and in Claude Code, an agent can read what your user can, as it always could.
