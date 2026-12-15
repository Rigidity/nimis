export const PREVIEW_BYTES = 64 * 1024;

export function canPreviewText(name: string): boolean {
  return /\.(txt|md|markdown)$/i.test(name);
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

/** Whether a local text file renders as Markdown. */
export function isMarkdownPath(path: string): boolean {
  return MARKDOWN.includes(extension(path.slice(path.lastIndexOf("/") + 1)));
}
