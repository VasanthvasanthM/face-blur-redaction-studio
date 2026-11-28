/**
 * Drive the built site in headless Chrome.
 *
 * The parts that cannot be unit tested: the shell swap, zoom, undo, the
 * tabs, drawing a region, and whether the console stays clean under the real
 * CSP. Finishes with a screenshot, because the one defect class no assertion
 * catches is "it is drawn wrong".
 */
import { pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * puppeteer-core is NOT a dependency of this project, and deliberately: it
 * would add a large install to a repository whose whole point is that it
 * ships static files. This script is opt-in — point PUPPETEER_CORE at an
 * installation and CHROME_PATH at a browser, or install puppeteer-core
 * locally — and it reports "skipped" rather than failing when neither is
 * present, so it can sit in CI without becoming a required dependency.
 */
let puppeteer;
let importError = '';
try {
  const spec = process.env.PUPPETEER_CORE || 'puppeteer-core';
  // An absolute path has to become a file:// URL before `import()` will take
  // it — on Windows a bare `C:\...` is read as a URL whose scheme is "c",
  // which fails with a message that says nothing about the real problem.
  const target = path.isAbsolute(spec) ? pathToFileURL(spec).href : spec;
  puppeteer = (await import(target)).default;
} catch (error) {
  importError = error?.message ?? String(error);
}

if (!puppeteer) {
  console.log('smoke — skipped: puppeteer-core is not installed (set PUPPETEER_CORE to a checkout)');
  if (process.env.PUPPETEER_CORE) console.log(`  (PUPPETEER_CORE was set, and failed: ${importError})`);
  process.exit(0);
}

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);

const CHROME_FOUND = CHROME_CANDIDATES.find((p) => existsSync(p));
if (!CHROME_FOUND) {
  console.log('smoke — skipped: no Chrome found (set CHROME_PATH)');
  process.exit(0);
}

const CHROME = CHROME_FOUND;
const URL = process.env.SMOKE_URL || 'http://localhost:4193/';
const IMAGE = path.join(ROOT, 'assets', 'og', 'cover.png');
const IMAGE2 = path.join(ROOT, 'assets', 'icon', 'icon-512.png');
const SHOT = process.argv[2] || path.join(ROOT, 'smoke-shot.png');

const problems = [];
const notes = [];
const ok = (cond, msg) => (cond ? notes.push(`ok   ${msg}`) : problems.push(msg));

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--no-sandbox', '--window-size=1280,900'],
});

