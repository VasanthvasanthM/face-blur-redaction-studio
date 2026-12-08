/**
 * Shared SEO helpers: the site-wide entity graph and the connection hints.
 *
 * This file is byte-identical in every site in the estate. It imports only the
 * three `site.config.js` exports that all of them have (`SITE_URL`, `GA4_ID`,
 * `ADSENSE_ID`); everything else that varies per project -- the product name,
 * the social image path, the language -- arrives as an argument. That is what
 * lets a structured-data fix be copied across rather than re-derived twenty
 * times.
 */

import { SITE_URL, GA4_ID, ADSENSE_ID } from './site.config.js';
import { PUBLISHER } from './legal-content.js';

// ---------------------------------------------------------------------------
// Node identifiers
//
// Every page emits the same Organization and WebSite nodes. Google merges
// nodes that share an `@id` and treats nodes *without* one as a fresh entity
// per page -- so a 500-page site either describes one publisher 500 times, or
// describes 500 unrelated publishers. These fragment ids are what make it the
// former, which is the whole point of the change: one brand entity the search
// engine can accumulate signals against, instead of per-URL noise.
//
// They are rooted at the origin rather than at the current page, because the
// entity is the site itself, not whichever URL happens to mention it.
// ---------------------------------------------------------------------------

export const PUBLISHER_ID = `${SITE_URL}/#publisher`;
export const WEBSITE_ID = `${SITE_URL}/#website`;
export const LOGO_ID = `${SITE_URL}/#logo`;

/** The `@id` of a page's own WebPage node. */
export function pageId(canonical) {
  return `${canonical}#webpage`;
}

/** The `@id` of a page's primary image node. */
export function imageId(canonical) {
  return `${canonical}#primaryimage`;
}

/** A bare `{"@id": ...}` reference to a node defined elsewhere in the graph. */
export function ref(id) {
  return { '@id': id };
}

// ---------------------------------------------------------------------------
// Nodes
// ---------------------------------------------------------------------------

/**
 * The publisher.
 *
 * A `Person`, not an `Organization`, because that is what is true: these are
 * run by one individual with no company behind them, and the legal pages
 * already say so in prose. Claiming an organisation that does not exist is
 * the kind of detail that costs nothing right up until someone checks it.
 *
 * The name comes from `legal-content.js`, which is where the legal pages
 * already get it, so the graph and the prose cannot disagree about who runs
 * the site.
 *
 * `withContact` is set only by the legal and contact pages. The email belongs
 * in the graph where the page is already about how to make contact, not
 * stamped onto all several hundred pages where it is just an address for a
 * scraper to find. Google merges nodes sharing an `@id`, so the fuller
 * description on those pages and the bare one elsewhere describe one person.
 */
export function publisherNode({ logoUrl, description, withContact = false } = {}) {
  // `location` is a single human-readable string in every project in the
  // family ("Trichy, Tamil Nadu, India"), so it is split rather than assumed
  // to arrive pre-separated.
  const parts = String(PUBLISHER.location || '').split(',').map((part) => part.trim()).filter(Boolean);

  return {
    '@type': 'Person',
    '@id': PUBLISHER_ID,
    name: PUBLISHER.name,
    url: `${SITE_URL}/`,
    ...(description ? { description } : {}),
    ...(withContact && PUBLISHER.email ? { email: PUBLISHER.email } : {}),
    ...(withContact && parts.length
      ? {
          address: {
            '@type': 'PostalAddress',
            addressLocality: parts[0],
            ...(parts.length > 2 ? { addressRegion: parts[1] } : {}),
            ...(parts.length > 1 ? { addressCountry: parts[parts.length - 1] } : {}),
          },
        }
      : {}),
    ...(logoUrl
      ? {
          image: {
            '@type': 'ImageObject',
            '@id': LOGO_ID,
            url: logoUrl,
            contentUrl: logoUrl,
            caption: PUBLISHER.name,
          },
        }
      : {}),
  };
}

/**
 * The site.
 *
 * Deliberately no `potentialAction`/`SearchAction`: none of these sites has a
 * search endpoint, and pointing one at a URL that 404s is a misrepresentation
 * that Google can act on. Add it only alongside a real search page.
 */
export function webSiteNode({ name, description, inLanguage, alternateName }) {
  return {
    '@type': 'WebSite',
    '@id': WEBSITE_ID,
    name,
    ...(alternateName && alternateName !== name ? { alternateName } : {}),
    url: `${SITE_URL}/`,
    ...(description ? { description } : {}),
    publisher: ref(PUBLISHER_ID),
    ...(inLanguage ? { inLanguage } : {}),
  };
}

/** The page's primary image, as a node so several nodes can point at one copy. */
export function imageNode({ canonical, url, caption, width = 1200, height = 630 }) {
  return {
    '@type': 'ImageObject',
    '@id': imageId(canonical),
    url,
    contentUrl: url,
    width,
    height,
    ...(caption ? { caption } : {}),
  };
}

/**
 * The page itself.
 *
 * `isPartOf` and `about` are references, not inline copies: an inline copy is
 * a second, competing description of the same thing.
 */
