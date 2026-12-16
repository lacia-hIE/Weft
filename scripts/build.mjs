import {builtinModules} from 'node:module';
import {nativeWebhookPlatform} from './native-webhook-platform.mjs';
import { build } from 'esbuild';
import { mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync, cpSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { writeBuildOutput } from './write-build-output.mjs';
import { nativeCordisPlatform } from './native-cordis-platform.mjs';
import { nativeCompositionPlatform } from './native-composition-platform.mjs';
import {prepareConnectionResponse} from './official-connection-response.mjs';
import {nativeAttachmentsPlatform, prepareAttachmentHelpers} from './native-attachments-platform.mjs';
import {nativeQueryPlatform, prepareQuerySchema} from './native-query-platform.mjs';
import {nativeWebPlatform} from './native-web-platform.mjs';
import {nativeMcpPlatform} from './native-mcp-platform.mjs';
import {nativeShellPlatform} from './native-shell-platform.mjs';
import {nativeMarketPlatform} from './native-market-platform.mjs';
import {nativeHarnessHomePlatform} from './native-harness-home-platform.mjs';
import {nativeWorkflowPlatform} from './native-workflow-platform.mjs';
import {nativeEnvironmentPlatform} from './native-environment-platform.mjs';
import {nativeChangesPlatform} from './native-changes-platform.mjs';
import {browserLoaderResolver} from './browser-loader-boundary.mjs';
import {commonJsEntryPlatform} from './commonjs-entry-platform.mjs';
import { execFileSync } from 'node:child_process';
import {LOCAL_HOST_BUNDLE} from '../packages/local-host-connector/compatibility.mjs';

// The deployed configuration must name the image built from the current workspace container Dockerfile.
execFileSync(process.execPath, [resolve('scripts/workspace-container.mjs'), '--check'], {stdio: 'inherit'});
execFileSync(process.execPath, [resolve('scripts/plugin-builder.mjs'), '--check'], {stdio: 'inherit'});
import {officialProfilePlugin} from './official-profile.mjs';
import {writeBundledPackages} from './bundled-packages.mjs';

const officialModules = await officialProfilePlugin();
// Repository plugins offered by this deployment without a registry.
writeBundledPackages();

// Bundles have no adjacent package.json at runtime. Preserve upstream attribution
// while converting this one Node loader operation to a static JSON import.
const staticAttribution = {
  name: 'harness-static-attribution',
  setup(builder) {
    builder.onLoad({filter:/packages\/llm\/llm-deepseek\/src\/listing\.ts$/},({path})=>{
      const source=readFileSync(path,'utf8'),before="method: 'GET', redirect: 'error', signal,";
      if(!source.includes(before)||!source.includes('if (!response.ok)'))throw new Error('Upstream model listing redirect seam changed');
      return {contents:source.replace(before,"method: 'GET', redirect: 'manual', signal,"),loader:'ts',resolveDir:resolve(path,'..')};
    });
    builder.onLoad({ filter: /packages\/llm\/llm\/src\/attribution\.ts$/ }, ({ path }) => {
      const original = readFileSync(path, 'utf8');
      const requireImport = "import { createRequire } from 'node:module'";
      const versionLoad = "const { version } = createRequire(import.meta.url)('../package.json') as { version: string }";
      if (!original.includes(requireImport) || !original.includes(versionLoad)) {
        throw new Error('Upstream attribution changed; review the static metadata adaptation.');
      }
      return {
        contents: original.replace(requireImport, "import { version } from '../package.json'").replace(versionLoad, ''),
        loader: 'ts',
        resolveDir: resolve(path, '..'),
      };
    });
  },
};

// Scope the fetch compatibility shim to the pinned Messages adapter only.
const providerFetch = {
  name: 'harness-workerd-provider-fetch',
  setup(builder) {
    builder.onLoad({ filter: /packages\/llm\/llm-deepseek\/src\/adapter\.ts$/ }, ({ path }) => {
      const original = readFileSync(path, 'utf8');
      if (!original.includes("body: extensions.payload, redirect: 'error'")) {
        throw new Error('Upstream provider transport changed; review the workerd fetch adaptation.');
      }
      return {
        contents: `import { fetchProvider as fetch } from ${JSON.stringify(resolve('packages/model-provider/src/fetch.ts'))};\n${original}`,
        loader: 'ts', resolveDir: resolve(path, '..'),
      };
    });
  },
};

mkdirSync('dist', { recursive: true });
const upstreamDirectory = JSON.parse(readFileSync('.generated/upstream-source.json','utf8')).directory;
prepareConnectionResponse(upstreamDirectory);
prepareAttachmentHelpers(upstreamDirectory);
prepareQuerySchema(upstreamDirectory);
const browserNodeModule = {
  name: 'official-loader-browser-boundary',
  setup(builder) {
    builder.onResolve({filter: /^node:module$/}, () => ({path: resolve(upstreamDirectory, 'apps/web/src/node-module-stub.ts')}));
  },
};
const staticLinkedStore = {
  name: 'official-static-linked-store',
  setup(builder) {
    builder.onLoad({filter: /packages\/client\/store\/src\/index\.ts$/}, ({path}) => ({
      contents: "import * as exports from './client/index.ts';\nexport * from './client/index.ts';\nexport const __$dsh_client_module_manifest = { id: '@deepseek-ai/dsh-client-store', factory: () => ({ ...exports }) };\n",
      loader: 'ts', resolveDir: resolve(path, '..'),
    }));
  },
};
const dynamicCordis = await build({ entryPoints: [resolve(upstreamDirectory,'vendor/cordis/src/index.ts')], bundle: true, format: 'esm', platform: 'browser', target: 'es2024', minify: true, write: false, tsconfig: '.generated/upstream.source.tsconfig.json' });
writeFileSync('.generated/dynamic-cordis.ts', `export const cordisModule = ${JSON.stringify(dynamicCordis.outputFiles[0].text)};\n`);
const nativeKernel = await build({entryPoints: ['packages/native-plugins/src/kernel.ts'], bundle: true, format: 'esm', platform: 'browser', target: 'es2024', minify: true, write: false, external: ['cloudflare:workers', 'node:*', 'weft:plugin-factory'], tsconfig: '.generated/upstream.source.tsconfig.json', plugins: [staticAttribution, nativeCompositionPlatform, nativeWebhookPlatform]});
writeFileSync('.generated/native-plugin-kernel.ts', `export const kernelModule = ${JSON.stringify(nativeKernel.outputFiles[0].text)};\n`);
rmSync('dist/web', { recursive: true, force: true });
const web = await build({
  entryPoints: { app: 'apps/web/src/app.tsx', ...Object.fromEntries(Object.values(JSON.parse(readFileSync('packages/client-plugins/sdk.json','utf8'))).map(name => [`ui-runtime/${name}`, `apps/web/src/runtime/${name}.ts`])) },
  outdir: 'dist/web', bundle: true, splitting: true, format: 'esm', platform: 'browser', target: 'es2022',
  tsconfig: '.generated/upstream.source.tsconfig.json', jsx: 'automatic', minify: true, metafile: true,
  define: { 'process.env.NODE_ENV': '"production"', 'process.versions.node': '"0.0.0"', 'process.execArgv': '[]', 'process.platform': '"browser"', 'process.env.CORDIS_SHARED': 'undefined' },
  plugins: [browserNodeModule, browserLoaderResolver, commonJsEntryPlatform, staticLinkedStore],
  loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
});
// Compile the tiny DOM-only recovery entry independently. Its helper must not
// turn an application chunk failure into a failure of the retry screen itself.
const bootstrap = await build({entryPoints: {start: 'apps/web/src/start.ts'}, outdir: 'dist/web', format: 'esm', platform: 'browser', target: 'es2022', minify: true, bundle: true, metafile: true});
if (Object.values(bootstrap.metafile.outputs).some(output => output.imports.some(item => item.kind !== 'dynamic-import'))) throw new Error('Recovery entry must not depend on application chunks');
Object.assign(web.metafile.outputs, bootstrap.metafile.outputs);
Object.assign(web.metafile.inputs, bootstrap.metafile.inputs);
const assets = {};
await build({entryPoints:['apps/web/src/local-host-bootstrap.ts'],outfile:'dist/web/local-host-bootstrap.js',bundle:true,format:'iife',platform:'browser',target:'es2022',minify:true});
const primitives = web.metafile.outputs['dist/web/ui-runtime/primitives.js'].exports;
const dockkit = web.metafile.outputs['dist/web/ui-runtime/dockkit.js'].exports;
writeFileSync('.generated/browser-capabilities.ts',`export const primitiveExports: string[]=${JSON.stringify(primitives)};\nexport const dockkitExports: string[]=${JSON.stringify(dockkit)};\n`);
for (const output of Object.values(web.metafile.outputs)) {
  if (Object.entries(output.inputs ?? {}).some(([path,input])=>input.bytesInOutput > 0 && path.includes('micromark-extension-math/node_modules/katex/'))) {
    throw new Error('Old transitive KaTeX entered the browser bundle; use the reviewed direct renderer');
  }
}
function collectAssets(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) collectAssets(path);
    else assets['/assets/' + path.slice('dist/web/'.length)] = { body: readFileSync(path, 'utf8'), type: entry.name.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8' };
  }
}
collectAssets('dist/web');
const bundledPackages = new Set();
for (const output of Object.values(web.metafile.outputs)) {
  for (const [path, input] of Object.entries(output.inputs ?? {})) {
    if (!input.bytesInOutput) continue;
    const match = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(path);
    if (match) bundledPackages.add(match[1]);
  }
}
let notices = readFileSync('THIRD_PARTY_NOTICES.md', 'utf8');
for (const directory of [...bundledPackages].sort()) {
  const metadata = JSON.parse(readFileSync(`${directory}/package.json`, 'utf8'));
  const licenses = readdirSync(directory).filter(name => /^(licen[cs]e|copying)(\.|$)/i.test(name));
  notices += `\n\n## ${metadata.name}@${metadata.version}\n`;
  for (const name of licenses) notices += `\n${readFileSync(`${directory}/${name}`, 'utf8')}\n`;
}
assets['/licenses.txt'] = { type:'text/plain; charset=utf-8', body:notices };
assets['/'] = { type: 'text/html; charset=utf-8', body: '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#f2f5f9"><title>Weft · DeepSeek Harness</title><link rel="stylesheet" href="/assets/app.css"></head><body><div id="root"><p style="padding:32px;color:#8090a8">正在连接你的工作空间…</p></div><script type="module" src="/assets/start.js"></script></body></html>' };
rmSync('dist/public', { recursive: true, force: true });
for (const [path, asset] of Object.entries(assets)) {
  const target = resolve('dist/public', path === '/' ? 'index.html' : path.slice(1));
  mkdirSync(resolve(target, '..'), { recursive: true });
  writeFileSync(target, asset.body);
}
const paths = Object.keys(assets);
execFileSync(process.execPath,[resolve('scripts/package-local-host.mjs')],{stdio:'inherit'});
paths.push('/downloads/'+LOCAL_HOST_BUNDLE);
const revisions = {};
if (existsSync('.generated/official-web-assets/harness/boot.json')) {
  const graph = JSON.parse(readFileSync('.generated/official-web-assets/harness/boot.json', 'utf8'));
  if (graph.release?.commit !== JSON.parse(readFileSync('upstream.lock.json', 'utf8')).commit) throw new Error('Official Web assets are stale');
  cpSync('.generated/official-web-assets/harness', 'dist/public/harness', {recursive: true});
  function collectOfficial(directory, prefix) {
    for (const entry of readdirSync(directory, {withFileTypes: true})) {
      if (entry.isDirectory()) collectOfficial(`${directory}/${entry.name}`, `${prefix}/${entry.name}`);
      else paths.push(`${prefix}/${entry.name}`);
    }
  }
  collectOfficial('dist/public/harness', '/harness');
  // Only the workbench document preloads native modules. The catalogue has no
  // native runtime and must not download its graph before an environment opens.
  for (const entry of graph.entries) revisions[`/harness/${entry.id}/client.js`] = entry.rev;
  const preloads = graph.entries.map(entry => `<link rel="preload" as="script" href="${entry.url.replace(/&/g, '&amp;')}">`).join('');
  writeFileSync('dist/public/harness-shell.html', assets['/'].body.replace('</head>', preloads + '</head>'));
}
writeFileSync('.generated/ui-paths.ts', `export const uiPaths: string[] = ${JSON.stringify(paths)};\n/** Content revision of each boot graph module; a request naming it may be cached as immutable. */\nexport const uiRevisions: Record<string, string> = ${JSON.stringify(revisions)};\n`);
writeFileSync('dist/web-metafile.json', JSON.stringify(web.metafile, null, 2) + '\n');
// CJS mail dependencies only require bundled modules or Node builtins. workerd supplies the latter.
const workerRequire = {js: 'import {createRequire as __weftBuiltinRequire} from "node:module"; const require = __weftBuiltinRequire("file:///weft-worker.js");'};
const result = await build({
  entryPoints: {worker: 'apps/worker/src/index.ts'},
  outdir: 'dist',
  banner: workerRequire,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2024',
  external: ['cloudflare:workers', 'cloudflare:sockets', 'node:*'], alias: Object.fromEntries(builtinModules.filter(name => !name.startsWith('node:')).map(name => [name, 'node:' + name])),
  tsconfig: '.generated/upstream.source.tsconfig.json',
  plugins: [commonJsEntryPlatform, staticAttribution, providerFetch, nativeCordisPlatform, nativeCompositionPlatform, nativeEnvironmentPlatform, nativeAttachmentsPlatform, nativeQueryPlatform, nativeWebPlatform, nativeMcpPlatform, nativeShellPlatform, nativeMarketPlatform, nativeHarnessHomePlatform, nativeWorkflowPlatform([staticAttribution]), nativeChangesPlatform, officialModules],
  define: {WEFT_VALIDATION_BUILD: 'false'},
  minifySyntax: true,
  sourcemap: true,
  metafile: true,
});
// The private assets Worker has no Node compatibility; keep its bundle independent.
await build({entryPoints: {'assets-worker': 'apps/assets/src/index.ts'}, outdir: 'dist', bundle: true, format: 'esm', platform: 'browser', target: 'es2024', sourcemap: true, minifySyntax: true});
// Validation-only bundle: scripted adapters and short deadlines cannot be enabled in production.
await build({entryPoints: {'test-worker': 'apps/worker/src/index.ts', 'mail-gateway-worker': 'tests/fixtures/mail-gateway-worker.ts', 'images-worker': 'tests/fixtures/images-worker.ts', 'javascript-worker': 'tests/fixtures/javascript-worker.ts', 'documents-worker': 'tests/fixtures/documents-worker.ts', 'native-query-worker': 'tests/fixtures/native-query-worker.ts', 'contracts-worker': 'tests/fixtures/contracts-worker.ts', 'environment-storage-worker': 'tests/fixtures/environment-storage-worker.ts', 'dynamic-worker': 'tests/fixtures/dynamic-worker.ts', 'dynamic-worker-observability': 'tests/fixtures/dynamic-worker-observability.ts', 'composition-worker': 'tests/fixtures/composition-worker.ts', 'preset-worker': 'tests/fixtures/preset-worker.ts'}, outdir: 'dist', banner: workerRequire, bundle: true, format: 'esm', platform: 'browser', target: 'es2024', external: ['cloudflare:workers', 'cloudflare:sockets', 'node:*'], alias: Object.fromEntries(builtinModules.filter(name => !name.startsWith('node:')).map(name => [name, 'node:' + name])), tsconfig: '.generated/upstream.source.tsconfig.json', plugins: [commonJsEntryPlatform, staticAttribution, providerFetch, nativeCordisPlatform, nativeCompositionPlatform, nativeEnvironmentPlatform, nativeAttachmentsPlatform, nativeQueryPlatform, nativeWebPlatform, nativeMcpPlatform, nativeShellPlatform, nativeMarketPlatform, nativeHarnessHomePlatform, nativeWorkflowPlatform([staticAttribution]), nativeChangesPlatform, officialModules], define: {WEFT_VALIDATION_BUILD: 'true'}});
if (Object.entries(result.metafile.outputs['dist/worker.js'].inputs).some(([path, input]) => input.bytesInOutput > 0 && path.endsWith('/scripted-adapter.ts'))) throw new Error('Validation model adapter leaked into production');
const forbiddenWorkspaceDependencies = ['just-bash', 'guarded-fetch', 'sprintf-js'];
const shippedInputs = Object.entries(result.metafile.outputs['dist/worker.js'].inputs)
  .filter(([, input]) => input.bytesInOutput > 0).map(([path]) => path);
