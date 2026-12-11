/**
 * Framework-agnostic manifest generation pipeline.
 * Used internally by @dappfence/astro, @dappfence/next, and any future integrations.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { calculateFileHash, signManifest } from './build.js';
import { CONTENT_ACTION_TYPE, SIGNATURE_TYPE, TRANSFORM } from '@dappfence/core/constants';
import { extractInlineHashesFromHtml } from './inline-scripts.js';
import { assertValidMessages } from './messages.js';

function isEscaping(root, target) {
    const rel = path.relative(root, target);
    return rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel);
}

// Walks up from `p` to the nearest path component that actually exists on
// disk (lstat, so a dangling symlink still counts as "exists"). Everything
// below that point is guaranteed not-yet-created, so it can't itself be a
// symlink — only the existing prefix needs a realpath check.
async function nearestExistingAncestor(p) {
    let current = p;
    for (;;) {
        try {
            await fs.lstat(current);
            return current;
        } catch (err) {
            if (err.code !== 'ENOENT') throw err;
            const parent = path.dirname(current);
            if (parent === current) return current; // reached filesystem root
            current = parent;
        }
    }
}

/**
 * Resolve `relativePath` against `root` and throw if the result would land
 * outside `root` — e.g. a `..` segment smuggled into a configurable option
 * like `scriptSrc`/`spaFallback`/`manifestPath`. Returns the resolved
 * absolute path on success.
 *
 * A purely lexical check isn't enough: a symlink already sitting inside
 * `root` (planted by an earlier, possibly-compromised build step) can make
 * a path that *looks* contained actually read/write outside it once the
 * real fs.readFile/writeFile/copyFile call follows it. So after the lexical
 * check, this also realpath()s the nearest existing ancestor of the target
 * (following any symlinks in its chain) and re-checks containment against
 * root's own realpath.
 *
 * Every integration must validate its own user-configurable output paths
 * with this before any filesystem read/write. It is deliberately NOT
 * applied inside `generateManifest` itself to `outDir`/`manifestPath`:
 * `@dappfence/next`'s SSR mode legitimately writes the manifest into
 * `public/`, outside the `outDir` used for hashing `.next/static` — that
 * caller validates against `public/` itself instead (see bin/dappfence-next.js).
 */
export async function resolveContained(root, relativePath, label) {
    const abs = path.resolve(root, relativePath);
    if (isEscaping(root, abs)) {
        throw new Error(
            `${label} "${relativePath}" resolves outside "${root}" — refusing to read/write there.`
        );
    }
    const [realRoot, realAncestor] = await Promise.all([
        fs.realpath(root),
        fs.realpath(await nearestExistingAncestor(abs)),
    ]);
    if (isEscaping(realRoot, realAncestor)) {
        throw new Error(
            `${label} "${relativePath}" resolves outside "${root}" via a symlink — refusing to read/write there.`
        );
    }
    return abs;
}

/**
 * Normalize a bundler's `base`/`basePath` config option into the absolute
 * path prefix this pipeline's `pathPrefix` (manifest keys) and injected
 * script tag (`scriptSrc`/`manifestUrl`) both assume — empty string for a
 * site at the origin root, otherwise an absolute path with no trailing
 * slash (e.g. `/app`).
 *
 * Only an absolute-path base (`/app/`, or `/` itself) can be represented
 * this way. A full URL (`https://cdn.example.com/assets/`) doesn't fit —
 * manifest keys are same-origin pathnames, not full URLs, and DappFence's
 * per-file verification model doesn't extend to a separate asset origin. A
 * relative base (`''`, `'./'`) doesn't fit either — the SW matches absolute
 * request pathnames, and a relative base's actual resolved path depends on
 * which page loaded it, so there's no single prefix to bake into the
 * manifest. Both would otherwise silently produce a manifest whose keys
 * can never match a real request — reject them instead.
 */
