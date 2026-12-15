import { addAbortSignal } from 'node:stream';
import { problem } from './config-store.mjs';
import { coreDependency, createS3, s3Object } from './gallery-cloud.mjs';
import {
  cloudCapabilities, cloudItem, cloudPath, destinationPath, joinCloudPath, managedStream,
  newCloudPath, objectIdentity, paging, remoteSignal, unsupported
} from './cloud-adapter.mjs';

const partSize = 8 * 1024 * 1024;
const changed = () => problem('S3 对象已变化或目标已存在，请刷新列表', 409);
const validEtag = value => typeof value === 'string' && /^"[^"\r\n]+"$/.test(value);
const versionId = value => value && value !== 'null' ? value : null;

function opaquePath(path) {
  if (typeof path !== 'string' || Buffer.byteLength(path) > 1024) throw problem('S3 对象键无效', 400);
  const hasControlCharacter = [...path].some(character => {
    const codePoint = character.codePointAt(0);
    return codePoint <= 0x1f || codePoint === 0x7f;
  });
  if (hasControlCharacter) throw problem('S3 对象键无效', 400);
  try { encodeURIComponent(path); } catch { throw problem('S3 对象键无效', 400); }
  return path;
}

function keyFor(profile, path, folder = false) {
  const root = cloudPath((profile.values.baseDir ?? '').replace(/^\/+|\/+$/g, ''), { empty: true });
  const key = joinCloudPath(root, opaquePath(path));
  const result = folder && key && (!path || !path.endsWith('/')) ? key + '/' : key;
  if (Buffer.byteLength(result) > 1024) throw problem('S3 对象键过长', 400);
  return result;
}

function s3Item(profile, path, kind, info = {}) {
  const version = versionId(info.VersionId);
  const ambiguous = !path || path.split('/').some(part => part === '.' || part === '..');
  const item = cloudItem(ambiguous ? { ...profile, publicUrl: '' } : profile, path, {
    kind, size: kind === 'file' ? (info.Size ?? info.ContentLength ?? null) : null,
    modifiedAt: info.LastModified?.toISOString() ?? null,
    identity: [version, validEtag(info.ETag) ? info.ETag : null],
    transport: ambiguous ? 'none' : version ? 'signed' : 'stream', usePublicPreview: false,
    publicPath: keyFor(profile, path)
  });
  if (!path || path.endsWith('/')) item.name = path.slice(0, -1).split('/').at(-1) || '/';
  if (ambiguous && kind === 'file') item.displayOnly = true;
  return item;
}

function fromItem(profile, item) {
  const identity = objectIdentity(profile, item);
  if (!Array.isArray(identity) || identity.length !== 2 ||
      identity.some(value => value !== null && (typeof value !== 'string' || !value || /[\r\n]/.test(value)))) {
    throw problem('S3 文件版本无效', 400);
  }
  const [version, etag] = identity;
  if (etag !== null && !validEtag(etag)) throw problem('S3 文件版本无效', 400);
  if (!item.path) throw problem('该对象与管理根前缀同名，仅供查看列表', 409);
  if (item.path.split('/').some(part => part === '.' || part === '..')) {
    throw problem('S3 键包含可被中间服务规范化的路径段，无法安全操作', 409);
  }
  return { ...s3Object({
    target: profile.values, key: keyFor(profile, item.path, item.kind === 'folder'), versionId: versionId(version)
  }), ...(etag ? { IfMatch: etag } : {}) };
}

function requireVersion(object) {
  if (!object.VersionId && !object.IfMatch) throw changed();
  return object;
}

function errorFor(error, signal) {
  if (error.status) return error;
  signal.throwIfAborted();
  const status = error.$metadata?.httpStatusCode;
  if (status === 404) return problem('S3 对象不存在', 404);
  if (status === 409 || status === 412) return changed();
  return problem('S3 请求失败，请检查存储权限与连接', 502);
}

