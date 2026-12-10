/**
 * End-to-end tests for the `spa-fallback` pathRule. The host's catch-all rewrite
 * (`/* → /spa-fallback.html`) is simulated with a `remap` intercept.
 */
import { expect, test } from '../sw-fixtures';

const ROUTE = '/token/56-0xabc';

test.describe('spa-fallback pathRule (catch-all rewrite to the fallback page)', () => {
    test.beforeEach(async ({ page, swHelper }, testInfo) => {
        await page.goto('/spa-fallback.html');
        await expect(page).toHaveTitle('DappFence - Manifest Mode Example');
        const swCapture = testInfo.project.name.startsWith('simple-app-sw-capture');
        const serviceWorkers = await swHelper.waitForServiceWorkers(swCapture ? 2 : 1);
        if (swCapture) {
            await serviceWorkers[0].waitUntilClosed();
        }
        const swScriptUrl = await swHelper.waitForServiceWorkerActivation();
        expect(new URL(swScriptUrl).searchParams.get('manifestUrl')).toBe(
            'spa-fallback-manifest.json'
        );
        await page.reload();
    });

    test('a client-side route answered with the fallback page loads', async ({
        page,
        swHelper,
    }) => {
        await swHelper.interceptAndModifyPageContent({
            pattern: `**${ROUTE}`,
            formula: 'remap',
            args: { file: 'spa-fallback.html' },
        });

        await page.goto(ROUTE);

        await expect(page).toHaveURL(new RegExp(`${ROUTE}$`));
        await expect(page).toHaveTitle('DappFence - Manifest Mode Example');

        await page.goto('/spa-fallback.html');
        await expect(page).toHaveTitle('DappFence - Manifest Mode Example');
    });

    test('a client-side route answered with a tampered fallback page is blocked', async ({
        page,
        swHelper,
    }) => {
        await swHelper.interceptAndModifyPageContent({
            pattern: `**${ROUTE}`,
            formula: 'remap',
            args: { file: 'spa-fallback.html', inject: '<script>evil()</script>' },
        });

        await page.goto(ROUTE).catch(() => {}); // ERR_ABORTED or resolve, both fine
        await page.waitForURL(/.*\/sw-api/);
        await expect(page.getByText('Security Warning')).toBeVisible();
    });

    test('an unknown script answered with the fallback page is still blocked', async ({
        page,
        swHelper,
    }) => {
        await swHelper.interceptAndModifyPageContent({
            pattern: '**/assets/missing-chunk.js',
            formula: 'remap',
            args: { file: 'spa-fallback.html' },
        });

        await page.evaluate(() => {
            const s = document.createElement('script');
            s.src = '/assets/missing-chunk.js';
            document.head.appendChild(s);
        });
        await page.waitForURL(/.*\/sw-api/);
        await expect(page.getByText('Security Warning')).toBeVisible();
    });
});
