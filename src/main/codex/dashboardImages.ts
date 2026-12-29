// Codex 0.180 reports only a path in imageView. Raw call outputs contain what
// the model actually saw, including images forwarded by functions.exec/wait.
// Never interpret script text, read paths or retain the rest of a raw item.
import { base64Bytes } from "@shared/types";
import { MAX_MESSAGE_IMAGES_BASE64, sniffImageType } from "../attachments";
import { MAX_PREVIEW_IMAGE } from "../localLink";
import { isObj } from "./events";

export class DashboardImages {
  private calls = new Map<string, string>();
  private wrapped = false;
  private remaining = MAX_MESSAGE_IMAGES_BASE64;

  /** Wrapped tools also have timeline results. Count only the wrapper's output,
   * in the order it presents images to the model. A yielded cell can
   * produce nested results between exec and wait. */
  nested(id: string) {
    return id.startsWith("exec-") && this.wrapped;
  }

  accept(item: unknown, preview: (image: { mediaType: string; data: string } | null) => void) {
    if (!isObj(item) || typeof item.call_id !== "string" || !item.call_id) return;
    const id = item.call_id;
    if (item.type === "function_call" || item.type === "custom_tool_call") {
      if (this.calls.has(id)) return;
      if ((item.type === "function_call" && item.name === "view_image" && !item.namespace) ||
          (item.namespace === "functions" && (item.name === "exec" || item.name === "wait"))) {
        if (item.namespace === "functions") this.wrapped = true;
        this.calls.set(id, item.type + "_output");
      }
      return;
    }
    if ((item.type !== "function_call_output" && item.type !== "custom_tool_call_output") || this.calls.get(id) !== item.type) return;
    this.calls.set(id, "done");
    if (!Array.isArray(item.output)) return;
    for (const block of item.output) {
      if (!isObj(block) || block.type !== "input_image") continue;
      const url = block.image_url;
      if (typeof url !== "string") return preview(null);
      const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,/.exec(url);
      if (!match || url.length - match[0].length > this.remaining) return preview(null);
      const data = url.slice(match[0].length);
      if (base64Bytes(data) > MAX_PREVIEW_IMAGE || sniffImageType(data) !== match[1]) return preview(null);
      // A substring can retain the entire raw message. Keep an independent, validated copy.
      const copy = Buffer.from(data, "base64").toString("base64");
      if (copy !== data) return preview(null);
      this.remaining -= data.length;
      preview({ mediaType: match[1], data: copy });
    }
  }
}