async function storeStream(send, object, stream, size, signal) {
  if (!Number.isSafeInteger(size) || size < 0 || size > partSize * 10_000) {
    stream.destroy();
    throw problem('S3 上传大小无效或超出当前分片上限', 413);
  }
  addAbortSignal(signal, stream);
  const condition = { IfNoneMatch: '*' };
  let uploadId;
  try {
    if (size > partSize) uploadId = (await send('CreateMultipartUpload', object)).UploadId;
    if (size > partSize && !uploadId) throw problem('S3 未返回分片上传标识', 502);
    const parts = [];
    let offset = 0;
    let total = 0;
    const part = Buffer.allocUnsafe(Math.min(size, partSize));
    async function sendPart() {
      const PartNumber = parts.length + 1;
      const result = await send('UploadPart', {
        Bucket: object.Bucket, Key: object.Key, UploadId: uploadId, PartNumber, Body: part.subarray(0, offset)
      });
      parts.push({ ETag: result.ETag, PartNumber });
      offset = 0;
    }
    for await (const chunk of stream) {
      signal.throwIfAborted();
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += bytes.length;
      if (total > size) throw problem('上传数据与声明大小不一致', 400);
      for (let start = 0; start < bytes.length;) {
        const count = bytes.copy(part, offset, start);
        start += count;
        offset += count;
        if (uploadId && offset === part.length) await sendPart();
      }
    }
    if (total !== size) throw problem('上传数据与声明大小不一致', 400);
    if (!uploadId) return await send('PutObject', { ...object, ...condition, Body: part });
    if (offset) await sendPart();
    const completed = await send('CompleteMultipartUpload', {
      Bucket: object.Bucket, Key: object.Key, UploadId: uploadId, ...condition, MultipartUpload: { Parts: parts }
    });
    uploadId = null;
    return completed;
  } finally {
    stream.destroy();
    if (uploadId) {
      await send('AbortMultipartUpload', { Bucket: object.Bucket, Key: object.Key, UploadId: uploadId },
        AbortSignal.timeout(15_000)).catch(() => {});
    }
  }
}

