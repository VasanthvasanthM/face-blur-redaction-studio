/**
 * Renders src/landing.html into every programmatic landing page.
 *
 * Each page's body comes from landing-content.js, which computes its facts
 * from the same modules the app runs on. The template only supplies the
 * chrome, the metadata and the internal links.
 *
 *   node scripts/build-landing.js
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

import {
  LOCALES, DEFAULT_LOCALE, BUILD_YEAR, BUILD_ISO, absoluteUrl, USING_PLACEHOLDER_URL, SITE_URL,
} from './site.config.js';
import {
  allPages, pagePath,
  TOOL_PAGES, SUBJECT_PAGES, DOCUMENT_PAGES, PLATFORM_PAGES,
  toolSlug,
} from './landing-pages.js';
import { landingContent, pageName, slugFor } from './landing-content.js';
import {
  ROOT, OG_IMAGE_PATH, cssVersion, escapeHtml, escapeJsonForScript,
  loadDictionary, applyTranslationTokens, fill, hreflangTags, ogAlternates,
  langLinks, langOptions, footerLangs, ga4Snippet, preconnectTags, adsenseSnippet, adSlot,
  assetPrefix, assertNoTokensLeft, landingJsonLd, runtimeDict,
  LANDING_RUNTIME_PREFIXES,
} from './render-utils.js';

const SRC = path.join(ROOT, 'src');

/** The families a page's siblings are drawn from, in preference order. */
const FAMILY_MEMBERS = {
  tool: TOOL_PAGES,
  subject: SUBJECT_PAGES,
  document: DOCUMENT_PAGES,
  platform: PLATFORM_PAGES,
};

/**
 * Related links for one page.
 *
 * Siblings of the same family first — someone reading about blurring a class
 * photo is far more likely to want a crowd photo than a tax return — then the
 * tool pages, so every landing page is two clicks from every other. Capped so
 * the block stays a navigation aid rather than a link dump.
 */
function relatedLinks(page, dict) {
  const links = [];
  const code = page.locale.code;

  for (const id of FAMILY_MEMBERS[page.family]) {
    if (id === page.id) continue;
    links.push([slugFor(page.family, id, code), pageName(dict, page.family, id)]);
    if (links.length >= 7) break;
  }

  for (const tool of TOOL_PAGES) {
    if (page.family === 'tool' && tool === page.id) continue;
    links.push([toolSlug(tool, code), dict[`tool.${tool}.name`]]);
  }

  return links
    .slice(0, 12)
    .map(([slug, label]) => `          <a class="badge" href="../${escapeHtml(slug)}/">${escapeHtml(label)}</a>`)
    .join('\n');
}

/** The same page in every other locale, for hreflang and the switcher. */
function alternatesFor(page) {
  return LOCALES.map((locale) => ({
    locale,
    urlPath: pagePath(locale, slugFor(page.family, page.id, locale.code)),
  }));
}

