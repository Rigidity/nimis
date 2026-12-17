import React from "react";
import type { ProviderId } from "@shared/providers";

/** Show before the first message, only once the selected mode's protections are active. */
export function PrivacyDisclosure({ privacy, provider }: { privacy: "private" | "incognito"; provider?: ProviderId }) {
  if (privacy !== "private" && privacy !== "incognito") throw new Error("Unknown privacy mode");
  return (
    <aside className="space-y-2 text-sm leading-relaxed text-foreground">
      <strong>{privacy === "private" ? "Private" : "Incognito"}</strong>
      {privacy === "incognito" && provider && (
        <p>{provider === "claude"
          ? "Claude Code runs without a saved transcript and sends messages and images to Anthropic using your Anthropic API key."
          : "Codex runs an ephemeral thread and sends messages and images to OpenAI using your OpenAI API key."} API charges may apply.</p>
      )}
      <p>Your provider may retain messages and images.</p>
      <p>
        {privacy === "private"
          ? "Nimis saves this conversation on this device so you can reopen it after closing."
          : "Nimis saves no conversation history or memory. Closing ends the session and starts deleting temporary files. After a crash or incomplete cleanup, Nimis retries on startup."}
      </p>
      <p>Other threads and paired devices can’t see this conversation through Nimis.</p>
      <p>
        {privacy === "incognito"
          ? "Unrestricted tools in other sessions can read and change local files."
          : "Unrestricted tools can read and change local files."}
        File changes and actions in other services can outlast the conversation.
      </p>
    </aside>
  );
}
