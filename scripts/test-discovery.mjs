import fs from 'node:fs';
import { join } from 'node:path';

// These directories have separate browser/GPU runners.
/** @param {string} name */
function isSeparateSuite(name) {
    return name === 'browser' || name === 'gpu';
}

// Reuse is opt-in within one CI job. Fall back to a full build if any of its
// published entrypoints (including stylesheets and declarations) disappeared.
/** @param {string} packagesDir */
export function hasBuiltEntrypoints(packagesDir) {
    const packages = fs.readdirSync(packagesDir, { withFileTypes: true }).filter(entry => entry.isDirectory());
    return packages.length > 0 && packages.every(({ name }) => {
        const dir = join(packagesDir, name);
        const manifest = JSON.parse(fs.readFileSync(join(dir, 'package.json'), 'utf8'));
        const pending = Object.values(manifest.exports ?? {});
        while (pending.length > 0) {
            const entry = pending.pop();
            if (typeof entry === 'string') {
                if (entry.startsWith('./dist/') && !fs.statSync(join(dir, entry), { throwIfNoEntry: false })?.isFile()) return false;
            } else if (entry) {
                pending.push(...Object.values(entry));
            }
        }
        return true;
    });
}

// Configured roots must exist, but may contain no Node tests (e.g. browser-only).
/** @param {string} dir @returns {string[]} */
export function collectTestFiles(dir) {
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Cannot read test directory "${dir}": ${message}`, { cause: error });
    }

    const files = [];
    for (const entry of entries) {
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
            if (!isSeparateSuite(entry.name)) {
                files.push(...collectTestFiles(fullPath));
            }
        } else if (entry.isFile() && entry.name.endsWith('.test.ts')) {
            files.push(fullPath);
        }
    }
    return files;
}

/**
 * @param {string} rootDir Absolute repository root.
 * @param {readonly string[]} discovered Absolute paths selected by the default runner.
 * @param {readonly string[]} tracked Repository-relative paths from git ls-files -z.
 */
export function assertTrackedTestCoverage(rootDir, discovered, tracked) {
    const selected = new Set(discovered);
    const missing = tracked.filter(path => path.endsWith('.test.ts')
        && !path.split('/').some(isSeparateSuite)
        && !selected.has(join(rootDir, path)));
    if (missing.length > 0) {
        throw new Error('Tracked Node tests missing from defaultTestRoots in scripts/run-tests.mjs:\n'
            + missing.map(path => `  ${path}`).join('\n'));
    }
}
