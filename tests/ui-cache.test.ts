import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRuntime, url } from './helpers/miniflare.ts';
import {readFileSync} from 'node:fs';

test('the environment document preloads every boot graph bundle and only revision-matched bundles are cached as immutable', {timeout: 60_000}, async () => {
  const runtime = createRuntime(undefined, {browser: true});
  try {
    const graph = await (await runtime.dispatchFetch(url('alpha', '/harness/boot.json'))).json() as {entries: {url: string; rev: string}[]};
    assert.ok(graph.entries.length > 0);
    const home = await (await runtime.dispatchFetch(url('alpha', '/'))).text();
    assert.ok(!home.includes('rel="preload" as="script"'), 'the catalogue never downloads the native workbench');
    const page = await (await runtime.dispatchFetch(url('alpha', '/agents/default'))).text();
    for (const entry of graph.entries) assert.ok(page.includes(`<link rel="preload" as="script" href="${entry.url.replace(/&/g, '&amp;')}">`), `preloads ${entry.url}`);
    const current = await runtime.dispatchFetch(url('alpha', graph.entries[0]!.url));
    assert.equal(current.status, 200);
    assert.equal(current.headers.get('cache-control'), 'private, max-age=31536000, immutable');
    await current.body?.cancel();
    const stale = await runtime.dispatchFetch(url('alpha', graph.entries[0]!.url.replace(/rev=[a-f0-9]+/, 'rev=' + '0'.repeat(64))));
    assert.equal(stale.headers.get('cache-control'), 'private, no-store', 'a revision the build did not produce is never cached');
    await stale.body?.cancel();
    const agentDoc = await runtime.dispatchFetch(url('alpha', '/agents/default'));
    assert.equal(agentDoc.headers.get('cache-control'), 'private, no-store', 'the document follows each deployment');
    await agentDoc.body?.cancel();
    const bootRes = await runtime.dispatchFetch(url('alpha', '/harness/boot.json'));
    assert.equal(bootRes.headers.get('cache-control'), 'private, no-store');
    await bootRes.body?.cancel();
    const privateShell = await runtime.dispatchFetch(url('alpha', '/harness-shell.html'));
    assert.equal(privateShell.status, 404, 'the private document is dispatched by the authenticated router');
    await privateShell.body?.cancel();
    const outputs=Object.keys((JSON.parse(readFileSync('dist/web-metafile.json','utf8')) as {outputs:Record<string,unknown>}).outputs);
    const catalogue=outputs.find(path=>/^dist\/web\/environments-[A-Z0-9]{8}\.js$/.test(path));
    assert.ok(catalogue,'the catalogue has its own content-addressed module');
    const chunk=await runtime.dispatchFetch(url('alpha','/assets/'+catalogue.slice('dist/web/'.length)));
    assert.equal(chunk.status,200);assert.equal(chunk.headers.get('cache-control'),'private, max-age=31536000, immutable');
    await chunk.body?.cancel();
  } finally {
    await runtime.dispose();
  }
});
