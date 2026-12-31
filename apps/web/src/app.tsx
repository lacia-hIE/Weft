import React, { useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { configureTenant, environmentId } from "./api.ts";
import {BootstrapResourceError, renderBootstrapFailure} from './bootstrap-failure.ts';
import "@weft/upstream/packages/client/ui-theme/src/styles/base.css";
import "@weft/upstream/packages/client/ui-theme/src/styles/design-platform.css";
import "@weft/upstream/packages/client/ui-theme/src/styles/focus.css";
import "@weft/upstream/packages/client/ui-theme/src/styles/scrollbar.css";

function ConsolePage({children}: {children: ReactNode}) {
  useEffect(() => {
    const media = matchMedia("(prefers-color-scheme: dark)");
    const apply = () => document.body.toggleAttribute("data-ds-dark-theme", media.matches);
    apply();
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, []);
  return children;
}

const failedImport = (cause: unknown): never => {throw new BootstrapResourceError(cause);};
async function boot(): Promise<void> {
  if (environmentId) {
    const {startOfficialHarness} = await import('./official/entry.ts').catch(failedImport);
    await startOfficialHarness(environmentId);
    return;
  }
  const root = createRoot(document.getElementById("root")!);
  if (location.pathname === '/docs' || location.pathname === '/docs/') {
    const {DeveloperDocs} = await import('./developer-docs.tsx').catch(failedImport);
    root.render(<ConsolePage><DeveloperDocs /></ConsolePage>);
    return;
  }
  const [response, {Environments}] = await Promise.all([fetch("/v1/me"), import('./environments.tsx').catch(failedImport)]);
  if (!response.ok) throw new Error("请先通过 Cloudflare Access 登录");
  const me = (await response.json()) as { tenantId: string; user: {id: string; email: string} };
  configureTenant(me.tenantId);
  root.render(<ConsolePage><Environments user={me.user} /></ConsolePage>);
}
void boot().catch((error) => {
  if (error instanceof BootstrapResourceError) {renderBootstrapFailure(error.cause); return;}
  const root = document.getElementById("root");
  if (root)
    root.textContent = error instanceof Error ? error.message : "页面加载失败";
});
