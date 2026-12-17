import React from "react";

/** Show before the first message, only once the selected mode's protections are active. */
export function PrivacyDisclosure({ privacy }: { privacy: "private" | "incognito" }) {
  if (privacy !== "private" && privacy !== "incognito") throw new Error("Unknown privacy mode");
  return (
    <aside className="space-y-1 text-sm text-foreground">
      <strong>{privacy === "private" ? "Private" : "Incognito"}</strong>
      <p>
        {privacy === "private"
          ? "Nimis saves this conversation on this device so you can reopen it after closing."
          : "Nimis saves no conversation history or memory. Closing ends the session and removes temporary files. After a crash, cleanup runs when Nimis next starts."}
      </p>
      <p>Other threads and paired devices can’t see this conversation through Nimis.</p>
      <p>
        Your provider may retain messages. Unrestricted tools can read and change local files.
        File changes and actions in other services can outlast the conversation.
      </p>
    </aside>
  );
}
