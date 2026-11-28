/**
 * Pre-deploy integrity check.
 *
 * Everything here is a rule the build itself cannot enforce: parity between
 * seven hand-written dictionaries, URL uniqueness across three programmatic
 * page families, and the invariants the deploy depends on — relative asset
 * paths, no inline script, a CSP that matches what the pages actually load.
 *
 *   npm run check          # sources, plus built output when it exists
 */

import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import { LOCALES, DEFAULT_LOCALE, GA4_ID, ADSENSE_ID, SITE_URL, absoluteUrl } from './site.config.js';
import {
  allPages,
  pagePath,
  TOOL_PAGES,
  TOOL_PRESET,
  SUBJECTS,
  DOCUMENTS,
  PLATFORMS,
  SUBJECT_PAGES,
  DOCUMENT_PAGES,
  PLATFORM_PAGES,
  PAGES_PER_LOCALE,
  subjectSlug,
  documentSlug,
  platformSlug,
  toolSlug,
} from './landing-pages.js';
import { ROOT, APP_RUNTIME_PREFIXES } from './render-utils.js';
import {
  STYLES, SHAPES, STYLE_SAFETY, blocksAcross, blurRadius,
  MIN_BLOCKS, MAX_BLOCKS, DEFAULT_BLOCKS, MIN_BLUR_PX,
} from '../assets/js/redact.js';
import { INPUT_SIZE, STRIDES, MIN_FACE_PX } from '../assets/js/yunet.js';
import { STORAGE_KEY } from '../assets/js/store.js';
import { PLATFORMS as APP_PLATFORMS } from '../assets/js/platforms.js';
import { PLATFORMS as BUILD_PLATFORMS } from './landing-pages.js';

const failures = [];
const notes = [];

function fail(group, message) {
  failures.push(`${group}: ${message}`);
}

/** Print a section's summary line, or say how many problems it found. */
function done(before, message) {
  const found = failures.length - before;
  if (found === 0) console.log(`  ok   ${message}`);
  else console.log(`  FAIL ${found} problem${found === 1 ? '' : 's'} — listed below`);
}

function note(message) {
  notes.push(message);
  console.log(`  note ${message}`);
}

async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

