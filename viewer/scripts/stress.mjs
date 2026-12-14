// Unattended stall hunt: drive the viewer's built-in stress test
// (`window.__fitsgl.stress`, see src/diagnostics.ts) in a real headless browser
// and print/save the diagnostics report. See docs/dev-preview.md.
//
//   npm --prefix viewer run stress -- <firefox|brave|chrome> [minutes] [seed] [url]
//
// Uses the browser already installed on this machine (a throwaway profile; your
// own profile is untouched) via puppeteer-core — nothing is downloaded. The page
// under test must be a viewer build that includes the diagnostics module:
// the local dev server (default http://localhost:5173/) or a preview deployment.
import puppeteer from 'puppeteer-core';
import { existsSync, writeFileSync } from 'node:fs';

const [which = 'firefox', minutes = '5', seed, url = 'http://localhost:5173/'] = process.argv.slice(2);

const CANDIDATES = {
  firefox: [
    '/Applications/Firefox.app/Contents/MacOS/firefox',
    '/usr/bin/firefox',
  ],
  brave: [
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/usr/bin/brave-browser',
  ],
  chrome: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ],
};
const exe = process.env.FITSGL_BROWSER ?? (CANDIDATES[which] ?? []).find((p) => existsSync(p));
if (exe === undefined) {
  console.error(`No ${which} binary found; set FITSGL_BROWSER=/path/to/browser.`);
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await puppeteer.launch({
  browser: which === 'firefox' ? 'firefox' : 'chrome',
  executablePath: exe,
  headless: true,
  defaultViewport: { width: 1600, height: 1000, deviceScaleFactor: 2 },
  protocolTimeout: 0, // the stress call legitimately runs for minutes
});
const page = await browser.newPage();
page.on('console', (m) => {
  if (['error', 'warn', 'warning'].includes(m.type())) console.log(`[console.${m.type()}]`, m.text().slice(0, 400));
});
page.on('pageerror', (e) => console.log('[pageerror]', e.message));

function summarize(report, stalled) {
  const snap = report.snapshot;
  console.log(stalled ? `\nSTALLED: ${report.reason}` : '\nno stall');
  console.log(report.extra?.stressLog?.[0] ?? '');
  console.table(snap.stages);
  if (snap.stalled.length > 0) console.table(snap.stalled.slice(0, 20));
  const notable = snap.events.filter((e) => !e.kind.startsWith('stress') && e.kind !== 'visibility');
  if (notable.length > 0) console.table(notable.slice(-25));
  const out = `fitsgl-stress-${which}-${Date.now()}.json`;
  writeFileSync(out, JSON.stringify({ stalled, report }, null, 1));
  console.log(`full report: ${out}`);
}

await page.goto(url, { waitUntil: 'load' });
const t0 = Date.now();
// Wait for the viewer's first frames — or catch a hang on the loading screen.
for (;;) {
  const frame = await page.evaluate(() => {
    const snap = window.__fitsgl?.snapshot();
    if (snap === undefined) return -1;
    const v = Object.entries(snap.gauges).find(([k]) => k.startsWith('viewer#'))?.[1];
    return v?.frame ?? 0;
  });
  if (frame > 2) break;
  if (frame === -1 && Date.now() - t0 > 10_000) {
    console.error('window.__fitsgl is missing — this build has no diagnostics module.');
    await browser.close();
    process.exit(1);
  }
  if (Date.now() - t0 > 40_000) {
    console.log('viewer never drew a frame (startup hang):');
    summarize(await page.evaluate(() => window.__fitsgl.report()), true);
    await browser.close();
    process.exit(2);
  }
  await sleep(500);
}
console.log(`viewer up in ${Date.now() - t0} ms (${which}); stressing for ${minutes} min`);

const stallReport = await page.evaluate(
  (m, s) => window.__fitsgl.stress({ minutes: m, seed: s }),
  Number(minutes),
  seed === undefined ? undefined : Number(seed),
);
summarize(stallReport ?? (await page.evaluate(() => window.__fitsgl.report())), stallReport !== null);
await browser.close();
process.exit(stallReport !== null ? 2 : 0);
