import { addAbortSignal } from 'node:stream';
import { problem } from './config-store.mjs';
import { cloudTarget } from './gallery-cloud.mjs';
import {
  cloudCapabilities, cloudItem, cloudPath, destinationPath, encodeCloudPath, joinCloudPath,
  managedStream, newCloudPath, objectIdentity, paging, parentCloudPath, publicPreview, remoteSignal, unsupported
} from './cloud-adapter.mjs';

const uploadLimit = 10 * 1024 * 1024;
const jsonAccept = 'application/vnd.github+json';
const rawAccept = 'application/vnd.github.raw+json';
const validSha = value => typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value);
const changed = () => problem('GitHub 文件已变化或目标已存在，请刷新列表', 409);

function repositoryPath(profile, path) {
  return joinCloudPath(
    cloudPath((profile.values.baseDir ?? '').replace(/^\/+|\/+$/g, ''), { empty: true }),
    cloudPath(path, { empty: true })
  );
}

function githubItem(profile, path, entry) {
  const kind = entry.type === 'dir' ? 'folder' : 'file';
  return cloudItem(profile, path, {
    kind, size: kind === 'folder' ? null : (entry.size ?? null),
    identity: entry.sha,
    publicPath: joinCloudPath(profile.values.webPath?.replace(/^\/+|\/+$/g, ''), repositoryPath(profile, path))
  });
}

function fileSha(profile, item) {
  const sha = objectIdentity(profile, item);
  if (item.kind !== 'file') return unsupported();
  if (!validSha(sha)) throw problem('GitHub 文件版本无效', 400);
  return sha;
}

async function* uploadJson(stream, size, header, signal) {
  addAbortSignal(signal, stream);
  try {
    yield header;
    let tail = Buffer.alloc(0);
    let total = 0;
    for await (const chunk of stream) {
      signal.throwIfAborted();
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += bytes.length;
      if (total > size) throw problem('上传数据与声明大小不一致', 400);
      const aligned = tail.length ? Buffer.concat([tail, bytes]) : bytes;
      const end = aligned.length - aligned.length % 3;
      if (end) yield aligned.toString('base64', 0, end);
      tail = Buffer.from(aligned.subarray(end));
    }
    if (total !== size) throw problem('上传数据与声明大小不一致', 400);
    yield tail.toString('base64') + '"}';
  } finally { stream.destroy(); }
}

