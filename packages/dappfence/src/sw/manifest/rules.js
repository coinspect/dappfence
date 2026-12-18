/**
 * Manifest rules evaluation: pathRules resolution, contentRules matching,
 * content transforms, and file hash verification.
 */

// ── contentRules ─────────────────────────────────────────────────────────────

import { CONTENT_ACTION_TYPE, PATH_RULE_TYPE } from '../../core/constants.js';
import { decodePathname } from './verification.js';

/** @typedef {import('../../core/constants.js').PathRuleType} PathRuleType */
/** @typedef {import('../../core/constants.js').ContentActionType} ContentActionType */

/**
 * @param {object|undefined} condition
 * @param {string} fileKey
 * @param {string|undefined} destination
 * @returns {boolean}
 */
export const matchesCondition = (condition, fileKey, destination) => {
    if (!condition) {
        return true;
    }
    const { urlFilter, resourceTypes } = condition;
    if (urlFilter && !fileKey.startsWith(urlFilter)) {
        return false;
    }
    return !(resourceTypes && !resourceTypes.includes(destination));
};

/**
 * @param {string} fileKey
 * @param {string|undefined} destination
 * @param {Array} contentRules
 * @returns {Array}
 */
export const collectContentRuleActions = (fileKey, destination, contentRules = []) =>
    contentRules
        .filter(({ condition }) => matchesCondition(condition, fileKey, destination))
        .map(({ action }) => action);

// ── pathRules ─────────────────────────────────────────────────────────────────

/**
 * Apply a single named pathRule type to a pathname and return the candidate key,
 * or null if the rule does not succeed (candidate not in files).
 *
 * @param {{ type: PathRuleType, match?: string, resolveAs?: string }} rule
 * @param {string} pathname
 * @param {object} files - manifest files map
 * @returns {string|null}
 */
const applyPathRule = (rule, pathname, files) => {
    if (rule.match && rule.resolveAs) {
        return pathname === rule.match ? rule.resolveAs : null;
    }

    const lastSegment = pathname.split('/').pop();
    const hasExtension = lastSegment.includes('.');

    if (rule.type === PATH_RULE_TYPE.DIRECTORY_INDEX) {
        if (hasExtension) {
            return null;
        }
        const base = pathname.endsWith('/') ? pathname : pathname + '/';
        const candidate = base + 'index.html';
        return files[candidate] !== undefined ? candidate : null;
    }

    if (rule.type === PATH_RULE_TYPE.HTML_EXTENSION) {
        if (hasExtension || pathname.endsWith('/')) {
            return null;
        }
        const candidate = pathname + '.html';
        return files[candidate] !== undefined ? candidate : null;
    }

    return null;
};

// Applied only when no other rule resolves a key.
const FALLBACK_RULE_TYPES = [PATH_RULE_TYPE.ERROR_PAGE, PATH_RULE_TYPE.SPA_FALLBACK];

// Predicate: rule participates in normal key resolution (not a fallback rule).
const isApplicableRule = (pathname) => (r) =>
    !FALLBACK_RULE_TYPES.includes(r.type) &&
    (!r.condition?.urlFilter || pathname.startsWith(r.condition.urlFilter));

// Predicate: rule is an error-page fallback matching the response status and request
// condition. The mapped `url` is used as the manifest key downstream — the verifier's
// existing contentRule / files lookup decides byte-hash vs CSP-only vs unknown-key,
// exactly like any normal navigation. Used as pathRules.find(isErrorPageRule(...)).
const isErrorPageRule = (pathname, destination, status) => (r) =>
    r.type === PATH_RULE_TYPE.ERROR_PAGE &&
    r.status === status &&
    r.url &&
    matchesCondition(r.condition, pathname, destination);

const DEFAULT_SPA_FALLBACK_URL = '/index.html';

