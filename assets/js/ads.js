/**
 * Activates whatever AdSense slots the page shipped with.
 *
 * ## Why this is a file rather than an inline script
 *
 * Google's own snippet is `(adsbygoogle = window.adsbygoogle || []).push({})`
 * written inline next to each `<ins>`. Inline script is exactly what this
 * site's CSP forbids — no `'unsafe-inline'`, no hashes — so the push happens
 * here instead, from a file the CSP already trusts under `script-src 'self'`.
 *
 * ## Why it pushes once per slot and tracks which
 *
 * `push({})` fills the *next* unfilled `<ins>` on the page, so the count of
 * pushes must equal the count of slots. Pushing twice for one slot makes
 * AdSense log "All ins elements already have ads in them" and silently drop
 * the extra — harmless, but it hides real mistakes. The `data-filled` flag
 * makes a double-run (a re-render, a back/forward cache restore) a no-op.
 *
 * ## Why nothing here is conditional on consent
 *
 * Consent is handled before this runs: the loader script is only on the page
 * at all when ADSENSE_ID was set at build time, and Google's own consent
 * handling runs inside that loader. If you add a consent platform later, it
 * must gate the loader in the page `<head>`, not this file.
 */

/**
 * How long to keep waiting for the loader before deciding it is not coming.
 *
 * Measured from `load`, and polled rather than checked once. The loader is a
 * cross-origin `async` script: on a slow connection it routinely lands
 * several seconds after this file has run, and a single late check is a race
 * that is lost quietly.
 */
const GIVE_UP_AFTER_MS = 6000;
const POLL_MS = 250;

/**
 * @param {boolean} final  When true, a missing loader means it is never
 *   coming, so the reserved space is collapsed. Before that, a missing
 *   loader means "not yet" and nothing is touched.
 */
function fillSlots(final = false) {
  const slots = [...document.querySelectorAll('ins.adsbygoogle:not([data-filled])')];
  if (!slots.length) return true;

  if (!window.adsbygoogle) {
    // Collapsing here on the FIRST pass was a revenue bug, and an invisible
    // one: this file runs before the async loader arrives almost every time,
    // so both wrappers were hidden immediately, and the later pass then
    // pushed real ads into containers that `[hidden]` had set to
    // `display:none`. The slots were requested, counted as filled, and never
    // seen. Only give up once the deadline has actually passed.
    if (final) {
      for (const slot of slots) slot.closest('[data-ad-placement]')?.setAttribute('hidden', '');
    }
    return final;
  }

  for (const slot of slots) {
    const wrapper = slot.closest('[data-ad-placement]');
    // An earlier pass may have collapsed this wrapper. Re-show it before
    // pushing: an `<ins>` inside a `display:none` ancestor has no width, and
    // AdSense will not fill a zero-width slot.
    wrapper?.removeAttribute('hidden');
    slot.setAttribute('data-filled', '');
    try {
      window.adsbygoogle.push({});
    } catch {
      // A push can throw if the slot still has no width. One dead slot must
      // not stop the rest of the page working.
      wrapper?.setAttribute('hidden', '');
    }
  }
  return true;
}

// The loader is `async`, so it may land before or after this file, and the
// gap is usually hundreds of milliseconds. Try now for the already-there
// case, then poll until it arrives or the deadline passes.
if (!fillSlots()) {
  const startedAt = Date.now();
  const timer = setInterval(() => {
    const expired = Date.now() - startedAt > GIVE_UP_AFTER_MS;
    if (fillSlots(expired)) clearInterval(timer);
  }, POLL_MS);
}
