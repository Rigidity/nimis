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

When you or an agent start a visible thread on another computer, look under **Questions from** on your dashboard. With control access and both computers updated, you can answer dashboard questions on either computer or its paired phone. The first answer counts. If the link is offline, answer on the computer running the thread. Older versions can ask in chat instead.

Hiding a thread stops linked replies immediately and removes its questions from the other dashboard on the next refresh. Other visible threads still share their questions, even when the text mentions private work. Question images stay on the computer running the thread and its paired phones. See the [linking and removal guide](https://github.com/Rigidity/nimis/blob/main/docs/linked-devices.md).