export function normalizeBase(rawBase, label) {
    if (rawBase === '/' || rawBase === undefined) return '';
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rawBase) || rawBase.startsWith('//')) {
        throw new Error(
            `${label} base "${rawBase}" is a full URL — DappFence's manifest keys are same-origin ` +
                `pathnames, not full URLs. Serve DappFence-protected assets from the site's own origin ` +
                `with an absolute-path base (e.g. "/app/"), or omit base entirely.`
        );
    }
    if (!rawBase.startsWith('/')) {
        throw new Error(
            `${label} base "${rawBase}" is relative — DappFence needs an absolute-path base (e.g. ` +
                `"/app/") to build manifest keys that match real request pathnames. A relative base ` +
                `like "./" or "" produces asset URLs whose final path depends on where the page was ` +
                `loaded from, which can't be captured in a single signed manifest.`
        );
    }
    return rawBase.replace(/\/$/, '');
}

const CDP_SCRIPT_PATH = '/.netlify/scripts/cdp';

// Pre-computed hashes for known Netlify CDP script versions.
// Add new entries here when Netlify ships an updated script.
export const NETLIFY_CDP_KNOWN_HASHES = [
    'sha256-pTgm3D8vQpOitZlnprm7whsvUg/r487ILpgWI9NblUQ=', // 2026-06
];

export function buildNetlifyContentRules() {
    return [
        {
            condition: { resourceTypes: ['document'] },
            action: { type: CONTENT_ACTION_TYPE.TRANSFORM, transform: TRANSFORM.NETLIFY_CDP },
        },
        {
            condition: { urlFilter: CDP_SCRIPT_PATH },
            action: { type: CONTENT_ACTION_TYPE.VERIFY },
        },
        {
            condition: { urlFilter: CDP_SCRIPT_PATH },
            action: { type: CONTENT_ACTION_TYPE.REWRITE },
        },
    ];
}

/**
 * Return SRI hashes for the Netlify CDP script: always includes NETLIFY_CDP_KNOWN_HASHES,
 * plus a freshly fetched hash when process.env.URL is available.
 * The rewrite content rule handles any version not yet in the known list.
 */
export async function resolveNetlifyCdpHashes(logger) {
    const hashes = [...NETLIFY_CDP_KNOWN_HASHES];
    const siteUrl = process.env.URL;
    if (!siteUrl) {
        logger.warn(
            `DappFence: NETLIFY=true but URL env var not set; ${CDP_SCRIPT_PATH} verification limited to known hashes`
        );
        return hashes;
    }
    try {
        const res = await fetch(siteUrl + CDP_SCRIPT_PATH);
        if (res.ok) {
            const hash = calculateFileHash(Buffer.from(await res.arrayBuffer()));
            if (!hashes.includes(hash)) {
                hashes.unshift(hash);
                logger.warn(
                    `DappFence: ${CDP_SCRIPT_PATH} — fetched an unknown hash (${hash}); Netlify may have updated the script. ` +
                        'Add it to NETLIFY_CDP_KNOWN_HASHES in @dappfence/manifest-tools.'
                );
            } else {
                logger.info(`DappFence: fetched and verified ${CDP_SCRIPT_PATH} hash`);
            }
        } else {
            logger.warn(
                `DappFence: ${CDP_SCRIPT_PATH} fetch returned HTTP ${res.status}; falling back to known hashes`
            );
        }
    } catch (err) {
        logger.warn(
            `DappFence: could not fetch ${CDP_SCRIPT_PATH} — ${err.message}; falling back to known hashes`
        );
    }
    return hashes;
}

export const SCRIPT_ATTRS_DEFAULTS = {
    scriptSrc: '/dappfence.js',
    manifestUrl: '/integrity-manifest.json',
    manifestSignatureType: SIGNATURE_TYPE.NOBLE_SECP256K1_RECOVERED_ETH,
};

