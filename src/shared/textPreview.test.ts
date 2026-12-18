import { expect, it } from "vitest";
import { canPreviewLocalText, canPreviewText, decodePreview, parseTable, PREVIEW_BYTES, previewKind, previewMediaType } from "./textPreview";

it("offers text, data and source extensions as text", () => {
  expect(["a.TXT", "b.Md", "c.markdown", "b.csv", "page.html", "/x/main.rs", "c.tsv"].every(canPreviewText)).toBe(true);
  expect(["a.md.pdf", "a.png", "txt", "a.zip", "song.mp3", "/x.md/readme"].some(canPreviewText)).toBe(false);
});

it("picks how each attached file previews, and keeps unknown types out", () => {
  const kinds = Object.fromEntries(["a.md", "a.CSV", "b.tsv", "c.ts", "d.txt", "e.log", "f.PDF", "g.mp3", "h.m4a", "i.mov", "j.webm", "k.zip", "l", "m.docx", "n.html", "/p.pdf/q"]
    .map((name) => [name, previewKind(name)]));
  expect(kinds).toEqual({ "a.md": "markdown", "a.CSV": "csv", "b.tsv": "tsv", "c.ts": "code", "d.txt": "text", "e.log": "text", "f.PDF": "pdf", "g.mp3": "audio", "h.m4a": "audio",
    "i.mov": "video", "j.webm": "video", "k.zip": null, l: null, "m.docx": null, "n.html": "code", "/p.pdf/q": null });
  expect(previewMediaType("/a/b.pdf")).toBe("application/pdf");
  expect(previewMediaType("clip.MP4")).toBe("video/mp4");
  // Text kinds are never handed to a player.
  expect(["a.html", "a.svg", "a.md", "a"].map(previewMediaType)).toEqual([null, null, null, null]);
});

it("parses CSV quoting and TSV tabs, and caps the rows", () => {
  expect(parseTable('name,note\r\n"Smith, J","said ""hi""\nthen left"\nx,', ",")).toEqual({ rows: [["name", "note"], ["Smith, J", 'said "hi"\nthen left'], ["x", ""]], truncated: false });
  expect(parseTable('a\t"b"\n1\t2\n', "\t")).toEqual({ rows: [["a", '"b"'], ["1", "2"]], truncated: false });
  expect(parseTable("", ",")).toEqual({ rows: [], truncated: false });
  const many = Array.from({ length: 10 }, (_, i) => `${i}`).join("\n");
  expect(parseTable(many, ",", 4)).toEqual({ rows: [["0"], ["1"], ["2"], ["3"]], truncated: true });
  expect(parseTable(many, ",", 10).truncated).toBe(false);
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
});
