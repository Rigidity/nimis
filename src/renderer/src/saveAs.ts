/** Downloads `blob` as a file called `name`, on the device in use. */
export function saveAs(name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  // After the browser has started the download, which reads the URL.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
