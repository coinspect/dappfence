import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createStreamDriver } from '../telemetry/stream-driver.js';
import { SYNC_TAG_TELEMETRY } from '../../core/constants.js';
import { createLogger } from '../../core/logger.js';

// The driver waits TICK_MS (500ms) before each tryToSend, so each cycle here
// takes about half a second per scripted result.
const CYCLE_TIMEOUT_MS = 10_000;

const logger = createLogger();

/**
 * Driver over a scripted stream. `results` is the sequence tryToSend returns;
 * each 'sent' / 'send-failed' also commits, so backoff state behaves as in a
 * real stream.
 */
function createHarness({ results, registerSync = vi.fn(async () => {}) }) {
    let retry;
    const telemetryBatchesStore = {
        getRetryStateForStream: async () => retry,
        withRetryTxForStream: async (_name, fn) =>
            fn({
                telemetryBatches: { get: async () => undefined, put: async () => {} },
                retry: {
                    get: async () => retry,
                    put: async (val) => {
                        retry = val;
                    },
                },
            }),
    };
    const queue = [...results];
    const tryToSend = vi.fn(async (commitWhenDone) => {
        const result = queue.shift() ?? 'done';
        if (result === 'sent' || result === 'send-failed') {
            await commitWhenDone(result === 'sent');
        }
        return result;
    });
    const swContext = { registerSync };
    const driver = createStreamDriver({
        name: 'test',
        swContext,
        taskManager: { run: async (fn) => fn() },
        telemetryBatchesStore,
        canRun: async () => true,
        init: async () => {},
        tryToSend,
    });
    return { driver, swContext, tryToSend };
}

/**
 * Wait for an in-flight regular cycle to finish. scheduleSyncSend first awaits
 * the pending cycle; the sync cycle it then runs finds the script exhausted
 * ('done') and never registers, so it does not affect the assertions.
 */
async function settle(driver) {
    await driver.scheduleSyncSend();
}

describe('stream driver: Background Sync registration', () => {
    beforeEach(() => {
        logger.getPendingLogs();
    });

    it(
        'does not register a sync when the cycle succeeds',
        async () => {
            const { driver, swContext, tryToSend } = createHarness({ results: ['sent', 'done'] });
            driver.scheduleSend();
            await settle(driver);
            expect(tryToSend).toHaveBeenCalled();
            expect(swContext.registerSync).not.toHaveBeenCalled();
        },
        CYCLE_TIMEOUT_MS
    );

    it(
        'registers a sync once after a regular cycle fails',
        async () => {
            const { driver, swContext } = createHarness({ results: ['send-failed'] });
            driver.scheduleSend();
            await settle(driver);
            expect(swContext.registerSync).toHaveBeenCalledTimes(1);
            expect(swContext.registerSync).toHaveBeenCalledWith(SYNC_TAG_TELEMETRY);
        },
        CYCLE_TIMEOUT_MS
    );

    it(
        'never registers from a sync attempt, so a firing sync cannot re-fire itself',
        async () => {
            // Success and failure both: neither may call register() while the
            // sync event is firing. A failure is reported by stillPending, and
            // reportOnSync turns that into a rejected waitUntil instead.
            for (const results of [['sent', 'done'], ['send-failed']]) {
                const { driver, swContext } = createHarness({ results });
                const stillPending = await driver.scheduleSyncSend();
                expect(stillPending).toBe(results[0] === 'send-failed');
                expect(swContext.registerSync).not.toHaveBeenCalled();
            }
        },
        CYCLE_TIMEOUT_MS
    );

    it(
        'keeps a registerSync failure out of the telemetry log buffer',
        async () => {
            // Firefox and Safari have no Background Sync: registerSync throws.
            const registerSync = vi.fn(async () => {
                throw new Error('Background Sync API not available in this browser');
            });
            const { driver } = createHarness({ results: ['send-failed'], registerSync });
            driver.scheduleSend();
            await settle(driver);
            expect(registerSync).toHaveBeenCalled();

            const shipped = logger
                .getPendingLogs()
                .filter((entry) => String(entry.args[0]).includes('sync.register failed'));
            expect(shipped).toEqual([]);
        },
        CYCLE_TIMEOUT_MS
    );
});
