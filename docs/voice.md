# Voice

Hands-free conversations with the assistant, read-aloud replies and Even G2 glasses.

## Talk with the assistant

Select the waveform button in the assistant's composer to start a hands-free conversation. It needs **Settings → Voice → Dictation** on (whisper.cpp), and it speaks replies when **Read aloud** is on (Kokoro). Both run on the computer, so nothing is sent to a cloud speech service and there's no per-minute cost. Speak, then pause: about 0.8 seconds of quiet ends what you said, and it's transcribed and sent straight to the assistant. If you carry on talking before it's sent, both parts go as one message. Sounds that Whisper turns into filler ("Thank you.", "you") aren't sent. By default, longer hands-free replies go to the **Model for names and summaries** (Settings → General) for a one- or two-sentence spoken brief. This counts toward model usage, separately from notification headlines. If the model fails or takes more than three seconds, Nimis picks a brief locally. Say **more**, **go on**, **details** or **read it all**, or tap **Hear more** to hear the full reply. Short answers and questions are spoken in full. Turn off **Summarize long hands-free replies** in **Settings → Voice** to hear replies as they stream. The regular player always reads full replies.

Use the speaker next to the composer to read new replies in the open thread automatically on this device. It starts off. Turning it off stops playback and clears the queue. During hands-free conversations the speaker mutes replies for that conversation. Turning off **Settings → Voice → Enable read aloud** disables Nimis reply playback across devices.

Talk over a reply to stop it at once. What you say joins the assistant's turn. The rest of the reply you interrupted stays on screen without being spoken, and what the assistant says next is spoken. While it speaks, it takes louder and longer speech to interrupt, so its own voice from the speakers doesn't stop it. Headphones work best. Tap **Speaking** or press Escape to stop speaking without saying anything. When the assistant stops for an approval or a question, it says so and shows **Needs you**: answer it on screen, since a spoken reply is queued as a new message. Select the button again, press Escape while it isn't speaking, or leave the thread to end the conversation. It also ends if the microphone is taken away (a call, or a phone's screen locking). Dictation and auto-read for that thread pause meanwhile, on that device only: another device with the thread open and auto-read on still reads its replies.

On a phone, open Nimis through its `https://` address and tap the button to start. iOS stops the browser's microphone when the screen locks, so a conversation needs the screen on. With the phone locked, use the voice shortcut instead.

### Even G2 glasses

Even Realities G2 glasses can ask the default assistant through the Even app's Custom agent, with the phone locked. Turn on remote access and reach it from the phone through Tailscale (`tailscale serve` gives an `https://` address). In **Settings → Devices → Even G2 glasses**, choose **Make a token** and copy it. In the Even app, open Even AI's settings, choose **Custom agent** under agent configuration, enter `https://<your computer's tailscale serve address>/even` as the URL and the token, save, then tap the agent to select it. Ask with "Hey Even".

The token only reaches `/even`, an OpenAI-style chat completions endpoint. A POST to `/even`, `/even/v1` or either with `/chat/completions` asks; a GET to any of them but the completions path lists one model, for clients that check. Nimis sends the last user message to the assistant with a visible note to answer in under 300 characters, ignores the model, system message and history, and cuts replies to 400 characters so the glasses show them. Fields naming a destination (`assistantId`, `threadId`, `projectId`) and query strings are refused rather than sent to the default assistant. It answers as JSON in `choices[0].message.content`, or as one server-sent event when a client asks to stream; errors keep their status and also carry their message there. Like the voice shortcut, it waits up to 50 seconds; a slower reply goes to the phone through ntfy when phone notifications are set up. **Turn off** or **New token** refuses the old token's new requests at once; a question already being answered still gets its reply.

The glasses have no speaker. To hear replies on AirPods, set up phone notifications (Settings → Notifications), tick **Copy glasses replies to your phone** in Settings → Devices (off by default, shown once either glasses connection has a token, and shared by “Hey Even” and “Hey Nimis”), and on the iPhone turn on **Settings → Notifications → Announce Notifications** for ntfy. Each reply the glasses get in time then also goes to your phone notification address, as the same short text titled "Nimis", so Siri can read it with the phone locked; slower replies still go once, as above. It's sent only when alert previews are on; phone quiet hours don't hold it, since you just asked. A failed turn's notice is sent like a reply, but the endpoint's refusals and errors aren't. Sending happens in the background, so ntfy being slow or down never delays the glasses.