if (shippedInputs.some(path => /packages\/(host\/webserver|api\/gateway|client\/connection\/src\/rpc-host\.ts)|node_modules\/ws\//.test(path))) {
  throw new Error('Node host transport leaked into the workerd application bundle');
}
if (shippedInputs.some(path => /packages\/attachment\/attachment-local\/src\/(store|normalization|image)\.ts$/.test(path))) {
  throw new Error('Node local attachment/image backend leaked into the workerd application bundle');
}
if (shippedInputs.some(path => /node_modules\/(sharp|@img)\//.test(path))) {
  throw new Error('A native image codec leaked into the workerd application bundle');
}
if (result.metafile.outputs['dist/worker.js'].imports.some(item => item.path === 'node:vm')) {
  throw new Error('Node VM sandbox leaked into the workerd application bundle');
}
/** One import path from the entry to a module importing `specifier`, for leak reports. */
function importChain(metafile, specifier) {
  const parents = new Map();
  for (const [path, input] of Object.entries(metafile.inputs)) for (const item of input.imports) if (!parents.has(item.path)) parents.set(item.path, path);
  const chain = [specifier];
  for (let current = parents.get(specifier); current && !chain.includes(current) && chain.length < 40; current = parents.get(current)) chain.push(current);
  return chain.join('\n  <- ');
}
if (result.metafile.outputs['dist/worker.js'].imports.some(item => item.path === 'node:sqlite')) throw new Error('Node SQLite leaked into the workerd search backend:\n  ' + importChain(result.metafile, 'node:sqlite'));
for (const dependency of forbiddenWorkspaceDependencies) {
  if (shippedInputs.some(path => path.includes(`node_modules/${dependency}/`))) {
    throw new Error(`Unreviewed workspace execution dependency in application bundle: ${dependency}`);
  }
}
writeFileSync('dist/metafile.json', JSON.stringify(result.metafile, null, 2) + '\n');
const nodeImports = [...new Set(result.metafile.outputs['dist/worker.js'].imports
  .filter(item => item.path.startsWith('node:')).map(item => item.path))].sort();
writeFileSync('dist/runtime-audit.json', JSON.stringify({
  upstream: JSON.parse(readFileSync('upstream.lock.json', 'utf8')).commit,
  adaptations: ['Static LLM package version import', 'Messages adapter fetch rejects redirects manually in workerd', 'Native Cordis Runner registry ownership, WorkerLoader sandbox and environment-wide inspect identities', 'Native Loader uses a prebuilt catalog without Node module jobs or executable configuration expressions', 'Original Connection JSON/multipart encoder extracted without its Node RPC host', 'Native FileUploads keeps original admission and receipt behavior with durable cache ownership and a scoped Fetch registry; pure reference, image and prompt helpers are extracted from the pinned source', 'Cloudflare Images normalizes native image attachments into immutable Computer files with durable request variants', 'Native DeepSeek Files transport uses an environment-owned SQLite index and confines cleanup to its recorded remote IDs'],
  dynamicPlugins: {runtime: 'Durable Object facet with native Cordis and ToolRuntime', services: ['tools', 'timer', 'scoped asynchronous fs'], directNetwork: false, operationDeadlineMs: 15000},
  computer: { version: JSON.parse(readFileSync('node_modules/@cloudflare/computer/package.json', 'utf8')).version, executionBackends: ['worker-shell'], shellEgress: 'direct', shellCommandGroups: ['core', 'curl'] },
  excludedExecutionDependencies: forbiddenWorkspaceDependencies,
  browser: {
    protocol: 1,
    reused: ['Cordis Context', 'SlotRegistry', 'ui-renderer', 'store', 'Schemastery Config', 'ui-theme styles', 'ui-primitives controls', 'MarkdownText', 'DisclosureRow', 'sidebar/conversation/plugin page styles', 'layout column solver'],
    assets: Object.keys(assets).length,
    bytes: Object.values(web.metafile.outputs).reduce((sum, output) => sum + output.bytes, 0),
  },
  pluginPackages: ['tool-todo', 'time-context', 'repeat-tool-reminder', 'skill', 'skill-filesystem', 'tool-skill', 'tool-cordis'],
  nodeImports,
  sourceFiles: Object.keys(result.metafile.outputs['dist/worker.js'].inputs).length,
  workerBytes: result.metafile.outputs['dist/worker.js'].bytes,
}, null, 2) + '\n');
console.log(`Worker bundled; Node compatibility imports: ${nodeImports.join(', ')}`);
await writeBuildOutput();
