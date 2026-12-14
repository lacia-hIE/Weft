import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deployment, requireDeploymentConfig, deploymentFingerprint } from './deployment-config.ts';
import { buildWranglerConfigs } from './wrangler-config.ts';

const args = process.argv.slice(2);
if (args.some(arg => arg !== '--dry-run')) {
  throw new Error('Only --dry-run is supported');
}

const root = fileURLToPath(new URL('../', import.meta.url));
const wranglerBin = resolve(root, 'node_modules/wrangler/bin/wrangler.js');

requireDeploymentConfig(deployment);
let builtFingerprint;
try {
  builtFingerprint = readFileSync(resolve(root, '.cloudflare/output/weft-deployment.sha256'), 'utf8').trim();
} catch {
  throw new Error('Missing deployment build metadata; rebuild with the complete deployment configuration');
}
if (builtFingerprint !== deploymentFingerprint(deployment)) {
  throw new Error('Deployment configuration changed since the build; rebuild before publishing');
}

const outDir = resolve(root, '.cloudflare/output/wrangler');
mkdirSync(outDir, { recursive: true });
const configs = buildWranglerConfigs(deployment, {
  uiMain: '../v0/workers/ui/bundle/worker.js',
  uiAssets: '../v0/workers/ui/assets',
  mainEntry: '../v0/workers/default/bundle/worker.js',
});

const uiConfigPath = resolve(outDir, 'ui.wrangler.json');
const mainConfigPath = resolve(outDir, 'main.wrangler.json');
writeFileSync(uiConfigPath, JSON.stringify(configs.ui, null, 2) + '\n');
writeFileSync(mainConfigPath, JSON.stringify(configs.main, null, 2) + '\n');

const assetsEnv = { ...process.env };
delete assetsEnv.WRANGLER_CI_MATCH_TAG;
delete assetsEnv.WRANGLER_CI_OVERRIDE_NAME;

for (const [configPath, env] of [
  [uiConfigPath, assetsEnv],
  [mainConfigPath, process.env],
]) {
  const result = spawnSync(
    process.execPath,
    [wranglerBin, 'deploy', '--config', configPath, ...args],
    { cwd: root, env, stdio: 'inherit' },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
