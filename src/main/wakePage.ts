// Static, sandboxed page with no preload. Only textContent receives agent-provided strings.
export const wakePage = `<!doctype html>
<html lang="en"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>Nimis wake-up alarm</title>
<style>
  :root { color-scheme: light dark; font: 15px system-ui; }
  body { margin: 0; padding: 24px; height: 100vh; box-sizing: border-box; display: flex; flex-direction: column; gap: 14px; }
  h1 { font-size: 22px; margin: 0; }
  #messages { overflow: auto; flex: 1; white-space: pre-wrap; overflow-wrap: anywhere; }
  #status { font-size: 13px; }
  button { background: #1852bb; color: white; font: 600 17px system-ui; padding: 13px; border: 0; border-radius: 10px; cursor: pointer; }
  button:focus-visible { outline: 2px solid CanvasText; outline-offset: 3px; }
</style>
<h1>Wake-up alarm</h1>
<div id="messages" role="log" tabindex="0"></div>
<div id="status" role="status">Repeats until stopped. Check your computer’s sound output if silent.</div>
<button autofocus onclick="window.close()">Stop alarm</button>
<script>document.onkeydown = e => { if (e.key === "Escape") window.close() }</script>
</html>`;
