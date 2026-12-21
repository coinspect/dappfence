/**
 * File Verifier — hosts both basic (hash-compare) and security (rule engine
 * + action pipeline + CSP) verifier factories, sharing the same orchestration:
 * manifest escalation across pinned, cached, and freshly-fetched manifests.
 *
 * Manifest escalation (FILE_UNTRUSTED / ERROR):
 *   1. pinned manifest (sub-resources only; navigations skip to step 2)
 *   2. latestManifest (caller-supplied, IndexedDB cache)
 *   3. getManifestHistory — stored historic manifests, newest-first
 *   4. fetchAndStoreManifest — force network fetch (terminal)
 *
 * Any other result (MATCH, SKIPPED, REWRITE, DENIED_BY_RULE, CSP_PROTECTED)
 * stops escalation immediately — see manifestDecidedAbout().
 *
 * Pinned clients escalate on sub-resource failure so a legitimate deploy that
 * changes a sub-resource (and whose fresh signed manifest covers it) is not
 * misreported as a violation. The pin updates to the manifest that decides.
 */

import {
    ASSET_TYPE,
    CONTENT_ACTION_TYPE,
    enforcesCsp,
    isExecutableDestination,
    VERIFICATION_STATUS,
} from '../../core/constants.js';
import { collectContentRuleActions, resolveManifestKey } from './rules.js';
import { isFeatureEnabled } from '../../core/utils.js';
import { toPathname } from './verification.js';
import { buildCspHeader } from './csp.js';
import { createLogger } from '../../core/logger.js';
import { makeResponseWrapper } from './html/response-wrapper.js';
import { handleTransform } from './html/transforms.js';

const logger = createLogger();

// Statuses that mean "this manifest version couldn't cover this file" or
// "this manifest is broken" — escalate to a newer or historic version.
// Any other outcome is a real policy decision that must not be bypassed.
// null means tryManifest skipped the manifest entirely; keep escalating.
const ESCALATE_STATUSES = new Set([
    VERIFICATION_STATUS.NOT_LISTED,
    VERIFICATION_STATUS.FILE_UNTRUSTED,
    VERIFICATION_STATUS.ERROR,
]);
const manifestDecidedAbout = (result) => result !== null && !ESCALATE_STATUSES.has(result.status);

// 300 Multiple Choices, 304 Not Modified, 305 Use Proxy, 306 unused are 3xx
// but not redirects — they fall through to the normal verification pipeline.
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const isRedirectStatus = (status) => REDIRECT_STATUSES.has(status);

const ACTION_HANDLERS = {
    [CONTENT_ACTION_TYPE.ALLOW]: async (fileKey) => {
        logger.log(`⏭️  Skipping (allow): ${fileKey}`);
        return { status: VERIFICATION_STATUS.SKIPPED };
    },
    [CONTENT_ACTION_TYPE.DENY]: async (fileKey) => {
        logger.log(`❌ Denied by rule: ${fileKey}`);
        return { status: VERIFICATION_STATUS.DENIED_BY_RULE };
    },
    [CONTENT_ACTION_TYPE.REWRITE]: async (fileKey) => {
        logger.log(`↩️  Rewriting by rule: ${fileKey}`);
        return { status: VERIFICATION_STATUS.REWRITE };
    },
    [CONTENT_ACTION_TYPE.TRANSFORM]: handleTransform,
    [CONTENT_ACTION_TYPE.CSP]: async (fileKey) => {
        logger.log(`⏭️  CSP-only (skip verify): ${fileKey}`);
        return { status: VERIFICATION_STATUS.CSP_PROTECTED };
    },
    [CONTENT_ACTION_TYPE.VERIFY]: async (fileKey, response, manifestInfo) => {
        const { appVersion, manifest } = manifestInfo;
        const expectedHashes = manifest.files[fileKey] ?? [];
        if (expectedHashes.length === 0) {
            logger.log(`Using manifest ${appVersion} for ${fileKey} not listed`);
            return {
                status: VERIFICATION_STATUS.NOT_LISTED,
                keepTryingActions: true,
            };
        }
        const hash = await response.calculateBodyHash();
        if (hash.status) {
            return hash;
        }
        const actualHash = hash.value;
        logger.log(
            `Using manifest ${appVersion} for ${fileKey} hash ${actualHash} expected: ${expectedHashes.join(', ')}`
        );
        if (expectedHashes.includes(actualHash)) {
            return { status: VERIFICATION_STATUS.MATCH, expectedHashes, actualHash };
        }
        return {
            status: VERIFICATION_STATUS.FILE_UNTRUSTED,
            reason: 'HASH_MISMATCH',
            keepTryingActions: true,
            expectedHashes,
            actualHash,
        };
    },
};

