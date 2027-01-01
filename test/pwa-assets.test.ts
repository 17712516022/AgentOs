import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openStorage } from '../src/storage/database.js';
import { Workbench } from '../src/v2/core.js';
import type { Runtime } from '../src/v2/runtime.js';
import { listen } from '../src/v2/server.js';

test('PWA 静态资源无需登录即可读取，清单、Service Worker 与离线页完整', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agentos-pwa-'));
  const runtime: Runtime = { id: 'test', label: 'Fixture Runtime', version: 'fixture', available: false,
    run: async () => { throw new Error('unused'); } };
  const storage = openStorage(join(root, 'db'));
  const bench = new Workbench(storage, runtime, [root]);
  const { origin, server, closeRealtime } = await listen(bench, 0);
  try {
    const manifestResponse = await fetch(origin + '/manifest.webmanifest');
    assert.equal(manifestResponse.status, 200);
    assert.match(manifestResponse.headers.get('content-type') ?? '', /^application\/manifest\+json/);
    assert.equal(manifestResponse.headers.get('cache-control'), 'no-cache');
    const manifest = await manifestResponse.json() as {
      name: string; start_url: string; display: string; theme_color: string;
      icons: { src: string; sizes: string; type: string; purpose: string }[];
    };
    assert.equal(manifest.start_url, '/');
    assert.equal(manifest.display, 'standalone');
    assert.match(manifest.name, /Agent OS/);
    assert.match(manifest.theme_color, /^#[0-9a-f]{6}$/i);
    assert.ok(manifest.icons.some((icon) => icon.sizes === '192x192' && icon.purpose === 'any'));
    assert.ok(manifest.icons.some((icon) => icon.sizes === '512x512' && icon.purpose === 'any'));
    assert.ok(manifest.icons.some((icon) => icon.sizes === '512x512' && icon.purpose === 'maskable'));
    for (const icon of manifest.icons) {
      const response = await fetch(origin + icon.src);
      assert.equal(response.status, 200, icon.src);
      assert.match(response.headers.get('content-type') ?? '', /^image\/png/);
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.equal(bytes.subarray(1, 4).toString(), 'PNG');
    }

    const workerResponse = await fetch(origin + '/sw.js');
    assert.equal(workerResponse.status, 200);
    assert.match(workerResponse.headers.get('content-type') ?? '', /^text\/javascript/);
    assert.equal(workerResponse.headers.get('cache-control'), 'no-cache');
    const worker = await workerResponse.text();
    assert.match(worker, /agentos-shell-/);
    assert.match(worker, /offline\.html/);
    assert.match(worker, /caches\.match\('\/'\)/);
    assert.match(worker, /url\.pathname\.startsWith\('\/api\/'\)/);

    const offlineResponse = await fetch(origin + '/offline.html');
    assert.equal(offlineResponse.status, 200);
    assert.match(await offlineResponse.text(), /无法连接本机工作台/);

    const appResponse = await fetch(origin + '/');
    assert.equal(appResponse.status, 200);
    assert.match(appResponse.headers.get('content-security-policy') ?? '', /worker-src 'self'/);
    assert.match(appResponse.headers.get('content-security-policy') ?? '', /manifest-src 'self'/);
    assert.match(appResponse.headers.get('content-security-policy') ?? '', /img-src 'self' data:/);
    const appHtml = await appResponse.text();
    assert.match(appHtml, /rel="manifest" href="\/manifest\.webmanifest"/);
    assert.match(appHtml, /id="offline-banner"/);
    assert.match(appHtml, /id="pwa-install"/);
    assert.equal((await fetch(origin + '/api/v1/overview')).status, 401);
  } finally {
    closeRealtime();
    const drained = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections?.();
    await drained;
    storage.close();
    rmSync(root, { recursive: true, force: true });
  }
});
