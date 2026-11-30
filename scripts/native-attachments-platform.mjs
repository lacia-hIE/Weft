import {readFileSync, writeFileSync} from 'node:fs';
import {resolve} from 'node:path';

export function prepareAttachmentHelpers(upstreamDirectory) {
  const files = readFileSync(resolve(upstreamDirectory, 'packages/attachment/attachment-local/src/file-store.ts'), 'utf8');
  const start = files.indexOf('const FILE_ID_PATTERN =');
  const end = files.indexOf('/**\n * Commit one file byte-for-byte below', start);
  if (start < 0 || end < 0) throw new Error('Upstream file-reference helpers changed; review attachment adaptation');
  writeFileSync('.generated/official-file-reference.ts', "import {join} from 'node:path';\nimport {AttachmentError} from '@deepseek-ai/dsh-attachment';\nimport type {FileAttachmentRef} from '@deepseek-ai/dsh-attachment';\n" + files.slice(start, end));
  const commands = readFileSync(resolve(upstreamDirectory, 'packages/api/session-controller/src/commands.ts'), 'utf8');
  const from = commands.indexOf('function resolvePromptFileReceipts(');
  // The resolver ends at the next top-level declaration, or at the end of the module.
  const next = from < 0 ? -1 : commands.slice(from + 1).search(/\n(?:export )?(?:async )?(?:function|class|const|interface|type) /);
  const to = next < 0 ? commands.trimEnd().length : from + 1 + next;
  if (from < 0 || !commands.slice(from, to).trimEnd().endsWith('\n}')) throw new Error('Upstream prompt receipt resolution changed; review attachment admission');
  writeFileSync('.generated/official-prompt-files.ts', "import {RemoteError} from '@deepseek-ai/dsh-typert-protocol';\nimport type {AttachmentAdmissionPart, FileAttachmentRef} from '@deepseek-ai/dsh-attachment';\nimport type {FileUploadReceiptId, StagedAttachment} from '@deepseek-ai/dsh-client-file-upload/types';\nimport type {SessionPromptRequest} from '@deepseek-ai/dsh-api-session-controller/types';\nexport " + commands.slice(from, to) + '\n');
  const imageStore = readFileSync(resolve(upstreamDirectory, 'packages/attachment/attachment-local/src/store.ts'), 'utf8');
  const nameFrom = imageStore.indexOf('function displayName(');
  const nameTo = imageStore.indexOf('\nfunction ensureReference(', nameFrom);
  if (nameFrom < 0 || nameTo < 0) throw new Error('Upstream image display-name helper changed; review the adaptation');
  writeFileSync('.generated/official-image-helpers.ts', imageStore.slice(nameFrom, nameTo).replace('function displayName(', 'export function imageDisplayName(') + '\n');

}

/** Keep native receipts/commands intact; replace lifetime and physical HTTP transport. */
export const nativeAttachmentsPlatform = {
  name: 'harness-native-attachments-platform',
  setup(builder) {
    builder.onLoad({filter: /packages\/client\/file-upload\/src\/index\.ts$/}, ({path}) => {
      let source = readFileSync(path, 'utf8');
      for (const [before, after] of [
        ["static inject = ['agents', 'attachments', 'commands', 'connection']", "static inject = ['agents', 'attachments', 'commands', 'weftConnectionRoutes']"],
        ['private readonly stagedFiles = new WeakMap<Session, Map<FileUploadReceiptId, StagedFileUpload>>()', 'private readonly stagedFiles = this.ctx.weftNativeUploadRegistry'],
        ['ctx.connection.fetch.register({', 'ctx.weftConnectionRoutes.register({'],
        ['let staged = this.stagedFiles.get(agent.session)\n    if (staged === undefined) {\n      staged = new Map()\n      this.stagedFiles.set(agent.session, staged)\n    }', 'const staged = this.stagedFiles.get(agent.session)'],
      ]) {
        if (!source.includes(before)) throw new Error('Upstream FileUploads platform seam changed; review the workerd adaptation');
        source = source.replace(before, after);
      }
      return {contents: source, loader: 'ts', resolveDir: resolve(path, '..')};
    });
  },
};

/** Keep the background carrier and its progress events for each browser attempt. */
export const nativeAttachmentBrowserPlatform = {
  name: 'weft-native-attachment-browser',
  transform(source, id) {
    if (!id.replaceAll('\\', '/').endsWith('/packages/client/file-upload/src/client/runtime.ts')) return null;
    const post = 'const response = await this.post({\n      path: `${FILE_UPLOAD_ROUTE}?${query.toString()}`,';
    const afterPost = '    if (response.status !== 200) {';
    if (!source.includes(post) || !source.includes(afterPost)) throw new Error('Upstream browser upload changed; review attachment retry');
    const retry = resolve(import.meta.dirname, '../packages/native-attachments/src/upload-retry.ts');
    const code = source.replace(post, post.replace('const response = await this.post', 'const post = () => this.post')).replace(afterPost, [
      '    const response = body instanceof Blob',
      '      ? await retryInterruptedUpload(post, signal, isInterruptedUploadResponse)',
      '      : await post()',
      afterPost,
    ].join('\n'));
    return {code: `import {retryInterruptedUpload, isInterruptedUploadResponse} from ${JSON.stringify(retry)};\n${code}`, map: null};
  },
};
