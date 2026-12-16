# Controlling queued messages and background tasks

Use the receipt from `send_message` when it returns `{"status":"Queued","messageId":"…","revision":"…"}`. Immediate delivery still returns `Sent.` Use the message ID and the latest revision for the entire destination queue. Each successful change returns the affected ID and, while messages remain, a new revision.

- `edit_queued({threadId, messageId, revision, text})` replaces the body and keeps the sender attribution. Empty text and switching to a compact command are refused.
- `remove_queued({threadId, messageId, revision})` withdraws that message.
- `move_queued({threadId, messageId, revision, neighborId})` swaps adjacent messages you sent. It cannot cross another author's message.
- `resume_queue({threadId, revision})` restores automatic delivery and can spend usage. Wait for idle. You must have caused the pause with `interrupt_thread` and still own every message. A later user Stop or system pause revokes this access.

Only the sending thread can change its own messages across projects, outside plan mode, with a recipient no more privileged than itself. Assistant queues are excluded. A manual save revokes control of that message. Manual reordering revokes control of the existing queue. A backend restart forgets all ownership. Sender notes never grant access.

`interrupt_thread` pauses queued work and changes the revision. Refresh with `get_queue` after the stop finishes or whenever a revision goes stale. You can still edit, withdraw or move your messages under your own pause. Other pauses, active editors, sends in progress and pending approvals block changes. A new send to an idle worker bypasses the pause and leaves old messages queued, so avoid resending. Use the UI for attachments or forcing a queued message through.

Use `send_message` with `delivery: "steer"` for in-scope corrections, clarifications and changed constraints or direction that apply to the running task. Omit delivery to queue an independent follow-up behind busy work. Only the main agent can choose explicit delivery. An active thread outside plan mode can steer a worker in its own project at or below its permission level. Across projects, a thread can steer its own direct child. Steering another worker there requires direct user approval. No thread can steer itself or the assistant.

“Steering requested” means the provider owns delivery and may send it next. A “Queued” receipt means queue controls apply. An approved cross-project correction cannot be edited. To change it, withdraw it first and request approval for the replacement. Never duplicate a pending delivery. Steering does not interrupt or resume a paused queue. Use `interrupt_thread` separately for authorized urgent stops, holds or revocations. Steering grants no merge authority. Never steer or queue merge authorization. Use `delivery: "idleOnly"` only after user authorization and all shipping checks. Recheck them on refusal. For workers you did not start, idleOnly also requires direct user approval. Delivery never creates shipping consent. Both queues must be empty. Process pending updates before authorizing.

For a confirmed stop, call `stop_task({threadId, taskId, toolUseId, confirm: true})` with your own thread ID and the exact live task and originating tool call IDs. Only top-level Claude background commands and agents qualify. A successful request leaves completion reporting to the runner. If either ID is unavailable, use the UI. There is no fallback to interrupting a turn or resolving an approval.
