/**
 * Firefox regression tripwire: SW console-message capture across an idle
 * eviction + same-page reload. Mirrors the failure mode of
 * sw-destination-safety / sw-child-fetch under parallel load, where the SW
 * dies between activation and reload and its wake-for-fetch is invisible to
 * the debugger.
 *
 * Reproduction:
 *   1. Install sw_app.js from /withoutDappfence.html. The page is now
 *      controlled by the SW.
 *   2. Hold the page open and idle (no SW activity) for longer than
 *      Firefox's SW idle timeout (~30s, dom.serviceWorkers.idle_timeout).
 *      The worker thread is terminated and target-destroyed-form fires —
 *      even though the registration is still active and the page is still
 *      open.
 *   3. page.reload(). The reload dispatches fetch events to the SW. Firefox
 *      spins up a fresh worker thread to serve them.
 *   4. The test expects the fetch-listener console message via the normal
 *      fixture API.
 *
 * Expected failure mode (no fix):
 *   On same-page reload, Firefox does NOT automatically emit a new
 *   target-available-form in time for the first fetch. The SW runs with no
 *   debugger target attached; its consoleAPICall packets have no destination.
 *   waitForServiceWorkerMessage times out.
 *
 * Expected success mode (eager re-attach):
 *   On target-destroyed-form, the monitor immediately sends {type:'start'}
 *   to the ServiceWorkerRegistrationActor. Gecko creates a new
 *   WorkerTargetActor + consoleActor BEFORE the SW handles the reload's
 *   fetch events — message is captured.
 *
 * Firefox-only; the gap does not exist on Chromium.
 */
import { expect, test } from '../sw-fixtures';

// Firefox SW idle timeout is ~30s (dom.serviceWorkers.idle_timeout defaults
// to 30000 ms). 40s holds give Firefox enough time to tear down the thread
// even when the SW has some lingering internal activity after activation.
const DARK_PERIOD_MS = 40_000;
const MESSAGE_WAIT_MS = 20_000;

test.describe('firefox SW re-attach after dark period', () => {
    test('SW console messages survive idle eviction + reload', async ({
        page,
        swHelper,
        browserName,
    }) => {
        test.skip(browserName !== 'firefox', 'Firefox-specific debugger-target gap');
        test.setTimeout(DARK_PERIOD_MS + MESSAGE_WAIT_MS + 30_000);

        await page.goto('/withoutDappfence.html');
        await swHelper.waitForServiceWorkerActivation();

        // Hold the page open and idle. The SW's WorkerPrivate idle timer
        // expires because no fetch/message/push events are in flight.
        // target-destroyed-form fires; the registration remains active.
        await page.waitForTimeout(DARK_PERIOD_MS);

        // Arm the message resolver BEFORE the wake-triggering reload, so a
        // slow attach can't race us.
        const swMsg = swHelper.waitForServiceWorkerMessage('DESTINATION_CHECK: fetch listener');

        // Wake the SW via same-page reload. The reload dispatches a fetch
        // for the top-level document; the SW's fetch handler logs the
        // destination. If the debugger target isn't bound by the time the
        // handler runs, the message is lost.
        await page.reload();

        const { msg } = await Promise.race([
            swMsg,
            new Promise<never>((_, reject) =>
                setTimeout(
                    () => reject(new Error(`timed out after ${MESSAGE_WAIT_MS}ms`)),
                    MESSAGE_WAIT_MS
                )
            ),
        ]);
        expect(msg.text()).toContain('DESTINATION_CHECK: fetch listener');
    });
});
