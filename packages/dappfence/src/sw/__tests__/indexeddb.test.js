import { describe, it, expect } from 'vitest';
import { createDatabase } from '../storage/indexeddb.js';
import { makeMockIDB, makeMockIDBWithOpenError } from './helpers/mock-idb.js';

const STORE_NAMES = ['manifests', 'activeBlocks', 'settings', 'verificationResults'];
const TEST_CONFIG = {
    name: 'TestDB',
    version: 1,
    schema: Object.fromEntries(STORE_NAMES.map((n) => [n, {}])),
};

describe('createDatabase', () => {
    describe('schema application', () => {
        it('creates every store declared in the schema on first open', async () => {
            const idb = makeMockIDB();
            const db = createDatabase(idb, TEST_CONFIG);
            await db.read(['manifests'], ({ manifests }) => manifests.get('x'));
            for (const name of STORE_NAMES) {
                expect(idb._trace.createdStores).toContain(name);
            }
        });

        it('creates stores missing from a database left by an older schema', async () => {
            // The 0.1.x layout: same database name, one catch-all 'data' store.
            const idb = makeMockIDB({ existing: { version: 1, stores: ['data'] } });
            const db = createDatabase(idb, { ...TEST_CONFIG, version: 2 });
            await db.read(['manifests'], ({ manifests }) => manifests.get('x'));
            for (const name of STORE_NAMES) {
                expect(idb._trace.createdStores).toContain(name);
            }
        });

        it('cannot create stores when the version is not raised past the stored one', async () => {
            // Guards the actual defect: reusing the stored version skips
            // onupgradeneeded, so a renamed store is never created and the
            // first transaction naming it fails.
            const idb = makeMockIDB({ existing: { version: 1, stores: ['data'] } });
            const db = createDatabase(idb, { ...TEST_CONFIG, version: 1 });
            await expect(
                db.read(['manifests'], ({ manifests }) => manifests.get('x'))
            ).rejects.toThrow(/NotFoundError/);
            expect(idb._trace.upgrades).toEqual([]);
        });
    });

    describe('persistent connection', () => {
        it('opens the database only once across many transactions', async () => {
            const idb = makeMockIDB();
            const db = createDatabase(idb, TEST_CONFIG);
            await db.read(['manifests'], ({ manifests }) => manifests.get('a'));
            await db.read(['manifests'], ({ manifests }) => manifests.get('b'));
            await db.write(['settings'], ({ settings }) => settings.put('v', 't'));
            expect(idb._trace.opens).toBe(1);
        });

        it('re-opens after onclose invalidates the cached handle', async () => {
            const idb = makeMockIDB();
            const db = createDatabase(idb, TEST_CONFIG);
            await db.read(['manifests'], ({ manifests }) => manifests.get('a'));
            expect(idb._trace.opens).toBe(1);
            // Browser fires close on the active handle (SW termination / forced close).
            idb._db._fireClose();
            // Next tx: wrapper should see the cached promise is nulled, re-open.
            await db.read(['manifests'], ({ manifests }) => manifests.get('b'));
            expect(idb._trace.opens).toBe(2);
        });

        it('re-opens after onversionchange invalidates the cached handle', async () => {
            const idb = makeMockIDB();
            const db = createDatabase(idb, TEST_CONFIG);
            await db.read(['manifests'], ({ manifests }) => manifests.get('a'));
            expect(idb._trace.opens).toBe(1);
            // Another SW opens the DB at a higher version → versionchange fires.
            idb._db._fireVersionChange();
            await db.read(['manifests'], ({ manifests }) => manifests.get('b'));
            expect(idb._trace.opens).toBe(2);
        });

        it('retries once when a tx throws InvalidStateError mid-flight', async () => {
            const idb = makeMockIDB();
            const db = createDatabase(idb, TEST_CONFIG);
            await db.read(['manifests'], ({ manifests }) => manifests.get('a'));
            expect(idb._trace.opens).toBe(1);
            // Simulate the race: connection is in cache but the handle has gone
            // bad without the wrapper being notified (dbClosed=true, no onclose
            // event dispatched to invalidate the cache). First transaction()
            // call inside runTx throws InvalidStateError; tx() catches, clears
            // the cache, re-opens, re-runs — second attempt succeeds.
            idb._db.close();
            await db.read(['manifests'], ({ manifests }) => manifests.get('b'));
            expect(idb._trace.opens).toBe(2);
        });
    });

    describe('tx shape', () => {
        it('opens a readonly transaction via read()', async () => {
            const idb = makeMockIDB();
            const db = createDatabase(idb, TEST_CONFIG);
            await db.read(['manifests'], async () => {});
            expect(idb._trace.transactions.at(-1).mode).toBe('readonly');
        });

        it('opens a readwrite transaction via write()', async () => {
            const idb = makeMockIDB();
            const db = createDatabase(idb, TEST_CONFIG);
            await db.write(['manifests'], async () => {});
            expect(idb._trace.transactions.at(-1).mode).toBe('readwrite');
        });

        it('scopes the transaction to the listed stores only', async () => {
            const idb = makeMockIDB();
            const db = createDatabase(idb, TEST_CONFIG);
            await db.read(['manifests', 'settings'], async () => {});
            expect(idb._trace.transactions.at(-1).storeNames).toEqual(['manifests', 'settings']);
        });

        it('exposes only the listed stores on the scope', async () => {
            const idb = makeMockIDB();
            const db = createDatabase(idb, TEST_CONFIG);
            await db.read(['manifests'], async (scope) => {
                expect(scope.manifests).toBeDefined();
                expect(scope.settings).toBeUndefined();
                expect(scope.activeBlocks).toBeUndefined();
            });
        });

        it('returns the callback return value', async () => {
            const db = createDatabase(makeMockIDB(), TEST_CONFIG);
            const result = await db.read(['manifests'], async () => 'ok');
            expect(result).toBe('ok');
        });

        it('round-trips a value through put + get on a single store', async () => {
            const db = createDatabase(makeMockIDB(), TEST_CONFIG);
            await db.write(['manifests'], ({ manifests }) => manifests.put({ v: 1 }, 'k'));
            const got = await db.read(['manifests'], ({ manifests }) => manifests.get('k'));
            expect(got).toEqual({ v: 1 });
        });
    });

    describe('error paths', () => {
        it('rejects when idb.open fires onerror', async () => {
            const db = createDatabase(makeMockIDBWithOpenError(), TEST_CONFIG);
            await expect(
                db.read(['manifests'], ({ manifests }) => manifests.get('x'))
            ).rejects.toThrow('IDB open failed');
        });

        it('rejects when store.get throws', async () => {
            const idb = makeMockIDB({
                hooks: {
                    onGet: () => {
                        throw new Error('get failed');
                    },
                },
            });
            const db = createDatabase(idb, TEST_CONFIG);
            await expect(
                db.read(['manifests'], ({ manifests }) => manifests.get('x'))
            ).rejects.toThrow('get failed');
        });

        it('rejects when store.put throws', async () => {
            const idb = makeMockIDB({
                hooks: {
                    onPut: () => {
                        throw new Error('put failed');
                    },
                },
            });
            const db = createDatabase(idb, TEST_CONFIG);
            await expect(
                db.write(['manifests'], ({ manifests }) => manifests.put('v', 'k'))
            ).rejects.toThrow('put failed');
        });
    });

    describe('atomicity', () => {
        // Real IndexedDB auto-commits any transaction that runs out of pending
        // requests. If the callback throws after issuing writes and the wrapper
        // neither commits nor aborts, those writes are kept: a half-applied tx.
        // The wrapper must abort() so the browser rolls them back.

        it('commits and does not abort when the callback succeeds', async () => {
            const idb = makeMockIDB();
            const db = createDatabase(idb, TEST_CONFIG);
            await db.write(['settings'], ({ settings }) => settings.put('v', 'k'));
            const tx = idb._trace.transactions.at(-1);
            expect(tx.committed).toBe(true);
            expect(tx.aborted).toBe(false);
        });

        it('aborts, does not commit, and rethrows when the callback throws after a write', async () => {
            const idb = makeMockIDB();
            const db = createDatabase(idb, TEST_CONFIG);
            const failure = new Error('callback failed mid-tx');
            await expect(
                db.write(['manifests', 'settings'], async ({ manifests, settings }) => {
                    await manifests.put('batch-row', 'b1');
                    await settings.put('stamp-1', 'v1');
                    throw failure;
                })
            ).rejects.toBe(failure);
            const tx = idb._trace.transactions.at(-1);
            expect(tx.aborted).toBe(true);
            expect(tx.committed).toBe(false);
        });

        it('aborts when the callback throws synchronously before any request', async () => {
            const idb = makeMockIDB();
            const db = createDatabase(idb, TEST_CONFIG);
            await expect(
                db.write(['settings'], () => {
                    throw new Error('sync failure');
                })
            ).rejects.toThrow('sync failure');
            expect(idb._trace.transactions.at(-1).aborted).toBe(true);
        });

        it('surfaces the original error and does not retry when abort() itself throws', async () => {
            // abort() on a tx that already finished throws InvalidStateError.
            // If that escaped, tx() would treat it as a closed connection and
            // re-run the callback.
            const idb = makeMockIDB();
            const realTransaction = idb._db.transaction;
            idb._db.transaction = (...args) => {
                const tx = realTransaction(...args);
                tx.abort = () => {
                    const error = new Error('InvalidStateError: transaction has finished');
                    error.name = 'InvalidStateError';
                    throw error;
                };
                return tx;
            };
            const db = createDatabase(idb, TEST_CONFIG);
            const failure = new Error('original failure');
            let calls = 0;
            await expect(
                db.write(['settings'], async ({ settings }) => {
                    calls++;
                    await settings.put('v', 'k');
                    throw failure;
                })
            ).rejects.toBe(failure);
            expect(calls).toBe(1);
        });

        it('does not retry the callback after aborting on a non-InvalidStateError', async () => {
            const idb = makeMockIDB();
            const db = createDatabase(idb, TEST_CONFIG);
            let calls = 0;
            await expect(
                db.write(['settings'], async ({ settings }) => {
                    calls++;
                    await settings.put('v', 'k');
                    throw new Error('boom');
                })
            ).rejects.toThrow('boom');
            expect(calls).toBe(1);
        });
    });
});
