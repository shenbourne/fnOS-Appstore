import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { cloudKey, cloudProviders, cloudTarget, coreDependency } from './gallery-cloud.mjs';

const tracked = new WeakMap();
const s3Uploads = new AsyncLocalStorage();

export function captureGalleryUploads(PicGo, record) {
  const { Upload } = coreDependency('@aws-sdk/lib-storage');
  const done = Upload.prototype.done;
  Upload.prototype.done = async function (...args) {
    const result = await done.apply(this, args);
    const uploads = s3Uploads.getStore();
    if (uploads && this.params?.Key) uploads.set(this.params.Key, result);
    return result;
  };

  const create = PicGo.create;
  PicGo.create = async function (...args) {
    const engine = await create.apply(this, args);
    const getUploader = engine.helper.uploader.get;
    engine.helper.uploader.get = function (provider) {
      const uploader = getUploader.call(this, provider);
      if (!uploader || !cloudProviders.has(provider)) return uploader;
      return {
        ...uploader,
        async handle(ctx) {
          const profile = ctx.getConfig(`picBed.${provider}`) || {};
          const target = cloudTarget(provider, profile);
          if (!target || !profile._id) return uploader.handle(ctx);
          const uploads = new Map();
          const output = await s3Uploads.run(uploads, () => uploader.handle(ctx));
          for (const image of ctx.output) {
            if (!image.fileName || !image.imgUrl) continue;
            const key = cloudKey(provider === 'github' ? profile.path : profile.uploadPath, image.fileName);
            const identity = provider === 'github'
              ? (/^[a-f0-9]{40}$/i.test(image.hash) ? { sha: image.hash } : null)
              : s3Identity(uploads.get(key));
            if (identity && !key.split('/').some(part => part === '.' || part === '..')) {
              tracked.set(image, { provider, profileId: profile._id, target, key, ...identity });
            }
          }
          return output;
        }
      };
    };
    const upload = engine.uploadReturnCtx;
    engine.uploadReturnCtx = async function (...args) {
      const result = await upload.apply(this, args);
      const entries = [result.ctx, result.backupCtx].flatMap(ctx => (ctx?.output || []).flatMap(image => {
        if (typeof image?.imgUrl !== 'string' || !image.imgUrl.trim()) return [];
        const remote = tracked.get(image);
        return [{ url: image.imgUrl, name: image.fileName, provider: image.type, cache: image.galleryPath, remote }];
      }));
      if (entries.length) await record(entries).catch(() => {});
      return result;
    };
    return engine;
  };
}

function s3Identity(result) {
  if (!result) return null;
  const versionId = result.VersionId && result.VersionId !== 'null' ? result.VersionId : undefined;
  const etag = typeof result.ETag === 'string' && /^"[^"]+"$/.test(result.ETag) ? result.ETag : undefined;
  return versionId || etag ? { versionId, etag } : null;
}

export function recordInPanel(entries) {
  return new Promise(resolve => {
    const id = randomUUID();
    function finish(message) {
      if (message && message.galleryRecorded !== id) return;
      clearTimeout(timer);
      process.off('message', finish);
      process.off('disconnect', finish);
      resolve();
    }
    const timer = setTimeout(finish, 5000);
    timer.unref();
    process.on('message', finish);
    process.once('disconnect', finish);
    if (!process.connected) return finish();
    process.send({ galleryRecord: id, entries }, error => { if (error) finish(); });
  });
}
