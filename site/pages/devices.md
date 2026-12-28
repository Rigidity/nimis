# Check in from your phone

Keep Nimis running on your computer. A paired phone can read threads, reply and approve actions that run commands on that computer. Pair only devices you control.

## Pair over Tailscale

1. Connect the phone and computer to your private Tailscale network.
2. In **Settings → Devices**, enable **Remote access**. Choose **Tailnet**, or **This computer only** behind [Tailscale Serve](https://tailscale.com/kb/1312/serve) for HTTPS. Keep access private.
3. Open the computer’s Nimis address on the phone. Select **Pair a device** on the computer and enter the code on the phone. Keep the code private.
4. Open **Dashboard** on the phone. Check the thread and the full command before approving anything.

Can’t connect? Check that the computer is awake, both devices can reach one another and you’re using the address for the selected mode. Use HTTPS for microphone access. Use **Revoke** for a lost device in **Settings → Devices**.

## Decide what to send to your phone

Pairing works without notifications. For alerts, set a **Phone notification address (ntfy)** under **Settings → Notifications** and subscribe to the same topic in ntfy. Use a protected topic. The service and other subscribers may see message content. Review previews and quiet hours before turning it on.

## Link another computer

Use **Settings → Devices → Linked computers** on both desktops. Linking grants mutual access, including the ability to run work. Verify the fingerprint on both screens. Each thread still uses the original computer’s files and sign-in. Its dashboard questions stay there. See the [linking and removal guide](https://github.com/Rigidity/nimis/blob/main/docs/linked-devices.md).
