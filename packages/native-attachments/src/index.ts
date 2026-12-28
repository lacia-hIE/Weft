import type {Context} from '@deepseek-ai/cordis';
import FileUploads from '@deepseek-ai/dsh-client-file-upload';
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy';
import {nativeSessionList} from '../../harness-runtime/src/session-list.ts';
import {ComputerAttachmentStore, type AttachmentTransport} from './store.ts';
import {DurableUploadRegistry} from './receipts.ts';
import {AuthenticatedFetchRoutes} from './routes.ts';
import {mountAttachmentExport, type AttachmentExportTransport} from './export.ts';
import type {WorkspaceScope} from '../../workspace/src/protocol.ts';

declare module '@deepseek-ai/cordis' {
  interface Context {
    weftConnectionRoutes: AuthenticatedFetchRoutes;
    weftNativeUploadRegistry: DurableUploadRegistry;
  }
}

export async function mountNativeAttachments(ctx: Context, config: {storage: DurableObjectStorage; scope: WorkspaceScope; sessionId: string; getTransport: () => AttachmentTransport & AttachmentExportTransport; images?: ImagesBinding}): Promise<void> {
  await ctx.plugin(ComputerAttachmentStore, config);
  await ctx.plugin(AuthenticatedFetchRoutes);
  ctx.provide('weftNativeUploadRegistry', new DurableUploadRegistry(config.storage, config.sessionId));
  await ctx.plugin(FileUploads);
  await nativeSessionList(ctx);
  mountAttachmentExport(ctx, config);
}

/** Headless/API Session attachment store and export tool (without browser upload routes). */
export async function mountHeadlessAttachments(ctx: Context, config: {scope: WorkspaceScope; sessionId: string; getTransport: () => AttachmentTransport & AttachmentExportTransport; images?: ImagesBinding}): Promise<void> {
  await ctx.plugin(ComputerAttachmentStore, config);
  if (!ctx.get('sandboxPolicy')) {
    await ctx.plugin(SandboxPolicy, {workspaceRoot: '/workspace', mode: 'workspace-write'});
  }
  mountAttachmentExport(ctx, config);
}
