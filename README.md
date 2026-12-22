# Pocket

**Make files small. Nothing leaves your device.**

Made by [Ashank Gupta](https://github.com/ashankgupta).

A small, friendly web service for people who don't want to think about technology:

- **Photo for a form** — shrink a photo to fit a 50 KB / 100 KB / 200 KB upload limit, optionally at exact pixel dimensions. Crop it to a chosen shape or rotate it first if it was taken sideways. Save as JPG, WebP or PNG (transparent).
- **Passport / visa photo** — crop to 2×2 in, 35×45 mm or 50×50 mm with drag/zoom, then download the JPG and an A4 print sheet at true physical size.
- **Lots of photos at once** — resize a whole folder in one pass and get a single ZIP.
- **iPhone photo → JPG** — open HEIC/HEIF photos on Windows, Android and WhatsApp.
- **Make / edit PDF** — combine photos **and existing PDFs** into a single document, reorder pages, rotate a page, drop one you don't need, save one page on its own, or keep just a range like `2-5, 8`.
- **PDF size** — shrink a scanned PDF by recompressing its page images, without changing the pages.
- **Video for WhatsApp** — re-encode a video until it fits under 15 MB (or any size you choose), or skip the re-encode and save just the sound as MP3 / M4A.
- **Hide details before sharing** — cover a name, number or face in a screenshot, photo or PDF with a **Brush** (freehand, small/medium/large) or a **Shapes** rectangle. Use the black marker to remove it or blur to hide it visually, tap ✕ on any mark to undo just that one, then save as PNG, JPG or PDF.

All eight tools sit behind a single sticky picker, so only the tool you chose is on screen. No scrolling through cards. Every result can be shared or copied straight to another app, and the photo result has a before/after slider plus one-tap smaller-size retries that reuse the file already in memory. Screenshots can be pasted with Ctrl/Cmd+V instead of saved first.

On a phone, the **📷 Take a photo** buttons open the camera straight into the Photo and Passport tools, and the **Share** sheet accepts photos, videos or PDFs from other apps — Pocket opens the right tool automatically. Long batch and video jobs have a **Stop** button; stopping never saves a half-finished file. Size limits and country presets are remembered on the device, so you don't have to set them again. Browsers that support it also offer **Install Pocket** in the footer to add it to the home screen.

There is no backend, no account, no upload and no analytics. The whole thing is a static site; all processing runs in the browser using WebAssembly and WebCodecs.

## Run it

```bash
npm install
node scripts/copy-ffmpeg.mjs   # self-host the ffmpeg.wasm core (31 MB)
npm run dev                    # http://localhost:5173
```

Build and preview:

```bash
npm run build
npm run preview
```

Deploy the `dist/` folder to any static host (Cloudflare Pages, Netlify, GitHub Pages, nginx). No server configuration is needed: the single-thread ffmpeg core does not require `SharedArrayBuffer` or special COOP/COEP headers.

## Deploy with GitHub Actions

`.github/workflows/deploy.yml` builds once on every push to `main` and publishes the same `dist/` to whichever hosts you have configured:

| Host | Setup |
|---|---|
| **GitHub Pages** (default) | Repo Settings → Pages → Source: **GitHub Actions**. No secrets needed. Set the repo variable `PAGES_ENABLED=false` to skip it. |
| **Cloudflare Pages** | Add secrets `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_PROJECT_NAME`. |
| **Netlify** | Add secrets `NETLIFY_AUTH_TOKEN` and `NETLIFY_SITE_ID`. |

Push the source to a GitHub repo on the `main` branch (`.gitignore` excludes `dist/`, `node_modules/` and the generated `public/ffmpeg/`), enable Pages as above if you want the free GitHub URL, then push again or run the workflow manually. It installs dependencies with Node 22, copies the FFmpeg core, builds, and deploys to every host whose secrets are present.

The workflow file is GitHub-specific, but the build and its output are not: `dist/` is ordinary static files that work on Vercel, nginx or any other host too. On GitLab CI or another runner, reuse the same four build commands and upload `dist/` — nothing in the app is tied to GitHub.

**After changing the service worker**, bump `CACHE` in `public/sw.js` before pushing so returning visitors stop using their old cached copy.

## How the Wasm pieces fit together

| Job | Engine | Notes |
|---|---|---|
| Resize | `@jsquash/resize` | Rust → Wasm (squoosh lanczos3) |
| JPG encode | `@jsquash/jpeg` | MozJPEG → Wasm, short quality ladder under the byte budget |
| WebP / PNG encode | Browser `OffscreenCanvas` | Quality ladder for WebP, pixel-size ladder for PNG; runs in the image worker |
| HEIC decode | `heic-to/next` | libheif → Wasm, runs in its own worker |
| Video encode (fast path) | `mediabunny` + WebCodecs | Hardware-accelerated H.264/AAC in its own worker |
| Video encode (fallback) | `@ffmpeg/ffmpeg` + `@ffmpeg/core` | FFmpeg → Wasm when WebCodecs is unavailable or can't hit the target |
| Audio extraction | `@ffmpeg/ffmpeg` + `@ffmpeg/core` | MP3 / M4A straight from the video, using the same Wasm core |
| PDF assembly / merge / split / print sheets / shrinking | `pdf-lib` + `@jsquash/jpeg` | Plain JS + Wasm, runs in a worker |
| PDF page rendering (for redaction) | `pdfjs-dist` | Lazy-loaded only when a PDF is opened in the redaction tool; pdf.js parses in its own worker |
| Brush / rectangle / blur painting | Canvas + `OffscreenCanvas` | Runs in the redaction worker; never blocks the UI |
| ZIP packing | `fflate` | Runs on the main thread, but only after all photos are resized |

The exact-size algorithm reads the input's dimensions and file size, estimates the target pixel count with `sqrt(target / input)`, and asks the browser to decode straight to that size (`createImageBitmap` with `resizeWidth`/`resizeHeight`). It then tries a short JPG/WebP quality ladder in the worker — typically **1–4 encodes, no full-resolution pass**. PNG has no quality knob, so it estimates from pixel count and shrinks the canvas until the file fits. A 4000×3000 photo now fits 50 KB in ~0.3 s instead of ~3.3 s.

**Privacy detail:** the old "already small, return untouched" fast paths could have leaked Exif/XMP/IPTC comments (GPS coordinates, camera serials, software tags) and MP4 `udta` boxes. `src/lib/privacy.ts` now sniffs for those segments; anything carrying metadata takes the clean re-encode path instead. Outputs from every tool are metadata-free.

For video, `mediabunny` drives the browser's WebCodecs encoder (H.264 + AAC) with a bitrate derived from `targetBytes / duration` and a resolution derived from the byte ratio. It runs in a worker and usually finishes in **one pass** — a 10-second 720p clip takes ~3 s instead of ~9 s with the old Wasm-only path. If the browser lacks H.264 encoding, or the result is still too big after a second, lower-bitrate pass, it falls back to FFmpeg.wasm.

PDF shrinking walks the PDF's image XObjects, finds `DCTDecode` (JPEG) streams, decodes them with the browser's image decoder and re-encodes them through MozJPEG in the PDF worker. Text, vector content and page structure are left untouched. A 684 KB scanned page becomes ~187 KB at the default 150 KB/page setting.

Merging existing PDFs uses `pdf-lib`'s `copyPages`: each uploaded PDF is parsed once in the worker, and selected pages are copied into the output with their content, fonts and annotations intact. Rotating a copied page changes the PDF page's `/Rotate` value rather than re-encoding its images. Splitting is the same operation restricted to the pages in the range field.

Redaction supports two drawing tools. A **Brush** mark stores a list of points in 0–1 coordinates plus a radius relative to the image width, drawn with round caps and joins (a single tap becomes a filled dot). A **Shapes** mark stores one rectangle in the same coordinates. Both follow the preview at any screen size. The **black marker** paints opaque pixels over the originals in an `OffscreenCanvas`, so nothing recoverable is left underneath. **Blur** renders a slightly larger patch with a canvas blur filter and masks it to the mark's exact shape through a transparent canvas, so it never darkens pixels outside the mark; it hides text visually but is not cryptographic. Finished marks appear as tappable chips below the preview so any one can be deleted with ✕ without losing the others. For a PDF, `pdfjs-dist` renders the chosen page to a canvas locally, the marks are painted into that image, and `pdf-lib` rebuilds the document with that one page replaced by the flattened result — the original page objects, not just a cover shape, are discarded.

**Nothing heavy runs on the main thread.** Photo resizing, PDF assembly, PDF shrinking and HEIC decoding each happen in their own Web Worker; FFmpeg and WebCodecs have their own workers too. The engines are lazy-loaded, so the initial JavaScript is only ~64 KB (22 KB gzipped). Cropping and rotating use the browser's own image decoder and canvas, so they need no extra download. The service worker (`public/sw.js`) caches the app shell and every fetched asset.

**Stopping a job** aborts the `AbortSignal` passed into the worker and terminates it; the next job gets a fresh worker. Batch jobs only write the ZIP after every photo succeeds, and the video engines clean up partial output, so a cancelled job leaves no broken download behind.

**Sharing into Pocket** uses the manifest's Web Share Target: the OS POSTs files to the service worker, which stores them in a small IndexedDB queue and redirects to `?shared=1`. The page takes them out once, clears the queue and routes images to Photo, HEIC to the converter, video to the video tool, a single PDF to PDF compression, and a mix of PDFs and photos to the PDF maker. Nothing about the shared file is sent anywhere.

The **Download for offline use** button in the footer writes every build asset into the same Cache Storage cache, including the 31 MB Wasm video engine, the PDF renderer and the web manifest and icons. After that, all eight tools work with no connection. A build emits `dist/cache-manifest.json` listing the files to save. The button derives that path from the app's own web manifest, so it works on a GitHub Pages subpath too, and it clears any stale HTML response a host's SPA fallback may have cached in its place before retrying.

## Smoke test

Generates fixtures in `/tmp/opencode/pocket-test` first:

```bash
ffmpeg -y -loglevel error -f lavfi -i testsrc2=size=4000x3000:duration=1 -frames:v 1 -q:v 2 /tmp/opencode/pocket-test/test.jpg
ffmpeg -y -loglevel error -i /tmp/opencode/pocket-test/test.jpg -map_metadata 0 -metadata comment="GPS 28.6139 77.2090" -q:v 2 /tmp/opencode/pocket-test/test-exif.jpg
ffmpeg -y -loglevel error -f lavfi -i testsrc2=size=1280x720:duration=10 -f lavfi -i sine=frequency=440:duration=10 -c:v libx264 -crf 18 -preset veryfast -pix_fmt yuv420p -c:a aac -b:a 128k -shortest /tmp/opencode/pocket-test/test.mp4
curl -L -o /tmp/opencode/pocket-test/sample.heic https://raw.githubusercontent.com/iamahsanmehmood/sample-files/main/images/sample.heic
npm run build && node scripts/smoke.mjs
```

The smoke test drives real Chromium through all eight tools. It checks the photo lands under 50 KB, verifies WebP and PNG output by type and download extension, checks PNG transparency survives resizing, verifies the GPS comment is stripped, exercises the compare slider and 20 KB retry, pastes a screenshot, crops and rotates a photo, exercises the camera input, crops a passport photo to exactly 600×600, packs a two-photo batch into one ZIP and stops a second batch, validates the offline manifest and recovers from a stale HTML entry, checks the maker credit, converts HEIC, merges and rotates a PDF, merges an existing multi-page PDF with photos, rotates a copied page and saves a `4-5` range as its own PDF, shrinks a scanned PDF by at least half, repeatedly pings the page during resizing to prove the main thread never freezes, prints wall-clock timings, verifies **both** video paths (WebCodecs fast mode and the `?forceWasm` FFmpeg fallback) and stops a video encode, extracts audio to both MP3 and M4A and checks each by type and download extension, stops an audio extraction without saving a file, paints brush strokes over a screenshot, confirms ✕ removes a mark, checks small and large brushes paint different widths, confirms the black marker really replaces pixels, checks blur changes pixels without flattening them or darkening the area around them, draws a rectangle with the Shapes tool and deletes it with ✕, checks a blurred rectangle leaves its surroundings untouched, redacts a PDF page and saves it as a PDF, checks settings survive a reload, posts a file through the share target, and confirms no browser errors occur. The scanned-PDF and multi-page-PDF fixtures are generated from `test.jpg` by the script itself.

## Honest limits

- WebCodecs speed depends on the device: hardware H.264 encoding is common on phones and modern desktops, but headless/software-only environments fall back to FFmpeg.wasm. Either way it runs in a worker, so the page stays responsive.
- A long 4K clip is still slow and may not fit; the fast path makes two attempts, then the Wasm fallback steps through four encode plans and reports the best result it got.
- Some exotic camera formats are not decoded by the browser or by the bundled ffmpeg core. MP4/MOV input is the safe path.
- The Wasm video fallback downloads ~31 MB on first use. The WebCodecs fast path fetches ~600 KB of `mediabunny` instead. Both are cached afterwards.
- "Works offline" means after a first online visit — or after pressing the offline-pack button. A brand-new device still has to fetch the app once.
- The passport cropper does exact sizing and layout, but it does **not** remove backgrounds. Use a plain-background photo for best results.
- "Exact size" presets target 300 DPI. A few portals expect different pixel values at the same physical size; check the portal's stated pixel dimensions before uploading.
- PDF shrinking only helps PDFs whose pages contain JPEG images (typical of scans). Text-only or already-compressed PDFs are returned with a clear message instead of being quietly bloated.
- Image clipboard sharing needs browser permission; if it is denied, the result is downloaded instead. On desktop, `navigator.share` is often unavailable, so "Copy / share" copies a PNG to the clipboard.
- The OS share sheet and home-screen install need a supported browser over HTTPS (or localhost). Chrome on Android works; desktop Safari does not offer a share target. Installing is optional — the site works the same in a tab.
- Camera buttons ask for camera permission through the browser's file picker. If no camera is available, the picker falls back to choosing an existing photo.
- Cropping and rotating re-encode the image as JPEG at high quality, so they are not byte-for-byte lossless. Padding is filled with white.
- WebP and PNG output depend on the browser's own encoders; both are available in current Chromium, Firefox and Safari. PNG is lossless, so a PNG may end up above the requested KB limit — the tool shows that honestly instead of pretending it fit. If a browser cannot encode the chosen format, the tool says so rather than silently saving JPG.
- Audio extraction reads the first audio track with FFmpeg.wasm. A video with no audio track is reported with a clear message. The Wasm core is the same ~31 MB download used by the video fallback, so the first extraction on a new device takes a moment; it is cached after that.
- Merging PDFs copies pages without re-encoding their content, so fonts, vectors and annotations survive. Password-protected PDFs are opened with encryption ignored where possible, but some protected files cannot be read and produce a clear error. Page-range fields accept 1-based pages like `2-5, 8` and are capped at the number of pages loaded.
- Remembered settings live in this browser's `localStorage` on this device. Clearing site data resets them; they are never synced or uploaded.
- Stopping a job discards the result-in-progress. For a batch, photos completed before the stop are also discarded so that no partial ZIP is downloaded.

## Why Wasm here

Not for bragging rights — for the promise in the headline. A normal online converter uploads your photo or video to a server. That is exactly what a non-technical user is worried about. Wasm lets this service make the same promise a local app would make, while still being a link you can send to someone's phone.