export function buildScriptAttrs(opts = {}) {
    const resolved = { ...SCRIPT_ATTRS_DEFAULTS, ...opts };
    const attrs = { src: resolved.scriptSrc };
    if (resolved.manifestUrl) attrs['data-manifest'] = resolved.manifestUrl;
    if (resolved.manifestSignatureType)
        attrs['data-manifest-signature-type'] = resolved.manifestSignatureType;
    if (resolved.manifestSignatureIdentity)
        attrs['data-manifest-signature-identity'] = resolved.manifestSignatureIdentity;
    if (resolved.appSW) attrs['data-app-sw'] = resolved.appSW;
    if (resolved.warningUrl) attrs['data-warning-url'] = resolved.warningUrl;
    return attrs;
}

export function buildScriptTag(opts) {
    const attrStr = Object.entries(buildScriptAttrs(opts))
        .map(([k, v]) => `${k}="${v}"`)
        .join(' ');
    return `<script ${attrStr}></script>`;
}

export function injectScriptTag(html, opts) {
    const tag = buildScriptTag(opts);
    if (html.includes(tag)) return html;
    return html.replace(/(<head[^>]*>)/i, `$1\n    ${tag}`);
}

export async function walk(base, dir, excludes, pathPrefix = '') {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const results = await Promise.all(
        entries.map(async (entry) => {
            const abs = path.join(dir, entry.name);
            const web = pathPrefix + '/' + path.relative(base, abs).replace(/\\/g, '/');
            if (entry.isDirectory()) {
                if (excludes.some((e) => web.startsWith(e))) return [];
                return walk(base, abs, excludes, pathPrefix);
            }
            if (entry.isFile()) {
                if (excludes.some((e) => web.startsWith(e))) return [];
                const ext = path.extname(entry.name).toLowerCase();
                return [{ webPath: web, absPath: abs, ext }];
            }
            return [];
        })
    );
    return results.flat();
}

