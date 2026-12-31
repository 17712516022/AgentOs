import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Workbench } from '../src/v2/core.js';
import { listen } from '../src/v2/server.js';

test('本机访问码可请求关闭工作台，未认证请求被拒绝', async () => {
  let closed = 0;
  const workbench = {
    inspection: false,
    start() {},
    setMcpEndpoint() {},
    audit: { denied() {} },
  } as unknown as Workbench;
  const { origin, token, server, closeRealtime } = await listen(workbench, 0, {
    shutdown: () => { closed += 1; },
  });
  try {
    const unauthorized = await fetch(origin + '/api/v1/shutdown', {
      method: 'POST', headers: { Origin: origin },
    });
    assert.equal(unauthorized.status, 401);
    const response = await fetch(origin + '/api/v1/shutdown', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { closing: true });
    for (let attempt = 0; attempt < 100 && closed === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(closed, 1);
  } finally {
    closeRealtime();
    const drained = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections?.();
    await drained;
  }
});