/**
 * @param {object} deps
 * @param {object} deps.swContext
 * @param {object} deps.config
 * @param {object} manifestLoader
 * @param {object} strategy
 * @param {Function} strategy.verifyAgainstManifest - (req, response, manifestInfo, locationHref) → result
 * @param {Function} strategy.isAllowed - (req, locationHref, manifest) → boolean
 */
export const createVerifier = (
    { swContext, config },
    manifestLoader,
    { verifyAgainstManifest, isAllowed }
) => {
    const { storeManifestFromResponse, fetchAndStoreManifest, getManifestHistory } = manifestLoader;
    const locationHref = swContext.getLocationHref();
    const locationOrigin = new URL(locationHref).origin;
    const manifestFileKey = config.manifestUrl
        ? toPathname(config.manifestUrl, locationHref)
        : null;
    const clientIdXManifest = new Map();

    const pinClient = (clientId, manifestInfo) => {
        if (!clientId) {
            return;
        }
        clientIdXManifest.set(clientId, manifestInfo);
        swContext
            .matchAllClients()
            .then((activeClients) => {
                const activeIds = new Set(activeClients.map((c) => c.id));
                for (const id of clientIdXManifest.keys()) {
                    if (!activeIds.has(id)) {
                        clientIdXManifest.delete(id);
                    }
                }
            })
            .catch((err) => {
                logger.error('Error pruning stale clients:', err);
            });
    };

    const shouldSkipVerification = (req, response) => {
        const { destination } = req;
        logger.log(
            `shouldSkipVerification ${req.url} ${req.method} destination=${destination} response.ok=${response?.ok} response.type=${response?.type} response.status=${response?.status}`
        );
        /**
         * @param {import('../../core/constants.js').SkippedReason} reason
         */
        const skip = (reason) => {
            logger.log(`⏭️ Skipping: ${reason} ${req.url}`);
            return { status: VERIFICATION_STATUS.SKIPPED, reason };
        };

        const isPostNavigation = req.method === 'POST' && req.mode === 'navigate';
        if (req.method !== 'GET' && !isPostNavigation) {
            return skip('UNSUPPORTED_METHOD');
        }
        if (!destination) {
            // Destination-less same-origin GETs (fetch/XHR of a build file, e.g. `.wasm`)
            if (new URL(req.url, locationHref).origin === locationOrigin) {
                return null;
            }
            return skip('NO_DESTINATION');
        }
        if (response.type === 'error') {
            return skip('NETWORK_ERROR');
        }
        if (response.type === 'opaqueredirect' || isRedirectStatus(response.status)) {
            logger.log(`Redirect opaque or materialized: status ${response.status} for ${req.url}`);
            return { status: VERIFICATION_STATUS.REDIRECT };
        }
        if (response.type === 'opaque') {
            if (!isExecutableDestination(destination)) {
                return skip('NON_EXECUTABLE_OPAQUE');
            }
            logger.log(`↩️  Rewriting opaque executable ${req.url}`);
            return { status: VERIFICATION_STATUS.REWRITE };
        }
        if (!response.ok && !isExecutableDestination(destination)) {
            return skip('NON_EXECUTABLE_BAD_STATUS');
        }
        return null;
    };

    // Escalate pinned (sub-resources) → latest → historic → network-fetch on
    // FILE_UNTRUSTED / ERROR. All other results (MATCH, DENIED_BY_RULE, etc.)
    // stop escalation immediately.
    const verifyWithManifestSearch = async (req, response, clientId, latestManifest) => {
        const isNavigation = req.mode === 'navigate';
        const triedVersions = new Set();
        const tryManifest = async (manifestInfo) => {
            if (
                !manifestInfo ||
                !manifestInfo.manifest ||
                triedVersions.has(manifestInfo.appVersion)
            ) {
                return null;
            }
            triedVersions.add(manifestInfo.appVersion);
            const result = await verifyAgainstManifest(req, response, manifestInfo, locationHref);
            if (result.status === VERIFICATION_STATUS.MATCH) {
                const icon = result.fileKey.startsWith('/') ? '📄' : '🌐';
                logger.log(`✅ ${icon} ${result.status.description}: ${result.fileKey}`);
            } else {
                logger.log(`❌ ${result.status.description}: ${result.fileKey}`);
            }
            return { ...result, manifestInfo };
        };

        let pinnedResult = null;
        if (clientId && !isNavigation) {
            const pinned = clientIdXManifest.get(clientId);
            if (pinned) {
                logger.log(`[verifyResponse] clientId=${clientId} (pinned)`);
                pinnedResult = await tryManifest(pinned);
                if (manifestDecidedAbout(pinnedResult)) {
                    return pinnedResult;
                }
            }
        }

        const latestResult = await tryManifest(latestManifest);
        if (manifestDecidedAbout(latestResult)) {
            pinClient(clientId, latestManifest);
            return latestResult;
        }

        // Try all stored historic manifests newest-first, skipping already tried.
        // Each is run through the full pipeline, so transforms are applied correctly.
        const historicResults = [];
        for (const manifestInfo of await getManifestHistory()) {
            const result = await tryManifest(manifestInfo);
            if (manifestDecidedAbout(result)) {
                pinClient(clientId, manifestInfo);
                return result;
            }
            historicResults.push(result);
        }
        // Dest-less same-origin GETs (wasm/fetch/XHR): skip without firing a
        // manifest fetch when every consulted manifest said NOT_LISTED. Nulls
        // = no manifest to consult; length > 0 keeps bootstrap falling through.
        const tried = [pinnedResult, latestResult, ...historicResults].filter((r) => r !== null);
        if (
            req.method === 'GET' &&
            !req.destination &&
            new URL(req.url, locationHref).origin === locationOrigin &&
            tried.length > 0 &&
            tried.every((r) => r.status === VERIFICATION_STATUS.NOT_LISTED)
        ) {
            logger.log(`⏭️ Skipping not listed ${req.url}`);
            return { status: VERIFICATION_STATUS.SKIPPED, reason: 'NOT_LISTED' };
        }

        const fetched = await fetchAndStoreManifest();
        if (fetched.status.isViolation) {
            return fetched;
        }
        const fetchedResult = await tryManifest(fetched);
        if (manifestDecidedAbout(fetchedResult)) {
            pinClient(clientId, fetched);
            return fetchedResult;
        }
        // Nothing decided — return best available non-null result.
        return (
            [pinnedResult, latestResult, ...historicResults, fetchedResult].find(
                (r) => r !== null
            ) ?? {
                status: VERIFICATION_STATUS.ERROR,
                reason: 'NO_MANIFEST_AVAILABLE',
            }
        );
    };

    const dispatchRedirect = (manifest, fileKey) => {
        const rule = manifest?.redirects?.find((r) => r.from === fileKey);
        if (!rule) {
            logger.log(`❌ Redirect not declared: ${fileKey}`);
            return { status: VERIFICATION_STATUS.FILE_UNTRUSTED, reason: 'REDIRECT_NOT_DECLARED' };
        }
        const httpStatus = rule.status ?? 302;
        logger.log(`↪️  Synthesized ${httpStatus} ${fileKey} → ${rule.to}`);
        return {
            status: VERIFICATION_STATUS.REDIRECT,
            location: rule.to,
            httpStatus,
        };
    };

    const verifyResponse = async (req, response, clientId, latestManifest) => {
        const fileKey = toPathname(req.url, locationHref);
        // fileKey from fields overrides the default (resolveManifestKey may differ);
        // assetType is last so it always wins.
        const result = (fields) => ({
            fileKey,
            url: req.url,
            clientId,
            destination: req.destination,
            requestMode: req.mode,
            method: req.method,
            ...fields,
            assetType: ASSET_TYPE.ASSET,
        });

        if (!response) {
            logger.log(`⏭️  Error: null response`);
            return result({
                status: VERIFICATION_STATUS.ERROR,
                reason: 'NULL_RESPONSE',
            });
        }

        if (fileKey === manifestFileKey) {
            return await storeManifestFromResponse(response.clone());
        }

        if (isAllowed(req, locationHref, latestManifest?.manifest)) {
            logger.log(`⏭️  Skipping (allow rule): ${req.url}`);
            return result({ status: VERIFICATION_STATUS.SKIPPED, reason: 'ALLOW_RULE' });
        }
        const wrappedResponse = makeResponseWrapper(response);
        const skipResult = shouldSkipVerification(req, wrappedResponse);
        if (skipResult?.status === VERIFICATION_STATUS.REDIRECT) {
            return result(dispatchRedirect(latestManifest?.manifest, fileKey));
        }
        if (skipResult) {
            logger.log(`⏭️  ${skipResult.status.description}: ${fileKey}`);
            return result(skipResult);
        }

        logger.log(
            `[verifyResponse] req.method=${req.method} clientId=${clientId} isNavigation=${req.mode === 'navigate'}`
        );
        return result(
            await verifyWithManifestSearch(req, wrappedResponse, clientId, latestManifest)
        );
    };

    // ── prepareRequest ────────────────────────────────────────────────────────
    // Upgrades no-cors executable requests to cors+omit, so the response body is
    // readable, unless a contentRule with action `allow` matches the request
    // (e.g., embed/object allow rules for PDF CDNs that don't support CORS).
    // Adds DappFence tracking markers on same-origin requests when mark_request
    // is enabled.
    //
    // Request properties are prototype getters, not own enumerable properties, so
    // `{ ...request }` yields `{}`. We must list each property explicitly.
    const prepareRequest = (request, latestManifest) => {
        const url = new URL(request.url);
        const isSameOrigin = url.origin === locationOrigin;

        const isNoCorsExecutable =
            request.mode === 'no-cors' &&
            isExecutableDestination(request.destination) &&
            isFeatureEnabled('force_cors_scripts');

        if (isNoCorsExecutable && isAllowed(request, locationHref, latestManifest?.manifest)) {
            logger.log(`[DFSW-NO-CORS-ALLOW] Skipping CORS upgrade (allow rule): ${request.url}`);
            return request;
        }

        if (!isNoCorsExecutable) {
            if (!isSameOrigin) {
                logger.log(`[SW-X-ORIGIN] Cross-origin (no tracking): ${request.url}`);
                return request;
            }
            if (!isFeatureEnabled('mark_request')) {
                logger.log(`[SW-NO-TRACKING] No tracking: ${request.url}`);
                return request;
            }
        }

        const createRequest = (overrides) => {
            const req = new Request(url.href, {
                method: request.method,
                credentials: request.credentials,
                cache: request.cache,
                redirect: request.redirect,
                referrer: request.referrer,
                referrerPolicy: request.referrerPolicy,
                integrity: request.integrity,
                ...overrides,
            });
            Object.defineProperty(req, 'destination', {
                value: request.destination,
                configurable: true,
            });
            return req;
        };

        try {
            if (request.mode === 'navigate') {
                logger.log(
                    `[DFSW-NAVIGATE] Navigation request (URL tracking only): ${request.url}`
                );
                return createRequest({
                    headers: new Headers({
                        ...Object.fromEntries(request.headers),
                        'x-dappfence': 'processed',
                    }),
                });
            }
            if (isNoCorsExecutable) {
                logger.log(`[DFSW-NO-CORS] Upgrading no-cors executable to cors: ${request.url}`);
            } else {
                logger.log(`[DFSW-HEADER+URL] Added header to: ${url.href}`);
            }
            const markHeader = isFeatureEnabled('mark_request')
                ? { 'x-dappfence': 'processed' }
                : {};
            return createRequest({
                mode: isNoCorsExecutable ? 'cors' : request.mode,
                credentials: isNoCorsExecutable ? 'omit' : request.credentials,
                headers: new Headers({ ...Object.fromEntries(request.headers), ...markHeader }),
                body: request.body,
                keepalive: request.keepalive,
                signal: request.signal,
            });
        } catch (error) {
            logger.warn(`Failed to prepare request: ${request.url}`, error);
        }
        return request;
    };

    return { verifyResponse, prepareRequest };
};

