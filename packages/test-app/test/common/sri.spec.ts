/**
 * Consolidated SRI matrix spec.
 *
 * Pins the SRI × SW interaction surface empirically. For the DappFence
 * policy conclusions these tests back, see `docs/sri.md`. For the
 * underlying browser quirks, see `docs/browser-engine-differences.md` §
 * crbug.com/850825.
 *
 * All tests drive a single `assets/sri.html` shell plus `window.sri.*`
 * helpers. Victim bytes live in this file (not on disk) and are served
 * from the virtual URL VICTIM_URL via the dev-server's `inject` intercept
 * formula. Static-tag tests inject their <script> into the shell at the
 * `<!-- SRI_INJECT -->` marker so the browser parses the integrity
 * attribute via the HTML parser (where crbug.com/850825 lives).
 */
import * as crypto from 'node:crypto';
import { expect, SWHelper, test } from '../sw-fixtures';
import type { Page } from '@playwright/test';

type ProbeSnapshot = {
    type: 'sri-probe';
    mode: string;
    request: { url: string; integrity: string; destination: string; mode: string };
    response: {
        type?: string;
        status?: number;
        body?: { length: number; preview: string };
        error?: { name: string; message: string };
    };
};

declare global {
    interface Window {
        __sriProbes: ProbeSnapshot[];
        __sriStaticResult?: 'loaded' | 'error';
        __sriVictimLoads?: number;
        sri: {
            ensureSwControlling(swUrl: string): Promise<boolean>;
            insertScriptTag(opts: {
                src: string;
                integrity?: string;
                crossOrigin?: string;
                type?: string;
            }): Promise<{ status: 'loaded' | 'error' }>;
            insertPreloadLink(opts: {
                src: string;
                integrity: string;
                crossOrigin?: string;
            }): Promise<{ status: 'loaded' | 'error' }>;
            fetchWithIntegrity(opts: {
                url: string;
                integrity?: string;
            }): Promise<{ status: string; bodyLength?: number; errorName?: string }>;
            waitForStaticResult(timeoutMs?: number): Promise<'loaded' | 'error'>;
            getProbes(mode?: string): ProbeSnapshot[];
            victimLoads(): number;
        };
    }
}

const VICTIM_BODY = 'window.__sriVictimLoads = (window.__sriVictimLoads || 0) + 1;';
const VICTIM_HASH = 'sha256-' + crypto.createHash('sha256').update(VICTIM_BODY).digest('base64');
const VICTIM_HASH_BAD =
    'sha256-' +
    crypto
        .createHash('sha256')
        .update(VICTIM_BODY + ' /* not served */')
        .digest('base64');
const VICTIM_URL = '/virtual/test-victim.js';
const VICTIM_URL_ENCODED = encodeURIComponent(VICTIM_URL);
const VICTIM_BODY_MUTATED = '// modified\n' + VICTIM_BODY;
// Served (as 200) from any /simple-app/sri/* probe URL so a SW doing
// fetch(event.request) passthrough receives bytes that deliberately do NOT
// match VICTIM_HASH.
const WRONG_BYTES = '/* wrong bytes — intentionally does not match VICTIM_HASH */';

/** /simple-app/sri/<mode> URL with victim override + optional extra query. */
function probeUrl(mode: string, extraQuery = ''): string {
    const q = `?victim=${VICTIM_URL_ENCODED}` + (extraQuery ? '&' + extraQuery : '');
    return '/simple-app/sri/' + mode + q;
}

async function warmSwAndLoad(page: Page) {
    await page.goto('/sri.html');
    await page.evaluate((url) => window.sri.ensureSwControlling(url), '/sw_app.js');
}

/**
 * Return the single probe recorded for this mode. Fails loudly if zero or
 * more than one matched — a second probe of the same mode in one test is
 * almost always a bug (silently overlapping URLs, racing inserts, etc).
 */
