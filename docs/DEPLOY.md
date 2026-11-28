# Deploying

Static site, no backend. Cloudflare Pages builds it and serves the repository
root directly.

## Cloudflare Pages settings

| Setting | Value |
|---|---|
| Framework preset | None |
| Build command | `npm run build` |
| Build output directory | `/` |
| Node version | 20 or newer |

The output directory is the repository root, not `dist`, because the build
writes each page in place: `/index.html`, `/es/index.html`,
`/blur-faces-in-group-photo/index.html` and so on. There is no bundler and
nothing to collect.

**The generated pages are committed to the repository.** That is deliberate.
Pages still runs `npm run build` on every deploy, so the committed copies are
normally overwritten by identical ones — but if a build ever fails in CI, the
site that is already in git still deploys. Keep committing them.

## Build-time environment variables

All optional. The site builds and works with none of them set, and every one
of them is read in `scripts/site.config.js`, which refuses malformed values
rather than shipping them.

| Variable | Shape | Effect if unset |
|---|---|---|
| `SITE_URL` | `https://yourdomain.com` | Canonicals, hreflang, Open Graph and the sitemap all point at the `.pages.dev` placeholder. **Set this before launch.** |
| `GA4_ID` | `G-XXXXXXXXXX` | No analytics script, and no analytics origins in the CSP. |
| `ADSENSE_ID` | `ca-pub-` + 16 digits | No ad markup, no `ads.txt`, no widened CSP. |
| `ADSENSE_SLOT_MID` | 10 digits | Required alongside `ADSENSE_ID`. |
| `ADSENSE_SLOT_END` | 10 digits | Required alongside `ADSENSE_ID`. |

A half-configured AdSense account fails the build in both directions: an id
with no slots, or slots with no id. That is intentional — an `<ins>` carrying
a client id and no unit id is the one shape AdSense accepts and then never
fills, which looks identical to an approved account with nothing sold.

Changing a variable in the Cloudflare dashboard does **not** rebuild anything
on its own. Retry the deployment afterwards.

## Verifying a deploy

A green build proves almost nothing on a site like this. Check the artefact:

```bash
# Does the CSP allow what the page actually loads?
curl -sI https://yourdomain.com/ | grep -i content-security-policy

# Is the sitemap pointing at the real domain rather than the placeholder?
curl -s https://yourdomain.com/sitemap.xml | head -20

# Does a mistyped path return a real 404 rather than 200 + the home page?
curl -s -o /dev/null -w '%{http_code}\n' https://yourdomain.com/no-such-page/

# Are the detector and its runtime actually served?
curl -sI https://yourdomain.com/assets/model/face_detection_yunet_2023mar.onnx | head -3
curl -sI https://yourdomain.com/assets/vendor/ort/ort-wasm-simd-threaded.wasm | head -3
```

Then open the site and press **Detect faces** on a real photograph. That one
action exercises the parts no static check can reach: the module worker, the
WebAssembly instantiation, and the `script-src 'wasm-unsafe-eval'` and
`worker-src 'self'` directives together.

## Sizes, and why the deployment fits

Cloudflare Pages refuses any single file over 25 MiB and allows 20,000 files
per deployment. This project is comfortably inside both, but only because of
a specific choice:

| File | Size | Note |
|---|---|---|
| `assets/vendor/ort/ort-wasm-simd-threaded.wasm` | 13.6 MiB | The ONNX runtime. Largest file in the deployment. |
| `assets/model/face_detection_yunet_2023mar.onnx` | 227 KiB | YuNet, from OpenCV Zoo. |
| Everything else | small | HTML, CSS, one stylesheet, a handful of icons. |

Roughly 320 HTML files plus assets, against a 20,000 file limit.

**The runtime is single-threaded on purpose.** Threads would need
`SharedArrayBuffer`, which needs cross-origin isolation, which means sending
`Cross-Origin-Embedder-Policy: require-corp`. That header blocks every
cross-origin subresource that does not opt in — including Google Analytics and
AdSense. The `credentialless` variant that would avoid it is not implemented
in Safari. So: one thread, and the analytics and advertising keep working. A
single 640×640 forward pass takes about a second on one thread and happens
once per photo, which is an acceptable price.

**The runtime is vendored, not loaded from a CDN.** This is not a preference.
`new Worker(crossOriginURL)` throws in every browser; it is not a CSP or CORS
decision and no header on any CDN can permit it. Serving the runtime from this
origin is what lets `script-src` and `worker-src` stay at a plain `'self'`.

## Custom domain

1. Add the domain in Pages → Custom domains.
2. Set `SITE_URL` to the final `https://` origin, with no trailing slash.
3. Redeploy, then confirm `sitemap.xml` and the `<link rel="canonical">` tags
   carry the real host rather than the placeholder.
4. Submit `https://yourdomain.com/sitemap.xml` in Google Search Console.

Deploying with `SITE_URL` unset is not fatal, but every canonical tag will
point at the placeholder host, which is worse than having no canonical at all.
The build prints a warning on every run until it is set.
