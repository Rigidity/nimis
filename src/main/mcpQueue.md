# Queue and task control

`send_message` returns `Sent.`, a steering receipt or a queued ID and revision. Use the latest whole-queue revision from the receipt or `get_queue`. A queued steer includes a reason and has not reached the turn. Use interrupt_thread for urgent stops. On workers, get_thread shows staleQueuedMessages when any have waited at least 30 minutes. Check get_thread and get_queue before retrying a failed send. Retry only confirmed non-delivery. Report uncertain delivery to the coordinator.

- Omit delivery for independent follow-ups. An idle worker runs new messages even with a paused queue and leaves the queue paused.
- Main agents outside plan mode can use `steer` for running corrections or `idleOnly` for immediate delivery to idle workers with both queues empty. Local cross-project delivery is supported at equal or lower permissions. No self or assistant targets. Steering may queue or start a paid turn if the worker becomes idle. It never interrupts or resumes a paused queue.
- For urgent stops or revocations use `interrupt_thread`. It pauses the queue. Wait for idle and refresh the revision. Only the interrupter can `resume_queue` while still owning every message, unless the user asked: then `userRequested` resumes any paused queue. Resuming can spend usage.

Outside plan mode, edit only your messages to non-assistant threads at equal or lower permissions. When the user asked, `userRequested` on `edit_queued`, `remove_queued`, `move_queued`, `resume_queue`, `stop_task` and steering reaches any message, pause or task of another non-assistant thread regardless of its permissions. Another thread's message you edit becomes yours. Use `edit_queued` for replacement text, `remove_queued` to withdraw or `move_queued` to swap adjacent messages you own. To replace a queued cross-project correction, withdraw it before resending. Editing preserves attribution and rejects empty text or switching to compact. Attachments and forced delivery use the UI.

Other pauses, active editors, sends and approvals can block changes. Manual saves revoke control of that message. Manual reordering revokes control of that queue. Restart clears all ownership. After restart or lost ownership, resume with `userRequested` if the user asked, or leave it to the user.

`stop_task` requests a stop for your own top-level background command or Claude agent, or another thread's with `userRequested`. Confirm the live task and originating tool IDs or use the UI. The turn continues and approvals stay separate.