async function probeForMode(page: Page, mode: string): Promise<ProbeSnapshot> {
    const probes = await page.evaluate((m) => window.sri.getProbes(m), mode);
    expect(probes, `expected exactly one ${mode} probe, got ${probes.length}`).toHaveLength(1);
    return probes[0];
}

type DiagnosedStatus = 'loaded' | 'sw-fetch-error' | 'browser-sri-error' | 'sw-http-error';

/**
 * Insert a dynamic <script integrity> for a probe URL, await the SW probe,
 * and classify the outcome into a self-describing status by correlating the
 * DOM onload/onerror with the SW's probe snapshot. Only meaningful under an
 * SW (requires a probe to classify).
 */
async function loadAndDiagnose(
    page: Page,
    mode: string,
    extraQuery = '',
    integrity: string | undefined = VICTIM_HASH
): Promise<{ status: DiagnosedStatus; probe: ProbeSnapshot }> {
    const tag = await page.evaluate((args) => window.sri.insertScriptTag(args), {
        src: probeUrl(mode, extraQuery),
        integrity,
    });
    const probe = await probeForMode(page, mode);

    let status: DiagnosedStatus;
    if (tag.status === 'loaded') {
        status = 'loaded';
    } else if (probe.response.error) {
        status = 'sw-fetch-error';
    } else if (probe.response.status != null && probe.response.status >= 400) {
        status = 'sw-http-error';
    } else {
        status = 'browser-sri-error';
    }

    return { status, probe };
}

/**
 * Serve `victimBytes` from VICTIM_URL and inject a static <script> tag at
 * the SRI_INJECT marker inside /sri.html, then reload and wait for the
 * tag's onload/onerror. Caller sets SW state before calling (either
 * warmSwAndLoad for SW-controlled, or a plain page.goto('/sri.html') for
 * baseline).
 */
async function runStatic(
    page: Page,
    swHelper: SWHelper,
    { src, integrity, victimBytes }: { src: string; integrity: string; victimBytes: string }
) {
    const tag = `<script src="${src}" integrity="${integrity}" crossorigin="anonymous" onload="window.__sriStaticResult='loaded'" onerror="window.__sriStaticResult='error'"></script>`;
    await swHelper.setServerTestParameters({
        intercept: [
            { pattern: VICTIM_URL, formula: 'inject' as const, args: victimBytes },
            { pattern: '/simple-app/sri/', formula: 'inject' as const, args: WRONG_BYTES },
            { pattern: '/sri.html', formula: 'inject', args: [tag, '<!-- SRI_INJECT -->'] },
        ],
    });
    await page.reload();
    return await page.evaluate(() => window.sri.waitForStaticResult());
}

/**
 * Same as runStatic but injects a parse-time <link rel="preload"
 * as="script" integrity>. Used to probe whether crbug.com/850825 (HTML
 * parser drops integrity before FetchEvent) affects preload links the
 * same way it affects <script integrity>.
 */
async function runStaticPreload(
    page: Page,
    swHelper: SWHelper,
    { src, integrity, victimBytes }: { src: string; integrity: string; victimBytes: string }
) {
    const tag = `<link rel="preload" as="script" href="${src}" integrity="${integrity}" crossorigin="anonymous" onload="window.__sriStaticResult='loaded'" onerror="window.__sriStaticResult='error'">`;
    await swHelper.setServerTestParameters({
        intercept: [
            { pattern: VICTIM_URL, formula: 'inject' as const, args: victimBytes },
            { pattern: '/simple-app/sri/', formula: 'inject' as const, args: WRONG_BYTES },
            { pattern: '/sri.html', formula: 'inject', args: [tag, '<!-- SRI_INJECT -->'] },
        ],
    });
    await page.reload();
    return await page.evaluate(() => window.sri.waitForStaticResult());
}

