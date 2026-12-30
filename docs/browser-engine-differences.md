# Browser engine differences: Firefox vs Chromium

A running list of divergences observed while bringing the e2e suite to parity on both engines.
Grouped by where the difference tends to bite. Pointers to specs / bug trackers where applicable.

## Content Security Policy

-   **Violation `sample` truncation at 40 chars.** CSP3 §4.2.3 caps the violation report `sample` at
    the first 40 chars of the raw inline source. Firefox counts leading whitespace against the cap;
    Chromium trims leading whitespace first. A fixture with `\n` + indent will produce different
    `sample` payloads cross-engine. Fix pattern: single-line inline `<script>` bodies guarded by
    `<!-- prettier-ignore -->`. See `assets/csp-tests/nonce-page.html` and `sw-csp.spec.ts`.

-   **`Report-To` JSON header normalization.** Firefox applies RFC 7230 structured-header combining
    to the `Report-To` header, inserting `, ` at outer-object commas. Chromium passes raw bytes
    through unchanged. Nested arrays are untouched on both. Assert the SW's passthrough
    semantically: `JSON.parse(headers['report-to']).toEqual(JSON.parse(expected))`, not byte-level
    string compare.

-   **Inline-handler violation timing.** Both engines **enforce** `script-src-attr` identically — a
    blocked inline handler is not installed, click is a no-op. They differ on **when the
    `securitypolicyviolation` event (and `report-uri` POST) fires**:

    | Browser  | Install-time (innerHTML parse / setAttribute) | Execute-time (click, event dispatch) |
    | -------- | --------------------------------------------- | ------------------------------------ |
    | Firefox  | ✅ fires                                      | ✅ fires                             |
    | Chromium | ❌ no event                                   | ✅ fires (async, ~500ms after click) |

    Chromium is spec-compliant per WHATWG HTML's lazy `getEventHandlerCompiledFunction`; Firefox is
    defensively extra. Tests asserting "no CSP violations on this page" must click any
    dynamically-rendered button to force a shared observation moment on Chromium, otherwise they
    under-report there.

## Service Worker — fetch / respondWith

