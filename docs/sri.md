# DappFence and Subresource Integrity (SRI)

DappFence's integrity checks sit alongside — not on top of — the browser's own SRI machinery. This
note records three constraints the test suite `packages/test-app/test/common/sri.spec.ts` pins
empirically. Each test it references ran green on current Chromium and Firefox at the time of
writing; re-run the spec to confirm.

## The stack

A script fetch passes through three layers, and SRI can be enforced at two of them. Knowing which
layer owns which check is the key to reading the constraints below.

-   **Origin server.** Returns bytes. Has no SRI role of its own — response headers (including a
    fake `Integrity:` header) are ignored by the browser's SRI machinery. Future specs like
    `Integrity-Policy` may change this; nothing server-declared is enforced today.

-   **Fetch algorithm (network layer).** This is the network-facing API both pages and Service
    Workers call. **SRI enforcement point #1 fires here**: when the caller passes
    `fetch(url, {integrity})`, the algorithm validates the fetched bytes against the caller's
    integrity and rejects on mismatch. The caller may be the main page's own `fetch()` or the SW's
    inner `fetch()` — same enforcement, same code path, just different caller. DappFence can
    influence this point from the SW: by invoking `fetch(url, {integrity: …})` DF effectively opts
    the fetch into a bytes-vs-hash check.

-   **Service Worker.** DappFence lives here. The SW sees requests (with their `integrity` field
    when the browser propagates it) and decides what to return. It can forward via
    `fetch(event.request)`, do its own `fetch(url, opts)`, synthesize a `new Response(bytes)`, or
    step aside and let the browser fetch directly. The SW itself is not an enforcement point — it's
    an interposer that calls the fetch algorithm (#1) and returns a Response to the browser (#2).

-   **Browser resource loader / renderer.** Receives the final bytes (from the SW or, if the SW
    stepped aside, directly from the network) and consumes them on behalf of the parser's `<script>`
    or `<link rel=preload>` element. **SRI enforcement point #2 fires here**: the tag's `integrity`
    attribute is checked against the delivered bytes just before execution. This is the
    client-declared contract — only the attribute at parse/mutation time drives it, and DappFence
    has no API into this check.

The two enforcement points are independent. Passing at one doesn't skip the other; failing at one
blocks regardless. DF can influence #1 (by choosing what integrity to pass to `fetch()` inside the
SW) but cannot influence #2 (because it cannot amend the DOM's integrity attribute).

## 1. If the page declares SRI on a tag, DappFence cannot rewrite its bytes

SRI is tag-attribute-driven: `<script src="x.js" integrity="sha256-…">` tells the browser "I require
these exact bytes." DappFence's SW cannot return a `Response` whose body differs from what the
attribute hashed to; the browser's renderer-boundary SRI check runs on whatever bytes come out of
the SW, no matter how they were produced.

Consequence for DappFence: on a page with SRI'd script tags, any DF-provided transform that changes
the delivered script bytes — content rewrite, SW-synthesized Response, cors upgrade that ends up
producing different bytes — will fail-closed: the script tag fires `onerror`. **DF cannot apply
byte-level transforms to scripts a page has committed to via SRI.**

Tests that pin this:

-   `dynamic <script> + SW passthrough, clean server › synth-mismatch`
-   `dynamic <script> + SW passthrough, clean server › respond-with bytes=mutated`
-   `dynamic <script> + SW passthrough, server mutates victim bytes › fetch-victim-url: now BLOCKED`

## 2. If the SW does its own fetch, it must drop the request's integrity to read the body

When DappFence's SW does `fetch(event.request)`, the request may carry an `integrity` value
(dynamic-tag path on both engines; static-tag path on Firefox only — see
`browser-engine-differences.md` on crbug.com/850825). If integrity is present, the SW's inner fetch
enforces SRI itself and rejects on mismatch — DF never sees a Response and cannot inspect the bytes.

Guidance for SW code that wants to read the body for manifest verification: rebuild the Request
without integrity (`new Request(req, { integrity: '' })` or construct fresh with the needed fields)
so the inner fetch always resolves. DF must then return bytes to the browser that satisfy the
original tag's integrity — otherwise the renderer-boundary check blocks.

Tests that pin this:

-   `dynamic <script> + SW passthrough, clean server › fetch-request: errors (SW fetch(event.request) → 404 bytes vs integrity → inner fetch rejects)`
-   `dynamic <script> + SW passthrough, server mutates victim bytes › fetch-victim-url integrity=request read-body=1: body is NOT readable (inner fetch rejected)`
-   `STATIC <script> + SW, server mutates victim — the body-readable symptom › static + fetch-victim-url integrity=request read-body=1 + mutation: chromium READS mutated body (crbug symptom), firefox REJECTS before body read`

## 3. DappFence cannot add SRI enforcement to a tag that didn't declare it

