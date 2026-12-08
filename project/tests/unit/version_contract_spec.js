import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (path) => JSON.parse(readFileSync(resolve(root, path), 'utf8'));
function assertVersions(manifest, pkg, lock) {
    const parts = String(manifest.version).split('.');
    if (
        parts.length < 1 ||
        parts.length > 4 ||
        !parts.every(
            (part) => /^(0|[1-9][0-9]*)$/.test(part) && Number(part) <= 65535,
        ) ||
        parts.every((part) => Number(part) === 0)
    )
        throw new Error('invalid extension version');
    if (
        [pkg.version, lock.version, lock.packages[''].version].some(
            (version) => version !== manifest.version,
        )
    )
        throw new Error('version mismatch');
    if (pkg.private !== true)
        throw new Error('development package must stay private');
}
function assertEntrypoints(
    scripts,
    exists = (path) => existsSync(resolve(root, path)),
) {
    for (const command of Object.values(scripts)) {
        for (const reference of command.matchAll(
            /(?:scripts\/[^\s"']+|tests\/[^\s"']+|vitest[^\s"']*\.config\.ts)/g,
        )) {
            if (!exists(reference[0]))
                throw new Error('missing reference: ' + reference[0]);
        }
    }
}

describe('standalone source contracts', () => {
    it('aligns manifest, private package and both lockfile root versions', () => {
        expect(read('extension/manifest.json').minimum_chrome_version).toBe(
            '96',
        );
        assertVersions(
            read('extension/manifest.json'),
            read('package.json'),
            read('package-lock.json'),
        );
    });
    it('detects mismatched and invalid versions in synthetic fixtures', () => {
        const pkg = { version: '1.2.0', private: true };
        const lock = {
            version: '1.2.0',
            packages: { '': { version: '1.2.0' } },
        };
        expect(() => assertVersions({ version: '1.2.1' }, pkg, lock)).toThrow(
            'version mismatch',
        );
        for (const version of ['0', '1.02', '1.65536', '1.2.3.4.5', 'beta'])
            expect(() => assertVersions({ version }, pkg, lock)).toThrow(
                'invalid',
            );
        expect(() =>
            assertVersions(
                { version: '1.2.0' },
                { ...pkg, private: false },
                lock,
            ),
        ).toThrow('private');
    });
    it('references existing validation entrypoints and includes syntax in check', () => {
        const { scripts } = read('package.json');
        assertEntrypoints(scripts);
        for (const step of [
            'build',
            'verify:syntax',
            'coverage',
            'verify:extension',
            'verify:policy',
        ])
            expect(scripts.check).toContain(`npm run ${step}`);
        expect(scripts.check).toContain('npm test');
        expect(scripts['verify:ledger']).toBeUndefined();
        expect(() =>
            assertEntrypoints(
                { broken: 'vitest run --config vitest.missing.config.ts' },
                () => false,
            ),
        ).toThrow('missing reference');
    });
});
