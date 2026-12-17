import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRuntime, tenantId, url } from './helpers/miniflare.ts';

async function jsonBody<T>(response: { status: number; text(): Promise<string> }): Promise<T> {
  const text = await response.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`Expected JSON response (${response.status}): ${text}`);
  }
}

async function createTestApiKey(
  runtime: ReturnType<typeof createRuntime>,
  scopes: string[],
): Promise<string> {
  const res = await runtime.dispatchFetch(url('alpha', `/v1/tenants/${tenantId('alpha')}/api-keys`), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'sandbox-test-key', scopes }),
  });
  assert.equal(res.status, 201, await res.clone().text());
  return (await jsonBody<{ token: string }>(res)).token;
}

test('standalone sandbox API supports CRUD, file ops, Worker Shell exec (JSON & SSE), eval, end-user and capability isolation', async () => {
  const runtime = createRuntime();
  try {
    const token = await createTestApiKey(runtime, [
      'sandboxes:read',
      'sandboxes:write',
      'sandboxes:exec',
      'tokens:mint',
    ]);
    const authHeaders = (extra: Record<string, string> = {}) => ({
      authorization: `Bearer ${token}`,
      ...extra,
    });

    // Reject reserved id "default".
    const reserved = await runtime.dispatchFetch(url('anonymous', '/api/v1/sandboxes'), {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({ id: 'default' }),
    });
    assert.equal(reserved.status, 400);

    // Create sandbox A for end user u1 (worker-only backend) and sandbox B for u2.
    const createA = await runtime.dispatchFetch(url('anonymous', '/api/v1/sandboxes'), {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/json', 'x-weft-end-user': 'u1' }),
      body: JSON.stringify({ id: 'sbx_a', backend: 'worker', ttlSeconds: 3600, metadata: { purpose: 'test' } }),
    });
    assert.equal(createA.status, 201, await createA.clone().text());
    const sbxA = (await jsonBody<{ sandbox: { id: string; endUserId: string; expiresAt: string } }>(createA)).sandbox;
    assert.equal(sbxA.id, 'sbx_a');
    assert.equal(sbxA.endUserId, 'u1');
    assert.ok(sbxA.expiresAt);

    const createB = await runtime.dispatchFetch(url('anonymous', '/api/v1/sandboxes'), {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/json', 'x-weft-end-user': 'u2' }),
      body: JSON.stringify({ id: 'sbx_b', backend: 'auto' }),
    });
    assert.equal(createB.status, 201, await createB.clone().text());

    // End-user filtering & isolation.
    const listU1 = await runtime.dispatchFetch(url('anonymous', '/api/v1/sandboxes'), {
      headers: authHeaders({ 'x-weft-end-user': 'u1' }),
    });
    assert.equal(listU1.status, 200);
    const listedU1 = await jsonBody<{ sandboxes: { id: string }[] }>(listU1);
    assert.deepEqual(listedU1.sandboxes.map(s => s.id), ['sbx_a']);

    const crossUserGet = await runtime.dispatchFetch(url('anonymous', '/api/v1/sandboxes/sbx_b'), {
      headers: authHeaders({ 'x-weft-end-user': 'u1' }),
    });
    assert.equal(crossUserGet.status, 403);

    // File CRUD: mkdir, createIfAbsent, optimistic conflict, read, raw download, edit, search, delete.
    const mkdirRes = await runtime.dispatchFetch(url('anonymous', '/api/v1/sandboxes/sbx_a/files'), {
      method: 'PUT',
      headers: authHeaders({ 'content-type': 'application/json', 'x-weft-end-user': 'u1' }),
      body: JSON.stringify({ path: '/workspace/src', type: 'directory' }),
    });
    assert.equal(mkdirRes.status, 200, await mkdirRes.clone().text());

    const writeRes = await runtime.dispatchFetch(url('anonymous', '/api/v1/sandboxes/sbx_a/files'), {
      method: 'PUT',
      headers: authHeaders({ 'content-type': 'application/json', 'x-weft-end-user': 'u1' }),
      body: JSON.stringify({ path: '/workspace/src/app.txt', content: 'hello weft\nline two\n', expectedVersion: null }),
    });
    assert.equal(writeRes.status, 200, await writeRes.clone().text());
    const written = (await jsonBody<{ value: { version: string } }>(writeRes)).value;
    assert.ok(written.version);

    // Stale expectedVersion returns 409.
    const conflictRes = await runtime.dispatchFetch(url('anonymous', '/api/v1/sandboxes/sbx_a/files'), {
      method: 'PUT',
      headers: authHeaders({ 'content-type': 'application/json', 'x-weft-end-user': 'u1' }),
      body: JSON.stringify({ path: '/workspace/src/app.txt', content: 'overwrite', expectedVersion: null }),
    });
    assert.equal(conflictRes.status, 409);

    // Edit via PATCH and verify via GET + raw download + search.
    const editRes = await runtime.dispatchFetch(url('anonymous', '/api/v1/sandboxes/sbx_a/files'), {
      method: 'PATCH',
      headers: authHeaders({ 'content-type': 'application/json', 'x-weft-end-user': 'u1' }),
      body: JSON.stringify({
        path: '/workspace/src/app.txt',
        oldString: 'hello weft',
        newString: 'hello runtime',
        expectedVersion: written.version,
      }),
    });
    assert.equal(editRes.status, 200, await editRes.clone().text());

    const rawRes = await runtime.dispatchFetch(
      url('anonymous', '/api/v1/sandboxes/sbx_a/files?path=/workspace/src/app.txt&format=raw'),
      { headers: authHeaders({ 'x-weft-end-user': 'u1' }) },
    );
    assert.equal(rawRes.status, 200);
    assert.equal(await rawRes.text(), 'hello runtime\nline two\n');

    const searchRes = await runtime.dispatchFetch(
      url('anonymous', '/api/v1/sandboxes/sbx_a/search?query=runtime'),
      { headers: authHeaders({ 'x-weft-end-user': 'u1' }) },
    );
    assert.equal(searchRes.status, 200);
    const searchData = (await jsonBody<{ value: { matches: { path: string; line: number }[] } }>(searchRes)).value;
    assert.equal(searchData.matches.length, 1);
    assert.equal(searchData.matches[0]!.path, '/workspace/src/app.txt');

    // Exec in Worker Shell (JSON aggregated).
    const execJson = await runtime.dispatchFetch(url('anonymous', '/api/v1/sandboxes/sbx_a/exec'), {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/json', 'x-weft-end-user': 'u1' }),
      body: JSON.stringify({
        command: 'cat /workspace/src/app.txt && echo "TAG=$MY_TAG"',
        env: { MY_TAG: 'v1' },
      }),
    });
    assert.equal(execJson.status, 200, await execJson.clone().text());
    const execResult = await jsonBody<{ exitCode: number; stdout: string; backend: string }>(execJson);
    assert.equal(execResult.exitCode, 0);
    assert.equal(execResult.backend, 'worker');
    assert.match(execResult.stdout, /hello runtime/);
    assert.match(execResult.stdout, /TAG=v1/);

    // Exec with SSE streaming.
    const execSse = await runtime.dispatchFetch(url('anonymous', '/api/v1/sandboxes/sbx_a/exec'), {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/json', 'x-weft-end-user': 'u1' }),
      body: JSON.stringify({ command: 'echo stream-ok', stream: true }),
    });
    assert.equal(execSse.status, 200);
    assert.match(execSse.headers.get('content-type') ?? '', /text\/event-stream/);
    const sseText = await execSse.text();
    assert.match(sseText, /event: started/);
    assert.match(sseText, /stream-ok/);
    assert.match(sseText, /event: exit/);

    // Worker-only sandbox forbids container backend override.
    const forbiddenContainer = await runtime.dispatchFetch(url('anonymous', '/api/v1/sandboxes/sbx_a/exec'), {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/json', 'x-weft-end-user': 'u1' }),
      body: JSON.stringify({ command: 'uname -a', backend: 'container' }),
    });
    assert.equal(forbiddenContainer.status, 403);

    // Isolated JS eval reading a workspace file and returning structured output.
    const evalRes = await runtime.dispatchFetch(url('anonymous', '/api/v1/sandboxes/sbx_a/eval'), {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/json', 'x-weft-end-user': 'u1' }),
      body: JSON.stringify({
        code: `
          import { readFile } from 'node:fs/promises';
          export default async function (input) {
            const text = await readFile('/workspace/src/app.txt', 'utf8');
            return { lines: text.trim().split('\\n').length, echoed: input };
          }
        `,
        input: { n: 42 },
      }),
    });
    assert.equal(evalRes.status, 200, await evalRes.clone().text());
    const evalResult = await jsonBody<{ status: string; value?: { lines: number; echoed: { n: number } } }>(evalRes);
    assert.equal(evalResult.status, 'completed');
    assert.deepEqual(evalResult.value, { lines: 2, echoed: { n: 42 } });

    // Capability token scoped to sbx_a can read/exec sbx_a, cannot touch sbx_b.
    const capRes = await runtime.dispatchFetch(url('anonymous', '/api/v1/tokens'), {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        scopes: ['sandboxes:read', 'sandboxes:exec'],
        resource: { kind: 'sandbox', id: 'sbx_a' },
        endUserId: 'u1',
      }),
    });
    assert.equal(capRes.status, 201);
    const { token: capToken } = await jsonBody<{ token: string }>(capRes);

    const capGetA = await runtime.dispatchFetch(url('anonymous', '/api/v1/sandboxes/sbx_a'), {
      headers: { authorization: `Bearer ${capToken}` },
    });
    assert.equal(capGetA.status, 200);
    const capGetB = await runtime.dispatchFetch(url('anonymous', '/api/v1/sandboxes/sbx_b'), {
      headers: { authorization: `Bearer ${capToken}` },
    });
    assert.equal(capGetB.status, 403);

    // Clone live sandbox sbx_a -> sbx_clone and verify files were copied.
    const cloneRes = await runtime.dispatchFetch(url('anonymous', '/api/v1/sandboxes'), {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/json', 'x-weft-end-user': 'u1' }),
      body: JSON.stringify({ id: 'sbx_clone', fromSandboxId: 'sbx_a' }),
    });
    assert.equal(cloneRes.status, 201, await cloneRes.clone().text());
    const clonedFile = await runtime.dispatchFetch(
      url('anonymous', '/api/v1/sandboxes/sbx_clone/files?path=/workspace/src/app.txt&format=raw'),
      { headers: authHeaders({ 'x-weft-end-user': 'u1' }) },
    );
    assert.equal(clonedFile.status, 200);
    assert.equal(await clonedFile.text(), 'hello runtime\nline two\n');

    // Delete sbx_a and confirm 404 thereafter.
    const delRes = await runtime.dispatchFetch(url('anonymous', '/api/v1/sandboxes/sbx_a'), {
      method: 'DELETE',
      headers: authHeaders({ 'x-weft-end-user': 'u1' }),
    });
    assert.equal(delRes.status, 200);
    const afterDel = await runtime.dispatchFetch(url('anonymous', '/api/v1/sandboxes/sbx_a'), {
      headers: authHeaders({ 'x-weft-end-user': 'u1' }),
    });
    assert.equal(afterDel.status, 404);
  } finally {
    await runtime.dispose();
  }
});