SRI is client-declared. If a page writes `<script src="x.js">` with no integrity attribute, the
browser never runs a hash check on the response — regardless of what the SW puts in headers or
bytes. Response headers (including a fake `Integrity:` header) are ignored by the browser's SRI
machinery; only the tag attribute drives the check.

DF cannot retroactively "upgrade" a non-SRI script tag to an SRI one by manipulating responses. If
an integrator wants SRI enforcement, they must put the attribute on the tag.

The forcing-function principle still applies: DF refuses to serve bytes that don't match its
manifest (a different mechanism), but it cannot make the browser check a hash the page never
declared.

Tests that pin this:

-   `dynamic <script> + SW passthrough, clean server › respond-with + Integrity response header claiming WRONG hash: still loads (header is ignored, only tag attribute + bytes matter)`
-   `dynamic <script> + SW passthrough, clean server › respond-with bytes=mutated + Integrity response header claiming CORRECT hash: still blocked (header cannot override actual bytes)`

Note: SRI validation also fires inside the `fetch(url, {integrity: …})` algorithm itself
(enforcement point #1 in _The stack_ above), independently of any tag attribute. A SW can therefore
effectively block a non-SRI script tag by using `fetch(victim, {integrity: expected})` and letting
the fetch's rejection surface as a network error at the tag. But this is a different mechanism than
tag-declared SRI: there's no `SecurityPolicyViolationEvent`, no renderer-level SRI signal, no
tag-attribute involvement — just a fetch rejection. If the page author's intent was tag-declared SRI
with its reporting + semantics, DF cannot provide that.

Tests:

-   `dynamic <script> + SW passthrough, clean server › tag WITHOUT integrity + SW fetch-victim-url integrity=bad: script ERRORS (SW-side fetch rejection surfaces as network error, not browser SRI)`
-   `dynamic <script> + SW passthrough, clean server › tag WITHOUT integrity + SW fetch-victim-url integrity=<good>: script LOADS (SW inner fetch succeeds, bytes flow through)`

## Appendix: Chromium source confirmation of the two enforcement points

Verified against Chromium `main` on 2026-12-30. File paths may drift; the authoritative check is a
fresh search for `CheckSubresourceIntegrity` callers.

The two enforcement points named above correspond to two distinct call sites in Blink, both
delegating to `SubresourceIntegrity::CheckSubresourceIntegrity` (two overloads in
`third_party/blink/renderer/platform/loader/subresource_integrity.cc`):

-   **Enforcement point #1 (fetch API, caller-provided integrity):** `IntegrityVerifier::Finish()`
    in `third_party/blink/renderer/core/fetch/fetch_manager.cc`.
-   **Enforcement point #2 (resource loader, tag-attribute integrity):**
    `Resource::CheckResourceIntegrity()` in
    `third_party/blink/renderer/platform/loader/fetch/resource.cc`. Fires when the browser's
    resource-loading pipeline receives any `Resource` with an integrity attribute (script tag,
    `<link rel=preload>`, etc.).

Same underlying byte-hash comparison, invoked from architecturally independent contexts.

Enforcement point #1 is the same code path for three different calling contexts, each with its own
test coverage:

-   **Context A: page `fetch(url, {integrity})`, no SW controlling the page.** Fetch goes directly
    to the network; integrity runs on the network bytes. Tests:
    `browser SRI baseline (no SW) › fetch(url, {integrity}): resolves on match` /
    `… rejects with TypeError on mismatch`.
-   **Context B: page `fetch(url, {integrity})`, SW controlling the page.** Fetch dispatches a
    `FetchEvent` to the SW. SW's `respondWith(response)` returns bytes to the page. **The page's
    integrity check runs on the bytes the SW returned**, not on any original network bytes the SW
    may have retrieved. The SW cannot bypass the page's declared integrity, same way it cannot
    bypass a tag's `integrity=` attribute. Tests:
    `page fetch(url, {integrity}) → SW respond-with real bytes: resolves` /
    `… mutated bytes: rejects`.
-   **Context C: SW's own inner `fetch(url, {integrity})`.** SW calls fetch from inside its own
    script context. That fetch is NOT re-intercepted by the SW (would loop); it goes to the network.
    Integrity runs on the network bytes inside the SW's fetch — if it rejects, `respondWith` sees
    the rejection and the page sees a network error. Tests:
    `dynamic <script> + SW passthrough, clean server › fetch-victim-url integrity=<good>: loads` /
    `… integrity=bad: errors` and the server- mutates variants.

In all three contexts the Chromium code path is the same; the differences are in who calls `fetch()`
and where the bytes come from.

This is the code-level source of the "two enforcement points" framing in this document.

## Related

-   `browser-engine-differences.md` § crbug.com/850825 — Chromium's static-tag integrity-propagation
    bug and its detection-path consequences.
-   `js-execution-vectors.md` — DappFence's SW cors-upgrade path, which is the practical place
    constraint (2) above comes up.