export function webPageNode({
  canonical,
  name,
  description,
  inLanguage,
  hasImage = true,
  about,
  dateModified,
  breadcrumbId,
  extra,
}) {
  return {
    '@type': 'WebPage',
    '@id': pageId(canonical),
    url: canonical,
    name,
    ...(description ? { description } : {}),
    isPartOf: ref(WEBSITE_ID),
    ...(hasImage
      ? { primaryImageOfPage: ref(imageId(canonical)), image: ref(imageId(canonical)) }
      : {}),
    ...(about ? { about: ref(about) } : {}),
    ...(inLanguage ? { inLanguage } : {}),
    ...(dateModified ? { dateModified } : {}),
    ...(breadcrumbId ? { breadcrumb: ref(breadcrumbId) } : {}),
    ...(extra || {}),
  };
}

/**
 * The breadcrumb trail.
 *
 * `items` is [{ name, url }] in order, root first. The last entry is the page
 * itself and keeps its `item`, which Google accepts and which makes the node
 * usable as a standalone entity.
 */
export function breadcrumbNode({ canonical, items }) {
  return {
    '@type': 'BreadcrumbList',
    '@id': `${canonical}#breadcrumb`,
    itemListElement: items.map((entry, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: entry.name,
      item: entry.url,
    })),
  };
}

/**
 * The FAQ block.
 *
 * Tied to the page by `@id` and `mainEntityOfPage` so it is understood as
 * *this* page's FAQ rather than a free-floating one.
 *
 * Two entry shapes are accepted because the family genuinely uses both:
 * `{ question, answer }` in most projects and `{ q, a }` in the ones whose
 * landing content builds the visible `<details>` markup from the short names.
 * Reading only one of them is not a crash -- `undefined` simply drops the
 * property, so the page ships a Question with no `name` and an Answer with no
 * `text`. The markup still looks right, the build still passes, and the only
 * symptom is a "Missing field" in Search Console months later. The rental
 * calculator shipped exactly that on every landing page in all seven locales,
 * so this reads whichever shape it is handed and `check-seo.js` fails on an
 * empty question or answer either way.
 */
export function faqNode({ canonical, inLanguage, faqs }) {
  if (!faqs || !faqs.length) return null;
  return {
    '@type': 'FAQPage',
    '@id': `${canonical}#faq`,
    mainEntityOfPage: ref(pageId(canonical)),
    ...(inLanguage ? { inLanguage } : {}),
    mainEntity: faqs.map((faq, index) => ({
      '@type': 'Question',
      '@id': `${canonical}#faq-${index + 1}`,
      name: faq.question ?? faq.q,
      acceptedAnswer: { '@type': 'Answer', text: faq.answer ?? faq.a },
    })),
  };
}

/**
 * Wrap nodes in a single graph.
 *
 * One `@context` and one `@graph` rather than an array of self-contained
 * blocks. Both are valid JSON-LD, but the array form gives the parser no
 * reason to believe the WebPage and the WebApplication on it are related,
 * whereas a graph with cross-references states it.
 */
export function graph(nodes) {
  return { '@context': 'https://schema.org', '@graph': nodes.filter(Boolean) };
}

// ---------------------------------------------------------------------------
// Connection hints
// ---------------------------------------------------------------------------

/**
 * `preconnect` / `dns-prefetch` for the third-party origins the page will
 * actually contact -- and for no others.
 *
 * Emitted only when the corresponding id is configured. A hint to an origin
 * the page never calls costs a DNS lookup, a TCP handshake and a TLS
 * negotiation for nothing, and on the eight sites in this estate whose CSP
 * forbids the ad origins outright it would advertise a connection the browser
 * is then not allowed to use.
 *
 * The `crossorigin` attribute has to match how the resource is actually
 * fetched, which is the easy half of this to get wrong: a preconnect whose
 * CORS mode differs from the eventual request opens a connection that cannot
 * be reused, so the browser opens a second one and the hint has made things
 * slower. `gtag/js` is loaded as a plain script (no CORS), while the AdSense
 * loader carries `crossorigin="anonymous"` -- hence one of each below.
 */
export function preconnectTags() {
  const lines = [];

  if (GA4_ID) {
    // Plain <script src>, so a non-CORS connection is the one that gets reused.
    lines.push('    <link rel="preconnect" href="https://www.googletagmanager.com" />');
    // The measurement beacon goes to a different host, late and once; a DNS
    // lookup saved is all that is worth paying for there.
    lines.push('    <link rel="dns-prefetch" href="https://www.google-analytics.com" />');
  }

  if (ADSENSE_ID) {
    // Loaded with crossorigin="anonymous", so the hint must be CORS too.
    lines.push('    <link rel="preconnect" href="https://pagead2.googlesyndication.com" crossorigin />');
    lines.push('    <link rel="dns-prefetch" href="https://googleads.g.doubleclick.net" />');
    lines.push('    <link rel="dns-prefetch" href="https://tpc.googlesyndication.com" />');
  }

  return lines.join('\n');
}

export { SITE_URL, GA4_ID, ADSENSE_ID };