test.describe('browser SRI baseline (no SW)', () => {
    test.beforeEach(async ({ page, swHelper }) => {
        await swHelper.setServerTestParameters({
            intercept: [{ pattern: VICTIM_URL, formula: 'inject' as const, args: VICTIM_BODY }],
        });
        await page.goto('/sri.html');
    });

    test('dynamic <script>: loads when hash matches', async ({ page }) => {
        const r = await page.evaluate((args) => window.sri.insertScriptTag(args), {
            src: VICTIM_URL,
            integrity: VICTIM_HASH,
        });
        expect(r.status).toBe('loaded');
    });

    test('dynamic <script>: errors when hash mismatches', async ({ page }) => {
        const r = await page.evaluate((args) => window.sri.insertScriptTag(args), {
            src: VICTIM_URL,
            integrity: VICTIM_HASH_BAD,
        });
        expect(r.status).toBe('error');
    });

    test('dynamic module: loads when hash matches', async ({ page }) => {
        const r = await page.evaluate((args) => window.sri.insertScriptTag(args), {
            src: VICTIM_URL,
            integrity: VICTIM_HASH,
            type: 'module',
        });
        expect(r.status).toBe('loaded');
    });

    test('dynamic module: errors when hash mismatches', async ({ page }) => {
        const r = await page.evaluate((args) => window.sri.insertScriptTag(args), {
            src: VICTIM_URL,
            integrity: VICTIM_HASH_BAD,
            type: 'module',
        });
        expect(r.status).toBe('error');
    });

    test('preload link alone: loads when preload hash matches', async ({ page }) => {
        const r = await page.evaluate((args) => window.sri.insertPreloadLink(args), {
            src: VICTIM_URL,
            integrity: VICTIM_HASH,
        });
        expect(r.status).toBe('loaded');
    });

    test('preload + consumer script (no consumer integrity): consumer loads when preload hash matches', async ({
        page,
    }) => {
        await page.evaluate((args) => window.sri.insertPreloadLink(args), {
            src: VICTIM_URL,
            integrity: VICTIM_HASH,
        });
        const consumer = await page.evaluate((args) => window.sri.insertScriptTag(args), {
            src: VICTIM_URL,
        });
        expect(consumer.status).toBe('loaded');
    });

    test('preload bad + consumer no integrity: chromium ERRORS (failed preload poisons fetch), firefox LOADS (independent refetch)', async ({
        page,
    }, info) => {
        await page.evaluate((args) => window.sri.insertPreloadLink(args), {
            src: VICTIM_URL,
            integrity: VICTIM_HASH_BAD,
        });
        const consumer = await page.evaluate((args) => window.sri.insertScriptTag(args), {
            src: VICTIM_URL,
        });
        const expected = info.project.name.includes('chromium') ? 'error' : 'loaded';
        expect(consumer.status).toBe(expected);
    });

    test('preload good + consumer bad integrity: consumer BLOCKED (consumer integrity wins over preload)', async ({
        page,
    }) => {
        await page.evaluate((args) => window.sri.insertPreloadLink(args), {
            src: VICTIM_URL,
            integrity: VICTIM_HASH,
        });
        const consumer = await page.evaluate((args) => window.sri.insertScriptTag(args), {
            src: VICTIM_URL,
            integrity: VICTIM_HASH_BAD,
        });
        expect(consumer.status).toBe('error');
    });

    test('preload bad + consumer good integrity: consumer loads via its own fresh fetch', async ({
        page,
    }) => {
        await page.evaluate((args) => window.sri.insertPreloadLink(args), {
            src: VICTIM_URL,
            integrity: VICTIM_HASH_BAD,
        });
        const consumer = await page.evaluate((args) => window.sri.insertScriptTag(args), {
            src: VICTIM_URL,
            integrity: VICTIM_HASH,
        });
        expect(consumer.status).toBe('loaded');
    });

    test('fetch(url, {integrity}): resolves on match', async ({ page }) => {
        const r = await page.evaluate((args) => window.sri.fetchWithIntegrity(args), {
            url: VICTIM_URL,
            integrity: VICTIM_HASH,
        });
        expect(r.status).toBe('resolved');
    });

    test('fetch(url, {integrity}): rejects with TypeError on mismatch', async ({ page }) => {
        const r = await page.evaluate((args) => window.sri.fetchWithIntegrity(args), {
            url: VICTIM_URL,
            integrity: VICTIM_HASH_BAD,
        });
        expect(r.status).toBe('rejected');
        expect(r.errorName).toBe('TypeError');
    });

    test('static <script integrity> (parsed from HTML, no SW): loads when hash matches', async ({
        page,
        swHelper,
    }) => {
        const result = await runStatic(page, swHelper, {
            src: VICTIM_URL,
            integrity: VICTIM_HASH,
            victimBytes: VICTIM_BODY,
        });
        expect(result).toBe('loaded');
    });

    test('static <script integrity> (parsed from HTML, no SW): errors when hash mismatches', async ({
        page,
        swHelper,
    }) => {
        const result = await runStatic(page, swHelper, {
            src: VICTIM_URL,
            integrity: VICTIM_HASH_BAD,
            victimBytes: VICTIM_BODY,
        });
        expect(result).toBe('error');
    });
});