export const basicVerifyAgainstManifest = async (req, response, manifestInfo, locationHref) => {
    const hash = await response.calculateBodyHash();
    if (hash.status) {
        return { status: hash.status, fileKey: toPathname(req.url, locationHref) };
    }
    const actualHash = hash.value;
    const { manifest, appVersion } = manifestInfo;
    const fileKey = resolveManifestKey(req, locationHref, manifest, response);
    const expectedHashes = manifest.files[fileKey] ?? [];
    logger.log(
        `Using manifest ${appVersion} for ${fileKey} hash ${actualHash} expected: ${expectedHashes.join(', ')}`
    );
    if (expectedHashes.length === 0) {
        return {
            status: VERIFICATION_STATUS.NOT_LISTED,
            fileKey,
            actualHash,
        };
    }
    if (expectedHashes.includes(actualHash)) {
        return { status: VERIFICATION_STATUS.MATCH, fileKey, expectedHashes, actualHash };
    }
    return {
        status: VERIFICATION_STATUS.FILE_UNTRUSTED,
        reason: 'HASH_MISMATCH',
        fileKey,
        expectedHashes,
        actualHash,
    };
};

/**
 * @typedef {{
 *   status: import('../../core/constants.js').VerificationStatus,
 *   fileKey: string,
 *   expectedHashes?: string[],
 *   actualHash?: string,
 *   keepTryingActions?: boolean,
 *   nonce?: string,
 *   headers?: object,
 * }} VerifyResult
 */

