/**
 * Cross-module contract values — strings (and a couple of small frozen
 * objects) that appear in 2+ modules or cross the SW ↔ client boundary.
 * A silent rename in one place breaks coordination, so they live here
 * with one canonical declaration.
 *
 * Scope guard — NOT a home for:
 *   - storage keys (private to each store module)
 *   - magic numbers used in a single place
 *   - UI copy / feature flags
 * Add those where they're used, not here.
 */

// --- `/sw-api/*` endpoints ---

export const API_PREFIX = '/sw-api/';

export const API = {
    STATUS: API_PREFIX + 'status',
    SECURITY_WARNING: API_PREFIX + 'security-warning',
    SITE_UNBLOCK: API_PREFIX + 'site-unblock',
};

// --- postMessage type strings (SW ↔ client) ---

export const MSG = {
    SECURITY_BLOCK: 'DAPPFENCE_SECURITY_BLOCK',
    CLIENT_READY: 'DAPPFENCE_CLIENT_READY',
    CLAIM_CONTROL: 'DAPPFENCE_CLAIM_CONTROL',
    REPORT_EVENTS: 'DAPPFENCE_REPORT_EVENTS',
    PAGE_LOADED: 'DAPPFENCE_PAGE_LOADED',
    // SW → client: the latest trusted manifest's text overrides, for the emergency panel
    MESSAGES: 'DAPPFENCE_MESSAGES',
};

export const SYNC_TAG_TELEMETRY = 'dappfence-sync-tag-telemetry';

/**
 * Response header on a telemetry POST. Value is the appVersion the server
 * wants a copy of; the SW uploads the matching stored signed envelope back
 * to the same endpoint URL, best-effort (errors swallowed).
 */
export const HEADER_REQUEST_MANIFEST = 'x-dappfence-request-manifest';

export const MODE = Object.freeze({
    REPORTING: 'reporting', // log to console and indexeddb
    PROTECTED: 'protected', // stop requests that are invalid
});
/** @typedef {typeof MODE[keyof typeof MODE]} Mode */

/**
 * `pathRules[].type` values embedded verbatim in signed manifests.
 * Changing a value is a breaking change — existing signed manifests would reject.
 */
export const PATH_RULE_TYPE = Object.freeze({
    DIRECTORY_INDEX: 'directory-index',
    HTML_EXTENSION: 'html-extension',
    ERROR_PAGE: 'error-page',
});
/** @typedef {typeof PATH_RULE_TYPE[keyof typeof PATH_RULE_TYPE]} PathRuleType */

/**
 * `contentRules[].action.type` values embedded verbatim in signed manifests.
 * Changing a value is a breaking change — existing signed manifests would reject.
 */
export const CONTENT_ACTION_TYPE = Object.freeze({
    VERIFY: 'verify',
    REWRITE: 'rewrite',
    TRANSFORM: 'transform',
    CSP: 'csp',
    ALLOW: 'allow',
    DENY: 'deny',
});
/** @typedef {typeof CONTENT_ACTION_TYPE[keyof typeof CONTENT_ACTION_TYPE]} ContentActionType */

/**
 * Manifest `signatureType` values. Each entry maps to a signature recovery
 * implementation in sw/manifest/verification.js.
 */
export const SIGNATURE_TYPE = Object.freeze({
    NOBLE_SECP256K1_RECOVERED_ETH: 'noble-secp256k1-recovered-eth',
    PERSONAL_SIGN_ALT: 'personal-sign-alt',
});
/** @typedef {typeof SIGNATURE_TYPE[keyof typeof SIGNATURE_TYPE]} SignatureType */

/**
 * Manifest `logsMinLevel` values. Caps SW-side log volume per client.
 */
export const LOG_LEVEL = Object.freeze({
    DEBUG: 'debug',
    LOG: 'log',
    WARN: 'warn',
    ERROR: 'error',
});
/** @typedef {typeof LOG_LEVEL[keyof typeof LOG_LEVEL]} LogLevel */

/**
 * Verification verdict for a single file or manifest.
 *
 * Each entry is a frozen object carrying both a human-readable `description`
 * (the wire/log/storage form, kept stable for telemetry) and `isViolation`
 * (the action signal — does the caller record + potentially block, or
 * pass through?). Co-locating the classification with the description keeps
 * a single source of truth: adding or reclassifying a status is a one-line
 * change here, no consumer needs to keep an exclusion list current.
 *
 * Comparisons use reference equality (`result.status === VERIFICATION_STATUS.MATCH`).
 * Stringification needs `.description` explicitly — `toString`/`toJSON` would
 * break `structuredClone` (used by IndexedDB), so persistence layers must
 * write `details.status.description`, not the object.
 */
/** @typedef {Readonly<{description: string, isViolation: boolean}>} Verdict */

/**
 * Generic so each call preserves the literal types of `description` and
 * `isViolation`. Without that narrowing, every verdict looks identical at
 * the type level (`description: string, isViolation: boolean`) and tsc
 * can't derive subsets like "status descriptions where isViolation is
 * true" — see `ViolatingStatusName` below for the payoff.
 *
 * @template {string} D
 * @template {boolean} V
 * @param {D} description
 * @param {V} isViolation
 * @returns {Readonly<{description: D, isViolation: V}>}
 */