async function main() {
  if (USING_PLACEHOLDER_URL) {
    console.warn(`! SITE_URL is not set — landing pages will point at ${SITE_URL}.`);
  }

  const [template, header, footer, cssV] = await Promise.all([
    readFile(path.join(SRC, 'landing.html'), 'utf8'),
    readFile(path.join(SRC, 'partials', 'header.html'), 'utf8'),
    readFile(path.join(SRC, 'partials', 'footer.html'), 'utf8'),
    cssVersion(),
  ]);

  const pages = allPages();

  const dicts = new Map();
  for (const locale of LOCALES) dicts.set(locale.code, await loadDictionary(locale.code));

  let bytes = 0;
  const counts = {};

  for (const page of pages) {
    const dict = dicts.get(page.locale.code);
    const content = landingContent(dict, page.family, page.id);

    const urlPath = pagePath(page.locale, page.slug);
    const depth = urlPath.split('/').filter(Boolean).length;
    const prefix = assetPrefix(depth);
    const canonical = absoluteUrl(urlPath);
    const alternates = alternatesFor(page);

    const targets = alternates.map((alt) => ({ locale: alt.locale, href: `${prefix}${alt.urlPath}/` }));

    let html = template
      .replace('{{HEADER}}', header.trimEnd())
      .replace('{{FOOTER}}', footer.trimEnd());

    html = applyTranslationTokens(html, dict, page.locale.code);

    const replacements = {
      '{{LANG}}': page.locale.code,
      '{{DIR}}': page.locale.dir_attr,
      '{{CANONICAL}}': escapeHtml(canonical),
      '{{OG_IMAGE}}': escapeHtml(`${SITE_URL}/${OG_IMAGE_PATH}`),
      '{{OG_LOCALE}}': page.locale.ogLocale,
      '{{OG_ALTERNATES}}': ogAlternates(page.locale.code),
      '{{HREFLANG}}': hreflangTags(
        alternates.map((alt) => ({ code: alt.locale.code, url: absoluteUrl(alt.urlPath) })),
        absoluteUrl(alternates.find((alt) => alt.locale.code === DEFAULT_LOCALE).urlPath),
      ),
      '{{ASSET_PREFIX}}': prefix,
      // One level up from a landing page is its locale's home.
      '{{HOME_HREF}}': '../',
      '{{LEGAL_BASE}}': '../',
      // The preset rides on the link, so the editor opens in the style this
      // page just spent its whole length recommending.
      '{{TOOL_HREF}}': `../#${encodeURIComponent(content.preset)}`,
      '{{CSS_VERSION}}': cssV,
      '{{PAGE_TITLE}}': escapeHtml(content.title),
      '{{PAGE_DESCRIPTION}}': escapeHtml(content.description),
      '{{PAGE_H1}}': escapeHtml(content.heading),
      '{{BREADCRUMB}}': escapeHtml(content.heading),
      '{{PAGE_BODY}}': content.body,
      '{{JSONLD}}': landingJsonLd({
        locale: page.locale,
        dict,
        canonical,
        name: content.heading,
        description: content.description,
        faqs: content.faqs,
        dateModified: BUILD_ISO,
      }),
      '{{PRECONNECT}}': preconnectTags(),
      '{{GA4}}': ga4Snippet(prefix),
      '{{ADS_HEAD}}': adsenseSnippet(prefix),
      '{{AD_MID}}': adSlot('mid'),
      '{{AD_END}}': adSlot('end'),
      '{{LANG_LINKS}}': langLinks(targets, page.locale.code),
      '{{LANG_OPTIONS}}': langOptions(targets, page.locale.code),
      '{{FOOTER_LANGS}}': footerLangs(targets, page.locale.code),
      '{{FOOTER_LINKS}}': TOOL_PAGES.map(
        (tool) =>
          `              <li><a class="link" href="../${escapeHtml(toolSlug(tool, page.locale.code))}/">${escapeHtml(dict[`tool.${tool}.name`])}</a></li>`,
      ).join('\n'),
      '{{RELATED_LINKS}}': relatedLinks(page, dict),
      '{{COPYRIGHT}}': fill(dict['foot.copyright'], { year: BUILD_YEAR, name: dict['app.name'] }),
      '{{I18N_DICT}}': escapeJsonForScript(JSON.stringify(runtimeDict(dict, LANDING_RUNTIME_PREFIXES))),
    };

    for (const [token, value] of Object.entries(replacements)) {
      html = html.replaceAll(token, value);
    }

    assertNoTokensLeft(html, urlPath);

    const outDir = path.join(ROOT, ...urlPath.split('/'));
    await mkdir(outDir, { recursive: true });
    await writeFile(path.join(outDir, 'index.html'), html, 'utf8');

    bytes += Buffer.byteLength(html);
    counts[page.family] = (counts[page.family] ?? 0) + 1;
  }

  // The summary counts the families this project actually has. Carried over
  // from a previous project it would cheerfully report "colours 0", which
  // reads as a working build of something that was never built.
  const summary = Object.entries(counts).map(([family, count]) => `${count} ${family}`).join(', ');
  console.log(`build:landing — ${pages.length} pages (${summary}) — ${(bytes / 1024 / 1024).toFixed(2)} MB`);
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
