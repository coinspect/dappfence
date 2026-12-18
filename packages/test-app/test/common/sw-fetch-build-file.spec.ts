/**
 * Build files requested with fetch() are verified like scripts. This is how apps load
 * WebAssembly (fetch + WebAssembly.instantiate), so a swapped module must be blocked.
 * /utils.js stands in for a .wasm: what matters is the request, a fetch() with no destination.
 */
import { expect, test } from '../sw-fixtures';

test.describe('fetch() of a build file', () => {
    test.beforeEach(async ({ page, swHelper }, testInfo) => {
        await page.goto('/');
        const swCapture = testInfo.project.name.startsWith('simple-app-sw-capture');
        const serviceWorkers = await swHelper.waitForServiceWorkers(swCapture ? 2 : 1);
        if (swCapture) {
            await serviceWorkers[0].waitUntilClosed();
        }
        await swHelper.waitForServiceWorkerActivation();
        await page.reload();
        await expect(page).toHaveTitle('DappFence - Manifest Mode Example');
    });

    test('an unmodified build file is served', async ({ page }) => {
        const status = await page.evaluate(async () => (await fetch('/utils.js')).status);
        expect(status).toBe(200);
        await expect(page).toHaveTitle('DappFence - Manifest Mode Example');
    });

    test('a modified build file is blocked', async ({ page, swHelper }) => {
        await swHelper.interceptAndModifyPageContent({ pattern: '**/utils.js' });

        await page.evaluate(() => fetch('/utils.js').catch(() => {}));
        await page.waitForURL(/.*\/sw-api/);
        await expect(page.getByText('Security Warning')).toBeVisible();
    });
});