test.describe('dynamic <script> + SW passthrough, clean server', () => {
    test.beforeEach(async ({ page, swHelper }) => {
        await swHelper.setServerTestParameters({
            intercept: [
                { pattern: VICTIM_URL, formula: 'inject' as const, args: VICTIM_BODY },
                { pattern: '/simple-app/sri/', formula: 'inject' as const, args: WRONG_BYTES },
            ],
        });
        await warmSwAndLoad(page);
    });

    test('fetch-request: sw-fetch-error + request shape (destination/mode/integrity propagates) + TypeError from SW inner fetch', async ({
        page,
    }) => {
        const { status, probe } = await loadAndDiagnose(page, 'fetch-request');
        expect.soft(status).toBe('sw-fetch-error');
        expect.soft(probe.request.destination).toBe('script');
        expect.soft(probe.request.mode).toBe('cors');
        expect.soft(probe.request.integrity).toMatch(/^sha256-/);
        expect.soft(probe.response.error?.name).toBe('TypeError');
    });

    test('fetch-victim-url (no integrity): loaded + SW inner fetch succeeded (response.type basic)', async ({
        page,
    }) => {
        const { status, probe } = await loadAndDiagnose(page, 'fetch-victim-url');
        expect.soft(status).toBe('loaded');
        expect.soft(probe.response.type).toBe('basic');
    });

    test('respond-with (bytes=real default): loaded (SW synthesizes matching bytes)', async ({
        page,
    }) => {
        expect((await loadAndDiagnose(page, 'respond-with')).status).toBe('loaded');
    });

    test('respond-with bytes=mutated: browser-sri-error (SW synthesizes non-matching bytes, outer SRI catches)', async ({
        page,
    }) => {
        expect((await loadAndDiagnose(page, 'respond-with', 'bytes=mutated')).status).toBe(
            'browser-sri-error'
        );
    });

    test('fetch-victim-url integrity=bad: sw-fetch-error (SW inner fetch rejects on bad integrity arg)', async ({
        page,
    }) => {
        expect((await loadAndDiagnose(page, 'fetch-victim-url', 'integrity=bad')).status).toBe(
            'sw-fetch-error'
        );
    });

    test('fetch-victim-url integrity=<good>: loaded', async ({ page }) => {
        expect(
            (
                await loadAndDiagnose(
                    page,
                    'fetch-victim-url',
                    'integrity=' + encodeURIComponent(VICTIM_HASH)
                )
            ).status
        ).toBe('loaded');
    });

    test('fetch-request read-body=1: sw-fetch-error (inner fetch rejects, body never read)', async ({
        page,
    }) => {
        expect((await loadAndDiagnose(page, 'fetch-request', 'read-body=1')).status).toBe(
            'sw-fetch-error'
        );
    });

    test('fetch-victim-url integrity=request read-body=1: loaded + body readable (bytes match copied integrity)', async ({
        page,
    }) => {
        const { status, probe } = await loadAndDiagnose(
            page,
            'fetch-victim-url',
            'integrity=request&read-body=1'
        );
        expect.soft(status).toBe('loaded');
        expect.soft(probe.response.body?.length).toBeGreaterThan(0);
    });

    test('respond-with + Integrity response header claiming WRONG hash: loaded (header is ignored, only tag attribute + bytes matter)', async ({
        page,
    }) => {
        // SW synthesizes matching bytes but claims a wrong hash in the header.
        // If the browser honored the header, the script would be blocked.
        expect(
            (
                await loadAndDiagnose(
                    page,
                    'respond-with',
                    'integrity-header=' + encodeURIComponent(VICTIM_HASH_BAD)
                )
            ).status
        ).toBe('loaded');
    });

    test('respond-with bytes=mutated + Integrity response header claiming CORRECT hash: browser-sri-error (header cannot override actual bytes)', async ({
        page,
    }) => {
        // SW synthesizes wrong bytes but claims the correct hash in the header.
        // If the browser trusted the header, the script would load with bad bytes.
        expect(
            (
                await loadAndDiagnose(
                    page,
                    'respond-with',
                    'bytes=mutated&integrity-header=' + encodeURIComponent(VICTIM_HASH)
                )
            ).status
        ).toBe('browser-sri-error');
    });

    test('tag WITHOUT integrity + SW fetch-victim-url integrity=bad: sw-fetch-error (SW-side fetch rejection surfaces as network error)', async ({
        page,
    }) => {
        expect(
            (await loadAndDiagnose(page, 'fetch-victim-url', 'integrity=bad', undefined)).status
        ).toBe('sw-fetch-error');
    });

    test('tag WITHOUT integrity + SW fetch-victim-url integrity=<good>: loaded (SW inner fetch succeeds, bytes flow through)', async ({
        page,
    }) => {
        expect(
            (
                await loadAndDiagnose(
                    page,
                    'fetch-victim-url',
                    'integrity=' + encodeURIComponent(VICTIM_HASH),
                    undefined
                )
            ).status
        ).toBe('loaded');
    });

    test('page fetch(url, {integrity}) → SW respond-with real bytes: resolves (integrity check runs on SW bytes)', async ({
        page,
    }) => {
        // Context 2: page's fetch goes through the SW. SW synthesizes a
        // response with real bytes. Page-side integrity check runs on the
        // bytes the SW returned — same bytes, hash matches, resolves.
        const r = await page.evaluate((args) => window.sri.fetchWithIntegrity(args), {
            url: probeUrl('respond-with'),
            integrity: VICTIM_HASH,
        });
        expect(r.status).toBe('resolved');
    });

    test('page fetch(url, {integrity}) → SW respond-with mutated bytes: rejects (SW cannot bypass page-side integrity)', async ({
        page,
    }) => {
        // Context 2: page's fetch goes through the SW. SW synthesizes a
        // response with mutated bytes. Page-side integrity check sees the
        // mismatch and rejects with TypeError — the SW does NOT get to
        // override the page's declared integrity.
        const r = await page.evaluate((args) => window.sri.fetchWithIntegrity(args), {
            url: probeUrl('respond-with', 'bytes=mutated'),
            integrity: VICTIM_HASH,
        });
        expect(r.status).toBe('rejected');
        expect(r.errorName).toBe('TypeError');
    });
});

