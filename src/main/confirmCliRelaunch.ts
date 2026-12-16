import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isolatedTest } from "./testIsolation";

async function nativePrompt(file: string, args: string[]) {
  if (isolatedTest()) throw new Error("Native dialogs are disabled in tests.");
  return promisify(execFile)(file, args);
}

export async function confirmCliRelaunch(
  message: string,
  platform = process.platform,
  run: (file: string, args: string[]) => Promise<{ stdout: string }> = nativePrompt,
): Promise<boolean> {
  // Keep the program fixed and the build details in a separate argument. Cancel is the default.
  try {
    if (platform === "darwin") {
      const script = `on run argv
        display dialog (item 1 of argv) with title "Relaunch Nimis?" buttons {"Cancel", "Relaunch"} default button "Cancel" cancel button "Cancel" with icon caution
        return button returned of result
      end run`;
      const { stdout } = await run("/usr/bin/osascript", ["-e", script, message]);
      return stdout.trim() === "Relaunch";
    }
    if (platform === "linux") {
      await run("/usr/bin/zenity", ["--question", "--default-cancel", "--no-markup", "--title=Relaunch Nimis?", "--text", message]);
      return true;
    }
  } catch {
    // Cancelled or no graphical session.
  }
  return false;
}
