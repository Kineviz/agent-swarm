// Adapted from tools/kineviz/models.mjs: the input is static GLBs with poses already baked in (produced by job_bake.mjs, no skeleton or animation);
// this only compresses them: merge meshes, weld, dedupe, prune, quantize vertices.
// Usage: node models.mjs <raw dir> <output dir> <scheme file> <credits file>
import { createRequire } from "node:module";
const R = createRequire(new URL("../package.json", import.meta.url));
const { NodeIO } = await import(R.resolve("@gltf-transform/core"));
const { ALL_EXTENSIONS } = await import(R.resolve("@gltf-transform/extensions"));
const { dedup, prune, quantize, weld, flatten, join } = await import(R.resolve("@gltf-transform/functions"));
import { mkdirSync, copyFileSync, writeFileSync, statSync } from "node:fs";
import { join as pjoin, resolve } from "node:path";
const [raw, out, setFile, credits] = process.argv.slice(2);
const { SET } = await import(resolve(setFile));
mkdirSync(out, { recursive: true });
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
let total = 0; const sizes = {};
for (const role of Object.keys(SET)) {
  const doc = await io.read(pjoin(raw, role + ".glb"));
  const root = doc.getRoot();
  for (const a of root.listAnimations()) a.dispose();
  for (const p of root.listMeshes().flatMap(m => m.listPrimitives())) for (const k of ["JOINTS_0", "WEIGHTS_0", "TEXCOORD_0"]) p.setAttribute(k, null);   // no textures, so drop UVs too
  await doc.transform(dedup(), flatten(), join(), weld(), prune(), quantize());
  const file = pjoin(out, role + ".glb");
  await io.write(file, doc);
  sizes[role] = statSync(file).size; total += sizes[role];
}
writeFileSync(pjoin(out, "models.json"), JSON.stringify(Object.fromEntries(Object.entries(SET).map(([k, v]) => [k, v.note])), null, 2) + "\n");
copyFileSync(credits, pjoin(out, "LICENSE.txt"));
console.log(JSON.stringify(sizes), `total ${(total / 1024).toFixed(0)} KB`);
