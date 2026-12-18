import React from "react";
import type { ProviderId } from "@shared/providers";

type Disclosure = { privacy: "private" } | { privacy: "incognito"; provider: ProviderId };

/** Show before the first message, only once the selected mode's protections are active. */
export function PrivacyDisclosure(props: Disclosure) {
  if (props.privacy !== "private" && props.privacy !== "incognito") throw new Error("Unknown privacy mode");
  const temporary = props.privacy === "incognito";
  if (temporary && props.provider !== "claude" && props.provider !== "codex") throw new Error("Unknown provider");
  return (
    <aside id={temporary ? "disclosure" : "private-disclosure"} className="space-y-2 text-sm leading-relaxed text-foreground">
      <strong>{temporary ? "Incognito · Only on this device in Nimis" : "Private · Only on this Mac in Nimis"}</strong>
      {temporary ? <>
        <p>Nimis saves no conversation history or memory. Closing ends the session. You can’t reopen it. Temporary file cleanup starts on close. After a crash or incomplete cleanup, Nimis retries on startup.</p>
        <p>{props.provider === "claude"
          ? "Claude Code sends messages and images to Anthropic using your Anthropic API key with transcript saving off."
          : "Codex sends messages and images to OpenAI using your OpenAI API key in an ephemeral thread."} Your provider may retain messages and images. API charges may apply.</p>
      </> : <>
        <p>Works like any thread, with the project, tools, model and permissions you choose. It stays in this Mac’s sidebar with a lock. You can’t make it ordinary later.</p>
        <p>It stays out of notifications, search, usage history and assistant memory. It can’t be forked, linked, watched, scheduled or use Nimis’s thread tools.</p>
        <p>Your provider receives messages and tool results as usual. Your provider may retain messages. Plan limits or API charges apply.</p>
      </>}
      <p>Other threads and paired devices can’t see this conversation through Nimis.</p>
      <p>Unrestricted tools in other sessions can read and change local files. File changes and actions in other services can outlast the conversation.</p>
    </aside>
  );
}
