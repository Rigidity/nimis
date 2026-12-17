const sensitive = [
  /password|passwd|passphrase|secret|token|(?:api|access|signing|auth|private)[ _-]?key|credential|authorization|bearer|cookie|-----BEGIN/i,
  /(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|AKIA|ASIA)[\w-]{6,}|:\/\/[^\s/]{1,256}@/i,
  /data:|base64|[\x00-\x08\x0b\x0c\x0e-\x1f]/i,
];

export function hasCredentialMarker(text: string) {
  return sensitive.some(pattern => pattern.test(text));
}

export function hasOpaqueValue(text: string) {
  return /[\w+/=-]{32}/.test(text);
}
