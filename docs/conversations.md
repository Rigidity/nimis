# Threads without a project, private threads and quick capture

Ways to start a conversation beyond an ordinary project thread.

## Tasks without a project

On desktop or phone, use **No project → +** in the sidebar, or **New thread without a project** on the welcome screen. No repositories need to be registered. Each thread has its own folder under the app data directory (`general/<thread id>`) and its own browser partition. Reopening or resuming uses that same folder. Deleting the thread removes an empty folder and leaves saved files in place. Normal provider permissions still apply. The working directory alone does not restrict filesystem access.

In **Schedules → New schedule**, choose **No project**, then a new thread per run or an existing projectless thread. One-off and recurring runs use the usual local clock, usage limits and approval rules. Repository briefings, Git setup, forks, change tracking and PR links require a repository.

For MCP, pass `project: "@no-project"` to `create_thread` or `list_threads`, and `projectId: "@no-project"` to schedule tools. Use `workspace: "local"`. Projectless destinations always run locally. The selector is reserved. Use the repository ID for any project named `@no-project`. Omitting the project on creation inherits the caller’s project, including a projectless caller. The assistant has its own separate home and must specify a destination. Omitting the filter on listing returns all threads. Tools list only the caller’s own projectless schedules.

## Private threads

On a new thread choose **Private** next to the other options. A private thread is an ordinary thread in any project or No project, with the tools, model, effort and permissions you pick. It shows in this Mac's sidebar with a lock. Privacy is set when the thread starts and can't be changed.

Assistants and other threads can't list, read, message or watch it through Nimis, and its own session can't use Nimis's tools. Paired devices and linked Macs don't see it, and it stays out of notifications, search, usage history, assistant memory, schedules, links, forks, storage reports and automatic cleanup. Claude Code's auto-memory, which other sessions in the same folder read, stays off for it. A project that holds private threads can't be removed until they are deleted. Your provider still receives the conversation and may keep the session's transcript, user hooks still run, and tools act on local files as in any thread.

Nimis used to keep private conversations in a separate window. At the first start after upgrading, each one becomes a private thread in No project with its title and history. A former private assistant's manual memory is sent as standing instructions with its next message. A copy of the database from before the move is kept as `nimis.db.before-private-fold`.

Finish any performance recording before starting a private thread. While a recording runs, the sidebar leaves existing private threads out. While a private thread exists, and until Nimis restarts after the last one is deleted, performance recording stays off. Paired devices can view live performance statistics but cannot start recordings.

## Incognito

Press **Command-Shift-N** in the main desktop window, or select **Incognito…** on a new thread, to open a temporary conversation. It covers the main window until you select **Close and discard**, press Command-W or close the window. Quick capture and threads opened from notifications wait behind it until it closes. Stop dictation or end a hands-free conversation before opening it. This requires the built desktop interface (the packaged app or local preview). The development server and paired clients do not offer this shortcut. The selected default model must be on the bundled list. Claude uses `ANTHROPIC_API_KEY` and Codex uses `OPENAI_API_KEY`. API charges may apply. Text and pasted images go to the provider, which may retain them. You can optionally include an ordinary assistant’s instructions on the first send. Assistant history and memory stay off.

Only this device can access the session through Nimis. Closing ends it permanently and starts temporary file cleanup. Nimis retries interrupted cleanup at startup. Unrestricted tools in other sessions can still access local files. Finish performance recording before opening Incognito. Paired devices can view live performance statistics but cannot start recordings.

## Quick capture

With Nimis running, press **Command+Shift+J** on Mac or **Ctrl+Shift+J** elsewhere, or select the pencil in the top bar. If another app owns the shortcut, use the pencil. On a paired phone, use the pencil to paste text or pick a screenshot. One PNG, JPEG, GIF or WebP image up to 3.75 MiB fits in a capture.

Choose an ordinary assistant under **Send to**. Use **Make default** to remember it on this device for the shortcut, mobile capture or voice notes. Choosing another assistant for one message leaves the default alone. An unavailable destination requires a new selection.

With voice input enabled, select **Voice note** before entering text. Record, then stop to transcribe on the host. Check the text and destination before pressing **Send**. The message goes into ordinary assistant history. The separate voice shortcut for a locked phone still uses its original default assistant.

### Optional iPhone or iPad Share Sheet shortcut

Pair the browser that opens links on this device with Nimis over HTTPS first. This shortcut replaces your clipboard and opens Quick capture. You still paste and send by hand. Skip it for anything you don’t want on the clipboard.

1. In Shortcuts, create a shortcut called **Capture in Nimis**. In Details, turn on [Show in Share Sheet](https://support.apple.com/guide/shortcuts/apd163eb9f95/ios). Tap **Any** in the new input action and [limit the input](https://support.apple.com/guide/shortcuts/apd8195f96d6/ios) to **Text**, **URLs** and **Images**.
2. Use [Adjust Date](https://support.apple.com/guide/shortcuts/apdfb33b0e17/ios) to add two minutes to [Current Date](https://support.apple.com/guide/shortcuts/apdd2b316022/ios). This sets a fresh deadline each time you run the shortcut.
3. Add **Copy to Clipboard**. Select **Shortcut Input** as the content, replacing any automatically inserted date. Expand the action, enable [Local Only and set Expire At](https://support.apple.com/guide/shortcuts/apd081d9d61f/ios) to the **Adjusted Date** output from step 2. If either setting is missing, stop here.
4. Add a **URL** action containing only `https://nimis.example/#capture`. Replace the example origin with your paired Nimis HTTPS origin, including its port if needed. Keep `/#capture` exactly as shown. Never include variables, shared content, pairing codes, tokens or other secrets in this address.
5. Add [Open URLs](https://support.apple.com/guide/shortcuts/apdaf74d75a5/ios) with the output of that fixed **URL** action. Check that **Shortcut Input** goes only to **Copy to Clipboard**. Save the shortcut.

Test with one harmless line of text. Choose **Share → Capture in Nimis**. Check the host and confirm Quick capture opens without inserting the text. If another draft is already open, finish or discard it first. In Quick capture, tap the text box and choose **Paste** before the clipboard expires. Review the draft and any attachment, confirm or change **Send to**, then tap **Send**. If the destination is unavailable, choose an eligible assistant explicitly or cancel.

**Local Only** prevents Handoff clipboard sharing. Expiration clears the clipboard item, leaving any pasted draft or sent message intact. Closing the editor does not clear the clipboard early. If the browser asks for pairing, pair separately and run the shortcut again. If capture doesn’t open, tap the pencil. If an image won’t paste, use the screenshot picker. This is a manual handoff into ordinary history. It does not add a native share extension or automatically submit the shared item.
