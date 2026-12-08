// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { buildSync } from 'esbuild';
import { readFileSync } from 'node:fs';

// The sign-in service is a library until R11 (passkeys) and the real client
// registry exist. Nothing the Worker serves may reach it, and the test-only
// hooks (completeOwner skips the owner delay, dumpStore returns stored rows)
// must not be in the production Worker bundle.
describe('identity service is not reachable from the production Worker', () => {
  const bundle = () =>
    buildSync({
      entryPoints: ['worker/index.ts'], bundle: true, write: false, format: 'esm', platform: 'neutral',
      external: ['@ocr/ui/*', '@ocr/ui'], logLevel: 'silent',
    }).outputFiles[0]!.text;

  it('the Worker bundle holds neither completeOwner nor dumpStore', () => {
    const out = bundle();
    expect(out.includes('completeOwner')).toBe(false);
    expect(out.includes('dumpStore')).toBe(false);
  });

  it('worker/index.ts does not import the identity folder', () => {
    expect(/identity\//.test(readFileSync('worker/index.ts', 'utf8'))).toBe(false);
  });
});