/**
 * Walk outDir, optionally inject the dappfence script tag into HTML pages,
 * hash all tracked files, sign, and write the manifest.
 *
 * @param {object} opts
 * @param {string}   opts.outDir            - Absolute path to the output directory to walk
 * @param {string}   opts.manifestPath      - Relative path for the manifest file (e.g. 'integrity-manifest.json')
 * @param {string}   opts.manifestUrl       - Public URL where the manifest will be served (e.g. '/integrity-manifest.json')
 * @param {string[]} [opts.exclude]         - Web path prefixes to skip
 * @param {string}   [opts.secretKey]       - Hex secret key for signing; omit to produce unsigned manifest
 * @param {string}   [opts.mode]            - Manifest mode ('protected' | 'reporting')
 * @param {string[]} [opts.dynamicRoutes]   - SSR route patterns recorded in metadata for future use (not hashed)
 * @param {object[]} [opts.pathRules]       - Path resolution rules (e.g. directory-index, html-extension)
 * @param {object[]} [opts.contentRules]    - Content verification rules (e.g. netlify-cdp transform)
 * @param {Function} [opts.pageFilter]      - (webPath, ext) => bool; identifies HTML pages for script injection
 *                                           Defaults to any .html/.htm file
 * @param {object}   [opts.scriptAttrs]     - Options passed to buildScriptAttrs for injection; omit to skip injection
 * @param {object}   opts.logger            - Logger with .info / .warn / .error
 * @param {object}   [opts.extraHashes]     - Pre-computed { webPath: sriHash } entries merged into files
 *                                           (e.g. SSR routes hashed by the integration at build time)
 * @param {object}   [opts.scriptHash]      - Pre-computed { webPath: sriHash } for the dappfence script
 *                                           itself, which integrations copy in and exclude from the walk.
 *                                           Merged into files like extraHashes but logged separately, so
 *                                           the pre-computed count reports only real route hashes.
 * @param {string}   [opts.pathPrefix]      - URL prefix prepended to every hashed file's web path.
 *                                           Use when outDir maps to a URL sub-path (e.g. '/_next/static').
 * @param {object}   [opts.csp]             - CSP configuration merged into the manifest.
 *   Each *Origins field is additive to the SW's secure default (which already includes
 *   `'self'` plus `data:` for img-src and `'unsafe-inline'` for style-src); the manifest
 *   cannot introduce `'unsafe-*'` keywords or `*` wildcards. See sw/manifest/csp.js.
 *   @param {string[]} [opts.csp.connectOrigins]      - Extra origins for connect-src.
 *   @param {string[]} [opts.csp.formActionOrigins]   - Extra origins for form-action.
 *   @param {string[]} [opts.csp.frameOrigins]        - Extra origins for frame-src (iframes).
 *                                                      Only emitted when non-empty.
 *   @param {string[]} [opts.csp.mediaOrigins]        - Extra origins for media-src (<audio>/<video>).
 *                                                      Only emitted when non-empty.
 *   @param {string[]} [opts.csp.manifestSrcOrigins]  - Extra origins for manifest-src (web app manifest).
 *   @param {string[]} [opts.csp.imgOrigins]          - Extra origins for img-src.
 *   @param {string[]} [opts.csp.fontOrigins]         - Extra origins for font-src.
 *   @param {string[]} [opts.csp.styleOrigins]        - Extra origins for style-src (external stylesheets).
 *   @param {string[]} [opts.csp.frameAncestors]      - Parents allowed to embed this page.
 *                                                      When non-empty, emits `'self' + <values>` instead of `'none'`.
 *   @param {boolean}  [opts.csp.upgradeInsecureRequests] - Tri-state: true forces the directive on,
 *                                                          false forces it off, omit to defer to the
 *                                                          SW's `csp_upgrade_insecure_requests` feature
 *                                                          flag (defaults to true when absent).
 *   @param {boolean}  [opts.csp.reportSample] - Tri-state: forces `'report-sample'` on/off, omit to
 *                                               defer to the SW's `csp_report_sample` flag (dev=true, prod=false).
 *   @param {object}   [opts.csp.pages]               - Pre-built { pageKey: {scripts,attrs} } map for SSR routes.
 *                                                      Static HTML pages are extracted automatically during the walk.
 *   @param {boolean}  [opts.csp.wasmUnsafeEval]      - Add `'wasm-unsafe-eval'` to script-src (WebAssembly).
 * @param {object}   [opts.messages]        - Text overrides for the warning page and emergency panel,
 *                                           `{ [locale]: { [key]: text } }` (see loadMessages in
 *                                           messages.js). Validated, then signed with the payload;
 *                                           an unknown key or non-string value fails the build.
 */
