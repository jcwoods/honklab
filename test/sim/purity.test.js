// Guards the architecture rule: the simulation core runs in plain Node and
// in a Web Worker, so it may not import Electron, Node built-ins or the DOM.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function jsFiles(dir) {
  return readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f);
    if (statSync(p).isDirectory()) return jsFiles(p);
    return p.endsWith('.js') ? [p] : [];
  });
}

describe('simulation core purity', () => {
  const files = [...jsFiles(path.join(root, 'src/sim')), ...jsFiles(path.join(root, 'src/shared'))];

  it('has files to check', () => expect(files.length).toBeGreaterThan(0));

  for (const f of files) {
    it(`${path.relative(root, f)} imports only relative modules`, () => {
      const src = readFileSync(f, 'utf8');
      const specs = [...src.matchAll(/(?:import|export)[^'"]*from\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]/g)]
        .map((m) => m[1] ?? m[2]);
      for (const s of specs) expect(s.startsWith('./') || s.startsWith('../'), s).toBe(true);
      const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      expect(code).not.toMatch(/\b(document|window)\./);
    });
  }
});
