/**
 * What each destination does to an uploaded picture.
 *
 * The same table the platform landing pages are generated from, in a form the
 * running app can read. It is duplicated rather than imported because the
 * build scripts are Node modules that never ship to the browser — so
 * `npm run check` asserts the two are identical, and the build fails if they
 * drift. A preset that quietly recommends the wrong size is worse than no
 * preset, since the whole point is that the user stops having to know.
 *
 * `maxEdge` is the longest edge the platform keeps before it re-encodes.
 * Exporting larger is not harmful, only wasteful — but exporting at the
 * platform's own size means *we* choose the downscale rather than their
 * encoder, and a downscale we perform is one more pass of detail thrown away
 * from anything that survived a blur.
 *
 * `stripsExif` records what they do to metadata. It never changes what this
 * tool does: the export is re-encoded from raw pixels and carries nothing,
 * whatever the destination would have done. It is here so the interface can
 * say "they would have stripped this anyway" without implying we relied on
 * them to.
 */
export const PLATFORMS = Object.freeze({
  instagram: { stripsExif: true, maxEdge: 1440, format: 'jpeg' },
  facebook: { stripsExif: true, maxEdge: 2048, format: 'jpeg' },
  x: { stripsExif: true, maxEdge: 4096, format: 'jpeg' },
  linkedin: { stripsExif: true, maxEdge: 2048, format: 'jpeg' },
  youtube: { stripsExif: true, maxEdge: 1280, format: 'jpeg' },
  tiktok: { stripsExif: true, maxEdge: 1080, format: 'jpeg' },
  reddit: { stripsExif: true, maxEdge: 4096, format: 'png' },
  whatsapp: { stripsExif: true, maxEdge: 1600, format: 'jpeg' },
  blog: { stripsExif: false, maxEdge: 1920, format: 'webp' },
  news: { stripsExif: false, maxEdge: 2400, format: 'jpeg' },
});

/** Human labels, in the order the picker offers them. */
export const PLATFORM_ORDER = Object.freeze([
  'instagram', 'facebook', 'x', 'linkedin', 'whatsapp',
  'tiktok', 'youtube', 'reddit', 'blog', 'news',
]);

export const PLATFORM_LABELS = Object.freeze({
  instagram: 'Instagram',
  facebook: 'Facebook',
  x: 'X / Twitter',
  linkedin: 'LinkedIn',
  whatsapp: 'WhatsApp',
  tiktok: 'TikTok',
  youtube: 'YouTube thumbnail',
  reddit: 'Reddit',
  blog: 'Blog post',
  news: 'News article',
});

/**
 * The export settings for a destination.
 *
 * The resize options the interface offers are a fixed ladder, so a platform's
 * own number is snapped down to the nearest one it fits inside rather than
 * introducing a per-platform size the user cannot then choose manually.
 */
export const RESIZE_STEPS = Object.freeze([0, 2048, 1600, 1080, 720]);

export function presetFor(name) {
  const platform = PLATFORMS[name];
  if (!platform) return null;

  const candidates = RESIZE_STEPS.filter((step) => step !== 0 && step <= platform.maxEdge);
  // Largest step that still fits; none means the platform allows more than
  // the ladder offers, so full size is the honest answer.
  const resizeTo = candidates.length ? Math.max(...candidates) : 0;

  return { format: platform.format, resizeTo, stripsExif: platform.stripsExif };
}
