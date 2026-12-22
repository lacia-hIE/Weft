/**
 * npm records the application's version twice in the root lockfile. Neither is
 * an input to the container bundles. The AG-UI protocol package is also
 * Worker-only. Preserve the reviewed container identity for these changes,
 * retaining the remaining dependency, integrity and engine fields.
 *
 * The historical 0.0.1 marker preserves existing reviewed image identities when
 * the application version alone changes; it is not the application's version.
 */
export function workspaceDependencyLock(bytes) {
  const lock = JSON.parse(new TextDecoder().decode(bytes));
  lock.version = '0.0.1';
  if (lock.packages?.['']) {
    lock.packages[''].version = '0.0.1';
    // Neither process-service nor the subprocess runner imports this package.
    delete lock.packages[''].dependencies?.['@ag-ui/core'];
    delete lock.packages['node_modules/@ag-ui/core'];
  }
  return JSON.stringify(lock, null, 2) + '\n';
}
