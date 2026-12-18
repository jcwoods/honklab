import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

// protocol.js imports electron for the runtime handler; stub it so the pure
// path-resolution logic can be tested headless.
vi.mock('electron', () => ({ net: {}, protocol: {} }));
const { resolveRequest } = await import('../../src/main/protocol.js');

const root = path.resolve('/app');
const under = (rel) => path.join(root, ...rel.split('/'));

describe('resolveRequest', () => {
  it('serves allowed folders', () => {
    expect(resolveRequest('app://bundle/src/renderer/index.html', root)).toBe(under('src/renderer/index.html'));
    expect(resolveRequest('app://bundle/src/sim/engine.js', root)).toBe(under('src/sim/engine.js'));
    expect(resolveRequest('app://bundle/config/defaults.json', root)).toBe(under('config/defaults.json'));
    expect(resolveRequest('app://bundle/node_modules/leaflet/dist/leaflet.css', root)).toBe(under('node_modules/leaflet/dist/leaflet.css'));
  });
  it('refuses main, preload, node_modules and traversal', () => {
    expect(resolveRequest('app://bundle/src/main/main.js', root)).toBeNull();
    expect(resolveRequest('app://bundle/src/preload/preload.cjs', root)).toBeNull();
    expect(resolveRequest('app://bundle/node_modules/x/index.js', root)).toBeNull();
    expect(resolveRequest('app://bundle/src/renderer/../../package.json', root)).toBeNull();
    expect(resolveRequest('app://bundle/src/renderer/%2e%2e/%2e%2e/package.json', root)).toBeNull();
    // Encoded backslashes: separators on Windows, so they could hide "..".
    expect(resolveRequest('app://bundle/src/renderer/..%5C..%5Csrc/main/main.js', root)).toBeNull();
    expect(resolveRequest('app://bundle/src/renderer/%5Cindex.html', root)).toBeNull();
    expect(resolveRequest('app://bundle/src/renderer/index.html%00.js', root)).toBeNull();
  });
  it('refuses other hosts and schemes', () => {
    expect(resolveRequest('app://evil/src/renderer/index.html', root)).toBeNull();
    expect(resolveRequest('file:///app/src/renderer/index.html', root)).toBeNull();
  });
});
