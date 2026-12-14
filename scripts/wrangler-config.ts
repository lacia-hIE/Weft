import type {DeploymentConfig} from './deployment-config.ts';

export interface WranglerDeployConfigs {
  ui: Record<string, unknown>;
  main: Record<string, unknown>;
}

const COMPATIBILITY_DATE = '2026-07-30';
const COMPATIBILITY_FLAGS = [
  'nodejs_compat',
  'enable_request_signal',
  'durable_object_io_tasks_prevent_eviction',
  'enable_ctx_exports',
] as const;

const SQLITE_DO_CLASSES = [
  'PluginBuilderDO',
  'SessionDO',
  'WorkspaceDO',
  'WorkspaceContainerBasicDO',
  'WorkspaceContainerStandard1DO',
  'WorkspaceContainerStandard2DO',
  'EnvironmentDO',
  'ConnectionGatewayDO',
  'TenantDO',
] as const;

/**
 * Render standard Wrangler 4.x JSON configurations for both prebuilt Weft Workers.
 * Compatible with Cloudflare Workers API `/client/v4` platforms such as Selvedge v0.11.0+.
 */
export function buildWranglerConfigs(
  config: DeploymentConfig,
  paths: {uiMain: string; uiAssets: string; mainEntry: string},
): WranglerDeployConfigs {
  const ui: Record<string, unknown> = {
    name: config.uiWorkerName,
    main: paths.uiMain,
    no_bundle: true,
    compatibility_date: COMPATIBILITY_DATE,
    workers_dev: false,
    preview_urls: false,
    assets: {
      directory: paths.uiAssets,
      binding: 'ASSETS',
      html_handling: 'none',
      not_found_handling: 'none',
      run_worker_first: true,
    },
  };

  const vars: Record<string, string> = {
    ACCESS_AUD: config.accessAudience ?? 'weft-local-development',
    ACCESS_TEAM_DOMAIN: config.accessTeamDomain ?? 'local.cloudflareaccess.com',
    ...(config.accessIssuer ? {ACCESS_ISSUER: config.accessIssuer} : {}),
    ...(config.accessCertsUrl ? {ACCESS_CERTS_URL: config.accessCertsUrl} : {}),
    ...(config.accessJwks ? {ACCESS_JWKS: JSON.stringify(config.accessJwks)} : {}),
    ...(config.publicOrigin ? {WEFT_PUBLIC_ORIGIN: config.publicOrigin} : {}),
    ...(config.autoUpgradeBundledPackages?.length
      ? {WEFT_AUTO_UPGRADE_BUNDLED_PACKAGES: config.autoUpgradeBundledPackages.join(',')}
      : {}),
  };

  const containers = [
    {
      name: `${config.workspaceContainerPrefix}-basic`,
      class_name: 'WorkspaceContainerBasicDO',
      image: config.workspaceImage,
      instance_type: 'basic',
      max_instances: 10,
    },
    {
      name: `${config.workspaceContainerPrefix}-standard-1`,
      class_name: 'WorkspaceContainerStandard1DO',
      image: config.workspaceImage,
      instance_type: 'standard-1',
      max_instances: 5,
    },
    {
      name: `${config.workspaceContainerPrefix}-standard-2`,
      class_name: 'WorkspaceContainerStandard2DO',
      image: config.workspaceImage,
      instance_type: 'standard-2',
      max_instances: 3,
    },
    {
      name: config.pluginBuilderName,
      class_name: 'PluginBuilderDO',
      image: config.pluginBuilderImage,
      instance_type: 'basic',
      max_instances: 2,
    },
  ];

  const main: Record<string, unknown> = {
    name: config.workerName,
    main: paths.mainEntry,
    no_bundle: true,
    compatibility_date: COMPATIBILITY_DATE,
    compatibility_flags: [...COMPATIBILITY_FLAGS],
    workers_dev: false,
    preview_urls: false,
    ...(config.domain ? {routes: [{pattern: config.domain, custom_domain: true}]} : {}),
    services: [{binding: 'UI', service: config.uiWorkerName}],
    worker_loaders: [{binding: 'LOADER'}],
    ...(config.enableImages ? {images: {binding: 'IMAGES'}} : {}),
    ...(config.enableWorkersAi ? {ai: {binding: 'AI'}} : {}),
    r2_buckets: [{binding: 'PLUGIN_ARTIFACTS', bucket_name: config.artifactBucketName}],
    d1_databases: [{
      binding: 'CONFIG_DB',
      database_name: config.databaseName,
      ...(config.databaseId ? {database_id: config.databaseId} : {}),
    }],
    durable_objects: {
      bindings: [
        {name: 'SESSIONS', class_name: 'SessionDO'},
        {name: 'WORKSPACES', class_name: 'WorkspaceDO'},
        {name: 'ENVIRONMENTS', class_name: 'EnvironmentDO'},
        {name: 'GATEWAYS', class_name: 'ConnectionGatewayDO'},
        {name: 'TENANTS', class_name: 'TenantDO'},
      ],
    },
    migrations: [{tag: 'v1', new_sqlite_classes: [...SQLITE_DO_CLASSES]}],
    containers,
    vars,
  };

  return {ui, main};
}
