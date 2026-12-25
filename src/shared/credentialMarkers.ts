const prefixes = "gh[pousr]_|github_pat_|sk-|xox[baprs]-|AKIA|ASIA";
const sensitive = [
  /password|passwd|passphrase|secret|token|(?:api|access|signing|auth|private)[ _-]?key|credential|authorization|bearer|cookie|-----BEGIN/i,
  new RegExp(String.raw`(?:${prefixes})[\w-]{6,}|:\/\/[^\s/]{1,256}@`, "i"),
  /data:|base64|[\x00-\x08\x0b\x0c\x0e-\x1f]/i,
];

export function hasCredentialMarker(text: string) {
  return sensitive.some(pattern => pattern.test(text));
}

const credential = new RegExp(String.raw`\b(?:${prefixes})(?=[\w-]*\d)[\w-]{10,}|-----BEGIN|:\/\/[^\s/:@]+:[^\s/@]+@|\b(?:password|passwd|secret|token|api[ _-]?key)\s*[:=]\s*\S{6,}|\b(?=[\w+/=-]*[a-z])(?=[\w+/=-]*[A-Z])(?=[\w+/=-]*\d)[\w+/=-]{32,}`);

/** Only what looks like a credential itself: a text can well be about passwords or keys. */
export function hasCredential(text: string) {
  return credential.test(text);
}

export function hasOpaqueValue(text: string) {
  return /[\w+/=-]{32}/.test(text);
}
