/**
 * Browser capability test, DappFence-independent: how does each browser
 * handle a service worker that does
 *   self.addEventListener('fetch', e => e.respondWith(fetch(e.request)))
 * when the request's URL 302-redirects to a different URL?
 *
 * Reproduction path: /withoutDappfence.html loads assets/sw_register.js which
 * registers assets/sw_app.js — a generic app SW whose default branch
 * (line ~155) is exactly `event.respondWith(fetch(event.request))`. No DappFence
 * code is on the request path.
 *
 * Observed outcomes:
 *   chromium: the SW's fetch follows the 302 internally; the returned Response
 *             carries url=<final> and redirected=true; the browser uses it and
 *             the <script> element fires onload.
 *   firefox:  same Response shape, but Firefox silently discards it because
 *             response.url !== request.url. The <script> element never fires
 *             onload or onerror, and the request doesn't appear in the network
 *             panel. This is the gap that motivates the Response-rebuild in
 *             packages/dappfence/src/sw/fetch-handler.js `applyIntegrityPolicy`.
 *
 * If a future Firefox (or Playwright-bundled Firefox) stops silently dropping
 * the response, the firefox branch below starts failing — signaling us to
 * revisit whether the workaround is still needed.
 */
import { expect, test } from '../sw-fixtures';

test.describe('generic SW pass-through — subresource redirect', () => {
    test('event.respondWith(fetch(request)) + 302 chain: browser-level behavior', async ({
        page,
        swHelper,
        browserName,
    }) => {
        await swHelper.setServerTestParameters({
            intercept: [
                {
                    pattern: '/redirect-to-app.js',
                    formula: 'empty',
                    statusCode: 302,
                },
            ],
            responseHeaders: [
                {
                    match: '/redirect-to-app.js',
                    headers: { Location: '/app.js' },
                },
            ],
        });

        await page.goto('/withoutDappfence.html');
        await swHelper.waitForServiceWorkerActivation();

        const loadResult = await Promise.race([
            page.evaluate(
                () =>
                    new Promise<string>((resolve) => {
                        const s = document.createElement('script');
                        s.src = '/redirect-to-app.js';
                        s.onload = () => resolve('loaded');
                        s.onerror = () => resolve('error');
                        document.head.appendChild(s);
                    })
            ),
            new Promise<string>((resolve) => setTimeout(() => resolve('hang'), 5000)),
        ]);

        if (browserName === 'firefox') {
            // Document the gap: Firefox drops the SW-returned redirected
            // response silently. Neither onload nor onerror fires.
            expect(loadResult).toBe('hang');
        } else {
            expect(loadResult).toBe('loaded');
        }
    });
});
