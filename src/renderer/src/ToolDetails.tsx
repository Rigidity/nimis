// What a tool call was asked to do, laid out to be read instead of as JSON. The user allows calls by it, so whatever
// isn't laid out in a way of its own is listed by name, and nothing is left out.

import { diffArrays } from "diff";
import { Fragment, type ReactNode } from "react";
import { PATCH_TOOL } from "@shared/tools";
import { CodeBlock } from "@/components/ai-elements/code-block";

type Fields = Record<string, unknown>;

const isText = (value: unknown): value is string => typeof value === "string";
const isFields = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);

/** `text` with characters that would hide or reorder part of it written out, such as an escape or a right-to-left override. */
export const visible = (text: string) =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: these are what it's for.
  text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\xad\u061c\u115f\u1160\u200b\u200e\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\u3164\ufeff\uffa0\u{e0000}-\u{e007f}]/gu, (c) => (c === "\r" ? "\\r" : `\\u${c.codePointAt(0)!.toString(16).padStart(4, "0")}`));

const ACRONYMS = /\b(api|css|html|id|json|pr|sql|ui|url)\b/g;

/** "file_path" as "File path". A name that isn't made of words stays as it is. */
export function fieldLabel(key: string): string {
  if (!/^[a-z][\w-]*$/i.test(key)) return visible(key) || '""';
  const words = key.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim().toLowerCase().replace(ACRONYMS, (word) => word.toUpperCase());
  return words[0].toUpperCase() + words.slice(1);
}

/** What replacing `old` with `next` does, as a diff's lines. */
function replaced(old: string, next: string): string {
  return diffArrays(old.split("\n"), next.split("\n"))
    .flatMap(({ value, added, removed }) => value.map((line) => `${added ? "+" : removed ? "-" : " "}${line}`)).join("\n");
}

const Path = ({ children }: { children: ReactNode }) => <p className="font-mono text-xs wrap-anywhere">{children}</p>;
const Diff = ({ code }: { code: string }) => <CodeBlock code={visible(code)} language="diff" />;

const CHANGE_VERBS: Record<string, string> = { add: "Add", delete: "Delete", update: "Update" };

/** Whether a patch's file is only what its line and diff show. */
const isChange = (value: unknown): value is { path: string; kind: string; movePath?: string | null; diff?: string | null } =>
  isFields(value) && isText(value.path) && isText(value.kind) && Object.hasOwn(CHANGE_VERBS, value.kind)
  && [value.movePath, value.diff].every((v) => v == null || isText(v))
  && Object.keys(value).every((key) => ["path", "kind", "movePath", "diff"].includes(key));

/** The tools with a layout of their own: what it shows, and the fields it doesn't. */
function ownLayout(name: string, input: Fields): [ReactNode, Fields] {
  if (name === "Bash" && isText(input.command) && input.command.trim()) {
    const { command, description, ...rest } = input;
    const said = isText(description) && description.trim() !== "";
    return [<>
      {said && <p className="text-sm whitespace-pre-wrap wrap-anywhere">{visible(description)}</p>}
      <CodeBlock code={visible(input.command)} language="bash" />
    </>, said || description === undefined ? rest : { description, ...rest }];
  }
  if (name === "Edit" && isText(input.file_path) && isText(input.old_string) && isText(input.new_string)) {
    const { file_path: path, old_string: old, new_string: next, ...rest } = input;
    return [<><Path>{visible(input.file_path)}</Path><Diff code={replaced(input.old_string, input.new_string)} /></>, rest];
  }
  if (name === PATCH_TOOL && Array.isArray(input.changes) && input.changes.length > 0 && input.changes.every(isChange)) {
    const { changes, ...rest } = input;
    return [input.changes.map(({ path, kind, movePath, diff }, i) => (
      <Fragment key={i}>
        <Path>{CHANGE_VERBS[kind]} {visible(path)}{movePath && ` → ${visible(movePath)}`}</Path>
        {diff && <Diff code={diff.replace(/\n$/, "")} />}
      </Fragment>
    )), rest];
  }
  return [null, input];
}

/** One field that has no layout of its own. Only what holds more than one value stays JSON. */
function Field({ name, value }: { name: string; value: unknown }) {
  const long = isText(value) ? value.includes("\n") || value.length > 300 : typeof value === "object" && value !== null;
  return (
    <>
      <dt className={long ? "col-span-2 text-muted-foreground" : "text-muted-foreground"}>{fieldLabel(name)}</dt>
      <dd className={long ? "col-span-2 min-w-0" : "min-w-0 whitespace-pre-wrap wrap-anywhere"}>
        {long ? <CodeBlock code={visible(isText(value) ? value : JSON.stringify(value, null, 2))} language={isText(value) ? "log" : "json"} />
          : isText(value) ? visible(value) || <span className="text-muted-foreground">Empty</span>
          : typeof value === "boolean" ? (value ? "Yes" : "No") : String(value)}
      </dd>
    </>
  );
}

/** A tool call's input. */
export function ToolDetails({ name, input }: { name: string; input: unknown }) {
  if (!isFields(input)) return <CodeBlock code={visible(JSON.stringify(input, null, 2) ?? "")} language="json" />;
  const [own, rest] = ownLayout(name, input);
  const fields = Object.entries(rest).filter(([, value]) => value !== undefined);
  if (!own && !fields.length) return <p className="text-sm text-muted-foreground">Nothing was passed to it.</p>;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {own}
      {fields.length > 0 && <dl className="grid grid-cols-[fit-content(40%)_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
        {fields.map(([key, value]) => <Field key={key} name={key} value={value} />)}
      </dl>}
    </div>
  );
}
