import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';
import { problem } from './config-store.mjs';

export const cloudProviders = new Set(['github', 'aws-s3-plist']);

export function coreDependency(name) {
  const modulePath = process.env.PICLIST_CORE_MODULE || '/usr/local/lib/node_modules/piclist/dist/index.js';
  const requireFromPanel = createRequire(import.meta.url);
  return createRequire(isAbsolute(modulePath) ? modulePath : requireFromPanel.resolve(modulePath))(name);
}

export function cloudTarget(provider, profile) {
  if (provider === 'github') {
    const { repo, branch } = profile;
    if (typeof repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
        repo.split('/').some(part => part === '.' || part === '..') || typeof branch !== 'string' || !branch) return null;
    return { repo, branch };
  }
  if (provider === 'aws-s3-plist' && profile.bucketName) {
    const { bucketName, endpoint, region, pathStyleAccess } = profile;
    return { bucketName, endpoint: endpoint || '', region: region || 'auto', pathStyleAccess: !!pathStyleAccess };
  }
  return null;
}

export function cloudKey(path, name) {
  const prefix = path?.replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/');
  return prefix ? `${prefix}/${name}` : name;
}

function currentProfile(config, { provider, profileId, target }) {
  const list = config.uploader?.[provider]?.configList;
  const profile = Array.isArray(list) && list.find(item => item._id === profileId);
  if (!profile || JSON.stringify(cloudTarget(provider, profile)) !== JSON.stringify(target)) {
    throw problem('原图床配置已删除或存储目标已更改', 409);
  }
  return profile;
}

export function createS3(profile, dependency = coreDependency) {
  const sdk = dependency('@aws-sdk/client-s3');
  const { accessKeyID, secretAccessKey, sessionToken, endpoint, region, pathStyleAccess } = profile;
  if (!accessKeyID || !secretAccessKey) throw problem('原图床配置缺少 S3 访问凭据', 409);
  const secure = !endpoint || new URL(endpoint).protocol === 'https:';
  const { NodeHttpHandler } = dependency('@smithy/node-http-handler');
  const agentOptions = { keepAlive: true, rejectUnauthorized: !!profile.rejectUnauthorized };
  let requestHandler;
  if (profile.proxy?.trim()) {
    const { HttpProxyAgent, HttpsProxyAgent } = dependency('hpagent');
    const proxy = profile.proxy.includes('://') ? profile.proxy : `http://${profile.proxy}`;
    const agent = secure ? new HttpsProxyAgent({ ...agentOptions, proxy }) : new HttpProxyAgent({ ...agentOptions, proxy });
    requestHandler = new NodeHttpHandler(secure ? { httpsAgent: agent } : { httpAgent: agent });
  } else {
    requestHandler = new NodeHttpHandler(secure ? { httpsAgent: agentOptions } : { httpAgent: agentOptions });
  }
  const client = new sdk.S3Client({
    region: region || 'auto', endpoint: endpoint || undefined, forcePathStyle: !!pathStyleAccess,
    credentials: { accessKeyId: accessKeyID, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) }, requestHandler
  });
  return { sdk, client };
}

export function s3Object(remote) {
  return {
    Bucket: remote.target.bucketName, Key: remote.key,
    ...(remote.versionId ? { VersionId: remote.versionId } : {})
  };
}

async function removeS3(remote, profile) {
  const { sdk, client } = createS3(profile);
  const object = s3Object(remote);
  const signal = AbortSignal.timeout(15000);
  try {
    if (!remote.versionId) {
      const current = await client.send(new sdk.HeadObjectCommand(object), { abortSignal: signal });
      if (current.ETag !== remote.etag) throw problem('云端对象已变化，请刷新相册并核对文件', 409);
    }
    await client.send(new sdk.DeleteObjectCommand({
      ...object, ...(remote.etag ? { IfMatch: remote.etag } : {})
    }), { abortSignal: signal });
  } catch (error) {
    if (error.status) throw error;
    if (error.$metadata?.httpStatusCode === 404) return;
    if (error.$metadata?.httpStatusCode === 412) throw problem('云端对象已变化，请刷新相册并核对文件', 409);
    throw problem('S3 删除未完成，请检查图床权限和连接后重试', 502);
  } finally {
    client.destroy();
  }
}

async function removeGithub(remote, profile, request) {
  if (!profile.token) throw problem('原图床配置缺少 GitHub 访问令牌', 409);
  const path = remote.key.split('/').map(encodeURIComponent).join('/');
  const response = await request(`https://api.github.com/repos/${remote.target.repo}/contents/${path}`, {
    method: 'DELETE', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { Authorization: `Bearer ${profile.token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'PicList-fnOS' },
    body: JSON.stringify({ message: 'Delete image from PicList gallery', sha: remote.sha, branch: remote.target.branch })
  }).catch(() => { throw problem('无法连接 GitHub，请稍后重试', 502); });
  await response.body?.cancel();
  if (response.status === 409 || response.status === 422) throw problem('GitHub 拒绝删除，请核对文件版本和分支保护规则', 409);
  if (!response.ok) throw problem(`GitHub 删除失败（HTTP ${response.status}），请检查文件和图床权限`, 502);
}

export function createCloudGallery(store, request = fetch) {
  return {
    remove: remote => store.inspect(async config => {
      const profile = currentProfile(config, remote);
      if (remote.provider === 'github') return removeGithub(remote, profile, request);
      if (remote.provider === 'aws-s3-plist') return removeS3(remote, profile);
      throw problem('该图床暂不支持云端删除', 409);
    }),
    preview: remote => store.inspect(async config => {
      const profile = currentProfile(config, remote);
      const { sdk, client } = createS3(profile);
      try {
        const { getSignedUrl } = coreDependency('@aws-sdk/s3-request-presigner');
        return await getSignedUrl(client, new sdk.GetObjectCommand(s3Object(remote)), { expiresIn: 300 });
      } finally {
        client.destroy();
      }
    })
  };
}