function placeholders(value) {
  return [...String(value).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
}

// ---------------------------------------------------------------------------
// 1. Locale configuration
// ---------------------------------------------------------------------------

function checkLocales() {
  console.log('\nlocales');
  const before = failures.length;
  const codes = new Set();
  const dirs = new Set();

  for (const locale of LOCALES) {
    if (codes.has(locale.code)) fail('locales', `duplicate code "${locale.code}"`);
    codes.add(locale.code);

    if (dirs.has(locale.dir)) fail('locales', `duplicate subfolder "${locale.dir || '(root)'}"`);
    dirs.add(locale.dir);

    const isDefault = locale.code === DEFAULT_LOCALE;
    if (isDefault && locale.dir !== '') fail('locales', `default locale must live at the root, got "${locale.dir}"`);
    if (!isDefault && locale.dir !== locale.code) {
      fail('locales', `"${locale.code}" should use subfolder "${locale.code}", got "${locale.dir}"`);
    }
    if (locale.dir_attr !== 'ltr' && locale.dir_attr !== 'rtl') {
      fail('locales', `"${locale.code}" has dir_attr "${locale.dir_attr}"`);
    }
    if (!/^[a-z]{2}_[A-Z]{2}$/.test(locale.ogLocale)) {
      fail('locales', `"${locale.code}" has a malformed og:locale "${locale.ogLocale}"`);
    }
  }

  if (!codes.has(DEFAULT_LOCALE)) fail('locales', `default locale "${DEFAULT_LOCALE}" is not in the list`);
  done(before, `${LOCALES.length} locales, ${LOCALES.filter((l) => l.dir_attr === 'rtl').length} right-to-left`);
}

// ---------------------------------------------------------------------------
// 2. Dictionaries
// ---------------------------------------------------------------------------

async function checkDictionaries() {
  console.log('\ndictionaries');
  const before = failures.length;
  const dicts = new Map();

  for (const locale of LOCALES) {
    const file = path.join(ROOT, 'assets', 'i18n', `${locale.code}.json`);
    if (!(await exists(file))) {
      fail('i18n', `missing ${locale.code}.json`);
      continue;
    }
    try {
      dicts.set(locale.code, JSON.parse(await readFile(file, 'utf8')));
    } catch (err) {
      fail('i18n', `${locale.code}.json is not valid JSON — ${err.message}`);
    }
  }

  const base = dicts.get(DEFAULT_LOCALE);
  if (!base) {
    fail('i18n', `the base dictionary ${DEFAULT_LOCALE}.json could not be read`);
    return dicts;
  }

  const baseKeys = Object.keys(base);

  for (const [code, dict] of dicts) {
    if (code === DEFAULT_LOCALE) continue;

    const missing = baseKeys.filter((key) => !Object.hasOwn(dict, key));
    const extra = Object.keys(dict).filter((key) => !Object.hasOwn(base, key));
    const empty = Object.keys(dict).filter((key) => !String(dict[key]).trim());
    const drift = baseKeys.filter(
      (key) => Object.hasOwn(dict, key) && placeholders(base[key]).join() !== placeholders(dict[key]).join(),
    );

    if (missing.length) fail('i18n', `${code} is missing ${missing.length} keys: ${missing.slice(0, 5).join(', ')}`);
    if (extra.length) fail('i18n', `${code} has ${extra.length} keys English does not: ${extra.slice(0, 5).join(', ')}`);
    if (empty.length) fail('i18n', `${code} has empty values: ${empty.slice(0, 5).join(', ')}`);
    for (const key of drift.slice(0, 5)) {
      fail(
        'i18n',
        `${code}.${key} placeholders {${placeholders(dict[key]).join(',')}} do not match en {${placeholders(base[key]).join(',')}}`,
      );
    }
  }

  // A translation identical to English is legitimate for city names and some
  // proper nouns, but a high rate elsewhere means a file was copied and never
  // translated. Reported, never fatal.
  for (const [code, dict] of dicts) {
    if (code === DEFAULT_LOCALE) continue;
    const prose = baseKeys.filter((key) => !key.startsWith('city.') && typeof base[key] === 'string');
    const same = prose.filter((key) => dict[key] === base[key]);
    if (same.length > prose.length * 0.1) {
      note(`${code}: ${same.length}/${prose.length} prose strings are identical to English`);
    }
  }

  done(before, `${dicts.size} dictionaries, ${baseKeys.length} keys each`);
  return dicts;
}

// ---------------------------------------------------------------------------
// 3. Template tokens resolve in every locale
// ---------------------------------------------------------------------------

async function checkTemplateTokens(dicts) {
  console.log('\ntemplates');
  const before = failures.length;
  const files = [];

  async function walk(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.name.endsWith('.html')) files.push(full);
    }
  }
  await walk(path.join(ROOT, 'src'));

  const used = new Set();
  for (const file of files) {
    const html = await readFile(file, 'utf8');
    for (const match of html.matchAll(/\{\{t\.([A-Za-z0-9_.]+)\}\}/g)) used.add(match[1]);
  }

  for (const [code, dict] of dicts) {
    const missing = [...used].filter((key) => !Object.hasOwn(dict, key));
    if (missing.length) fail('templates', `${code} cannot render ${missing.join(', ')}`);
  }

  done(before, `${files.length} templates reference ${used.size} dictionary keys, all present in all locales`);
}


/**
 * Every key the running app looks up must survive into the inlined subset.
 *
 * The page bakes most strings into its markup, but anything built at runtime —
 * an error, a status line, a warning — is fetched by key from a trimmed
 * dictionary. If a key falls outside the prefix list it silently renders as
 * the key itself, which looks like a missing translation rather than a bug and
 * is easy to ship. This caught exactly that: the prefix list had been copied
 * from a different project and covered four of the fifteen groups in use.
 */
