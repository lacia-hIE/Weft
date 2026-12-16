import { readFileSync, readdirSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";
import ts from "typescript";

/** The exact static module table shared by official bundles and the Web kernel. */
export function officialPlatformModules(upstreamDirectory) {
  const source = ts.createSourceFile(
    "platform.ts",
    readFileSync(
      resolve(upstreamDirectory, "packages/client/web/src/platform.ts"),
      "utf8",
    ),
    ts.ScriptTarget.Latest,
    true,
  );
  const declaration = source.statements
    .filter(ts.isVariableStatement)
    .flatMap((statement) => [...statement.declarationList.declarations])
    .find(
      (declaration) => declaration.name.getText(source) === "PLATFORM_MODULES",
    );
  const initializer = declaration?.initializer;
  const array =
    initializer && ts.isAsExpression(initializer)
      ? initializer.expression
      : initializer;
  if (
    !array ||
    !ts.isArrayLiteralExpression(array) ||
    !array.elements.every(ts.isStringLiteral)
  )
    throw new Error("Unsupported official platform module declaration");
  return array.elements.map((element) => element.text);
}

/** Read the official browser roster; activation additionally honors the Web profile. */
/**
 * Official Web clients a Weft deployment does not activate, with the reason.
 * Each serves a host capability that is unavailable in workerd; activating it
 * would only show controls that fail.
 */
export const WEB_UNAVAILABLE_CLIENTS = {
  // Its account menu replaces the Settings launcher with More → Settings · Feedback · Sign in, and its
  // Models sign-in needs DeepSeek platform OAuth (a loopback callback). Without it the sidebar keeps the
  // official single Settings button.
  '@deepseek-ai/dsh-client-ui-settings-account': 'DeepSeek platform account sign-in',
  // Account notices (balance and promotions) come from the signed-in DeepSeek platform account.
  '@deepseek-ai/dsh-client-ui-account-notifications': 'DeepSeek platform account sign-in',
  // DeepSeek chat import buffers up to 512 MiB in memory, writes many Sessions through Host-wide
  // persistence, and injects settings-account; each Weft Session lives in its own SessionDO.
  '@deepseek-ai/dsh-deepseek-chat-import': 'Host-wide multi-Session archive import and DeepSeek account settings',
};

export function officialUiRoster(upstreamDirectory, {profile = 'all'} = {}) {
  if (!['all', 'web'].includes(profile)) throw new Error('Unsupported client profile');
  const baseline = new Set(officialPlatformModules(upstreamDirectory));
  const packages = new Map();
  const packageRoot = resolve(upstreamDirectory, "packages");
  for (const group of readdirSync(packageRoot, { withFileTypes: true })) {
    if (!group.isDirectory()) continue;
    for (const entry of readdirSync(resolve(packageRoot, group.name), {
      withFileTypes: true,
    })) {
      if (!entry.isDirectory()) continue;
      const directory = resolve(packageRoot, group.name, entry.name);
      if (!existsSync(resolve(directory, "package.json"))) continue;
      const manifest = JSON.parse(
        readFileSync(resolve(directory, "package.json"), "utf8"),
      );
      packages.set(manifest.name, { manifest, directory });
    }
  }
  const patch = parse(
    readFileSync(
      resolve(packageRoot, "bundle/web-app/cordis.patch.yml"),
      "utf8",
    ),
    {
      customTags: [{ tag: "tag:yaml.org,2002:js", resolve: (value) => value }],
    },
  );
  const names = new Set();
  const disabled = new Set(profile === 'web' ? Object.keys(WEB_UNAVAILABLE_CLIENTS) : []);
  const collect = (rows) => {
    for (const row of rows) {
      if (row.insert) collect(row.insert);
      if (
        row.name &&
        packages.get(row.name)?.manifest.dsh?.client?.platform === "web"
      ) {
        if (profile === 'web' && row.disabled !== undefined && row.disabled !== false) {
          // Interpret only the pinned official profile condition, never eval
          // arbitrary YAML expressions in a build or the Cloudflare runtime.
          if (row.disabled !== true && row.disabled !== "ctx.get('profileContext')?.name !== 'desktop'")
            throw new Error(`Unsupported Web activation condition for ${row.name}`);
          disabled.add(row.name);
        } else if (!disabled.has(row.name)) names.add(row.name);
      }
    }
  };
  collect(patch);
  // The Node profile's directory-picker-auto selects its Client at runtime.
  // Weft serves browse/create through NativeWorkspaces, so compose the original
  // browse Client explicitly into both builds and the Web Boot Graph.
  names.add('@deepseek-ai/dsh-client-ui-directory-picker-browse');
  const visit = (name) => {
    const record = packages.get(name);
    if (!record?.manifest.dsh?.client)
      throw new Error(`Missing official client declaration: ${name}`);
    if (record.manifest.dsh.client.platform !== "web")
      throw new Error(`Unexpected client platform: ${name}`);
    for (const dependency of record.manifest.dsh.client.inject ?? []) {
      if (baseline.has(dependency)) continue;
      if (names.has(dependency)) continue;
      if (disabled.has(dependency)) throw new Error(`Active Web client ${name} requires disabled ${dependency}`);
      names.add(dependency);
      visit(dependency);
    }
  };
  for (const name of names) visit(name);
  return [...names].sort().map((name) => {
    const { manifest, directory } = packages.get(name);
    return { id: name, directory, ...manifest.dsh.client };
  });
}
