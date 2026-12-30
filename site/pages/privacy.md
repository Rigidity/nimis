# Privacy policy

Rigid Network LLC publishes Nimis. This policy covers the Nimis website, the desktop app and how to reach us about privacy.

## Visiting this site

GitHub Pages hosts these static pages. [GitHub logs visitor IP addresses for security](https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages#data-collection). See [GitHub’s privacy statement](https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement). We add no analytics, advertising, tracking cookies or sign-in forms here. Following links takes you to other services.

## Working on your computer

Nimis stores project details, conversations, tool activity, settings, usage records and attachments locally so you can resume and review work. Assistant memory can feed later conversations. The app uses a local database in its profile and separate files, including Git worktrees. Agent tools can read other threads. Keep secrets out of messages.

Look under **Settings → Storage and updates** to manage storage. Settling moves work out of the active list. By default, Nimis attempts cleanup of eligible settled threads after 72 hours. Back up files you need first. Removing the app can leave the profile, projects, provider transcripts and backups behind. Deleting a local thread won’t recall copies sent elsewhere.

## Running agents

The desktop app talks to your configured tools and services. It doesn’t route your sessions through a Rigid Network LLC account. Agent providers may receive prompts, images, code, commands, results and conversation context. Automatic titles, summaries and follow-up work can make additional requests. Your sign-in, plan and provider settings affect processing and retention. If you add a second account, its provider keeps that sign-in in a folder under `~/.nimis/accounts`. Nimis stores a one-way fingerprint of who is signed in, to notice changes. Removing the account leaves the folder. See [Claude Code data usage](https://code.claude.com/docs/en/data-usage) and [Codex account controls](https://developers.openai.com/codex/auth/).

## Other connections

- **Projects and browsing.** Fetching code, checking PRs, using GitHub, Jira or other connected tools, installing updates and opening websites contact their respective hosts. Commands can make network requests. Web images in replies load automatically by default and can reveal your IP address and viewing time. Turn off **Load web images automatically** in Settings to choose when to load them.
- **Devices.** Remote access and linked computers share content and controls with paired devices. Network services such as Tailscale handle connections when configured. Optional local discovery announces device details on your network. Remove devices you no longer trust.
- **Notifications.** If configured, ntfy receives topic and message data, which can include work details or assistant replies. Subscribers and lock screens may display them. Protect your topic and check preview settings.
- **Voice.** Nimis downloads speech models from Hugging Face and GitHub as needed. Dictation and speech synthesis run on your computer. A paired phone sends audio to that computer. Text sent to agents or summarized by a model goes to the provider. Optional glasses and phone shortcuts involve their respective apps. The Even Hub plugin stores a token and trained phrases on the phone and sends speech to the computer while listening. Private package uploads share the computer’s configured address with Even.

## Contact

Email [nimis@rigidnetwork.com](mailto:nimis@rigidnetwork.com) with privacy questions or requests concerning data held by Rigid Network LLC. We receive the address and information you send to handle your request. Leave out secrets. GitHub issues are public. Contact external services directly about data they hold.
