# Analytics and SEO setup

## Analytics

Google Analytics 4 is optional and off by default. Set `GA4_ID` at build time
and the build adds two script tags and widens the CSP to exactly the origins
GA4 needs. Leave it unset and the site ships no analytics at all — no script,
no origins, no cookie.

The measurement ID travels on a `data-ga4-id` attribute rather than being
interpolated into executable code. That is what lets `script-src` stay a plain
`'self'` with no hashes and no `'unsafe-inline'`: the logic lives in
`assets/js/analytics.js`, which is a file like any other.

There are no inline scripts anywhere on this site, including the pre-paint
theme setter. That is a deliberate constraint, because allowlisting inline
scripts by hash has to cover *every* template, and missing one fails silently
on exactly the pages you did not test.

## What is worth measuring here

The useful question is not pageviews, it is whether people reach the editor
and actually redact something. Three events are worth adding if you turn GA4
on:

| Event | Where | Why |
|---|---|---|
| `landing_cta` | already marked with `data-track` on every landing CTA | Tells you which of the 40 page families actually convert, so you know which to expand. |
| `detect_run` | the Detect faces button | Shows what proportion of visitors accept a 13.6 MiB download. If it is low, the manual path is carrying the product. |
| `export_saved` | a successful download | The only event that means the tool did its job. |

Resist adding more. Every event is a decision about what to optimise, and a
privacy tool that measures its users closely is a contradiction visitors can
smell.

## Sitemap

`npm run build:sitemap` writes `sitemap.xml` from the pages the build actually
produced, not from a list maintained by hand — so a page that fails to build
cannot be advertised to Google, and a page that builds cannot be forgotten.

Every URL group carries `hreflang` alternates for all seven locales plus
`x-default`. `npm run check` asserts that every alternate a page declares is a
page the build actually writes; a dangling alternate makes Google discount the
whole cluster, and it is invisible without that check.

Priorities: the home page is 1.0, tool pages 0.8, the generated families 0.6.
These are hints and Google largely ignores them; they are set so the file is
internally consistent rather than because they will change anything.

## The landing-page structure

Four families, 40 pages per locale, 280 in total plus seven home pages and
28 legal pages.

- **Tool pages** (6) — one per real capability.
- **Subject pages** (12) — "blur faces in a group photo / a crowd / a class
  photo".
- **Document pages** (12) — "redact a bank statement / a passport scan".
- **Platform pages** (10) — "blur faces for Instagram / LinkedIn".

The rule every page follows: **it must say something the other 279 cannot.**
That is not a style guideline, it is what keeps this from being doorway pages.

- A subject page carries the arithmetic that decides whether the detector can
  find faces in that kind of photo at all, computed from the model's own
  geometry. The crowd page concludes that it cannot, and says so.
- A document page lists the fields that identify the holder of that specific
  document.
- A platform page carries what that platform does to an uploaded file.

Slugs are localized in the Latin-script locales. Hindi and Arabic keep English
slugs deliberately: a percent-encoded Devanagari or Arabic URL survives
neither a paste into a chat nor being read aloud over a call. The slug
resolver refuses a *missing* Latin locale rather than falling back, because a
silent fallback is how a French page ends up living at an English URL.

## Structured data

Every page carries JSON-LD:

- Home pages: `WebApplication` plus `FAQPage`.
- Landing pages: `BreadcrumbList`, `WebPage`, and `FAQPage` where the page has
  questions.

The `featureList` on `WebApplication` is built through a function that throws
on a missing key. This is not defensive programming for its own sake: the
inline version of it shipped `"featureList":[null,null,null,null]` to Google
on every page of a sibling project, because an absent key is `undefined`,
`JSON.stringify` turns that into `null`, and nothing anywhere fails.

## Before submitting to Search Console

1. Set `SITE_URL` and redeploy. The build warns on every run until you do.
2. Confirm the canonicals carry the real host:
   `curl -s https://yourdomain.com/ | grep canonical`
3. Confirm a mistyped path returns 404, not 200.
4. Submit `https://yourdomain.com/sitemap.xml`.
5. Check Rich Results for one page of each family — the four templates differ,
   so testing one proves nothing about the others.
