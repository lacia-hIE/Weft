// CI-only: boot the published DSH the way DeepSeek Harness Desktop's Host child does
// (apps/desktop-host and apps/desktop/src/project-manager.ts at the pinned release),
// without Electron. The fixture copies this file into the npm install so the bare
// imports below resolve against that exact release.
// Usage: node desktop-profile-host.mjs <runtimeDir> <profileDir>
import {existsSync, mkdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {initProfile, loadLayeredEnv, loadProfileDirectory, reportSkippedBundles} from '@deepseek-ai/dsh-app-boot';
// 0.2.2 moved the profile templates into the official bundle catalog.
import {PROFILE_TEMPLATES} from '@deepseek-ai/dsh-official-bundles';
import {runProfile} from '@deepseek-ai/dsh/profile-boot';

const [runtimeDir, profileDir] = process.argv.slice(2);
// Desktop creates its plugin profile from the Web template on first launch.
if (!existsSync(join(profileDir, 'package.json'))) {mkdirSync(profileDir, {recursive: true}); initProfile(profileDir, PROFILE_TEMPLATES.web.bundles);}
const installAnchor = join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json');
process.env.DSH_CLIENT_VERSION ??= JSON.parse(readFileSync(installAnchor, 'utf8')).version;
const profile = loadProfileDirectory('dsh', profileDir, installAnchor);
reportSkippedBundles('dsh', profile);
const application = runProfile({
  environment: loadLayeredEnv('dsh'), profile: 'desktop', resolvedProfile: {profile, installAnchor}, patchFiles: [],
  args: ['--no-open', '--host', '127.0.0.1', '--port', '0'],
});
const {ctx} = await application;
// Electron receives this URL over IPC; the fixture reads it from stdout instead.
const entries = [];
ctx.emit(ctx.webServer, 'webserver/entry-url', `${ctx.webServer.protocol}//127.0.0.1:${String(ctx.webServer.port)}/`, entries);
const readyUrl = entries.find(entry => entry.open)?.url ?? entries[0]?.url;
if (!readyUrl) throw new Error('Desktop profile host did not produce an authenticated entry URL');
console.log(`WEFT_DESKTOP_READY ${readyUrl}`);
let stopping;
const stop = () => stopping ??= application.then(running => running.shutdown.shutdown(0)).finally(() => process.exit(0));
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
