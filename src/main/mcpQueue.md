# Queue and task control

`send_message` returns `Sent.`, a steering receipt or a queued ID and revision. Use the latest whole-queue revision from the receipt or `get_queue`. Check get_thread and get_queue before retrying a failed send. Retry only confirmed non-delivery. Report uncertain delivery to the coordinator.

- Omit delivery for independent follow-ups. An idle worker runs new messages even with a paused queue and leaves the queue paused.
- Main agents outside plan mode can use `steer` for running corrections or `idleOnly` for immediate delivery to idle workers with both queues empty. Local cross-project delivery is supported at equal or lower permissions. No self or assistant targets. Steering may queue or start a paid turn if the worker becomes idle. It never interrupts or resumes a paused queue.
- For urgent stops or revocations use `interrupt_thread`. It pauses the queue. Wait for idle and refresh the revision. Only the interrupter can `resume_queue` while still owning every message. User and system pauses take precedence. Resuming can spend usage.

Outside plan mode, edit only your messages to non-assistant threads at equal or lower permissions. Use `edit_queued` for replacement text, `remove_queued` to withdraw or `move_queued` to swap adjacent messages you own. To replace a queued cross-project correction, withdraw it before resending. Editing preserves attribution and rejects empty text or switching to compact. Attachments and forced delivery use the UI.

Other pauses, active editors, sends and approvals can block changes. Manual saves revoke control of that message. Manual reordering revokes control of that queue. Restart clears all ownership. After restart or lost ownership, the user can resume the paused queue in Nimis.

`stop_task` requests a stop for your own top-level Claude background command or agent. Confirm the live task and originating tool IDs or use the UI. The turn continues and approvals stay separate.