export async function generateManifest({
    outDir,
    manifestPath,
    exclude,
    secretKey,
    signatureType = SIGNATURE_TYPE.NOBLE_SECP256K1_RECOVERED_ETH,
    mode,
    pathRules,
    contentRules,
    pageFilter,
    scriptAttrs,
    logger,
    extraHashes,
    scriptHash,
    pathPrefix = '',
    csp,
    messages,
}) {
    const excludes = [...(exclude || []), pathPrefix + '/' + manifestPath];
    const isPage = pageFilter || ((_webPath, ext) => ext === '.html' || ext === '.htm');

    const files = await walk(outDir, outDir, excludes, pathPrefix);
    logger.info(`DappFence: hashing ${files.length} files`);

    const fileHashes = {};
    const cspBuiltPages = {};
    for (const { webPath, absPath, ext } of files) {
        let buf = await fs.readFile(absPath);

        if (scriptAttrs && isPage(webPath, ext)) {
            const html = buf.toString('utf8');
            const injected = injectScriptTag(html, scriptAttrs);
            if (injected !== html) {
                await fs.writeFile(absPath, injected, 'utf8');
                buf = Buffer.from(injected, 'utf8');
                logger.info(`DappFence: injected script tag into ${webPath}`);
            }
        }

        fileHashes[webPath] = calculateFileHash(buf);

        if (isPage(webPath, ext)) {
            try {
                const html = buf.toString('utf8');
                const { scripts, attrs, warnings } = extractInlineHashesFromHtml(html);
                for (const w of warnings) {
                    logger.warn(`DappFence: ${webPath}: ${w}`);
                }
                if (scripts.length || attrs.length) {
                    cspBuiltPages[webPath] = {
                        ...(scripts.length && { scripts }),
                        ...(attrs.length && { attrs }),
                    };
                }
            } catch (err) {
                logger.warn(`DappFence: CSP hash extraction failed for ${webPath}: ${err.message}`);
            }
        }
    }

    // The dappfence script is copied into outDir but excluded from the walk, so
    // its hash arrives pre-computed under the exact scriptSrc URL. It is merged
    // first (extraHashes still wins on conflict) and reported on its own line:
    // folding it into the extraHashes count made every static build claim one
    // pre-computed route hash it never had.
    if (scriptHash) {
        Object.assign(fileHashes, scriptHash);
        for (const webPath of Object.keys(scriptHash)) {
            logger.info(`DappFence: hashed dappfence script → ${webPath}`);
        }
    }

    const extraHashCount = extraHashes ? Object.keys(extraHashes).length : 0;
    if (extraHashCount > 0) {
        Object.assign(fileHashes, extraHashes);
        logger.info(`DappFence: merged ${extraHashCount} pre-computed hash(es) into manifest`);
    }

    const cspPages = { ...cspBuiltPages, ...(csp?.pages ?? {}) };
    // CSP headers are always layered on document responses by the SW (see
    // verifier.js § layerCsp). Content-verification is orthogonal: static
    // pages fall through to the SW's default `verify`; SSR routes must
    // declare `{ action: { type: 'csp' } }` explicitly to opt out of verify.
    // No implicit document-scoped rule is emitted here.
    const effectiveContentRules = contentRules ?? [];

    const payload = {
        files: fileHashes,
        pathRules: pathRules ?? [],
        contentRules: effectiveContentRules,
        mode,
        csp: {
            connectOrigins: csp?.connectOrigins ?? [],
            formActionOrigins: csp?.formActionOrigins ?? [],
            frameOrigins: csp?.frameOrigins ?? [],
            mediaOrigins: csp?.mediaOrigins ?? [],
            manifestSrcOrigins: csp?.manifestSrcOrigins ?? [],
            imgOrigins: csp?.imgOrigins ?? [],
            fontOrigins: csp?.fontOrigins ?? [],
            styleOrigins: csp?.styleOrigins ?? [],
            frameAncestors: csp?.frameAncestors ?? [],
            ...(typeof csp?.upgradeInsecureRequests === 'boolean'
                ? { upgradeInsecureRequests: csp.upgradeInsecureRequests }
                : {}),
            ...(typeof csp?.reportSample === 'boolean' ? { reportSample: csp.reportSample } : {}),
            ...(csp?.wasmUnsafeEval === true ? { wasmUnsafeEval: true } : {}),
            pages: cspPages,
        },
        ...(messages && { messages: assertValidMessages(messages) }),
        metadata: {
            buildTime: new Date().toISOString(),
            version: 'latest',
        },
    };

    let manifest;
    if (secretKey) {
        manifest = signManifest(payload, { secretKey, signatureType });
        logger.info('DappFence: manifest signed');
    } else {
        manifest = { pay: payload };
        logger.warn('DappFence: no signing keys provided, manifest is unsigned');
    }

    const out = path.join(outDir, manifestPath);
    await fs.writeFile(out, JSON.stringify(manifest, null, 2), 'utf8');
    logger.info(`DappFence: manifest written → ${manifestPath}`);
}