test('sandbox snapshots persist in R2 and restore into new independent sandboxes', async () => {
  const runtime = createRuntime(undefined, { packages: true });
  try {
    const token = await createTestApiKey(runtime, [
      'sandboxes:read',
      'sandboxes:write',
      'sandboxes:snapshot',
    ]);
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

    const created = await runtime.dispatchFetch(url('anonymous', '/api/v1/sandboxes'), {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'sbx_src' }),
    });
    assert.equal(created.status, 201, await created.clone().text());

    const write = await runtime.dispatchFetch(url('anonymous', '/api/v1/sandboxes/sbx_src/files'), {
      method: 'PUT',
      headers,
      body: JSON.stringify({ path: '/workspace/state.json', content: '{"ok":true}\n' }),
    });
    assert.equal(write.status, 200);

    const snapRes = await runtime.dispatchFetch(url('anonymous', '/api/v1/sandboxes/sbx_src/snapshots'), {
      method: 'POST',
      headers,
      body: JSON.stringify({ metadata: { tag: 'v1' } }),
    });
    assert.equal(snapRes.status, 201, await snapRes.clone().text());
    const { snapshot } = await jsonBody<{ snapshot: { id: string; entryCount: number; totalBytes: number } }>(snapRes);
    assert.ok(snapshot.id.startsWith('snp_'));
    assert.ok(snapshot.entryCount >= 1);
    assert.ok(snapshot.totalBytes > 0);

    // Delete source sandbox before restoring to prove snapshot is independent in R2.
    assert.equal((await runtime.dispatchFetch(url('anonymous', '/api/v1/sandboxes/sbx_src'), {
      method: 'DELETE',
      headers: { authorization: `Bearer ${token}` },
    })).status, 200);

    // Restore into a brand-new sandbox.
    const restored = await runtime.dispatchFetch(url('anonymous', '/api/v1/sandboxes'), {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'sbx_restored', snapshotId: snapshot.id }),
    });
    assert.equal(restored.status, 201, await restored.clone().text());

    const readRestored = await runtime.dispatchFetch(
      url('anonymous', '/api/v1/sandboxes/sbx_restored/files?path=/workspace/state.json&format=raw'),
      { headers: { authorization: `Bearer ${token}` } },
    );
    assert.equal(readRestored.status, 200);
    assert.equal(await readRestored.text(), '{"ok":true}\n');

    const listSnaps = await runtime.dispatchFetch(url('anonymous', '/api/v1/sandboxes/snapshots'), {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(listSnaps.status, 200);
    const snapList = await jsonBody<{ snapshots: { id: string }[] }>(listSnaps);
    assert.deepEqual(snapList.snapshots.map(s => s.id), [snapshot.id]);
  } finally {
    await runtime.dispose();
  }
});
