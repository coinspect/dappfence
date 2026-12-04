import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createManifestLoader, normalizeManifestData } from '../manifest/manifest-loader.js';
import { VERIFICATION_STATUS, ASSET_TYPE } from '../../core/constants.js';

vi.mock('../manifest/verification.js', () => ({
    toPathname: () => '/manifest.json',
    verifyManifestSignature: vi.fn(),
}));

import { verifyManifestSignature } from '../manifest/verification.js';

const MANIFEST_URL = 'https://example.com/manifest.json';
const VALID_PAYLOAD = { files: { '/app.js': 'sha256-abc' }, mode: 'protected' };

function makeConfig(overrides = {}) {
    return {
        manifestUrl: MANIFEST_URL,
        manifestSignatureType: 'secp256k1',
        manifestSignatureIdentity: '0xABCDEF',
        ...overrides,
    };
}

function makeOkResponse(json) {
    return { ok: true, status: 200, json: () => Promise.resolve(json) };
}

function makeSwContext({
    fetchResult = makeOkResponse({ pay: VALID_PAYLOAD, sig: 'sig' }),
    clients = [],
} = {}) {
    return {
        getLocationHref: () => 'https://example.com/sw.js',
        fetch: vi.fn(() => Promise.resolve(fetchResult)),
        matchAllClients: vi.fn(() => Promise.resolve(clients)),
    };
}

function makeAppStore() {
    return {
        trustedManifestStore: {
            addLatest: vi.fn(() => Promise.resolve()),
            getLatest: vi.fn(() => Promise.resolve(undefined)),
            getAll: vi.fn(() => Promise.resolve([])),
        },
    };
}

function makeLoader({ config, swContext, appStore } = {}) {
    return createManifestLoader({
        config: config ?? makeConfig(),
        swContext: swContext ?? makeSwContext(),
        appStore: appStore ?? makeAppStore(),
    });
}

