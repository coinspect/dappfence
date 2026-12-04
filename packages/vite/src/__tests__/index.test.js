import { describe, it, expect, vi, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import dappfence from '../index.js';

const SECRET_KEY = '2d8fbeb769203997d2baa6ef960ab1a39af01dd9eef9caa212e927df77288832';

let tmpDirs = [];

afterEach(async () => {
    await Promise.all(tmpDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
    tmpDirs = [];
});

async function makeOutDir(files) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dappfence-vite-'));
    tmpDirs.push(dir);
    for (const [rel, content] of Object.entries(files)) {
        const abs = path.join(dir, rel);
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, content, 'utf8');
    }
    return dir;
}

function runPlugin(plugin, outDir, base = '/') {
    plugin.configResolved({ root: outDir, build: { outDir: '.' }, base });
    return plugin.closeBundle();
}

describe('@dappfence/vite plugin shape', () => {
    it('declares build-only, post-enforced Rollup hooks', () => {
        const plugin = dappfence({ secretKey: SECRET_KEY });
        expect(plugin.name).toBe('@dappfence/vite');
        expect(plugin.apply).toBe('build');
        expect(plugin.enforce).toBe('post');
        expect(typeof plugin.configResolved).toBe('function');
        expect(typeof plugin.closeBundle).toBe('function');
    });

    it('rejects a manifestSignatureType the build-time signer cannot produce', () => {
        expect(() =>
            dappfence({ secretKey: SECRET_KEY, manifestSignatureType: 'unknown-scheme' })
        ).toThrow(/manifestSignatureType "unknown-scheme" is not supported/);
    });

    it('accepts personal-sign-alt now that signManifest produces it', () => {
        expect(() =>
            dappfence({ secretKey: SECRET_KEY, manifestSignatureType: 'personal-sign-alt' })
        ).not.toThrow();
    });

    it('throws in configResolved when no secretKey is available', () => {
        const plugin = dappfence({});
        expect(() => plugin.configResolved({ root: '/tmp', build: { outDir: 'dist' } })).toThrow(
            /secretKey is required/
        );
    });

    it('falls back to DAPPFENCE_SECRET_KEY when no option is passed', () => {
        process.env.DAPPFENCE_SECRET_KEY = SECRET_KEY;
        try {
            const plugin = dappfence({});
            expect(() =>
                plugin.configResolved({ root: '/tmp', build: { outDir: 'dist' } })
            ).not.toThrow();
        } finally {
            delete process.env.DAPPFENCE_SECRET_KEY;
        }
    });

    // Vite never copies `.env` into process.env — the parsed files only reach
    // import.meta.env, and only for envPrefix-matching keys — so the plugin has
    // to load them itself or a key kept solely in `.env` is invisible.
    it('reads DAPPFENCE_SECRET_KEY from `.env` in envDir', async () => {
        const root = await makeOutDir({ '.env': `DAPPFENCE_SECRET_KEY=${SECRET_KEY}\n` });
        const plugin = dappfence({});
        expect(() =>
            plugin.configResolved({
                root,
                envDir: root,
                mode: 'production',
                build: { outDir: '.' },
            })
        ).not.toThrow();
    });

    it('lets a real environment variable outrank the `.env` entry', async () => {
        const root = await makeOutDir({ '.env': 'DAPPFENCE_SECRET_KEY=not-a-valid-key\n' });
        process.env.DAPPFENCE_SECRET_KEY = SECRET_KEY;
        try {
            const plugin = dappfence({});
            expect(() =>
                plugin.configResolved({
                    root,
                    envDir: root,
                    mode: 'production',
                    build: { outDir: '.' },
                })
            ).not.toThrow();
        } finally {
            delete process.env.DAPPFENCE_SECRET_KEY;
        }
    });
});

