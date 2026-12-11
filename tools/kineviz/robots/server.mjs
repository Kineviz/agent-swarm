// Local static server (read-only): /three/ -> the three package, /m/ -> the models-search directory, / -> the scripts directory
import http from "node:http"; import { readFile } from "node:fs/promises"; import { join, normalize } from "node:path"; import { fileURLToPath } from "node:url";
const roots = { three: fileURLToPath(new URL("../node_modules/three", import.meta.url)), m: process.argv[2], s: process.argv[3] };
const types = { js: "text/javascript", mjs: "text/javascript", html: "text/html", glb: "model/gltf-binary", png: "image/png" };
http.createServer(async (req, res) => {
  const p = decodeURIComponent(new URL(req.url, "http://x").pathname).split("/").filter(Boolean);
  const root = roots[p[0]]; if (!root) { res.writeHead(404); return res.end(); }
  const f = normalize(join(root, ...p.slice(1)));
  if (!f.startsWith(root)) { res.writeHead(403); return res.end(); }
  try { const b = await readFile(f); res.writeHead(200, { "content-type": types[f.split(".").pop()] || "application/octet-stream" }); res.end(b); }
  catch { res.writeHead(404); res.end(); }
}).listen(+process.argv[4] || 8791, "127.0.0.1");