test.describe('dynamic preload + SW', () => {
    test.beforeEach(async ({ page, swHelper }) => {
        await swHelper.setServerTestParameters({
            intercept: [
                { pattern: VICTIM_URL, formula: 'inject' as const, args: VICTIM_BODY },
                { pattern: '/simple-app/sri/', formula: 'inject' as const, args: WRONG_BYTES },
            ],
        });
        await warmSwAndLoad(page);
    });

    test('preload fetch-request: SW sees destination="script" and request.integrity propagates', async ({
        page,
    }) => {
        await page.evaluate((args) => window.sri.insertPreloadLink(args), {
            src: probeUrl('fetch-request'),
            integrity: VICTIM_HASH,
        });
        const probe = await probeForMode(page, 'fetch-request');
        expect(probe.request.destination).toBe('script');
        expect(probe.request.integrity).toMatch(/^sha256-/);
    });

    test('preload hits SW respond-with + consumer loads from the preload cache entry', async ({
        page,
    }) => {
        const url = probeUrl('respond-with');
        const preload = await page.evaluate((args) => window.sri.insertPreloadLink(args), {
            src: url,
            integrity: VICTIM_HASH,
        });
        expect(preload.status).toBe('loaded');
        const consumer = await page.evaluate((args) => window.sri.insertScriptTag(args), {
            src: url,
            integrity: VICTIM_HASH,
        });
        expect(consumer.status).toBe('loaded');
    });

    test('preload hits SW fetch-victim-url + mutated server + consumer no integrity: chromium ERRORS, firefox LOADS (divergence persists under SW)', async ({
        page,
        swHelper,
    }, info) => {
        await swHelper.setServerTestParameters({
            intercept: [
                { pattern: VICTIM_URL, formula: 'inject' as const, args: VICTIM_BODY_MUTATED },
            ],
        });
        const url = probeUrl('fetch-victim-url');
        await page.evaluate((args) => window.sri.insertPreloadLink(args), {
            src: url,
            integrity: VICTIM_HASH,
        });
        const consumer = await page.evaluate((args) => window.sri.insertScriptTag(args), {
            src: url,
        });
        const expected = info.project.name.includes('chromium') ? 'error' : 'loaded';
        expect(consumer.status).toBe(expected);
    });

    test('preload passthrough (?sw=passthrough): SW observes-but-ignores, browser does its own fetch, consumer loads', async ({
        page,
    }) => {
        const url = VICTIM_URL + '?sw=passthrough';
        const preload = await page.evaluate((args) => window.sri.insertPreloadLink(args), {
            src: url,
            integrity: VICTIM_HASH,
        });
        expect(preload.status).toBe('loaded');
        const probe = await probeForMode(page, 'passthrough');
        expect(probe.response).toEqual({ passthrough: true });
    });
});