export function createS3Adapter({ dependency = coreDependency } = {}) {
  const run = operation => async args => {
    const signal = remoteSignal(args.signal);
    signal.throwIfAborted();
    let client;
    let streaming = false;
    try {
      const connection = createS3({ rejectUnauthorized: true, ...args.profile.values }, dependency);
      client = connection.client;
      const send = (command, input, override = signal) =>
        client.send(new connection.sdk[command + 'Command'](input), { abortSignal: override });
      const result = await operation({ ...args, signal, send, ...connection });
      if (result.stream) {
        managedStream(result.stream, signal, () => client.destroy());
        streaming = true;
      }
      return result;
    } catch (error) { throw errorFor(error, signal); }
    finally { if (!streaming) client?.destroy(); }
  };

  async function removeObject({ profile, item, send }) {
    const object = fromItem(profile, item);
    if (item.kind === 'folder') {
      const listing = await send('ListObjectsV2', {
        Bucket: object.Bucket, Prefix: object.Key, MaxKeys: 2, EncodingType: 'url'
      });
      const keys = (listing.Contents ?? []).map(entry =>
        listing.EncodingType === 'url' ? decodeURIComponent(entry.Key) : entry.Key);
      if (listing.IsTruncated || keys.some(key => key !== object.Key)) {
        throw problem('S3 文件夹非空', 409);
      }
      if (!keys.length) return { ok: true };
      if (!object.IfMatch && !object.VersionId) {
        const marker = await send('HeadObject', object);
        if (marker.ContentLength !== 0 || !validEtag(marker.ETag)) throw changed();
        object.IfMatch = marker.ETag;
        if (versionId(marker.VersionId)) object.VersionId = marker.VersionId;
      }
    }
    requireVersion(object);
    if (!object.VersionId) {
      const current = await send('HeadObject', object);
      if (current.ETag !== object.IfMatch) throw changed();
    }
    await send('DeleteObject', object);
    return { ok: true };
  }

  async function readFile({ profile, item, send }) {
    if (item.kind !== 'file') throw problem('请选择文件', 400);
    const result = await send('GetObject', requireVersion(fromItem(profile, item)));
    if (!result.Body) throw problem('S3 未返回文件内容', 502);
    return { stream: result.Body, length: result.ContentLength, type: result.ContentType };
  }

  const relocate = rename => run(async args => {
    const { profile, item, target, send, signal } = args;
    if (item.kind === 'folder') return unsupported();
    const path = destinationPath(item, target, rename);
    const destination = { Bucket: profile.values.bucketName, Key: keyFor(profile, path) };
    if (path === item.path) throw changed();
    const source = await readFile(args);
    const stored = await storeStream(send, { ...destination, ContentType: source.type }, source.stream, source.length, signal);
    try { await removeObject(args); }
    catch { throw problem('S3 目标已写入，源对象删除未获确认，请刷新列表核对', 409); }
    return s3Item(profile, path, 'file', { ...stored, Size: source.length });
  });

  return {
    capabilities: () => cloudCapabilities({ createFolder: true, rename: true, move: true, signedUrl: true, modifiedTime: true, metadata: true }),
    list: run(async ({ profile, prefix = '', cursor, limit, send }) => {
      const page = paging(profile, prefix, cursor, limit, opaquePath);
      const base = keyFor(profile, '', true);
      const folder = keyFor(profile, prefix, true);
      const listed = await send('ListObjectsV2', {
        Bucket: profile.values.bucketName, Prefix: folder, Delimiter: '/', MaxKeys: page.limit, EncodingType: 'url',
        ...(page.position ? { ContinuationToken: page.position } : {})
      });
      const items = [];
      function include(key, kind, info) {
        if (typeof key !== 'string') return;
        if (listed.EncodingType === 'url') key = decodeURIComponent(key);
        if (!key.startsWith(folder) || !key) return;
        const suffix = key.slice(folder.length);
        const delimiter = suffix.indexOf('/');
        const directPrefix = delimiter !== -1 && delimiter === suffix.length - 1;
        if (kind === 'folder' ? !directPrefix : delimiter !== -1 && !directPrefix) return;
        items.push(s3Item(profile, key.slice(base.length), kind, info));
      }
      for (const entry of listed.CommonPrefixes ?? []) include(entry.Prefix, 'folder');
      for (const entry of listed.Contents ?? []) include(entry.Key, 'file', entry);
      return { items, nextCursor: page.next(listed.IsTruncated ? listed.NextContinuationToken : null) };
    }),
    upload: run(async ({ profile, prefix = '', name, stream, size, signal, send }) => {
      const path = newCloudPath(prefix, name);
      const result = await storeStream(send, {
        Bucket: profile.values.bucketName, Key: keyFor(profile, path),
        ...(profile.values.acl ? { ACL: profile.values.acl } : {})
      }, stream, size, signal);
      return s3Item(profile, path, 'file', { ...result, Size: size });
    }),
    download: run(readFile),
    preview: run(async args => {
      const { profile, item, sdk, client, signal } = args;
      if (item.kind !== 'file') throw problem('请选择文件', 400);
      const selected = requireVersion(fromItem(profile, item));
      if (!selected.VersionId) return readFile(args);
      // An immutable version can be signed without a browser-supplied header.
      const { IfMatch, ...object } = selected;
      const { getSignedUrl } = dependency('@aws-sdk/s3-request-presigner');
      const url = await getSignedUrl(client, new sdk.GetObjectCommand(object), { expiresIn: 300 });
      signal.throwIfAborted();
      return { stream: null, url };
    }),
    createFolder: run(async ({ profile, prefix = '', target, send }) => {
      const path = newCloudPath(prefix, target);
      const result = await send('PutObject', {
        Bucket: profile.values.bucketName, Key: keyFor(profile, path, true),
        IfNoneMatch: '*', Body: Buffer.alloc(0)
      });
      return s3Item(profile, path + '/', 'folder', result);
    }),
    rename: relocate(true),
    move: relocate(false),
    remove: run(removeObject)
  };
}
