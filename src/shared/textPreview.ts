export const PREVIEW_BYTES = 64 * 1024;

/** Whether an attached file shows as text: any extension a linked local file may open as text. */
export function canPreviewText(name: string): boolean {
  return LOCAL_TEXT.has(extension(baseName(name)));
}

export interface TextPreview {
  text: string;
  truncated: boolean;
}

/** Read one extra byte to distinguish a full preview from a truncated one. */
export function decodePreview(bytes: Uint8Array): TextPreview {
  const truncated = bytes.length > PREVIEW_BYTES;
  // Leave an incomplete UTF-8 character buffered at the cutoff.
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, PREVIEW_BYTES), { stream: truncated });
  if (text.includes("\0")) throw new Error("Not a text file.");
  return { text, truncated };
}

// Text, data and source files a message can link to. Formats that usually hold keys or
// certificates (pem, key, p12, env...) aren't listed, so they never open.
const MARKDOWN = ["md", "markdown", "mdx"];
/** Plain text, data and config: where secrets get saved, so these also go by name (SECRET_NAME). */
const DATA = "txt text log out csv tsv json jsonc json5 jsonl ndjson xml yaml yml toml".split(" ");
const LOCAL_TEXT = new Set(
  [...MARKDOWN, ...DATA, ...("rst adoc org " +
    "diff patch sql graphql gql proto html htm css scss sass less svg tex bib " +
    "js mjs cjs jsx ts mts cts tsx vue svelte astro py pyi rb rs go java kt kts scala swift m mm " +
    "c h cc cpp cxx hpp hh cs fs ex exs erl hs ml lua php pl r dart zig nim nix sol move clvm " +
    "sh bash zsh fish ps1 gradle cmake mk").split(" ")],
);

/**
 * Data file names that suggest secrets: credentials.json, my-password.txt, secrets.yaml, a password
 * manager's export, a kubeconfig, or a cloud key saved under its default name
 * (project-0123456789ab.json). Source and documents (token.rs, password-reset.tsx,
 * secrets-management.md) open whatever their names.
 */
const SECRET_NAME =
  /secret|credential|passw|token|private[-_ ]?key|service[-_ ]?account|keystore|keychain|wallet|mnemonic|seed[-_ ]?phrase|vault|kubeconfig|1password|bitwarden|lastpass|keepass|-[0-9a-f]{12}\.json$/i;

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

const extension = (name: string) => {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
};

/** Whether a linked local file may open as text: a listed extension, and no data file that looks secret. */
export function canPreviewLocalText(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const ext = extension(name);
  return LOCAL_TEXT.has(ext) && !(DATA.includes(ext) && SECRET_NAME.test(name));
}

/**
 * How an attached file previews in nimis: as Markdown, a table (CSV and TSV), highlighted code, plain
 * text, or a PDF, audio or video player; null for anything else, which opens as before.
 */
export type PreviewKind = "markdown" | "csv" | "tsv" | "code" | "text" | "pdf" | "audio" | "video";

const PLAIN = new Set(["txt", "text", "log", "out"]);

/** The media types the players are given, by extension. Never one a browser would run as a page. */
const MEDIA: Record<string, { kind: "pdf" | "audio" | "video"; type: string }> = {
  pdf: { kind: "pdf", type: "application/pdf" },
  mp3: { kind: "audio", type: "audio/mpeg" },
  m4a: { kind: "audio", type: "audio/mp4" },
  aac: { kind: "audio", type: "audio/aac" },
  wav: { kind: "audio", type: "audio/wav" },
  ogg: { kind: "audio", type: "audio/ogg" },
  oga: { kind: "audio", type: "audio/ogg" },
  opus: { kind: "audio", type: "audio/ogg" },
  flac: { kind: "audio", type: "audio/flac" },
  mp4: { kind: "video", type: "video/mp4" },
  m4v: { kind: "video", type: "video/mp4" },
  mov: { kind: "video", type: "video/quicktime" },
  webm: { kind: "video", type: "video/webm" },
  ogv: { kind: "video", type: "video/ogg" },
};

export function previewKind(name: string): PreviewKind | null {
  const ext = extension(baseName(name));
  if (MEDIA[ext]) return MEDIA[ext].kind;
  if (!LOCAL_TEXT.has(ext)) return null;
  if (MARKDOWN.includes(ext)) return "markdown";
  if (ext === "csv" || ext === "tsv") return ext;
  return PLAIN.has(ext) ? "text" : "code";
}

/** The media type a PDF, audio or video file is played as, or null for any other file. */
export function previewMediaType(name: string): string | null {
  return MEDIA[extension(baseName(name))]?.type ?? null;
}

/** The language a code file is highlighted as: its extension, which Shiki knows most languages by. */
export function codeLanguage(name: string): string {
  return extension(baseName(name));
}

/** The most rows a CSV or TSV preview shows. */
export const MAX_TABLE_ROWS = 500;

/**
 * Rows of a CSV (quoted fields, doubled quotes, line breaks in quotes) or TSV (split on tabs), up to
 * `max`. `truncated` says more rows were left out, or that the text was cut off mid-row.
 */
export function parseTable(text: string, delimiter: "," | "\t", max = MAX_TABLE_ROWS): { rows: string[][]; truncated: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let i = 0;
  const endRow = () => {
    row.push(field);
    rows.push(row);
    row = [];
    field = "";
  };
  while (i < text.length) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i += 2;
        continue;
      }
      if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === "" && delimiter === ",") quoted = true;
    else if (c === delimiter) {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      endRow();
      if (rows.length > max) return { rows: rows.slice(0, max), truncated: true };
    } else field += c;
    i++;
  }
  if (field || row.length) endRow();
  return { rows: rows.slice(0, max), truncated: rows.length > max };
}