try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });

  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`));

  await page.goto(URL, { waitUntil: 'networkidle0' });

  // --- initial state: marketing visible, tool not -------------------------
  ok(await page.$eval('#intro', (n) => !n.hidden), 'the intro is visible before an image is opened');
  ok(await page.$eval('#editor', (n) => n.hidden), 'the tool shell is hidden before an image is opened');

  // --- open an image ------------------------------------------------------
  const input = await page.$('#file');
  await input.uploadFile(IMAGE);
  // Wait for the shell to be POPULATED, not merely revealed. The editor is
  // unhidden first on purpose — the stage has to be laid out before it can be
  // measured for the fit — so "not hidden" fires a tick before the toolbar
  // has a filename in it, and asserting on it is a race that passes most of
  // the time, which is the worst kind.
  await page.waitForFunction(
    () => !document.querySelector('#editor').hidden
      && document.querySelector('#file-name').textContent.length > 0,
    { timeout: 15000 },
  );

  ok(await page.$eval('#intro', (n) => n.hidden), 'the intro steps aside once an image is open');
  ok((await page.$eval('#file-name', (n) => n.textContent)).includes('cover'), 'the toolbar names the open file');
  ok(/\d+ × \d+|\d+×\d+/.test(await page.$eval('#file-meta', (n) => n.textContent)), 'the toolbar shows the dimensions');

  // --- zoom ---------------------------------------------------------------
  const zoomAtFit = await page.$eval('#zoom-level', (n) => n.textContent);
  await page.click('#zoom-in');
  const zoomedIn = await page.$eval('#zoom-level', (n) => n.textContent);
  ok(parseInt(zoomedIn, 10) > parseInt(zoomAtFit, 10), `zoom in raises the scale (${zoomAtFit} -> ${zoomedIn})`);
  await page.click('#zoom-fit');
  ok(await page.$eval('#zoom-level', (n) => n.textContent) === zoomAtFit, 'fit returns to the fitted scale');

  // --- draw a region ------------------------------------------------------
  const box = await page.$eval('#stage-inner', (n) => {
    const r = n.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  });
  await page.mouse.move(box.x + box.w * 0.3, box.y + box.h * 0.3);
  await page.mouse.down();
  await page.mouse.move(box.x + box.w * 0.6, box.y + box.h * 0.6, { steps: 12 });
  await page.mouse.up();

  const afterDraw = await page.$$eval('#region-list li', (els) => els.length);
  ok(afterDraw === 1, `dragging creates one region (got ${afterDraw})`);

  // --- undo / redo --------------------------------------------------------
  ok(await page.$eval('#undo', (n) => !n.disabled), 'undo becomes available after an edit');
  await page.click('#undo');
  ok(await page.$$eval('#region-list li', (e) => e.length) === 0, 'undo removes the region');
  ok(await page.$eval('#redo', (n) => !n.disabled), 'redo becomes available after an undo');
  await page.click('#redo');
  ok(await page.$$eval('#region-list li', (e) => e.length) === 1, 'redo brings it back');

  // --- tabs ---------------------------------------------------------------
  await page.click('.tab[data-tab="save"]');
  ok(await page.$eval('[data-panel="save"]', (n) => !n.hidden), 'the save tab shows the save panel');
  ok(await page.$eval('[data-panel="draw"]', (n) => n.hidden), 'the draw panel hides when another tab is chosen');

  // --- the lossy-format warning ------------------------------------------
  await page.select('#format', 'jpeg');
  await page.waitForFunction(() => true);
  const warnShown = await page.$eval('#format-warning', (n) => !n.hidden);
  ok(warnShown, 'choosing JPEG with a bar on the image warns about re-compression');
  await page.select('#format', 'png');
  ok(await page.$eval('#format-warning', (n) => n.hidden), 'the warning clears for PNG');

  // --- verification panel -------------------------------------------------
  await page.click('#proof');
  await page.waitForFunction(() => document.querySelectorAll('#proof-list li').length > 0, { timeout: 15000 });
  const proofText = await page.$eval('#proof-list li', (n) => n.textContent);
  const proofClass = await page.$eval('#proof-list li', (n) => n.className);
  ok(proofClass.includes('is-solid'), `a black bar verifies as solid (${proofClass.trim()})`);
  notes.push(`     proof says: ${proofText}`);

  // --- the text finder ----------------------------------------------------
  await page.click('.tab[data-tab="detect"]');
  await page.click('#find-text');
  await page.waitForFunction(() => true);
  const afterFind = await page.$$eval('#region-list li', (e) => e.length);
  ok(afterFind >= 1, `the text finder runs and returns regions (${afterFind} total)`);

  // --- the drawing tools --------------------------------------------------
  // Lasso, brush and polygon all produce freeform geometry, and the risk they
  // share is that the geometry fails to reach the worker — in which case the
  // preview looks right and the exported file is not redacted at all. The
  // verification panel at the end of this section is what catches that.
  const stage = async () => page.$eval('#stage-inner', (n) => {
    const r = n.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  });
  const regionCount = () => page.$$eval('#region-list li', (e) => e.length);

  await page.click('.tab[data-tab="draw"]');
  const before = await regionCount();

  await page.click('[data-tool="lasso"]');
  let g = await stage();
  await page.mouse.move(g.x + g.w * 0.14, g.y + g.h * 0.24);
  await page.mouse.down();
  for (const [fx, fy] of [[0.34, 0.17], [0.44, 0.34], [0.29, 0.49], [0.14, 0.41]]) {
    await page.mouse.move(g.x + g.w * fx, g.y + g.h * fy, { steps: 8 });
  }
  await page.mouse.up();
  ok(await regionCount() === before + 1, 'the lasso creates a region');

  await page.click('[data-tool="brush"]');
  ok(await page.$eval('#brush-row', (n) => !n.hidden), 'the brush size control appears for the brush');
  g = await stage();
  await page.mouse.move(g.x + g.w * 0.56, g.y + g.h * 0.30);
  await page.mouse.down();
  await page.mouse.move(g.x + g.w * 0.80, g.y + g.h * 0.54, { steps: 16 });
  await page.mouse.up();
  ok(await regionCount() === before + 2, 'the brush creates a stroke region');

  await page.click('[data-tool="polygon"]');
  ok(await page.$eval('#brush-row', (n) => n.hidden), 'the brush control hides for other tools');
  g = await stage();
  const verts = [[0.20, 0.62], [0.42, 0.60], [0.46, 0.80], [0.18, 0.82]];
  for (const [fx, fy] of verts) await page.mouse.click(g.x + g.w * fx, g.y + g.h * fy);
  ok(await regionCount() === before + 2, 'an unclosed polygon is not yet a region');
  await page.mouse.click(g.x + g.w * verts[0][0], g.y + g.h * verts[0][1]);
  ok(await regionCount() === before + 3, 'clicking the first vertex closes the polygon');

  await page.mouse.click(g.x + g.w * 0.62, g.y + g.h * 0.70);
  await page.keyboard.press('Escape');
  ok(await regionCount() === before + 3, 'Escape discards a half-drawn polygon');

  // The real assertion: render the file and measure what is inside each
  // freeform outline. A bar must leave one solid colour behind.
  const drawn = await regionCount();
  ok(drawn === before + 3, `the three tools added three regions (${before} -> ${drawn})`);

  await page.click('.tab[data-tab="save"]');
  await page.click('#proof');
  // Wait for the run to FINISH rather than for a particular row count.
  // Waiting on a count turns a miscounted expectation into a silent timeout
  // that says nothing about what actually went wrong.
  await page.waitForFunction(
    () => {
      const status = document.querySelector('#status');
      return document.querySelectorAll('#proof-list li').length > 0
        && status && !status.textContent.includes('…');
    },
    { timeout: 30000 },
  );
  const verdicts = await page.$$eval('#proof-list li', (els) => els.map((e) => e.className));
  ok(verdicts.length === drawn, `the proof reports on every region (${verdicts.length} of ${drawn})`);
  const freeform = verdicts.slice(-3);
  ok(
    freeform.length === 3 && freeform.every((c) => c.includes('is-solid')),
    `every freeform bar verifies as solid in the rendered file (${freeform.map((c) => c.replace('proof-row ', '')).join(', ')})`,
  );
  await page.click('.tab[data-tab="draw"]');
  await page.click('[data-tool="rect"]');

  // --- whole image, and the before/after wipe -----------------------------
  await page.click('.tab[data-tab="draw"]');
  const beforeWhole = await regionCount();
  await page.click('#whole-image');
  await page.waitForFunction((n) => document.querySelectorAll('#region-list li').length === n + 1,
    { timeout: 10000 }, beforeWhole);
  ok(true, '"Whole image" adds a region covering the frame');
  await page.click('#whole-image');
  await page.evaluate(() => new Promise((r) => setTimeout(r, 200)));
  ok(await regionCount() === beforeWhole + 1, 'clicking "Whole image" again replaces rather than stacks');

  ok(await page.$eval('#compare', (n) => n.hidden), 'the compare layer starts hidden');
  await page.click('#compare-toggle');
  await page.evaluate(() => new Promise((r) => setTimeout(r, 200)));
  ok(await page.$eval('#compare', (n) => !n.hidden), 'Compare reveals the untouched original');
  ok(/inset/.test(await page.$eval('#compare', (n) => getComputedStyle(n).clipPath)),
    'the original is clipped to the wipe position');

  const stageBox = await page.$eval('#stage', (n) => {
    const r = n.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  });
  const dividerAt = () => page.$eval('#compare-divider', (n) => n.getBoundingClientRect().left);
  const wasAt = await dividerAt();
  const regionsBeforeWipe = await regionCount();
  await page.mouse.move(stageBox.x + stageBox.w * 0.5, stageBox.y + stageBox.h * 0.5);
  await page.mouse.down();
  await page.mouse.move(stageBox.x + stageBox.w * 0.28, stageBox.y + stageBox.h * 0.5, { steps: 10 });
  await page.mouse.up();
  ok(Math.abs((await dividerAt()) - wasAt) > 20, 'dragging moves the wipe divider');
  // The important one: a drag while comparing must not draw.
  ok(await regionCount() === regionsBeforeWipe, 'editing is suspended while comparing');
  await page.click('#compare-toggle');
  ok(await page.$eval('#compare', (n) => n.hidden), 'toggling Compare off restores editing');

  // --- the batch ----------------------------------------------------------
  const firstImageRegions = await regionCount();
  ok(await page.$eval('#filmstrip-wrap', (n) => n.hidden), 'the filmstrip stays hidden for a single image');

  const second = await page.$('#file');
  await second.uploadFile(IMAGE2);
  await page.waitForFunction(() => !document.querySelector('#filmstrip-wrap').hidden, { timeout: 15000 });
  ok(true, 'adding a second image reveals the filmstrip');
  ok(await page.$$eval('#filmstrip li', (e) => e.length) === 2, 'the filmstrip lists both images');
  ok(await page.$eval('#batch-card', (n) => !n.hidden), 'the batch download card appears');

  // The second image is now current and must have its OWN empty region list,
  // not the first image's eleven.
  const secondRegions = await page.$$eval('#region-list li', (e) => e.length);
  ok(secondRegions === 0, `a newly added image starts with no regions (got ${secondRegions})`);

  // Switching back must restore the first image's regions exactly.
  await page.click('#filmstrip li:first-child button');
  await page.waitForFunction(() => document.querySelectorAll('#region-list li').length > 0, { timeout: 10000 });
  const backAgain = await page.$$eval('#region-list li', (e) => e.length);
  // Compared against what the first image actually had, not a literal. A
  // hard-coded count here turns every later test that happens to add a region
  // into a failure of the batch, which is the wrong thing to be told.
  ok(
    backAgain === firstImageRegions,
    `switching back restores the first image's regions (expected ${firstImageRegions}, got ${backAgain})`,
  );

  // --- the PWA -----------------------------------------------------------
  // A fresh page, so registration is observed from a clean start.
  const pwa = await browser.newPage();
  const pwaErrors = [];
  pwa.on('pageerror', (e) => pwaErrors.push(e.message));
  await pwa.goto(URL, { waitUntil: 'networkidle0' });

  const registered = await pwa.evaluate(async () => {
    if (!('serviceWorker' in navigator)) return 'unsupported';
    const reg = await navigator.serviceWorker.ready;
    return reg.active ? 'active' : 'pending';
  });
  ok(registered === 'active', `the service worker registers and activates (${registered})`);

  ok(await pwa.$eval('link[rel="manifest"]', (n) => !!n.href), 'the page links a web manifest');

  // Give the shell cache a moment, then pull the plug and reload.
  await pwa.evaluate(() => new Promise((r) => setTimeout(r, 1200)));
  await pwa.setOfflineMode(true);
  await pwa.reload({ waitUntil: 'domcontentloaded' });

  const offlineWorks = await pwa.evaluate(() => !!document.querySelector('#dropzone'));
  ok(offlineWorks, 'the tool still loads with the network switched off');
  const offlineStyled = await pwa.evaluate(() => {
    const el = document.querySelector('.btn-primary');
    return el ? getComputedStyle(el).backgroundColor !== 'rgba(0, 0, 0, 0)' : false;
  });
  ok(offlineStyled, 'the stylesheet is served from the cache offline too');
  await pwa.setOfflineMode(false);
  ok(pwaErrors.length === 0, `no page errors from the worker (${pwaErrors.length})`);
  await pwa.close();

  // --- layout: no horizontal overflow ------------------------------------
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  ok(!overflow, 'no horizontal overflow at 1280px');

  await page.screenshot({ path: SHOT });

  // --- narrow -------------------------------------------------------------
  await page.setViewport({ width: 390, height: 844 });
  await page.waitForFunction(() => true);
  const narrowOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  ok(!narrowOverflow, 'no horizontal overflow at 390px');

  ok(consoleErrors.length === 0, `console is clean (${consoleErrors.length} errors)`);
  for (const e of consoleErrors.slice(0, 6)) notes.push(`     console: ${e.slice(0, 160)}`);
} finally {
  await browser.close();
}

console.log(notes.join('\n'));
if (problems.length) {
  console.log(`\nFAILED — ${problems.length}:`);
  for (const p of problems) console.log(`  - ${p}`);
  process.exitCode = 1;
} else {
  console.log(`\nall ${notes.filter((n) => n.startsWith('ok')).length} browser checks passed`);
}
