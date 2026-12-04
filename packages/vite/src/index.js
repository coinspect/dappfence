/**
 * @dappfence/vite — Vite plugin
 *
 * Usage in vite.config.js:
 *
 *   import dappfence from '@dappfence/vite';
 *
 *   export default defineConfig({
 *     plugins: [
 *       react(),
 *       // dappfence should be listed last — its closeBundle hook walks and
 *       // hashes the output directory, so plugins that write extra files
 *       // into outDir must run first.
 *       dappfence(),
 *     ],
 *   });
 *
 * The signing key is read from DAPPFENCE_SECRET_KEY — either a real environment
 * variable or an entry in the project's `.env` file — unless a `secretKey`
 * option is passed explicitly.
 *
 * Scope: plain Vite SPA/MPA builds with static HTML output. Meta-frameworks
 * built on Vite (Astro, Next.js, SvelteKit, Nuxt, Remix, …) have their own
 * output layout and SSR routes and are not covered here — use
 * @dappfence/astro or @dappfence/next for those.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv } from 'vite';
import {
    calculateFileHash,
    deriveIdentity,
    SUPPORTED_SIGNATURE_TYPES,
} from '@dappfence/manifest-tools';
import {
    generateManifest,
    resolveContained,
    normalizeBase,
} from '@dappfence/manifest-tools/manifest';
import { loadMessages } from '@dappfence/manifest-tools/messages';

const resolveDappfenceJsPath = (scriptSrc) =>
    fileURLToPath(
        import.meta.resolve(
            scriptSrc.endsWith('.dev.js') ? '@dappfence/core/dev' : '@dappfence/core'
        )
    );

const logger = {
    info: (msg) => console.log(msg),
    warn: (msg) => console.warn(msg),
    error: (msg) => console.error(msg),
};

// The same key can be written with or without the `0x` prefix and in either
// case — signManifest strips and decodes both — so compare the decoded form,
// not the literal strings, or an equivalent pair reads as a conflict.
const sameKey = (a, b) => a.replace(/^0x/, '').toLowerCase() === b.replace(/^0x/, '').toLowerCase();

const DEFAULTS = {
    scriptSrc: '/dappfence.js',
    manifestUrl: '/integrity-manifest.json',
    manifestSignatureType: 'noble-secp256k1-recovered-eth',
    manifestPath: 'integrity-manifest.json',
    mode: 'protected',
    appSW: null,
    warningUrl: null,
    exclude: [],
    // Extensionless routes (e.g. '/btc') copied from spaFallbackSource into
    // outDir before hashing. Solves static hosts that lack a catch-all
    // rewrite to index.html for a client-side router: the copies get the
    // bootstrap script tag injected and are tracked in the manifest exactly
    // like any other page, with no separate postbuild `cp` step required.
    spaFallback: [],
    spaFallbackSource: 'index.html',
};

export default function dappfence(options = {}) {
    // Separate the signing key from public opts so it never contaminates
    // serialised output or script attributes.
    const { secretKey: explicitKey, ...publicOptions } = options;
    const opts = { ...DEFAULTS, ...publicOptions };

    // signManifest only ever produces one signature type — a manifest signed
    // with a manifestSignatureType this package can't actually sign would
    // declare a different type in the script tag than the one the manifest
    // was really signed with, and the SW would reject it as an unsupported
    // or mismatched signature.
    if (!SUPPORTED_SIGNATURE_TYPES.includes(opts.manifestSignatureType)) {
        throw new Error(
            `[@dappfence/vite] manifestSignatureType "${opts.manifestSignatureType}" is not ` +
                `supported by the build-time signer (supported: ${SUPPORTED_SIGNATURE_TYPES.join(', ')}).`
        );
    }

    // Resolved in configResolved, not here: reading `.env` needs the resolved
    // envDir and mode, which only the hook's `config` provides.
    let secretKey = null;

    let resolvedOutDir;
    // Normalized base path (e.g. '/my-app'); empty string when site is at root.
    let resolvedBase = '';
    // Project root; the `messages` directory is resolved against it.
    let resolvedRoot = process.cwd();

    return {
        name: '@dappfence/vite',
        apply: 'build',
        enforce: 'post',

        configResolved(config) {
            // Vite never copies `.env` into `process.env` — the parsed files only
            // reach `import.meta.env`, and only for keys matching envPrefix. So a key
            // that lives solely in `.env` is invisible to
            // `process.env.DAPPFENCE_SECRET_KEY`. Load it the same way Vite does,
            // taking only the one variable we need rather than the whole environment.
            // loadEnv overlays process.env on top of the parsed files, so a real
            // environment variable still outranks a `.env` entry, as documented.
            // The environment value is read even when an explicit key wins, so a
            // silent conflict between the two can be reported below.
            const envDir = config.envDir ?? config.root ?? process.cwd();
            const envKey =
                loadEnv(config.mode ?? 'production', envDir, '').DAPPFENCE_SECRET_KEY || null;
            secretKey = explicitKey || envKey || null;

            if (!secretKey) {
                throw new Error(
                    '[@dappfence/vite] secretKey is required. ' +
                        'Pass it via the plugin option or set the DAPPFENCE_SECRET_KEY environment variable.'
                );
            }

            // A hardcoded development key in vite.config.js silently outranks the
            // real key in CI, so the production manifest ends up signed with a key
            // committed to the repository — and anyone who can read the repo can then
            // sign a manifest the deployed site trusts. The precedence is intended and
            // documented; what makes it dangerous is that it is invisible.
            if (explicitKey && envKey && !sameKey(explicitKey, envKey)) {
                logger.warn(
                    'DappFence: a `secretKey` option and DAPPFENCE_SECRET_KEY are both set, ' +
                        'and they differ. The explicit option wins, so this manifest is signed ' +
                        'with the key in your config — not the one in the environment. If the ' +
                        'config key is a development fallback, write it as ' +
                        '`secretKey: process.env.DAPPFENCE_SECRET_KEY ?? DEV_KEY` so the ' +
                        'environment takes over, or drop the option entirely.'
                );
            }

            // Derive the signer identity from secretKey so users don't have to supply it.
            if (!opts.manifestSignatureIdentity) {
                opts.manifestSignatureIdentity = deriveIdentity(secretKey);
            }

            resolvedOutDir = path.resolve(config.root, config.build.outDir);
            resolvedRoot = config.root;
            resolvedBase = normalizeBase(config.base ?? '/', '[@dappfence/vite]');
        },

        // Fires after Vite has written the build output to disk. This:
        //   1. Copies dappfence.js from @dappfence/core into outDir at scriptSrc.
        //   2. Writes any configured SPA-fallback route copies.
        //   3. Injects the script tag into every page (main HTML + fallbacks),
        //      hashes every tracked file, signs, and writes the manifest.
        async closeBundle() {
            const outDir = resolvedOutDir;

            const destRel = opts.scriptSrc.replace(/^\//, '');
            const destAbs = await resolveContained(outDir, destRel, '[@dappfence/vite] scriptSrc');
            await fs.mkdir(path.dirname(destAbs), { recursive: true });
            await fs.copyFile(resolveDappfenceJsPath(opts.scriptSrc), destAbs);
            logger.info(`DappFence: copied dappfence.js → ${destRel}`);

            // Hash the copied file and pass it as scriptHash so it is always in
            // the manifest under the exact scriptSrc URL, and exclude it from the
            // walk so a stale dappfence build file in outDir cannot appear in the
            // manifest under the wrong key.
            const scriptSrcWebKey = resolvedBase + opts.scriptSrc;
            const dappfenceScriptHash = calculateFileHash(await fs.readFile(destAbs));

            const fallbackWebPaths = new Set();
            if (opts.spaFallback.length) {
                const sourceAbs = await resolveContained(
                    outDir,
                    opts.spaFallbackSource,
                    '[@dappfence/vite] spaFallbackSource'
                );
                const sourceHtml = await fs.readFile(sourceAbs, 'utf8');
                for (const route of opts.spaFallback) {
                    const rel = route.replace(/^\//, '');
                    const targetAbs = await resolveContained(
                        outDir,
                        rel,
                        '[@dappfence/vite] spaFallback'
                    );
                    await fs.mkdir(path.dirname(targetAbs), { recursive: true });
                    await fs.writeFile(targetAbs, sourceHtml, 'utf8');
                    fallbackWebPaths.add(resolvedBase + route);
                }
                logger.info(
                    `DappFence: wrote ${opts.spaFallback.length} SPA-fallback route(s) from ${opts.spaFallbackSource}`
                );
            }

            // Default page matching is extension-based (.html/.htm); fallback
            // routes are extensionless, so they're matched explicitly by web
            // path. Passing an explicit pageFilter overrides this entirely.
            const pageFilter =
                opts.pageFilter ||
                ((webPath, ext) =>
                    ext === '.html' || ext === '.htm' || fallbackWebPaths.has(webPath));

            await resolveContained(outDir, opts.manifestPath, '[@dappfence/vite] manifestPath');

            await generateManifest({
                outDir,
                manifestPath: opts.manifestPath,
                exclude: [...opts.exclude, scriptSrcWebKey],
                secretKey,
                signatureType: opts.manifestSignatureType,
                mode: opts.mode,
                pathRules: opts.pathRules,
                contentRules: opts.contentRules,
                pageFilter,
                // The injected <script> tag's src/data-manifest must be resolved
                // against the site's base path too, or the browser requests them
                // at the domain root instead of where the build is actually
                // deployed (config.base) — see resolvedBase above.
                scriptAttrs: {
                    ...opts,
                    scriptSrc: resolvedBase + opts.scriptSrc,
                    manifestUrl: opts.manifestUrl && resolvedBase + opts.manifestUrl,
                },
                logger,
                scriptHash: { [scriptSrcWebKey]: dappfenceScriptHash },
                pathPrefix: resolvedBase,
                csp: opts.csp,
                ...(opts.messages && {
                    messages: await loadMessages(resolvedRoot, opts.messages),
                }),
            });
        },
    };
}