async function checkRuntimeKeys(dicts) {
  console.log('\nruntime keys');
  const before = failures.length;

  const sources = await readdir(path.join(ROOT, 'assets', 'js'));
  const used = new Set();
  const dynamic = new Set();

  for (const file of sources) {
    if (!file.endsWith('.js')) continue;
    const code = await readFile(path.join(ROOT, 'assets', 'js', file), 'utf8');

    for (const match of code.matchAll(/\bt\(\s*'([A-Za-z0-9_.-]+)'/g)) used.add(match[1]);
    // Keys assembled at runtime, e.g. `warn.${name}`. These are usually
    // built into a variable before they reach t(), so the scan looks for
    // any template literal shaped like a dictionary key rather than only
    // direct arguments — the narrower version silently found nothing.
    for (const match of code.matchAll(/`([a-z][A-Za-z0-9_-]*\.)\$\{/g)) {
      dynamic.add(match[1]);
    }
  }

  const covered = (key) => APP_RUNTIME_PREFIXES.some((prefix) => key.startsWith(prefix));

  for (const key of used) {
    if (!covered(key)) fail('runtime', `t('${key}') is not covered by APP_RUNTIME_PREFIXES`);
  }
  for (const prefix of dynamic) {
    if (!APP_RUNTIME_PREFIXES.includes(prefix)) {
      fail('runtime', `keys built as t(\`${prefix}…\`) need "${prefix}" in APP_RUNTIME_PREFIXES`);
    }
  }

  // And the keys themselves must exist in every dictionary.
  for (const [code, dict] of dicts) {
    const missing = [...used].filter((key) => !Object.hasOwn(dict, key));
    if (missing.length) fail('runtime', `${code} lacks ${missing.slice(0, 5).join(', ')}`);
  }

  done(before, `${used.size} runtime keys across ${dynamic.size} dynamic groups, all shipped and translated`);
}


/**
 * The vendored ONNX runtime must be complete.
 *
 * ORT's entry bundle loads a matching glue module by name at runtime, and the
 * two are a pair: the all-backends bundle wants the JSEP/WebGPU glue, the
 * wasm-only bundle wants the plain one. Vendoring the wrong half fails only in
 * a browser, with "no available backend found" — a Node smoke test pointed at
 * node_modules cannot catch it, because node_modules has every file.
 *
 * So this reads the bundle the app imports, extracts the filenames it
 * references, and insists they are all present.
 */
// ---------------------------------------------------------------------------
// 3b. Silent couplings
// ---------------------------------------------------------------------------

/**
 * The two failure modes that produce no error anywhere.
 *
 * Both of these shipped undetected in a sibling project and were only found by
 * reading the files side by side, which is not a repeatable process. They are
 * mechanical, so they belong here:
 *
 * 1. `theme.js` reads a storage key that `store.js` must write. A mismatch is
 *    not an exception — reading an absent key returns null, the catch is never
 *    entered, and the stored theme simply never restores.
 * 2. A class the markup or the JS applies but the stylesheet never declares
 *    renders unstyled. No error, no warning, just an element that looks wrong
 *    on every page.
 */
async function checkCouplings() {
  console.log('\ncouplings');
  const before = failures.length;

  // --- 1. the theme storage key
  const themeSrc = await readFile(path.join(ROOT, 'assets', 'js', 'theme.js'), 'utf8');
  const themeKey = themeSrc.match(/getItem\('([^']+)'\)/)?.[1];

  if (!themeKey) {
    fail('coupling', 'theme.js does not read a storage key in a shape this check recognises');
  } else if (themeKey !== STORAGE_KEY) {
    fail(
      'coupling',
      `theme.js reads "${themeKey}" but store.js writes "${STORAGE_KEY}" — the saved theme will never restore`,
    );
  }

  // --- 2. every class used is a class that exists
  const cssPath = path.join(ROOT, 'assets', 'css', 'app.css');
  if (!(await exists(cssPath))) {
    note('no built stylesheet — run npm run build before checking class coverage');
    done(before, themeKey === STORAGE_KEY ? `theme key "${themeKey}" matches` : '');
    return;
  }

  const css = await readFile(cssPath, 'utf8');
  const declared = new Set(
    [...css.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)].map((m) => m[1]),
  );

  /**
   * Classes this project applies from its own code.
   *
   * Only the hand-written component classes are checked, not Tailwind
   * utilities: a utility that Tailwind did not emit is a utility nobody used,
   * which is not a defect. These are the ones with a definition that can go
   * missing.
   *
   * `btn` is deliberately absent. It is a base that the four `btn-*` variants
   * pull in with `@apply`, so Tailwind inlines its properties into each
   * variant and then correctly drops the bare selector, which no markup uses.
   * Listing it here fails the check on a stylesheet that is perfectly correct.
   */
  const OWN_CLASSES = [
    'link', 'card', 'card-pad', 'hint', 'badge', 'notice',
    'btn-primary', 'btn-secondary', 'btn-ghost', 'btn-icon',
    'toggle', 'field-label', 'field-value', 'range', 'check', 'select',
    'prose-block', 'sr-only-focusable', 'ad-slot',
    'stage', 'dropzone', 'region-row', 'region-pick', 'region-remove',
    'note', 'note-ok', 'note-warn',
    'exif-row', 'exif-label', 'exif-value', 'exif-map', 'metadata-head',
    'is-selected', 'is-over', 'has-image', 'is-busy',
    'dropzone-full', 'dropzone-compact',
    'sev-high', 'sev-medium', 'sev-low',
  ];

  const undeclared = OWN_CLASSES.filter((name) => !declared.has(name));
  if (undeclared.length) {
    fail('coupling', `these classes are applied but never declared in the stylesheet: ${undeclared.join(', ')}`);
  }

  // --- 3. every palette token a utility names actually exists
  //
  // Component classes are checked above, but a *utility* naming a dead token
  // slips past that entirely: `bg-cut-600` is syntactically fine, Tailwind
  // emits nothing for it because `cut` is not in this project's palette, and
  // the element simply renders with no background. That shipped here in the
  // header mark, and the same token family is still live in a sibling
  // project's language switcher. Grepping for the old project's name does
  // not catch it — `cut` and `clock` contain no product noun — so the check
  // works from the palette definition instead.
  const config = await readFile(path.join(ROOT, 'tailwind.config.js'), 'utf8');
  const colors = config.slice(config.indexOf('colors:'));
  const palette = new Set(
    [...colors.matchAll(/^\s{8}([a-z][a-zA-Z0-9]*):\s*\{/gm)].map((m) => m[1]),
  );

  // Tailwind's own families, which are always available and are not declared
  // in this config.
  const BUILT_IN = new Set([
    'slate', 'gray', 'zinc', 'neutral', 'stone', 'red', 'orange', 'amber',
    'yellow', 'lime', 'green', 'emerald', 'teal', 'cyan', 'sky', 'blue',
    'indigo', 'violet', 'purple', 'fuchsia', 'pink', 'rose',
    'black', 'white', 'transparent', 'current', 'inherit',
  ]);

  const PREFIXES = 'bg|text|border|ring|from|via|to|decoration|accent|fill|stroke|shadow|outline|divide|placeholder|caret';
  const tokenRe = new RegExp(`\\b(?:${PREFIXES})-([a-z][a-zA-Z0-9]*)-(?:50|\\d{3})\\b`, 'g');

  const sources = [];
  async function collect(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await collect(full);
      else if (/\.(html|js)$/.test(entry.name)) sources.push(full);
    }
  }
  await collect(path.join(ROOT, 'src'));
  await collect(path.join(ROOT, 'assets', 'js'));

  const dead = new Map();
  for (const file of sources) {
    const text = await readFile(file, 'utf8');
    for (const match of text.matchAll(tokenRe)) {
      const token = match[1];
      if (palette.has(token) || BUILT_IN.has(token)) continue;
      if (!dead.has(token)) dead.set(token, new Set());
      dead.get(token).add(path.relative(ROOT, file));
    }
  }

  for (const [token, files] of dead) {
    fail(
      'coupling',
      `"${token}-*" is used in ${[...files].join(', ')} but is not a colour in tailwind.config.js — `
      + 'those utilities render as nothing',
    );
  }

  done(
    before,
    `theme key "${themeKey}" matches store.js; ${OWN_CLASSES.length} component classes declared; `
    + `palette tokens (${[...palette].join(', ')}) all real`,
  );
}

async function checkVendoredRuntime() {
  console.log('\nvendored runtime');
  const before = failures.length;

  const dir = path.join(ROOT, 'assets', 'vendor', 'ort');
  if (!(await exists(dir))) {
    note('no vendored runtime — face detection is not built into this checkout');
    return;
  }

  const present = new Set(await readdir(dir));

  // Whichever bundle detect.js imports is the one that matters.
  const loader = await readFile(path.join(ROOT, 'assets', 'js', 'detect.js'), 'utf8');
  const entry = loader.match(/new URL\('(ort[A-Za-z0-9_.-]*\.mjs)'/)?.[1];

  if (!entry) {
    fail('vendor', 'could not tell which ORT bundle detect.js imports');
    done(before, '');
    return;
  }
  if (!present.has(entry)) {
    fail('vendor', `detect.js imports ${entry}, which is not vendored`);
    done(before, '');
    return;
  }

  const bundle = await readFile(path.join(dir, entry), 'utf8');
  const referenced = new Set([...bundle.matchAll(/ort-wasm[a-z0-9.-]*\.(?:mjs|wasm)/g)].map((m) => m[0]));

  for (const file of referenced) {
    if (!present.has(file)) {
      fail('vendor', `${entry} loads ${file}, which is not vendored — detection will fail in a browser`);
    }
  }

  // A glue module is useless without its binary and vice versa. Only the
  // ort-wasm-* files are glue; ort*.mjs are entry bundles and have no binary
  // of their own.
  for (const file of present) {
    if (!file.startsWith('ort-wasm') || !file.endsWith('.mjs')) continue;
    const wasm = file.replace(/\.mjs$/, '.wasm');
    if (!present.has(wasm)) fail('vendor', `${file} has no matching ${wasm}`);
  }

  done(before, `${entry} plus ${referenced.size} referenced file(s), all present`);
}

// ---------------------------------------------------------------------------
// 4. Landing data
// ---------------------------------------------------------------------------

function checkLandingData() {
  console.log('\nlanding data');
  const before = failures.length;

  // --- subjects: the detection arithmetic the pages publish
  for (const [id, subject] of Object.entries(SUBJECTS)) {
    if (!/^[a-z0-9-]+$/.test(id)) fail('data', `subject id "${id}" is not URL-safe`);

    if (!Number.isInteger(subject.width) || subject.width < 320 || subject.width > 20000) {
      fail('data', `subject "${id}" has an implausible source width ${subject.width}`);
    }
    // A fraction outside this range describes a photo nobody takes: below it
    // the face is sub-pixel, above it the face is most of the frame.
    if (!(subject.faceFraction > 0.001 && subject.faceFraction < 0.9)) {
      fail('data', `subject "${id}" has an out-of-range faceFraction ${subject.faceFraction}`);
    }
    // The threshold each page recommends must be one the UI slider can reach,
    // or the page sends a reader to a setting they cannot select.
    if (!(subject.threshold >= 0.2 && subject.threshold <= 0.95)) {
      fail('data', `subject "${id}" recommends threshold ${subject.threshold}, outside the slider's 0.20-0.95`);
    }
  }

  // --- documents
  for (const [id, doc] of Object.entries(DOCUMENTS)) {
    if (!/^[a-z0-9-]+$/.test(id)) fail('data', `document id "${id}" is not URL-safe`);
    if (!Array.isArray(doc.fields) || doc.fields.length === 0) {
      fail('data', `document "${id}" lists no fields to redact, which makes its page pointless`);
    }
    if (new Set(doc.fields).size !== doc.fields.length) {
      fail('data', `document "${id}" lists a field twice`);
    }
    if (typeof doc.carriesPhoto !== 'boolean') {
      fail('data', `document "${id}" has a non-boolean carriesPhoto flag`);
    }
  }

  // --- platforms
  for (const [id, platform] of Object.entries(PLATFORMS)) {
    if (!/^[a-z0-9-]+$/.test(id)) fail('data', `platform id "${id}" is not URL-safe`);
    if (typeof platform.stripsExif !== 'boolean') {
      fail('data', `platform "${id}" has a non-boolean stripsExif flag`);
    }
    if (!Number.isInteger(platform.maxEdge) || platform.maxEdge < 320 || platform.maxEdge > 8192) {
      fail('data', `platform "${id}" has an implausible maxEdge ${platform.maxEdge}`);
    }
    // The format each page recommends must be one the export dropdown offers.
    if (!['png', 'jpeg', 'webp'].includes(platform.format)) {
      fail('data', `platform "${id}" recommends format "${platform.format}", which the exporter does not offer`);
    }
  }

  // --- tools: every tool page opens the editor in a real state
  for (const tool of TOOL_PAGES) {
    const preset = TOOL_PRESET[tool];
    if (!preset) {
      fail('data', `tool page "${tool}" has no preset`);
      continue;
    }
    const [style, strength] = preset.split(':');
    if (!STYLES.includes(style)) {
      fail('data', `tool "${tool}" preset names style "${style}", which redact.js does not implement`);
    }
    const value = Number(strength);
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      fail('data', `tool "${tool}" preset strength "${strength}" is not within 0..1`);
    }
  }

  // --- the redaction module's own invariants
  //
  // The slider's midpoint must land on the documented default. These drifted
  // apart once already: the comment promised 8 blocks while the midpoint
  // produced 14, which is fine enough to leave a face legible.
  if (blocksAcross(0.5) !== DEFAULT_BLOCKS) {
    fail('redact', `blocksAcross(0.5) is ${blocksAcross(0.5)}, but DEFAULT_BLOCKS is ${DEFAULT_BLOCKS}`);
  }
  if (blocksAcross(0) !== MAX_BLOCKS) fail('redact', 'blocksAcross(0) does not reach MAX_BLOCKS');
  if (blocksAcross(1) !== MIN_BLOCKS) fail('redact', 'blocksAcross(1) does not reach MIN_BLOCKS');

  // Stronger must mean fewer, larger blocks the whole way along. A slider that
  // reversed anywhere would make the mosaic finer as the user asked for more
  // protection.
  for (let t = 0; t < 1; t += 0.05) {
    if (blocksAcross(t + 0.05) > blocksAcross(t)) {
      fail('redact', `blocksAcross is not monotonic: it rises between ${t.toFixed(2)} and ${(t + 0.05).toFixed(2)}`);
      break;
    }
  }

  // The blur must scale with the region, or a radius tuned on a small photo
  // does nothing at all on a large one.
  // The PLATFORMS table exists twice: the build generates landing-page prose
  // from one, the app builds export presets from the other. A browser cannot
  // import a Node build script, so they are duplicated — and a preset that
  // quietly recommends the wrong size for a platform whose page says
  // otherwise is exactly the silent contradiction this project keeps finding.
  {
    const appKeys = Object.keys(APP_PLATFORMS).sort().join(',');
    const buildKeys = Object.keys(BUILD_PLATFORMS).sort().join(',');
    if (appKeys !== buildKeys) {
      fail('redact', `platforms.js lists [${appKeys}] but landing-pages.js lists [${buildKeys}]`);
    } else {
      for (const name of Object.keys(APP_PLATFORMS)) {
        const app = APP_PLATFORMS[name];
        const build = BUILD_PLATFORMS[name];
        for (const field of ['stripsExif', 'maxEdge', 'format']) {
          if (app[field] !== build[field]) {
            fail('redact', `platform "${name}" ${field}: app says ${app[field]}, landing pages say ${build[field]}`);
          }
        }
      }
    }
  }

  if (!(blurRadius(2000, 2000, 0.5) > blurRadius(200, 200, 0.5))) {
    fail('redact', 'blurRadius does not grow with the region');
  }
  if (blurRadius(1, 1, 0) < MIN_BLUR_PX) fail('redact', 'blurRadius has no floor for tiny regions');

  // Exactly the two constant-fill styles may claim irreversibility.
  for (const style of STYLES) {
    if (!STYLE_SAFETY[style]) fail('redact', `style "${style}" has no STYLE_SAFETY entry`);
  }
  const irreversible = STYLES.filter((s) => STYLE_SAFETY[s] === 'irreversible').sort();
  if (irreversible.join(',') !== 'bar,fill') {
    fail('redact', `only bar and fill overwrite pixels, but STYLE_SAFETY marks [${irreversible}] irreversible`);
  }

  // --- the detector's geometry, which the subject pages quote
  if (!STRIDES.includes(MIN_FACE_PX)) {
    fail('detect', `MIN_FACE_PX ${MIN_FACE_PX} is not the finest stride (${STRIDES.join(', ')})`);
  }
  for (const stride of STRIDES) {
    if (INPUT_SIZE % stride !== 0) {
      fail('detect', `input size ${INPUT_SIZE} is not divisible by stride ${stride}; the decoder's grid would be ragged`);
    }
  }

  done(
    before,
    `${TOOL_PAGES.length} tools, ${SUBJECT_PAGES.length} subjects, ${DOCUMENT_PAGES.length} documents, `
    + `${PLATFORM_PAGES.length} platforms`,
  );
}

// ---------------------------------------------------------------------------
// 5. Landing page URLs
// ---------------------------------------------------------------------------

const SLUG_OF = {
  tool: toolSlug,
  subject: subjectSlug,
  document: documentSlug,
  platform: platformSlug,
};

function checkLandingPages() {
  console.log('\nlanding pages');
  const before = failures.length;
  const pages = allPages();
  const byPath = new Map();
  const groups = new Map();

  for (const page of pages) {
    const urlPath = pagePath(page.locale, page.slug);
    const key = `${page.family}:${page.id}`;

    if (byPath.has(urlPath)) {
      fail('landing', `two pages claim /${urlPath}/ (${byPath.get(urlPath).key} and ${key})`);
    }
    byPath.set(urlPath, { key, page });

    if (!/^[a-z0-9]+(?:[/-][a-z0-9]+)*$/.test(urlPath)) {
      fail('landing', `/${urlPath}/ is not a clean lowercase slug`);
    }
    if (urlPath !== encodeURI(urlPath)) {
      fail('landing', `/${urlPath}/ needs percent-encoding`);
    }

    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(page);
  }

  for (const [key, group] of groups) {
    if (group.length !== LOCALES.length) {
      fail('landing', `"${key}" exists in ${group.length} locales, expected ${LOCALES.length}`);
    }
    if (new Set(group.map((p) => p.locale.code)).size !== group.length) {
      fail('landing', `"${key}" has two pages for one locale`);
    }
  }

  // The hreflang tags are built from this same resolution, so every alternate
  // a page declares has to be a page the build actually writes, or the tag
  // points at a 404 and the whole locale cluster is discounted.
  for (const page of pages) {
    for (const locale of LOCALES) {
      const alt = pagePath(locale, SLUG_OF[page.family](page.id, locale.code));
      if (!byPath.has(alt)) {
        fail('landing', `/${pagePath(page.locale, page.slug)}/ declares an alternate /${alt}/ that is never built`);
      }
    }
  }

  const expected = PAGES_PER_LOCALE * LOCALES.length;
  if (pages.length !== expected) {
    fail('landing', `expected ${expected} landing pages, the generator produced ${pages.length}`);
  }

  done(before, `${pages.length} landing pages in ${groups.size} hreflang groups, all unique`);
}

// ---------------------------------------------------------------------------
// 6. Built output
// ---------------------------------------------------------------------------

const SKIP_DIRS = new Set(['node_modules', 'src', 'scripts', 'docs', 'marketing', 'assets', '.git', '.wrangler']);

async function findBuiltPages(dir = ROOT, prefix = '') {
  const found = [];
  const entries = await readdir(dir, { withFileTypes: true });
  if (entries.some((e) => e.isFile() && e.name === 'index.html')) found.push(prefix);
  for (const entry of entries) {
    if (!entry.isDirectory() || SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
    found.push(...(await findBuiltPages(path.join(dir, entry.name), prefix ? `${prefix}/${entry.name}` : entry.name)));
  }
  return found;
}

/** Script types the browser executes; anything else is an inert data block. */
const EXECUTABLE_TYPES = new Set(['', 'module', 'text/javascript', 'application/javascript']);

function isDataBlock(attrs) {
  const type = attrs.match(/\btype\s*=\s*"([^"]*)"/)?.[1];
  if (type === undefined) return false; // no type attribute: a classic script
  return !EXECUTABLE_TYPES.has(type.trim().toLowerCase());
}

const LOCALE_BY_DIR = new Map(LOCALES.filter((l) => l.dir).map((l) => [l.dir, l]));
const DEFAULT = LOCALES.find((l) => l.code === DEFAULT_LOCALE);

async function checkBuiltOutput() {
  console.log('\nbuilt output');
  const before = failures.length;

  if (!(await exists(path.join(ROOT, 'index.html')))) {
    note('no build found — run npm run build, then check again for the deploy-time rules');
    return;
  }

  const pages = await findBuiltPages();
  const assetCache = new Map();
  let inlineScripts = 0;
  let absoluteRefs = 0;
  let brokenRefs = 0;

  for (const urlPath of pages) {
    const html = await readFile(path.join(ROOT, urlPath, 'index.html'), 'utf8');
    const label = `/${urlPath}${urlPath ? '/' : ''}`;

    // An inline script would force a CSP hash onto every page carrying it,
    // which is exactly the failure mode this build is designed to avoid. A
    // data block is not one: a <script> whose type is not a JavaScript MIME
    // type never executes, so script-src does not apply to it. That is what
    // carries the JSON-LD and the runtime dictionary.
    for (const [, attrs, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
      if (isDataBlock(attrs)) continue;
      if (!/\bsrc\s*=/.test(attrs) && body.trim()) {
        inlineScripts += 1;
        if (inlineScripts <= 3) fail('build', `${label} has an inline <script${attrs}>`);
      }
    }

    // A root-relative asset path works on the production domain and nowhere
    // else: not in a preview deploy served under a prefix, and not when the
    // build is opened from disk.
    for (const [, ref] of html.matchAll(/(?:src|href)\s*=\s*"([^"]+)"/g)) {
      if (/^(?:https?:|mailto:|data:|#)/.test(ref)) continue;

      if (ref.startsWith('/')) {
        absoluteRefs += 1;
        if (absoluteRefs <= 3) fail('build', `${label} references "${ref}" from the server root`);
        continue;
      }

      const clean = ref.split('?')[0].split('#')[0];
      if (!clean || !/\.[a-z0-9]+$/i.test(clean)) continue; // a page link, not an asset

      const resolved = path.resolve(path.join(ROOT, urlPath), clean);
      if (!assetCache.has(resolved)) assetCache.set(resolved, await exists(resolved));
      if (!assetCache.get(resolved)) {
        brokenRefs += 1;
        if (brokenRefs <= 5) fail('build', `${label} references "${ref}", which does not exist`);
      }
    }

    // lang and dir must match the folder the page was written into.
    const segments = urlPath ? urlPath.split('/') : [];
    const locale = LOCALE_BY_DIR.get(segments[0]) ?? DEFAULT;
    const lang = html.match(/<html[^>]*\blang="([^"]+)"/)?.[1];
    const dir = html.match(/<html[^>]*\bdir="([^"]+)"/)?.[1];
    if (lang !== locale.code) fail('build', `${label} declares lang="${lang}", expected "${locale.code}"`);
    if (dir !== locale.dir_attr) fail('build', `${label} declares dir="${dir}", expected "${locale.dir_attr}"`);

    const canonical = html.match(/<link[^>]+rel="canonical"[^>]+href="([^"]+)"/)?.[1];
    if (canonical !== absoluteUrl(urlPath)) {
      fail('build', `${label} canonical is "${canonical}", expected "${absoluteUrl(urlPath)}"`);
    }

    const hreflangs = [...html.matchAll(/<link[^>]+rel="alternate"[^>]+hreflang="([^"]+)"/g)].map((m) => m[1]);
    if (hreflangs.length !== LOCALES.length + 1) {
      fail('build', `${label} has ${hreflangs.length} hreflang tags, expected ${LOCALES.length + 1}`);
    }
    if (!hreflangs.includes('x-default')) fail('build', `${label} has no x-default hreflang`);

    if (!/<meta[^>]+name="description"[^>]+content="[^"]{50,}"/.test(html)) {
      fail('build', `${label} has no usable meta description`);
    }
    if (!/<meta[^>]+property="og:image"/.test(html)) fail('build', `${label} has no og:image`);
    if (!/application\/ld\+json/.test(html)) fail('build', `${label} ships no structured data`);
  }

  done(before, `${pages.length} built pages: lang, canonical, hreflang, structured data and asset paths all verified`);
}