describe('fetchAndStoreManifest', () => {
    beforeEach(() => vi.clearAllMocks());

    describe('config validation', () => {
        it('returns MANIFEST_UNTRUSTED with CONFIG_ERROR reason when manifestUrl is missing', async () => {
            const result = await makeLoader({
                config: makeConfig({ manifestUrl: null }),
            }).fetchAndStoreManifest();
            expect(result.status).toBe(VERIFICATION_STATUS.MANIFEST_UNTRUSTED);
            expect(result.reason).toBe('CONFIG_ERROR');
            expect(result.assetType).toBe(ASSET_TYPE.MANIFEST);
        });

        it('returns MANIFEST_UNTRUSTED with CONFIG_ERROR reason when manifestSignatureType is missing', async () => {
            const result = await makeLoader({
                config: makeConfig({ manifestSignatureType: null }),
            }).fetchAndStoreManifest();
            expect(result.status).toBe(VERIFICATION_STATUS.MANIFEST_UNTRUSTED);
            expect(result.reason).toBe('CONFIG_ERROR');
        });

        it('returns MANIFEST_UNTRUSTED with CONFIG_ERROR reason when manifestSignatureIdentity is missing', async () => {
            const result = await makeLoader({
                config: makeConfig({ manifestSignatureIdentity: null }),
            }).fetchAndStoreManifest();
            expect(result.status).toBe(VERIFICATION_STATUS.MANIFEST_UNTRUSTED);
            expect(result.reason).toBe('CONFIG_ERROR');
        });
    });

    describe('fetch errors', () => {
        it('returns MANIFEST_UNTRUSTED with MANIFEST_FETCH_BAD_STATUS reason when response is not ok', async () => {
            const swContext = makeSwContext({
                fetchResult: { ok: false, status: 404, statusText: 'Not Found' },
            });
            const result = await makeLoader({ swContext }).fetchAndStoreManifest();
            expect(result.status).toBe(VERIFICATION_STATUS.MANIFEST_UNTRUSTED);
            expect(result.reason).toBe('MANIFEST_FETCH_BAD_STATUS');
            expect(result.fileKey).toBe('/manifest.json');
        });

        it('returns MANIFEST_UNTRUSTED with MANIFEST_FETCH_BAD_STATUS reason when response is null', async () => {
            const swContext = makeSwContext({ fetchResult: null });
            const result = await makeLoader({ swContext }).fetchAndStoreManifest();
            expect(result.status).toBe(VERIFICATION_STATUS.MANIFEST_UNTRUSTED);
            expect(result.reason).toBe('MANIFEST_FETCH_BAD_STATUS');
            expect(result.fileKey).toBe('/manifest.json');
        });

        it('returns MANIFEST_UNTRUSTED with MANIFEST_FETCH_EXCEPTION reason when fetch throws', async () => {
            const swContext = makeSwContext();
            swContext.fetch.mockRejectedValue(new Error('network error'));
            const result = await makeLoader({ swContext }).fetchAndStoreManifest();
            expect(result.status).toBe(VERIFICATION_STATUS.MANIFEST_UNTRUSTED);
            expect(result.reason).toBe('MANIFEST_FETCH_EXCEPTION');
            expect(result.fileKey).toBe('/manifest.json');
        });

        it('fetches with no-cache and dappfence header', async () => {
            verifyManifestSignature.mockReturnValue({
                status: VERIFICATION_STATUS.MATCH,
                payload: VALID_PAYLOAD,
            });
            const swContext = makeSwContext();
            await makeLoader({ swContext }).fetchAndStoreManifest();
            expect(swContext.fetch).toHaveBeenCalledWith(
                MANIFEST_URL,
                expect.objectContaining({
                    cache: 'no-cache',
                    headers: expect.objectContaining({ 'x-dappfence': 'manifest-load' }),
                })
            );
        });
    });

    describe('signature verification', () => {
        it('returns violation enriched with assetType and fileKey when signature is a mismatch', async () => {
            verifyManifestSignature.mockReturnValue({
                status: VERIFICATION_STATUS.MANIFEST_UNTRUSTED,
                reason: 'SIGNATURE_MISMATCH',
                expectedHashes: ['addr-expected'],
                actualHash: 'addr-got',
            });
            const result = await makeLoader().fetchAndStoreManifest();
            expect(result.status).toBe(VERIFICATION_STATUS.MANIFEST_UNTRUSTED);
            expect(result.reason).toBe('SIGNATURE_MISMATCH');
            expect(result.assetType).toBe(ASSET_TYPE.MANIFEST);
            expect(result.fileKey).toBe('/manifest.json');
        });

        it('returns MANIFEST_UNTRUSTED violation with assetType and fileKey when signature type is unknown', async () => {
            verifyManifestSignature.mockReturnValue({
                status: VERIFICATION_STATUS.MANIFEST_UNTRUSTED,
                reason: 'UNSUPPORTED_SIGNATURE',
            });
            const result = await makeLoader().fetchAndStoreManifest();
            expect(result.status).toBe(VERIFICATION_STATUS.MANIFEST_UNTRUSTED);
            expect(result.reason).toBe('UNSUPPORTED_SIGNATURE');
            expect(result.assetType).toBe(ASSET_TYPE.MANIFEST);
            expect(result.fileKey).toBe('/manifest.json');
        });

        it('derives appVersion from the signed payload and hands the triple to the store', async () => {
            verifyManifestSignature.mockReturnValue({
                status: VERIFICATION_STATUS.MATCH,
                payload: VALID_PAYLOAD,
            });
            const appStore = makeAppStore();
            const result = await makeLoader({ appStore }).fetchAndStoreManifest();
            expect(result.status).toBe(VERIFICATION_STATUS.MATCH);
            expect(result.appVersion).toMatch(/^sha256-[A-Za-z0-9+/]{43}=$/);
            expect(appStore.trustedManifestStore.addLatest).toHaveBeenCalledWith({
                appVersion: result.appVersion,
                signedEnvelope: { pay: VALID_PAYLOAD, sig: 'sig' },
                manifest: normalizeManifestData(VALID_PAYLOAD),
            });
        });
    });

    describe('single-flight deduplication', () => {
        it('issues only one fetch for concurrent calls', async () => {
            verifyManifestSignature.mockReturnValue({
                status: VERIFICATION_STATUS.MATCH,
                payload: VALID_PAYLOAD,
            });
            const swContext = makeSwContext();
            const loader = makeLoader({ swContext });
            await Promise.all([loader.fetchAndStoreManifest(), loader.fetchAndStoreManifest()]);
            expect(swContext.fetch).toHaveBeenCalledTimes(1);
        });

        it('issues a new fetch after the previous in-flight call settles', async () => {
            verifyManifestSignature.mockReturnValue({
                status: VERIFICATION_STATUS.MATCH,
                payload: VALID_PAYLOAD,
            });
            const swContext = makeSwContext();
            const loader = makeLoader({ swContext });
            await loader.fetchAndStoreManifest();
            await loader.fetchAndStoreManifest();
            expect(swContext.fetch).toHaveBeenCalledTimes(2);
        });
    });
});

