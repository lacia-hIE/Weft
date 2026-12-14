import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Push a locally verified container image to either:
 * 1. A custom OCI registry prefix when `WEFT_CONTAINER_REGISTRY_PREFIX` is set
 *    (e.g. `registry.example.com/<account-id>` for Selvedge or private registries),
 *    using `docker tag` + `docker push` (expects prior `docker login` when required); or
 * 2. The configured Cloudflare-compatible container registry (`CLOUDFLARE_CONTAINER_REGISTRY`,
 *    defaulting to `registry.cloudflare.com`) via `cf containers push`.
 */
export function publishContainerImage({ root, image, name, tag }) {
  const customPrefix = process.env.WEFT_CONTAINER_REGISTRY_PREFIX?.trim().replace(/\/+$/, '');
  if (customPrefix) {
    const reference = `${customPrefix}/${image}`;
    execFileSync('docker', ['tag', image, reference], { cwd: root, stdio: 'inherit' });
    execFileSync('docker', ['push', reference], { cwd: root, stdio: 'inherit' });
    return reference;
  }
  const registry = (process.env.CLOUDFLARE_CONTAINER_REGISTRY?.trim() || 'registry.cloudflare.com').replace(/\/+$/, '');
  const output = execFileSync(
    process.execPath,
    [resolve(root, 'node_modules/cf/bin/cf'), 'containers', 'push', '--tag', image],
    { cwd: root, encoding: 'utf8' },
  );
  const pattern = new RegExp(`${escapeRegex(registry)}/\\S+?/${escapeRegex(name)}:${escapeRegex(tag)}(?:@sha256:[0-9a-f]{64})?`);
  const reference = pattern.exec(output)?.[0];
  if (!reference) {
    throw new Error(`Container registry (${registry}) did not report the pushed image reference for ${image}`);
  }
  return reference;
}