// ---------------------------------------------------------------------------
// 7. Sitemap, robots and headers
// ---------------------------------------------------------------------------

async function checkSitemapAndHeaders() {
  console.log('\nsitemap and headers');
  const before = failures.length;

  const sitemapPath = path.join(ROOT, 'sitemap.xml');
  if (!(await exists(sitemapPath))) {
    note('no sitemap.xml yet — it is written by npm run build');
    return;
  }

  const xml = await readFile(sitemapPath, 'utf8');
  const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  const built = await findBuiltPages();

  if (locs.length !== built.length) {
    fail('sitemap', `lists ${locs.length} URLs but ${built.length} pages were built`);
  }
  if (new Set(locs).size !== locs.length) fail('sitemap', 'contains duplicate <loc> entries');

  const expected = new Set(built.map((p) => absoluteUrl(p)));
  for (const loc of locs) {
    if (!expected.has(loc)) fail('sitemap', `lists ${loc}, which was not built`);
  }
  for (const [, lastmod] of xml.matchAll(/<lastmod>([^<]+)<\/lastmod>/g)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(lastmod)) fail('sitemap', `malformed lastmod "${lastmod}"`);
  }
  if (!xml.includes('xmlns:xhtml')) fail('sitemap', 'declares hreflang alternates without the xhtml namespace');

  const robotsPath = path.join(ROOT, 'robots.txt');
  if (await exists(robotsPath)) {
    const robots = await readFile(robotsPath, 'utf8');
    if (!robots.includes(`${SITE_URL}/sitemap.xml`)) fail('robots', 'does not point at the sitemap');
  } else {
    fail('robots', 'robots.txt was not written');
  }

  const headersPath = path.join(ROOT, '_headers');
  if (await exists(headersPath)) {
    const headers = await readFile(headersPath, 'utf8');
    const csp = headers.match(/Content-Security-Policy: (.+)/)?.[1] ?? '';

    if (/script-src[^;]*'unsafe-inline'/.test(csp)) fail('headers', "script-src allows 'unsafe-inline'");
    // 'wasm-unsafe-eval' is expected and narrow; plain 'unsafe-eval' is not,
    // and the two are easy to confuse when editing the policy by hand.
    if (/script-src[^;]*[^-]'unsafe-eval'/.test(csp)) fail('headers', "script-src allows 'unsafe-eval'");
    if (!/script-src[^;]*'wasm-unsafe-eval'/.test(csp)) {
      fail('headers', "script-src is missing 'wasm-unsafe-eval', which the face detector needs");
    }
    if (/script-src[^;]*sha256-/.test(csp)) {
      fail('headers', 'script-src carries a hash, which means an inline script crept back in');
    }

    const allowsGa = csp.includes('googletagmanager.com');
    if (GA4_ID && !allowsGa) fail('headers', 'a GA4 ID is set but the CSP does not allow googletagmanager.com');
    if (!GA4_ID && allowsGa) fail('headers', 'the CSP allows googletagmanager.com with no GA4 ID configured');

    // Same guard for ads, in both directions. A CSP that forbids the ad
    // origins shows no adverts and reports no error anywhere; a CSP that
    // allows them with no publisher id is a loosened policy buying nothing.
    const allowsAds = csp.includes('pagead2.googlesyndication.com');
    if (ADSENSE_ID && !allowsAds) fail('headers', 'an AdSense ID is set but the CSP does not allow pagead2.googlesyndication.com');
    if (!ADSENSE_ID && allowsAds) fail('headers', 'the CSP allows AdSense origins with no ADSENSE_ID configured');

    // worker-src is in this list because the segmentation engine runs in a
    // worker: without it the app silently does nothing on a strict browser.
    for (const directive of ['default-src', 'frame-ancestors', 'base-uri', 'object-src', 'form-action', 'worker-src']) {
      if (!csp.includes(directive)) fail('headers', `CSP is missing ${directive}`);
    }
  } else {
    fail('headers', '_headers was not written');
  }

  done(before, `${locs.length} sitemap URLs match the build; CSP has no hashes and no 'unsafe-inline'`);
}

// ---------------------------------------------------------------------------

async function main() {
  console.log(`check — ${LOCALES.length} locales, site ${SITE_URL}`);

  checkLocales();
  const dicts = await checkDictionaries();
  await checkTemplateTokens(dicts);
  await checkRuntimeKeys(dicts);
  await checkCouplings();
  await checkVendoredRuntime();
  checkLandingData();
  checkLandingPages();
  await checkBuiltOutput();
  await checkSitemapAndHeaders();

  console.log('');
  if (failures.length) {
    console.error(`FAILED — ${failures.length} problem${failures.length === 1 ? '' : 's'}:`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exitCode = 1;
    return;
  }
  console.log(`check passed${notes.length ? ` with ${notes.length} note${notes.length === 1 ? '' : 's'}` : ''}.`);
}

main().catch((err) => {
  console.error(err.stack ?? err.message);
  process.exitCode = 1;
});