describe('resolveLatest', () => {
    beforeEach(() => vi.clearAllMocks());

    it('returns cached manifest without fetching when store has one', async () => {
        const cached = { appVersion: 'v-cache', manifest: normalizeManifestData(VALID_PAYLOAD) };
        const appStore = makeAppStore();
        appStore.trustedManifestStore.getLatest.mockResolvedValue(cached);
        const swContext = makeSwContext();
        const result = await makeLoader({ appStore, swContext }).resolveLatest();
        expect(result).toBe(cached);
        expect(swContext.fetch).not.toHaveBeenCalled();
    });

    it('falls back to fetch when store is empty', async () => {
        verifyManifestSignature.mockReturnValue({
            status: VERIFICATION_STATUS.MATCH,
            payload: VALID_PAYLOAD,
        });
        const swContext = makeSwContext();
        const result = await makeLoader({ swContext }).resolveLatest();
        expect(swContext.fetch).toHaveBeenCalledTimes(1);
        expect(result.status).toBe(VERIFICATION_STATUS.MATCH);
    });
});

describe('normalizeManifestData', () => {
    it('accepts enhanced format and returns files as array of hashes', () => {
        const result = normalizeManifestData({
            files: { '/app.js': 'sha256-abc' },
            mode: 'protected',
        });
        expect(result.files).toEqual({ '/app.js': ['sha256-abc'] });
        expect(result.mode).toBe('protected');
        expect(result.pathRules).toEqual([]);
    });

    it('preserves array hashes as-is', () => {
        const result = normalizeManifestData({
            files: { '/cdn.js': ['sha256-a', 'sha256-b'] },
        });
        expect(result.files['/cdn.js']).toEqual(['sha256-a', 'sha256-b']);
    });

    it('accepts { hash } object form', () => {
        const result = normalizeManifestData({
            files: { '/a.js': { hash: 'sha256-x' } },
        });
        expect(result.files['/a.js']).toEqual(['sha256-x']);
    });

    it('accepts legacy flat map when there is no `files` key', () => {
        const result = normalizeManifestData({ '/a.js': 'sha256-a', '/b.js': 'sha256-b' });
        expect(result.files).toEqual({ '/a.js': ['sha256-a'], '/b.js': ['sha256-b'] });
    });

    it('defaults mode to REPORTING when absent', () => {
        const result = normalizeManifestData({ files: {} });
        expect(result.mode).toBe('reporting');
    });

    it('preserves pathRules', () => {
        const rules = [{ type: 'directory-index' }];
        const result = normalizeManifestData({ files: {}, pathRules: rules });
        expect(result.pathRules).toEqual(rules);
    });

    it('drops pathRules with unknown type', () => {
        const rules = [{ type: 'directory-index' }, { type: 'bogus-type' }];
        const result = normalizeManifestData({ files: {}, pathRules: rules });
        expect(result.pathRules).toEqual([{ type: 'directory-index' }]);
    });

    it('drops contentRules with unknown action.type', () => {
        const rules = [
            { condition: {}, action: { type: 'verify' } },
            { condition: {}, action: { type: 'bogus-action' } },
        ];
        const result = normalizeManifestData({ files: {}, contentRules: rules });
        expect(result.contentRules).toEqual([{ condition: {}, action: { type: 'verify' } }]);
    });

    it('falls back to REPORTING on unknown mode (permissive)', () => {
        const result = normalizeManifestData({ files: {}, mode: 'PROTECTED' });
        expect(result.mode).toBe('reporting');
    });

    it('falls back to REPORTING when mode is missing', () => {
        const result = normalizeManifestData({ files: {} });
        expect(result.mode).toBe('reporting');
    });

    it('returns a safe empty shape for non-objects', () => {
        expect(normalizeManifestData(42)).toEqual(
            expect.objectContaining({ files: {}, pathRules: [], mode: 'reporting' })
        );
        expect(normalizeManifestData(undefined)).toEqual(
            expect.objectContaining({ files: {}, pathRules: [], mode: 'reporting' })
        );
    });

    describe('redirects', () => {
        it('defaults to empty array when absent or non-array', () => {
            expect(normalizeManifestData({ files: {} }).redirects).toEqual([]);
            expect(normalizeManifestData({ files: {}, redirects: 'bogus' }).redirects).toEqual([]);
            expect(normalizeManifestData({ files: {}, redirects: null }).redirects).toEqual([]);
        });

        it('passes through well-formed entries', () => {
            const result = normalizeManifestData({
                files: {},
                redirects: [{ from: '/a', to: '/b', status: 302 }],
            });
            expect(result.redirects).toEqual([{ from: '/a', to: '/b', status: 302 }]);
        });

        it('preserves undefined status (caller defaults later)', () => {
            const result = normalizeManifestData({
                files: {},
                redirects: [{ from: '/a', to: '/b' }],
            });
            expect(result.redirects).toEqual([{ from: '/a', to: '/b', status: undefined }]);
        });

        it('drops entries with bad shape (non-string from/to, array to, empty to)', () => {
            const result = normalizeManifestData({
                files: {},
                redirects: [
                    null,
                    { from: 1, to: '/b' },
                    { from: '/a', to: ['/b'] },
                    { from: '/a', to: '' },
                    { from: '/good', to: '/dest' },
                ],
            });
            expect(result.redirects).toEqual([{ from: '/good', to: '/dest', status: undefined }]);
        });

        it('rejects javascript: and data: schemes in to', () => {
            const result = normalizeManifestData({
                files: {},
                redirects: [
                    { from: '/x', to: 'javascript:alert(1)' },
                    { from: '/y', to: 'data:text/html,evil' },
                    { from: '/z', to: 'JavaScript:alert(1)' },
                    { from: '/ok', to: '/safe' },
                ],
            });
            expect(result.redirects).toEqual([{ from: '/ok', to: '/safe', status: undefined }]);
        });

        it('rejects self-loops', () => {
            const result = normalizeManifestData({
                files: {},
                redirects: [{ from: '/loop', to: '/loop' }],
            });
            expect(result.redirects).toEqual([]);
        });

        it('rejects duplicate from (keeps the first)', () => {
            const result = normalizeManifestData({
                files: {},
                redirects: [
                    { from: '/dup', to: '/first' },
                    { from: '/dup', to: '/second' },
                ],
            });
            expect(result.redirects).toEqual([{ from: '/dup', to: '/first', status: undefined }]);
        });

        it('rejects non-integer status', () => {
            const result = normalizeManifestData({
                files: {},
                redirects: [{ from: '/a', to: '/b', status: '302' }],
            });
            expect(result.redirects).toEqual([]);
        });
    });
});

describe('normalizeManifestData — messages', () => {
    it('keeps valid overrides and drops the rest', () => {
        const { messages } = normalizeManifestData({
            files: {},
            messages: {
                es: { 'emergency.title': 'Acción requerida', 'not.a.key': 'x' },
                'bad tag': { 'emergency.title': 'x' },
            },
        });
        expect(messages).toEqual({ es: { 'emergency.title': 'Acción requerida' } });
    });

    it('defaults to no overrides', () => {
        expect(normalizeManifestData({ files: {} }).messages).toEqual({});
    });
});