/**
 * @param {{ url: string, destination: string, method?: string, mode?: string }} req
 * @param {object} response
 * @param {{ manifest: { contentRules?: object[], csp?: { enabled?: boolean } }, appVersion?: string }} manifestInfo
 * @param {string} locationHref
 * @returns {Promise<VerifyResult>}
 */
export const securityVerifyAgainstManifest = async (req, response, manifestInfo, locationHref) => {
    const { manifest } = manifestInfo;
    const fileKey = resolveManifestKey(req, locationHref, manifest, response);
    const actions = collectContentRuleActions(fileKey, req.destination, manifest?.contentRules);
    const actionsToWalk = actions.length ? actions : [{ type: CONTENT_ACTION_TYPE.VERIFY }];
    // Annotation needed because verdict() preserves literal types — without it
    // tsc would infer lastResult.status as the FILE_UNTRUSTED literal and flag
    // the SKIPPED comparison below as unreachable.
    /** @type {{ status: import('../../core/constants.js').VerificationStatus, reason?: string, keepTryingActions?: boolean, expectedHashes?: string[], actualHash?: string }} */
    let lastResult = { status: VERIFICATION_STATUS.NOT_LISTED };
    for (const action of actionsToWalk) {
        logger.log(
            `[securityVerifyAgainstManifest] fileKey=${fileKey} action.type=${action.type}${action.transform ? ` transform=${action.transform}` : ''}`
        );
        const handler = ACTION_HANDLERS[action.type];
        if (!handler) {
            logger.warn(`Unknown action type: ${action.type}`);
            continue;
        }
        const r = await handler(fileKey, response, manifestInfo, action);
        if (r === null) {
            logger.warn(`Invalid result from handler for action ${action.type}`);
            continue;
        }
        lastResult = r;
        if (!r.keepTryingActions) {
            break;
        }
    }
    logger.log(`❌ result: ${lastResult.status.description}: ${fileKey}`);
    if (
        lastResult.status === VERIFICATION_STATUS.SKIPPED ||
        !enforcesCsp(req.destination) ||
        manifest?.csp?.enabled === false
    ) {
        return { ...lastResult, fileKey };
    }
    const nonce = crypto.randomUUID();
    logger.log(
        `Adding CSP headers to ${fileKey} destination=${req.destination} status=${lastResult.status.description} nonce=${nonce.slice(0, 8)}…`
    );
    return {
        ...lastResult,
        fileKey,
        nonce,
        headers: buildCspHeader(fileKey, response, manifest, nonce),
    };
};