test.describe('dynamic <script> + SW passthrough, server mutates victim bytes', () => {
    test.beforeEach(async ({ page, swHelper }) => {
        await swHelper.setServerTestParameters({
            intercept: [
                {
                    pattern: VICTIM_URL,
                    formula: 'inject' as const,
                    args: VICTIM_BODY_MUTATED,
                },
                { pattern: '/simple-app/sri/', formula: 'inject' as const, args: WRONG_BYTES },
            ],
        });
        await warmSwAndLoad(page);
    });

    test('fetch-victim-url (no integrity): browser-sri-error (SW fetched mutated bytes successfully, outer SRI catches)', async ({
        page,
    }) => {
        const { status, probe } = await loadAndDiagnose(page, 'fetch-victim-url');
        expect.soft(status).toBe('browser-sri-error');
        expect.soft(probe.response.error).toBeUndefined();
        expect.soft(probe.response.status).toBe(200);
    });

    test('fetch-victim-url integrity=<good>: sw-fetch-error + TypeError from SW inner fetch (both engines)', async ({
        page,
    }) => {
        const { status, probe } = await loadAndDiagnose(
            page,
            'fetch-victim-url',
            'integrity=' + encodeURIComponent(VICTIM_HASH)
        );
        expect.soft(status).toBe('sw-fetch-error');
        expect.soft(probe.response.error?.name).toBe('TypeError');
    });

    test('fetch-victim-url integrity=request read-body=1: sw-fetch-error + body not readable (inner fetch rejected)', async ({
        page,
    }) => {
        const { status, probe } = await loadAndDiagnose(
            page,
            'fetch-victim-url',
            'integrity=request&read-body=1'
        );
        expect.soft(status).toBe('sw-fetch-error');
        expect.soft(probe.response.body).toBeUndefined();
        expect.soft(probe.response.error?.name).toBe('TypeError');
    });
});