// A dev key hardcoded in vite.config.js silently outranks CI's real key, so the
// production manifest gets signed with a key committed to the repository. The
// precedence is intended; the silence is what makes it dangerous.
describe('@dappfence/vite conflicting secretKey sources', () => {
    const OTHER_KEY = 'a'.repeat(64);

    const run = async (options, env) => {
        const root = await makeOutDir({});
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const prev = process.env.DAPPFENCE_SECRET_KEY;
        if (env === undefined) {
            delete process.env.DAPPFENCE_SECRET_KEY;
        } else {
            process.env.DAPPFENCE_SECRET_KEY = env;
        }
        try {
            dappfence(options).configResolved({
                root,
                envDir: root,
                mode: 'production',
                build: { outDir: '.' },
            });
            return warn.mock.calls.map(([m]) => m).join('\n');
        } finally {
            warn.mockRestore();
            if (prev === undefined) {
                delete process.env.DAPPFENCE_SECRET_KEY;
            } else {
                process.env.DAPPFENCE_SECRET_KEY = prev;
            }
        }
    };

    it('warns when an explicit option and the env var are both set and differ', async () => {
        expect(await run({ secretKey: SECRET_KEY }, OTHER_KEY)).toMatch(
            /both set, and they differ/
        );
    });

    it('does not warn when only the explicit option is set', async () => {
        expect(await run({ secretKey: SECRET_KEY }, undefined)).toBe('');
    });

    it('does not warn when the two sources agree', async () => {
        expect(await run({ secretKey: SECRET_KEY }, SECRET_KEY)).toBe('');
    });

    // signManifest strips `0x` and decodes case-insensitively, so these are the
    // same key and must not be reported as a conflict.
    it('treats `0x`-prefixed and upper-case spellings as the same key', async () => {
        expect(await run({ secretKey: `0x${SECRET_KEY.toUpperCase()}` }, SECRET_KEY)).toBe('');
    });
});

describe('@dappfence/vite closeBundle', () => {
    it('copies dappfence.js, injects the script tag, and writes a signed manifest', async () => {
        const outDir = await makeOutDir({
            'index.html': '<html><head></head><body>hi</body></html>',
        });
        const plugin = dappfence({ secretKey: SECRET_KEY });
        await runPlugin(plugin, outDir);

        const html = await fs.readFile(path.join(outDir, 'index.html'), 'utf8');
        expect(html).toContain('<script src="/dappfence.js"');

        const scriptStat = await fs.stat(path.join(outDir, 'dappfence.js'));
        expect(scriptStat.isFile()).toBe(true);

        const manifest = JSON.parse(
            await fs.readFile(path.join(outDir, 'integrity-manifest.json'), 'utf8')
        );
        expect(manifest.sig).toBeTruthy();
        expect(manifest.pay.files['/index.html']).toBeTruthy();
        expect(manifest.pay.files['/dappfence.js']).toBeTruthy();
    });

    it('signs the `messages` directory into the manifest', async () => {
        const outDir = await makeOutDir({
            'index.html': '<html><head></head><body>hi</body></html>',
            'dappfence-messages/es.json': JSON.stringify({ 'emergency.contact': 'Escribinos' }),
        });
        const plugin = dappfence({ secretKey: SECRET_KEY, messages: 'dappfence-messages' });
        await runPlugin(plugin, outDir);

        const manifest = JSON.parse(
            await fs.readFile(path.join(outDir, 'integrity-manifest.json'), 'utf8')
        );
        expect(manifest.pay.messages).toEqual({ es: { 'emergency.contact': 'Escribinos' } });
    });

    it('fails the build on an unknown message key', async () => {
        const outDir = await makeOutDir({
            'index.html': '<html><head></head><body>hi</body></html>',
            'dappfence-messages/es.json': JSON.stringify({ 'emergency.typo': 'x' }),
        });
        const plugin = dappfence({ secretKey: SECRET_KEY, messages: 'dappfence-messages' });
        await expect(runPlugin(plugin, outDir)).rejects.toThrow(/emergency\.typo/);
    });

    it('writes SPA-fallback routes, injects them, and hashes them under their web path', async () => {
        const outDir = await makeOutDir({
            'index.html': '<html><head></head><body>app</body></html>',
        });
        const plugin = dappfence({
            secretKey: SECRET_KEY,
            spaFallback: ['/btc', '/baby', '/rewards'],
        });
        await runPlugin(plugin, outDir);

        for (const route of ['btc', 'baby', 'rewards']) {
            const html = await fs.readFile(path.join(outDir, route), 'utf8');
            expect(html).toContain('<script src="/dappfence.js"');
        }

        const manifest = JSON.parse(
            await fs.readFile(path.join(outDir, 'integrity-manifest.json'), 'utf8')
        );
        expect(manifest.pay.files['/btc']).toBeTruthy();
        expect(manifest.pay.files['/baby']).toBeTruthy();
        expect(manifest.pay.files['/rewards']).toBeTruthy();
    });

    it('does not inject the script tag into an extensionless file outside spaFallback', async () => {
        const outDir = await makeOutDir({
            'index.html': '<html><head></head><body>app</body></html>',
            calculator: 'not html, just a stray extensionless file',
        });
        const plugin = dappfence({ secretKey: SECRET_KEY, spaFallback: ['/btc'] });
        await runPlugin(plugin, outDir);

        const stray = await fs.readFile(path.join(outDir, 'calculator'), 'utf8');
        expect(stray).toBe('not html, just a stray extensionless file');

        const manifest = JSON.parse(
            await fs.readFile(path.join(outDir, 'integrity-manifest.json'), 'utf8')
        );
        // still hashed — walk() tracks every file regardless of extension —
        // just not treated as an injectable page.
        expect(manifest.pay.files['/calculator']).toBeTruthy();
    });

    it('respects an explicit pageFilter override instead of the spaFallback default', async () => {
        const outDir = await makeOutDir({
            'index.html': '<html><head></head><body>app</body></html>',
        });
        const plugin = dappfence({
            secretKey: SECRET_KEY,
            spaFallback: ['/btc'],
            pageFilter: () => false,
        });
        await runPlugin(plugin, outDir);

        const html = await fs.readFile(path.join(outDir, 'index.html'), 'utf8');
        expect(html).not.toContain('<script src="/dappfence.js"');
        const btc = await fs.readFile(path.join(outDir, 'btc'), 'utf8');
        expect(btc).not.toContain('<script src="/dappfence.js"');
    });

    it('prefixes web paths with a non-root base', async () => {
        const outDir = await makeOutDir({
            'index.html': '<html><head></head><body>app</body></html>',
        });
        const plugin = dappfence({ secretKey: SECRET_KEY });
        await runPlugin(plugin, outDir, '/my-app/');

        const manifest = JSON.parse(
            await fs.readFile(path.join(outDir, 'integrity-manifest.json'), 'utf8')
        );
        expect(manifest.pay.files['/my-app/index.html']).toBeTruthy();
        expect(manifest.pay.files['/my-app/dappfence.js']).toBeTruthy();

        // The injected script tag must request assets under the base path too —
        // otherwise the browser looks for them at the domain root and 404s.
        const html = await fs.readFile(path.join(outDir, 'index.html'), 'utf8');
        expect(html).toContain('src="/my-app/dappfence.js"');
        expect(html).toContain('data-manifest="/my-app/integrity-manifest.json"');
        expect(html).not.toContain('src="/dappfence.js"');
    });
});