export function createGithubAdapter({ request = fetch } = {}) {
  const run = operation => async args => {
    const { profile } = args;
    const config = cloudTarget('github', profile.values);
    if (!config || !profile.values.token) throw problem('GitHub 管理配置不完整', 409);
    const signal = remoteSignal(args.signal);
    signal.throwIfAborted();
    const repo = 'https://api.github.com/repos/' + config.repo;
    async function send(suffix, { method = 'GET', accept = jsonAccept, body, length } = {}) {
      let response;
      try {
        response = await request(repo + suffix, {
          method, signal, redirect: 'error',
          headers: {
            Authorization: 'Bearer ' + profile.values.token, Accept: accept,
            'Content-Type': 'application/json', 'User-Agent': 'PicList-fnOS',
            ...(length === undefined ? {} : { 'Content-Length': String(length) })
          },
          ...(body === undefined ? {} : { body, ...(typeof body === 'string' ? {} : { duplex: 'half' }) })
        });
      } catch (error) {
        signal.throwIfAborted();
        if (error.cause?.status) throw error.cause;
        if (error.status) throw error;
        throw problem('无法连接 GitHub，请检查网络后重试', 502);
      }
      if (response.ok) return response;
      await response.body?.cancel().catch(() => {});
      if (response.status === 429 ||
          (response.status === 403 && (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')))) {
        throw problem('GitHub API 请求达到速率限制，请稍后重试', 429);
      }
      if (response.status === 404) throw problem('GitHub 文件或仓库不存在', 404);
      if ([409, 422].includes(response.status)) throw changed();
      throw problem('GitHub 请求失败（HTTP ' + response.status + '）', 502);
    }
    async function json(response) {
      try { return await response.json(); }
      catch {
        signal.throwIfAborted();
        throw problem('GitHub 返回的数据格式无效', 502);
      }
    }
    const contents = (path, ref) => '/contents/' + encodeCloudPath(repositoryPath(profile, path)) +
      (ref ? '?ref=' + encodeURIComponent(ref) : '');
    return operation({ ...args, signal, send, json, contents, branch: config.branch });
  };

  async function pin({ item, profile, send, json, contents, branch }) {
    const sha = fileSha(profile, item);
    const head = await json(await send('/commits/' + encodeURIComponent(branch)));
    if (!validSha(head.sha)) throw problem('GitHub 未返回有效分支版本', 502);
    const directory = await json(await send(contents(parentCloudPath(item.path), head.sha)));
    const entry = Array.isArray(directory) && directory.find(candidate =>
      candidate.type === 'file' && !candidate.submodule_git_url &&
      candidate.path === repositoryPath(profile, item.path) && candidate.sha === sha);
    if (!entry) throw changed();
    return { ref: head.sha, entry };
  }

  async function readFile(args) {
    const { item, send, contents, signal } = args;
    const { ref, entry } = await pin(args);
    const response = await send(contents(item.path, ref), { accept: rawAccept });
    const type = response.headers.get('content-type');
    return { stream: managedStream(response.body, signal), length: entry.size ?? undefined, type: type ?? undefined };
  }

  async function writeFile({ profile, path, stream, size, signal, send, json, contents, branch }) {
    try {
      if (!Number.isSafeInteger(size) || size < 0 || size > uploadLimit) {
        throw problem('GitHub 上传文件大小超出 10 MiB 限制', 413);
      }
      const header = '{"message":"Upload file from PicList gallery","branch":' + JSON.stringify(branch) + ',"content":"';
      const response = await send(contents(path), {
        method: 'PUT', body: uploadJson(stream, size, header, signal),
        length: Buffer.byteLength(header) + 4 * Math.ceil(size / 3) + 2
      });
      const { content } = await json(response);
      if (!validSha(content?.sha)) throw problem('GitHub 未返回文件版本，请刷新列表核对', 502);
      return githubItem(profile, path, { ...content, type: 'file' });
    } finally { stream.destroy(); }
  }

  async function removeFile({ profile, item, send, contents, branch }) {
    const response = await send(contents(item.path), {
      method: 'DELETE', body: JSON.stringify({
        message: 'Delete file from PicList gallery', branch, sha: fileSha(profile, item)
      })
    });
    await response.body?.cancel().catch(() => {});
    return { ok: true };
  }

  const relocate = rename => run(async args => {
    const path = destinationPath(args.item, args.target, rename);
    if (path === args.item.path) throw changed();
    const source = await readFile(args);
    const result = await writeFile({ ...args, ...source, path, size: source.length });
    try { await removeFile(args); }
    catch { throw problem('GitHub 目标已写入，源文件删除未获确认，请刷新列表核对', 409); }
    return result;
  });

  return {
    capabilities: () => cloudCapabilities({ rename: true, move: true, maxDirectoryEntries: 1000 }),
    list: run(async ({ profile, prefix = '', cursor, limit, send, json, contents, branch, signal }) => {
      const page = paging(profile, prefix, cursor, limit);
      const revision = page.position?.slice(0, 40);
      const after = page.position?.slice(41);
      const ref = revision ?? (await json(await send('/commits/' + encodeURIComponent(branch)))).sha;
      if (!validSha(ref)) throw problem('GitHub 未返回有效分支版本', 502);
      const entries = await json(await send(contents(prefix, ref)));
      if (!Array.isArray(entries)) throw problem('GitHub 路径不是目录', 400);
      if (entries.length >= 1000) throw problem('GitHub Contents 目录已达到 1,000 项上限，无法完整列出', 409);
      const items = [];
      for (const entry of entries) {
        signal.throwIfAborted();
        if (!['file', 'dir'].includes(entry?.type) || !validSha(entry.sha) || entry.submodule_git_url) continue;
        try {
          const path = newCloudPath(prefix, entry.name);
          if (entry.path === repositoryPath(profile, path) && parentCloudPath(path) === prefix) {
            items.push(githubItem(profile, path, entry));
          }
        } catch (error) { if (error.status !== 400) throw error; }
      }
      items.sort((a, b) => a.name < b.name ? -1 : Number(a.name > b.name));
      const remaining = items.filter(item => after == null || item.name > after);
      const visible = remaining.slice(0, page.limit);
      return { items: visible, nextCursor: page.next(remaining.length > page.limit ? ref + ':' + visible.at(-1).name : null) };
    }),
    upload: run(args => writeFile({ ...args, path: newCloudPath(args.prefix, args.name) })),
    download: run(readFile),
    preview: run(async args => {
      const { profile, item } = args;
      const fresh = githubItem(profile, item.path, { type: item.kind === 'file' ? 'file' : 'dir' });
      if (!fresh.url) return readFile(args);
      await pin(args);
      return publicPreview(fresh);
    }),
    createFolder: unsupported,
    rename: relocate(true),
    move: relocate(false),
    remove: run(removeFile)
  };
}
