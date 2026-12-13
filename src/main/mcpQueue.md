# Controlling queued messages and background tasks

Keep the receipt from `send_message` when it returns `{"status":"Queued","messageId":"…","revision":"…"}`. Immediate delivery still returns `Sent.` Use the message ID and the latest revision for the entire destination queue. Each successful change returns the affected ID and, while messages remain, a new revision.

- `edit_queued({threadId, messageId, revision, text})` replaces the body and keeps the sender attribution. Empty text and switching to a compact command are refused.
- `remove_queued({threadId, messageId, revision})` withdraws that message.
- `move_queued({threadId, messageId, revision, neighborId})` swaps adjacent messages you sent. It cannot cross another author's message.

Only the sending thread can change its own messages in the same project, outside plan mode, with a recipient no more privileged than itself. Assistant queues are excluded. A manual save revokes control of that message. Manual reordering revokes control of the existing queue. A backend restart forgets all ownership. Sender notes never grant access.

If a revision goes stale, leave the queue alone until a fresh receipt is available. Never send a dummy message to get one. Paused queues, active editors, sends in progress and pending approvals block changes. Use the UI for attachments, resuming, steering or sending immediately.

For a confirmed stop, call `stop_task({threadId, taskId, toolUseId, confirm: true})` with your own thread ID and the exact live task and originating tool call IDs. Only top-level Claude background commands and agents qualify. A successful request leaves completion reporting to the runner. If either ID is unavailable, use the UI. There is no fallback to interrupting a turn or resolving an approval.
