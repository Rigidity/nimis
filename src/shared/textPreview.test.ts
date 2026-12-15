import { expect, it } from "vitest";
import { canPreviewLocalText, canPreviewText, decodePreview, isMarkdownPath, PREVIEW_BYTES } from "./textPreview";

it("offers only text and Markdown extensions", () => {
  expect(["a.TXT", "b.Md", "c.markdown"].every(canPreviewText)).toBe(true);
  expect(["a.md.pdf", "b.csv", "page.html", "a.png", "txt"].some(canPreviewText)).toBe(false);
});

it("distinguishes empty, exact and truncated previews without splitting characters", () => {
  expect(decodePreview(new Uint8Array())).toEqual({ text: "", truncated: false });
  const text = "a".repeat(PREVIEW_BYTES - 1);
  expect(decodePreview(Buffer.from(text + "!"))).toEqual({ text: text + "!", truncated: false });
  expect(decodePreview(Buffer.from(text + "🍏"))).toEqual({ text, truncated: true });
});

it("rejects binary and malformed UTF-8", () => {
  for (const byte of [0, 255, 195]) expect(() => decodePreview(Uint8Array.of(byte))).toThrow();
});

it("opens linked text, data and source files, never secret-looking or key files", () => {
  for (const path of ["/a/README.md", "/a/notes.TXT", "/a/data.json", "/a/run.log", "/a/main.rs", "/a/app.tsx", "/a/report.csv",
    "/a/token.rs", "/a/tokenizer.py", "/a/password-reset.tsx", "/a/secrets-management.md"]) expect(canPreviewLocalText(path), path).toBe(true);
  for (const path of ["/a/.env", "/a/prod.env", "/a/id_rsa", "/a/server.pem", "/a/tls.key", "/a/cert.p12", "/a/README", "/a/.md", "/a/photo.png", "/a/app.exe",
    "/a/credentials.json", "/a/client_secret.json", "/a/passwords.txt", "/a/token.txt", "/a/private-key.txt", "/a/service_account.json", "/a/wallet.json", "/a/mnemonic.txt",
    "/a/bitwarden_export_20261201.json", "/a/1PasswordExport-abc.csv", "/a/lastpass_export.csv", "/a/kubeconfig.yaml", "/a/myproj-3f2a1b9c0d4e.json"]) {
    expect(canPreviewLocalText(path), path).toBe(false);
  }
  expect(isMarkdownPath("/a/README.MD")).toBe(true);
  expect(isMarkdownPath("/a/notes.txt")).toBe(false);
  expect(isMarkdownPath("/a/md")).toBe(false);
});
