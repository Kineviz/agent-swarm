// Bake every role in the scheme into a static GLB (pose, colour and expression fixed in the mesh), written to the raw dir for models.mjs to compress
import { mkdirSync } from "node:fs";
const [setFile, rawDir] = [process.env.SET, process.env.RAW];
export default async (page, save) => {
  const { SET } = await import("./" + setFile);
  mkdirSync(rawDir, { recursive: true });
  for (const [k, v] of Object.entries(SET)) save(`${rawDir}/${k}.glb`, await page.evaluate(([s, o]) => T.bake(s, o), [v.src, v.opts]));
};
