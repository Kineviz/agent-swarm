// NODE_PATH=<playwright> [CHROMIUM_PATH=<browser>] node run.cjs <job.mjs>   - the job exports async (page, save) => {}
const { chromium } = require("playwright");
const fs = require("fs");
(async () => {
  const b = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
  const page = await b.newPage();
  page.on("console", m => console.log("[page]", m.text()));
  page.on("pageerror", e => console.log("[pageerror]", e.message));
  await page.goto("http://127.0.0.1:8791/s/tool.html");
  await page.waitForFunction(() => window.ready, null, { timeout: 30000 });
  const job = await import(require("path").resolve(process.argv[2]));
  await job.default(page, (f, b64) => fs.writeFileSync(f, Buffer.from(b64, "base64")));
  await b.close();
})().catch(e => { console.error(e); process.exit(1); });