test.describe('STATIC <script> + SW, clean server — crbug.com/850825 reproduction', () => {
    test.beforeEach(async ({ page, swHelper }) => {
        // Warm SW with just the victim intercept, then add the HTML inject
        // on reload so the static tag parses under SW control.
        await swHelper.setServerTestParameters({
            intercept: [
                { pattern: VICTIM_URL, formula: 'inject' as const, args: VICTIM_BODY },
                { pattern: '/simple-app/sri/', formula: 'inject' as const, args: WRONG_BYTES },
            ],
        });
        await warmSwAndLoad(page);
    });

    const staticOpts = (mode: string, extraQuery = '') => ({
        src: probeUrl(mode, extraQuery),
        integrity: VICTIM_HASH,
        victimBytes: VICTIM_BODY,
    });

    test('static <script integrity>: crbug.com/850825 — chromium strips integrity, firefox preserves; outer SRI blocks both', async ({
        page,
        swHelper,
    }, info) => {
        const outer = await runStatic(page, swHelper, staticOpts('fetch-request'));
        const probe = await probeForMode(page, 'fetch-request');
        expect.soft(outer).toBe('error');
        if (info.project.name.includes('chromium')) {
            expect.soft(probe.request.integrity).toBe('');
            expect.soft(probe.response.error).toBeUndefined();
        } else {
            expect.soft(probe.request.integrity).toMatch(/^sha256-/);
            expect.soft(probe.response.error?.name).toBe('TypeError');
        }
    });

    test('static <link rel=preload integrity>: crbug.com/850825 reaches preload — chromium strips integrity, firefox preserves; outer SRI blocks both', async ({
        page,
        swHelper,
    }, info) => {
        const outer = await runStaticPreload(page, swHelper, staticOpts('fetch-request'));
        const probe = await probeForMode(page, 'fetch-request');
        expect.soft(outer).toBe('error');
        if (info.project.name.includes('chromium')) {
            expect.soft(probe.request.integrity).toBe('');
            expect.soft(probe.response.error).toBeUndefined();
        } else {
            expect.soft(probe.request.integrity).toMatch(/^sha256-/);
            expect.soft(probe.response.error?.name).toBe('TypeError');
        }
    });

    test('fetch-victim-url static: loads (SW rewrote to real victim, bytes match)', async ({
        page,
        swHelper,
    }) => {
        const result = await runStatic(page, swHelper, staticOpts('fetch-victim-url'));
        expect(result).toBe('loaded');
    });
});

test.describe('STATIC <script> + SW, server mutates victim — the body-readable symptom', () => {
    test.beforeEach(async ({ page, swHelper }) => {
        await swHelper.setServerTestParameters({
            intercept: [
                { pattern: VICTIM_URL, formula: 'inject' as const, args: VICTIM_BODY },
                { pattern: '/simple-app/sri/', formula: 'inject' as const, args: WRONG_BYTES },
            ],
        });
        await warmSwAndLoad(page);
    });

    const mutatedOpts = (mode: string, extraQuery = '') => ({
        src: probeUrl(mode, extraQuery),
        integrity: VICTIM_HASH,
        victimBytes: VICTIM_BODY_MUTATED,
    });

    test('static + fetch-victim-url integrity=request read-body=1 + mutation: chromium READS mutated body (crbug symptom), firefox REJECTS before body read', async ({
        page,
        swHelper,
    }, info) => {
        await runStatic(
            page,
            swHelper,
            mutatedOpts('fetch-victim-url', 'integrity=request&read-body=1')
        );
        const p = await probeForMode(page, 'fetch-victim-url');
        if (info.project.name.includes('chromium')) {
            expect(p.response.body?.length).toBeGreaterThan(0);
            expect(p.response.body?.preview).toContain('// modified');
        } else {
            expect(p.response.body).toBeUndefined();
            expect(p.response.error?.name).toBe('TypeError');
        }
    });

    test('fetch-victim-url + mutation: script BLOCKED (browser outer SRI catches)', async ({
        page,
        swHelper,
    }) => {
        const result = await runStatic(page, swHelper, mutatedOpts('fetch-victim-url'));
        expect(result).toBe('error');
    });
});