-   **URL mismatch on `respondWith`.** When a SW returns a Response whose `.url` differs from the
    request URL — typical when `fetch(request)` internally consumed a redirect, so
    `response.redirected === true` and `response.url === <final>` — Firefox treats it as an
    **implicit internal redirect** of the intercepted channel (Bugzilla
    [1222008](https://bugzilla.mozilla.org/show_bug.cgi?id=1222008),
    [1486445](https://bugzilla.mozilla.org/show_bug.cgi?id=1486445),
    [1637325](https://bugzilla.mozilla.org/show_bug.cgi?id=1637325)). For script subresources that
    machinery currently hangs: neither `onload` nor `onerror` fires, request vanishes from the
    network panel. Chromium ignores the mismatch and uses the Response as-is. Workaround: rebuild as
    a fresh Response — `new Response(response.body, { status, statusText, headers })` — so
    `.url = ''` and `.redirected = false`. Chromium-neutral since script / style / image loaders
    don't consult those fields. See `packages/dappfence/src/sw/response.js § materializeResponse`
    and tripwire `packages/test-app/test/common/firefox-sw-redirect-gap.spec.ts`.

-   **`FetchEvent.request.integrity` exposure.** Chromium's SW reads `request.integrity` as the
    empty string even when the triggering `<script integrity="sha256-…">` has the attribute set
    ([crbug.com/850825](https://crbug.com/850825)); Firefox populates it per spec. Consequences for
    a SW doing `event.respondWith(fetch(event.request))`:

    -   On Firefox the inner `fetch` honors `integrity` and self-rejects with
        `TypeError: NetworkError` on body mismatch, so DappFence never gets to apply its own
        manifest check.
    -   On Chromium the inner fetch has nothing to enforce, succeeds, and DappFence's check runs.
    -   SRI itself still enforces on both engines at the renderer boundary post-SW. Only the
        **detection path** differs; the security outcome is the same.
    -   To get DappFence's warning flow on a tampered fixture across engines: drop the `integrity=`
        attribute (what we did for jquery in `template/simple-app.html`) **or** strip integrity in
        the SW's passthrough via `new Request(req, { integrity: '' })`.
    -   Pinned empirically by `packages/test-app/test/common/sri.spec.ts`. See `sri.md` for the
        DappFence policy conclusions that follow from this quirk and from SRI's client-declared
        contract more broadly.

-   **SW-side locale source.** Firefox's Service Worker reads `navigator.language` from the
    `intl.accept_languages` pref. The `LANG` / `LANGUAGE` env vars that Chromium honors on Linux
    don't reach the SW on Firefox. Playwright's `locale: 'xx-YY'` BrowserContext option only affects
    the **page** side (navigator.language + Accept-Language header), not the SW itself. To render a
    localized SW-rendered page (e.g. `/sw-api/security-warning`) on Firefox:
    ```ts
    test.use({
        locale: 'es-AR',
        launchOptions: {
            env: { ...process.env, LANGUAGE: 'es-AR', LANG: 'es_AR.UTF-8' },
            firefoxUserPrefs: { 'intl.accept_languages': 'es-AR, es;q=0.9, en;q=0.1' },
        },
    });
    ```

## Document navigation

-   **XSLT + `DOMContentLoaded`.** Firefox XSLT replaces the source XML document with the
    transformed result; `DOMContentLoaded` fires on the replaced source doc, which Playwright's
    Firefox binding cannot surface. `page.goto(xml, { waitUntil: 'domcontentloaded' })` hangs the
    full timeout. The `load` event does fire on the result doc and Playwright surfaces it, so
    dropping the explicit `waitUntil` (defaults to `'load'`) resolves it. See
    `sw-destination-safety.spec.ts` XSLT describe.

    XSLT is also being removed from Firefox entirely per
    [mozilla/standards-positions#1287](https://github.com/mozilla/standards-positions/issues/1287).
    Once Playwright ships an XSLT-free Firefox, this test will need a feature-detect skip rather
    than an event workaround.

## Service Worker — update lifecycle (from spec — needs in-suite verification)

-   **24h backstop (common).** Both engines are spec-constrained: a SW script cannot be HTTP-cached
    longer than 86400s regardless of `Cache-Control`. A compromised SW cannot outlive its fix by
    more than 24h on either engine.

-   **Mid-window aggressiveness (differs).**

    -   **Chromium** triggers soft updates on navigation, worker start, worker stop, **and**
        periodically while the worker runs. `registration.update()` since Chrome 48 bypasses cache
        only after 24h; before that it respects `Cache-Control` max-age.
    -   **Firefox** is more conservative — primarily navigation-driven, leans on `Cache-Control`
        max-age until the 24h backstop sets `LOAD_BYPASS_CACHE`. No periodic-while-running updates
        documented.

    Tests that assume mid-window refresh timing may pass more reliably on Firefox (less likely to
    have refreshed); tests that assume the 24h backstop are portable.

## Test infrastructure

-   **SW observation API.** Chromium has first-class `BrowserContext.serviceWorkers` and CDP's
    `Target.attachToTarget` for listening to SW consoles. Firefox has neither; observation goes
    through RDP (Firefox's Remote Debugging Protocol) via
    `processDescriptor → getWatcher → watchTargets(service_worker)`. See
    `packages/test-app/test/common/firefox-rdp-capability.spec.ts` for the baseline capability shape
    and `packages/test-app/test/sw-detection.ts` for the browser-agnostic observer.

-   **Hard reload (Ctrl-F5).** Chromium: CDP `Page.reload({ ignoreCache: true })`. Firefox: RDP
    `windowGlobalTarget.reload({ options: { force: true } })`. Same semantic (bypass HTTP cache,
    keep SW), different wire. Neither variant bypasses the SW itself; only
    `Network.setBypassServiceWorker` (Chromium-only) or OS-level keystrokes on a headed browser
    bypass SW. See `swHelper.sendHardReload` in `sw-fixtures.ts`.