// Top-level navigations only (destination 'document'): never iframes or subresources.
const isSpaFallbackRule = (destination) => (r) =>
    r.type === PATH_RULE_TYPE.SPA_FALLBACK && destination === 'document';

/**
 * Resolve a request URL to its canonical manifest key using pathRules.
 *
 * Same-origin requests → pathname, then pathRules applied in order.
 * Cross-origin requests → full URL (pathRules never apply).
 *
 * A named-type rule succeeds when the resolved candidate exists in `files`.
 * A match/resolveAs rule always succeeds (terminal).
 * When `response` is supplied and non-OK, an `error-page` pathRule can map the
 * pathname to a status-specific URL (last-resort, regardless of rule position).
 * When `response` is OK, a `spa-fallback` pathRule maps a top-level navigation to a
 * pathname not in `files` to `/index.html` (or the rule's `url`), if that file is in `files`.
 * Falls back to pathname if no rule matches.
 *
 * When `response.url` is non-empty we key off the final URL after any
 * follow-redirects, not the original `req.url`. The body we actually have
 * belongs to the final URL; keying by `req.url` would turn legitimate
 * same-origin subresource redirects into NOT_FOUND. Empty `response.url`
 * (opaque-redirect, script-constructed Response) falls back to `req.url`.
 *
 * @param {{ url: string, destination: string }} req
 * @param {string} base - SW location href
 * @param {object} manifest - manifest object with pathRules and files
 * @param {{ ok: boolean, status: number, url?: string, redirected?: boolean }|null} [response] - supply to enable error-page fallback and redirect-aware keying
 * @returns {string}
 */
export const resolveManifestKey = (req, base, manifest = {}, response = null) => {
    const { pathRules = [], files = {} } = manifest;
    const url = (response?.redirected && response.url) || req.url;

    let fileUrl, originUrl;
    try {
        fileUrl = new URL(url, base);
        originUrl = new URL(base);
    } catch (_error) {
        return url.startsWith('http') ? url : url.startsWith('/') ? url : '/' + url;
    }

    if (fileUrl.origin !== originUrl.origin) {
        return fileUrl.href;
    }
    const pathname = decodePathname(fileUrl.pathname);
    const fileKey = pathRules
        .filter(isApplicableRule(pathname))
        .map((r) => applyPathRule(r, pathname, files))
        .find(Boolean);
    if (fileKey) {
        return fileKey;
    }

    // error-page is last resort regardless of its position in pathRules.
    // The mapped `url` may or may not exist in `files` — the verifier's
    // downstream contentRule + files lookup handles both cases uniformly
    // (byte-verify if hashed, CSP-only if a matching contentRule exists,
    // unknown-key if neither).
    if (response && !response.ok && files[pathname] === undefined) {
        const rule = pathRules.find(isErrorPageRule(pathname, req.destination, response.status));
        if (rule) return rule.url;
    }

    // Keyed as index.html, so the verifier compares the response with index.html's hash.
    if (response?.ok && files[pathname] === undefined) {
        const rule = pathRules.find(isSpaFallbackRule(req.destination));
        const fallbackUrl = rule && (rule.url ?? DEFAULT_SPA_FALLBACK_URL);
        if (fallbackUrl && files[fallbackUrl] !== undefined) return fallbackUrl;
    }

    return pathname;
};

/**
 * Returns true when a manifest contentRule with action `allow` matches the
 * request — used to short-circuit CORS upgrade and verification.
 *
 * @param {{ url: string, destination: string }} req
 * @param {string} locationHref - SW location href (for origin comparison)
 * @param {object|null|undefined} manifest
 * @returns {boolean}
 */
export const isRequestAllowed = (req, locationHref, manifest) => {
    if (!manifest) return false;
    const key = resolveManifestKey(req, locationHref, manifest);
    return collectContentRuleActions(key, req.destination, manifest.contentRules).some(
        (a) => a.type === CONTENT_ACTION_TYPE.ALLOW
    );
};
