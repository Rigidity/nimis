# Check in from your phone

Keep Nimis running on your computer. All paired phones and browsers, including ones already paired, can read shared threads and assistant conversations on linked computers. With control they can also start paid work, run commands and delete threads. Pair only devices you control.

## Pair over Tailscale

1. Connect the phone and computer to your private Tailscale network.
2. In **Settings → Devices**, enable **Remote access**. Choose **Tailnet**, or **This computer only** behind [Tailscale Serve](https://tailscale.com/kb/1312/serve) for HTTPS. Keep access private.
3. Open the computer’s Nimis address on the phone. Select **Pair a device** on the computer and enter the code on the phone. Keep the code private.
4. Open **Dashboard** on the phone. Check the thread and the full command before approving anything.

In **Threads**, choose a computer’s thread to read its history and follow replies. Update the computer serving Remote access and reload the page. If a linked computer still shows only recent messages, check its version and sharing settings. Hidden threads stay hidden from linked computers and their paired devices.

Can’t connect? Check that the computer is awake, both devices can reach one another and you’re using the address for the selected mode. Use HTTPS for microphone access. Use **Revoke** for a lost device in **Settings → Devices**.

## Decide what to send to your phone

Pairing works without notifications. For alerts, set a **Phone notification address (ntfy)** under **Settings → Notifications** and subscribe to the same topic in ntfy. Use a protected topic. The service and other subscribers may see message content. Review previews and quiet hours before turning it on.

## Link another computer

Use **Settings → Devices → Linked computers** on both desktops. Linking grants mutual access, including the ability to run work. Verify the fingerprint on both screens. With both computers updated, a thread opened from the other one works much as it does there, with that computer’s name in the header. The guide below lists what differs. Each thread uses the files, sign-in and question settings of the computer running it.

With control and both computers updated, open **Dashboard** on either computer or a paired phone. You can answer or change questions, review choices and tool approvals, follow work, try results and start suggestions. If the owning computer has hidden threads, suggested work starts hidden there. Open assistant settings and worker role proposals to review, edit, approve or cancel them on the dashboard. You can cancel a browser profile switch here, but only the owning computer can review and approve it. Review follow-ups that watch hidden work on the owning computer too. Check the computer name before acting. Each computer handles actions for its own threads. Changes appear automatically after refresh or reconnection. If a computer is offline, use its own dashboard.

Hiding a thread stops linked replies immediately and removes its dashboard items from other computers on refresh. Shared questions and results can contain text and images about other work. See the [linking and removal guide](https://github.com/Rigidity/nimis/blob/main/docs/linked-devices.md).