describe('path containment', () => {
    it('rejects a scriptSrc that escapes outDir', async () => {
        const outDir = await makeOutDir({
            'index.html': '<html><head></head><body>app</body></html>',
        });
        const plugin = dappfence({ secretKey: SECRET_KEY, scriptSrc: '/../../evil.js' });
        await expect(runPlugin(plugin, outDir)).rejects.toThrow(
            /scriptSrc ".*evil\.js" resolves outside/
        );
    });

    it('rejects a spaFallback route that escapes outDir', async () => {
        const outDir = await makeOutDir({
            'index.html': '<html><head></head><body>app</body></html>',
        });
        const plugin = dappfence({
            secretKey: SECRET_KEY,
            spaFallback: ['/../../evil'],
        });
        await expect(runPlugin(plugin, outDir)).rejects.toThrow(
            /spaFallback ".*evil" resolves outside/
        );
    });

    it('rejects a spaFallbackSource that escapes outDir (arbitrary file read)', async () => {
        const outDir = await makeOutDir({
            'index.html': '<html><head></head><body>app</body></html>',
        });
        const plugin = dappfence({
            secretKey: SECRET_KEY,
            spaFallback: ['/about'],
            spaFallbackSource: '../../../etc/passwd',
        });
        await expect(runPlugin(plugin, outDir)).rejects.toThrow(
            /spaFallbackSource ".*passwd" resolves outside/
        );
    });

    it('rejects a manifestPath that escapes outDir', async () => {
        const outDir = await makeOutDir({
            'index.html': '<html><head></head><body>app</body></html>',
        });
        const plugin = dappfence({
            secretKey: SECRET_KEY,
            manifestPath: '../../evil-manifest.json',
        });
        await expect(runPlugin(plugin, outDir)).rejects.toThrow(
            /manifestPath ".*evil-manifest\.json" resolves outside/
        );
    });
});

describe('base normalization', () => {
    it('rejects a relative base', async () => {
        const outDir = await makeOutDir({
            'index.html': '<html><head></head><body>app</body></html>',
        });
        const plugin = dappfence({ secretKey: SECRET_KEY });
        expect(() => runPlugin(plugin, outDir, './')).toThrow(/base "\.\/" is relative/);
    });

    it('rejects a full-URL base', async () => {
        const outDir = await makeOutDir({
            'index.html': '<html><head></head><body>app</body></html>',
        });
        const plugin = dappfence({ secretKey: SECRET_KEY });
        expect(() => runPlugin(plugin, outDir, 'https://cdn.example.com/assets/')).toThrow(
            /is a full URL/
        );
    });
});