const verdict = (description, isViolation) => Object.freeze({ description, isViolation });

export const VERIFICATION_STATUS = Object.freeze({
    MATCH: verdict('MATCH', false),
    SKIPPED: verdict('SKIPPED', false),
    REWRITE: verdict('REWRITE', false),
    REDIRECT: verdict('REDIRECT', false),
    CSP_PROTECTED: verdict('CSP_PROTECTED', false),
    FILE_UNTRUSTED: verdict('FILE_UNTRUSTED', true),
    DENIED_BY_RULE: verdict('DENIED_BY_RULE', true),
    ERROR: verdict('ERROR', true),
    MANIFEST_UNTRUSTED: verdict('MANIFEST_UNTRUSTED', true),
});

/** @typedef {typeof VERIFICATION_STATUS[keyof typeof VERIFICATION_STATUS]} VerificationStatus */

/**
 * Inverse index: look up the status object by its description string. Verdict
 * rows persist `status` as the description (not the object), so callers that
 * need to query properties like `.isViolation` from a stored row rehydrate
 * via this Map. Returns undefined for unknown descriptions.
 * @type {Map<string, {description: string, isViolation: boolean}>}
 */
export const VERIFICATION_STATUS_BY_NAME = new Map(
    Object.values(VERIFICATION_STATUS).map((v) => [v.description, v])
);

/**
 * The subset of status descriptions that actually reach the warning page.
 * `recordSecurityViolation` short-circuits non-violation verdicts before
 * recording a block, so MATCH / SKIPPED / REWRITE / CSP_PROTECTED /
 * REDIRECT never appear on stored blocks. Dispatch tables that only
 * handle violating cases key off this type.
 * Derived automatically via `Extract` because `verdict()` is generic —
 * add or reclassify a status in VERIFICATION_STATUS and this type updates
 * in lockstep.
 * @typedef {Extract<VerificationStatus, {isViolation: true}>['description']} ViolatingStatusName
 */

/**
 * @typedef {'NULL_RESPONSE'
 *         | 'BODY_UNREADABLE'
 *         | 'FETCH_BAD_STATUS'
 *         | 'FETCH_EXCEPTION'
 *         | 'NO_MANIFEST_AVAILABLE'
 *         } AssetErrorReason
 */

/**
 * @typedef {'HASH_MISMATCH'
 *         | 'NOT_IN_MANIFEST'
 *         | 'REDIRECT_NOT_DECLARED'
 *         } FileUntrustedReason
 */

/**
 * @typedef {'SIGNER_CHANGED'
 *         | 'SIGNATURE_MISMATCH'
 *         | 'UNSUPPORTED_SIGNATURE'
 *         | 'SIGNATURE_ERROR'
 *         | 'MANIFEST_PARSE_ERROR'
 *         | 'MANIFEST_FETCH_BAD_STATUS'
 *         | 'MANIFEST_FETCH_EXCEPTION'
 *         | 'CONFIG_ERROR'
 *         } ManifestLoadReason
 */

/**
 * @typedef {'UNSUPPORTED_METHOD'
 *         | 'NO_DESTINATION'
 *         | 'NETWORK_ERROR'
 *         | 'NON_EXECUTABLE_OPAQUE'
 *         | 'NON_EXECUTABLE_BAD_STATUS'
 *         | 'ALLOW_RULE'
 *         } SkippedReason
 */

export const ASSET_TYPE = Object.freeze({
    ASSET: 'asset',
    SERVICE_WORKER: 'service-worker',
    MANIFEST: 'manifest',
});

/** @typedef {typeof ASSET_TYPE[keyof typeof ASSET_TYPE]} AssetType */

// Known-inert destinations: responses that the browser never executes as code.
// Unknown future destinations default to executable (fail-closed) — only
// destinations proven safe are listed here.
const INERT_DESTINATIONS = new Set([
    'style',
    'xslt',
    'image',
    'font',
    'track',
    'video',
    'audio',
    'manifest',
    'report',
    'json',
    'text',
    'speculationrules',
]);

export const isExecutableDestination = (destination) =>
    !(INERT_DESTINATIONS.has(destination) || !destination);

// Destinations that create a browsing context and enforce CSP from the
// response headers. Anything else (script, style, image, XHR, etc.) has
// its CSP headers ignored by the browser — DappFence skips composing them.
// See https://fetch.spec.whatwg.org/#concept-request-destination.
const CSP_ENFORCING_DESTINATIONS = new Set([
    'document', // top-level navigation
    'iframe',
    'frame', // legacy
    'embed', // <embed src>
    'object', // <object data>
    'fencedframe', // sandboxed frame primitive
]);

export const enforcesCsp = (destination) => CSP_ENFORCING_DESTINATIONS.has(destination);

// These string values appear verbatim in signed manifests (contentRules actions).
// Changing a value is a breaking change — existing signed manifests would reject.
export const TRANSFORM = Object.freeze({
    NETLIFY_CDP: 'netlify-cdp',
});
/** @typedef {typeof TRANSFORM[keyof typeof TRANSFORM]} Transform */