Even's own documentation wasn't available to check against. The app version, menu names and request format follow community reports (the app posts `{"model": "openclaw", "messages": [{"role": "user", "content": "..."}]}` with a bearer token to exactly the configured URL, doesn't stream, and shows about 400–500 characters), so the endpoint accepts several URL forms and parses requests tolerantly.

### Private Even Hub plugin for “Hey Nimis”

This experiment uses the G2 microphone while the plugin is open. It doesn't replace Hey Even. The two connections have separate tokens. Both ask the default assistant on the computer you connect to, with its normal permissions, model usage and phone notification settings. Linked desktops aren't destinations.

**Before you start** use a version of Nimis with this feature, set up the default assistant and turn on **Settings → Voice → Dictation**. Try dictation once to finish the local Whisper download. Turn on **Settings → Devices → Remote access** and make sure your phone reaches this computer through its HTTPS Tailscale Serve address.

**Quick demo on your own network** — Use the built version of Nimis. From the repository with dependencies installed, run the following command with your computer’s own HTTPS address. Keep the final `/even-hub.html`.

```sh
pnpm exec evenhub qr --url https://computer.example.com/even-hub.html
```

Open Even Hub’s developer tools on the phone and scan the code in Prototype mode. The code only points to the plugin page. It never contains a token. Check the address on your phone before pasting anything. Skip to step 3 below. This mode saves the token and phrases in web storage for that HTTPS origin, separate from the installed plugin. Scan again to reopen. Closing or locking the phone may suspend the plugin.

**Private install or first connection**

1. Use the [private package built for your computer](#build-a-private-package) at `dist/even/Nimis.ehpk`. In [Even Hub](https://evenhub.evenrealities.com/) upload it under **My projects → Upload package**. Check **Private** in Builds. Leave it private. The package includes your computer's address, which Even receives when you upload it. It contains no token.
2. On the same account in the Even app (2.2.10 or later), choose **Even Hub → Me → Apps → Private builds → Nimis → Install**. Open it from the phone. Check the computer address.
3. In Nimis **Settings → Devices → Even Hub**, make a token. Paste it in the plugin and tap **Connect**. A connection check runs with no audio. The installed plugin uses Even Hub storage for this computer. Treat it as app storage, with no guarantee of keychain protection. Choose **Forget token and phrases** in the plugin to clear the saved connection and teach again. **New token** and **Turn off** revoke it. Anyone with the token can ask your assistant to act.
4. Tap a temple and allow the glasses microphone. In a quiet room, follow the teaching prompts, saying each phrase alone and pausing. The plugin learns the sounds you give it, even if they are the wrong words. Use the phone’s microphone meter to check that your voice stands out. If you see **No clear pause**, stop speaking or move somewhere quieter and wait for **Ready** before repeating the phrase. The plugin compares your voice with the background level and rejects some noisy or unclear samples but can still learn background sounds. Tap **Teach again** on your phone to reset both phrases and keep the token, then tap a temple to start.

**Waiting** keeps the glasses mic on and checks the phrase on your phone. No waiting audio leaves it. Say **Hey Nimis**, pause, and wait for **Listening** before asking a short question. Pause for half a second to send it. Listening sends speech to this computer for local transcription. Text goes to your assistant and its normal history and model provider. The glasses show a short preview, the phone shows the longer answer. During **Asking**, speech is checked only for stopping. Wait for the reply before asking another question.

Say **Stop listening** to go back to Waiting. The plugin checks this locally and the computer checks Whisper's text too. A tap requests **Off**, closing this plugin's mic. Check for Off, retry if stopping failed, and exit if it still fails. A tap from Off goes back to Waiting. Stopping can't recall messages already delivered. The plugin tries to stop on disconnect, loss of audio, a long pause in delivery, a foreground exit or a reported transition from worn to removed. It also stops if the glasses report being in the case. Wear detection depends on the host. Tap off before taking them off. Tap again after returning, or reopen from the phone if it closed. If Nimis is unreachable, check Tailscale, Remote access and Dictation before trying again. Requests aren't replayed.

**Reliability** is unproven on hardware. Waiting costs battery. Nearby voices can wake it, and recognition can miss the stop command or send a mistranscription. Use it somewhere private. A locked phone can suspend the plugin, leaving stale status. See Even's [background limits](https://hub.evenrealities.com/docs/build/background-lifecycle) and [private testing guide](https://hub.evenrealities.com/docs/test/private-testing).

**Five-minute check** with the glasses on

1. Tap on, teach, talk normally and check that Waiting stays on.
2. Say “Hey Nimis”, wait for Listening, ask “What is two plus two?” and read the answer. Ask a follow-up.
3. Say “Stop listening”. Check for Waiting and no stop message in the assistant. Wake again and repeat the stop while Asking.
4. Tap off, say “Hey Nimis” and check it stays Off. Tap back on and wake again.
5. Stop listening, lock the phone for 30 seconds and try waking it. Unlock, check the status and tap off. Note any frozen display, missed taps, false wakes or unexpected messages.

#### Build a private package

With the repository dependencies installed, run `pnpm run even https://computer.example.com` with your exact HTTPS origin, without a trailing slash. Only the local `dist/even/` folder holds the generated manifest, page and package. Rebuild if the address changes. After uploading the first version (0.1.0), use a higher version for each new upload, for example `pnpm run even https://computer.example.com 0.1.1`. Keep these out of source control. The [network permission](https://hub.evenrealities.com/docs/build/networking) lists just that origin. The QR page posts to its own HTTPS origin. Only the installed local-file WebView origin (`null`) is allowed cross-origin. The installed host still needs verification. Don't loosen CORS globally.

The token authenticates only POSTs to `/even/audio` and its stop-only path `/even/audio/stop`. Cookies are ignored. Audio is 16 kHz mono PCM16, capped at 20 seconds including padding, with 8 seconds for upload, 30 seconds for transcription and 55 for an answer. One transcription and one assistant request may run at a time, with 12 authenticated requests per rolling minute. Even Hub stores compact acoustic templates on the phone. No separate recording or transcript log is created. On macOS, `pnpm exec tsx scripts/check-even-speech.ts` exercises the matcher with synthetic voices.
