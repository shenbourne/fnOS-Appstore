import { renameSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isIP } from 'node:net';
import { problem } from './config-store.mjs';

const schemas = new Map([
  ['aws-s3-plist', {
    fields: { bucketName: 'bucket', region: 'text', endpoint: 'url', baseDir: 'path', pathStyleAccess: 'boolean', rejectUnauthorized: 'boolean', acl: 'text' },
    secrets: ['accessKeyID', 'secretAccessKey', 'sessionToken', 'proxy'],
    required: ['bucketName', 'accessKeyID', 'secretAccessKey'],
    defaults: { region: 'auto', baseDir: '' }, root: 'uploadPath', url: 'urlPrefix'
  }],
  ['github', {
    fields: { repo: 'repo', branch: 'text', baseDir: 'path', webPath: 'path' },
    secrets: ['token'], required: ['repo', 'token', 'branch'],
    defaults: { branch: 'main', baseDir: '' }, root: 'path', url: 'customUrl'
  }],
  ['local', {
    fields: { baseDir: 'absolutePath', webPath: 'path' },
    secrets: [], required: ['baseDir'], defaults: {}, root: 'path', url: 'customUrl'
  }],
  ['webdavplist', {
    fields: { host: 'url', username: 'text', baseDir: 'path', webPath: 'path', authType: 'authType' },
    secrets: ['password'], required: ['host'],
    defaults: { baseDir: '/', authType: 'basic' }, root: 'path', url: 'customUrl'
  }],
  ['sftpplist', {
    fields: { host: 'host', port: 'port', username: 'text', baseDir: 'absolutePath', webPath: 'path', hostFingerprint: 'sshFingerprint' },
    secrets: ['password', 'privateKey', 'passphrase'], required: ['host', 'username'],
    defaults: { port: 22, baseDir: '/', hostFingerprint: '' }, root: 'uploadPath', url: 'customUrl'
  }]
]);

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = () => problem('管理配置字段格式不正确');
const changed = () => problem('管理配置已变化，请重新加载', 409);

export const validSftpFingerprint = value => typeof value === 'string' &&
  /^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/.test(value);

function checkFields(input, allowed) {
  if (!isObject(input) || Object.keys(input).some(key => !allowed.includes(key))) throw invalid();
}

function providerSchema(provider) {
  const schema = schemas.get(provider);
  if (!schema) throw problem('不支持的管理图床类型');
  return schema;
}

function cleanUrl(value, importing = false) {
  if (value === '') return '';
  if (typeof value !== 'string' || value.length > 4096 || !/^https?:\/\//i.test(value) ||
      /[\s\u0000-\u001f\u007f\\]/u.test(value)) throw invalid();
  let url;
  try { url = new URL(value); } catch { throw invalid(); }
  if (!url.hostname || !/^https?:\/\/[^/?#]+/i.test(value) || url.username || url.password ||
      (!importing && /[?#]/.test(value))) throw invalid();
  return importing ? value.split(/[?#]/, 1)[0] : value;
}

function validateValue(value, type) {
  if (type === 'boolean' && typeof value === 'boolean') return value;
  if (type === 'port' && Number.isInteger(value) && value >= 1 && value <= 65535) return value;
  if (typeof value !== 'string' || value.length > 4096 || /[\u0000-\u001f\u007f]/u.test(value)) throw invalid();
  if (type === 'text') return value;
  if (type === 'url') return cleanUrl(value);
  if (type === 'bucket' && /^[a-z0-9][a-z0-9.-]*[a-z0-9]$/i.test(value) && value.length >= 3 && value.length <= 63) return value;
  if (type === 'repo' && /^[\w.-]+\/[\w.-]+$/.test(value) &&
      value.split('/').every(part => part !== '.' && part !== '..')) return value;
  if (type === 'host' && (isIP(value) || /^[a-z0-9][a-z0-9.-]*$/i.test(value))) return value;
  if (type === 'authType' && ['basic', 'digest'].includes(value)) return value;
  if (type === 'sshFingerprint' && (value === '' || validSftpFingerprint(value))) return value;
  if (['path', 'absolutePath'].includes(type) && !/[\\:?#]/.test(value) && !value.startsWith('//') &&
      value.split('/').every(part => part !== '.' && part !== '..') &&
      (type !== 'absolutePath' || value.startsWith('/'))) return value;
  throw invalid();
}

function profileName(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 120 ||
      /[\u0000-\u001f\u007f]/u.test(value)) throw invalid();
  return value.trim();
}

function profileValues(provider, input, previous = {}) {
  const { fields, secrets, defaults, required } = providerSchema(provider);
  checkFields(input, [...Object.keys(fields), ...secrets]);
  const values = { ...defaults, ...previous };
  for (const [key, value] of Object.entries(input)) {
    if (!secrets.includes(key)) {
      values[key] = validateValue(value, fields[key]);
    } else if (typeof value === 'string' && value.length <= 65536 && !value.includes('\0')) {
      values[key] = value;
    } else if (!isObject(value) || Object.keys(value).length !== 1 ||
               !Object.hasOwn(value, 'hasSecret') || value.hasSecret !== Boolean(values[key])) {
      throw invalid();
    }
  }
  if (required.some(key => typeof values[key] !== 'string' || !values[key].trim()) ||
      (provider === 'sftpplist' && !values.password && !values.privateKey)) throw invalid();
  return values;
}

function publicProfile(profile) {
  const values = { ...profile.values };
  for (const key of providerSchema(profile.provider).secrets) values[key] = { hasSecret: Boolean(values[key]) };
  return { ...profile, values };
}

function uploadValues(provider, source) {
  const { fields, secrets, root } = providerSchema(provider);
  const values = {};
  for (const key of [...Object.keys(fields), ...secrets]) {
    if (key === 'hostFingerprint') continue;
    const uploadKey = key === 'baseDir' ? root : provider === 'webdavplist' && key === 'webPath' ? 'webpath' : key;
    if (source[uploadKey] != null) values[key] = source[uploadKey];
  }
  if (provider === 'webdavplist' && typeof values.host === 'string') {
    const scheme = source.sslEnabled ? 'https' : 'http';
    values.host = scheme + '://' + values.host.replace(/^https?:\/\/|\/+$/g, '');
  }
  if (provider === 'sftpplist') {
    if (typeof values.baseDir === 'string') {
      const root = values.baseDir.replace(/\\/g, '/');
      values.baseDir = validateValue(root, 'path');
      if (!root.startsWith('/')) values.baseDir = '/' + root;
    }
    if (typeof values.webPath === 'string') values.webPath = values.webPath.replace(/\\/g, '/');
    if (typeof values.port === 'string' && /^\d+$/.test(values.port)) values.port = Number(values.port);
  }
  return values;
}

function uploadPublicUrl(provider, source, values, urlKey) {
  const custom = cleanUrl(source[urlKey] ?? '', true);
  if (provider === 'webdavplist') return custom || values.host || '';
  if (provider === 'sftpplist') {
    const host = validateValue(values.host, 'host');
    return (custom || ('https://' + (isIP(host) === 6 ? '[' + host + ']' : host))).replace(/\/+$/, '');
  }
  if (provider === 'aws-s3-plist' && custom) {
    const flag = source.disableBucketPrefixToURL;
    const disabled = typeof flag === 'string' ? flag.toLowerCase() === 'true' : Boolean(flag);
    const prefix = custom.replace(/\/$/, '');
    return source.pathStyleAccess && !disabled ? prefix + '/' + validateValue(values.bucketName, 'bucket') : prefix;
  }
  return custom;
}

async function readText(file) {
  try { return await readFile(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function removeEmptyLock(lock) {
  try { await rmdir(lock); }
  catch (error) {
    if (error.code === 'ENOENT') return;
    if (error.code === 'ENOTEMPTY' || error.code === 'EEXIST') throw changed();
    throw error;
  }
}

const leaseDuration = 30_000;
const leaseName = expiry => 'lease-' + expiry + '-' + randomUUID();

async function recoverLock(lock) {
  let entries;
  try { entries = await readdir(lock, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (entries.length) {
    const owner = entries[0];
    if (entries.length !== 1 || !owner.isDirectory() ||
        !/^owner-[1-9][0-9]*-[a-f0-9-]{36}$/.test(owner.name)) throw changed();
    const directory = join(lock, owner.name);
    try {
      const leases = (await readdir(directory, { withFileTypes: true }))
        .filter(entry => entry.name.startsWith('lease-'));
      if (leases.length) {
        const lease = /^lease-([0-9]+)-[a-f0-9-]{36}$/.exec(leases[0].name);
        if (leases.length !== 1 || !leases[0].isDirectory() || !lease ||
            Number(lease[1]) > Date.now()) throw changed();
        // Reclamation competes with renewal on the same unique lease directory.
        await rmdir(join(directory, leases[0].name));
      } else if (Date.now() - (await stat(directory)).mtimeMs < leaseDuration) {
        // Old-format locks and an interrupted reclaimer have no lease marker.
        throw changed();
      }
    } catch (error) {
      if (error.code === 'ENOENT') throw changed();
      throw error;
    }
    await rm(directory, { recursive: true, force: true });
  }
  await removeEmptyLock(lock);
}

async function lockWrites(lock, operation) {
  const nonce = randomUUID();
  const owner = 'owner-' + process.pid + '-' + nonce;
  const candidate = lock + '-candidate-' + nonce;
  const directory = join(lock, owner);
  let expiry = Date.now() + leaseDuration;
  let lease = leaseName(expiry);
  let prepared = false;
  try {
    await recoverLock(lock);
    await mkdir(candidate, { mode: 0o700 });
    prepared = true;
    await mkdir(join(candidate, owner), { mode: 0o700 });
    await mkdir(join(candidate, owner, lease), { mode: 0o700 });
    // Rename acquires the lock without ever publishing an empty live directory.
    await rename(candidate, lock);
    prepared = false;
  } catch (error) {
    if (prepared) await rm(candidate, { recursive: true, force: true }).catch(() => {});
    if (error.status === 409 || ['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error.code)) throw changed();
    throw problem('无法锁定管理配置', 500);
  }
  let lost = false;
  function renew() {
    if (lost || Date.now() >= expiry) throw changed();
    const nextExpiry = Date.now() + leaseDuration;
    const nextLease = leaseName(nextExpiry);
    try { renameSync(join(directory, lease), join(directory, nextLease)); }
    catch { lost = true; throw changed(); }
    expiry = nextExpiry;
    lease = nextLease;
  }

  const heartbeat = setInterval(() => {
    try { renew(); } catch { lost = true; }
  }, leaseDuration / 3);
  heartbeat.unref();
  try {
    const result = await operation(directory, renew);
    renew();
    return result;
  } finally {
    clearInterval(heartbeat);
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    await removeEmptyLock(lock).catch(() => {});
  }
}

async function persist(file, owner, previous, next, renew) {
  const staged = join(owner, 'next');
  const options = { flag: 'wx', mode: 0o600 };
  try {
    await writeFile(staged, next, options);
    if (previous !== null) {
      const backup = join(owner, 'backup');
      await writeFile(backup, previous, options);
      await rename(backup, file + '.backup-' + Date.now() + '-' + randomUUID());
    }
    if (await readText(file) !== previous) throw changed();
    renew();
    renameSync(staged, file);
    if (await readText(file) !== next) throw changed();
  } catch (error) {
    if (error.status === 409) throw error;
    throw problem('无法保存管理配置', 500);
  }
}

function findProfile(profiles, id) {
  const profile = profiles.find(item => item.id === id);
  if (!profile) throw problem('找不到管理配置', 404);
  return profile;
}

function currentProfile(profiles, input) {
  const profile = findProfile(profiles, input.id);
  if (profile.revision !== input.revision) throw changed();
  return profile;
}

function assertUniqueName(profiles, profile) {
  if (profiles.some(item => item.id !== profile.id && item.name.toLowerCase() === profile.name.toLowerCase())) {
    throw problem('管理配置名称已存在', 409);
  }
}

function parseProfiles(text) {
  const state = JSON.parse(text);
  if (state?.version !== 1 || !Array.isArray(state.profiles)) throw invalid();
  const profiles = [];
  for (const item of state.profiles) {
    const { id, name, provider, values, publicUrl, revision } = item;
    if (typeof id !== 'string' || !id || profiles.some(profile => profile.id === id) ||
        typeof revision !== 'string' || !revision) throw invalid();
    const profile = { id, name: profileName(name), provider, values: profileValues(provider, values), publicUrl: cleanUrl(publicUrl), revision };
    assertUniqueName(profiles, profile);
    profiles.push(profile);
  }
  return profiles;
}

export function createCloudConfig({ dataDir, uploadStore }) {
  const file = join(dataDir, 'manage.json');
  const lock = file + '.lock';
  let queue = Promise.resolve();

  async function read() {
    let text;
    try { text = await readText(file); }
    catch { throw problem('无法读取管理配置', 500); }
    if (text === null) return { profiles: [], text: null };
    try { return { profiles: parseProfiles(text), text }; }
    catch { throw problem('管理配置文件格式无效', 500); }
  }

  const readLocked = () => lockWrites(lock, read);

  function mutate(operation) {
    const result = queue.then(() => lockWrites(lock, async (owner, renew) => {
      const { profiles, text } = await read();
      const response = operation(profiles);
      const next = JSON.stringify({ version: 1, profiles }, null, 2) + '\n';
      if (Buffer.byteLength(next) > 256 * 1024) throw problem('管理配置内容过大', 413);
      await persist(file, owner, text, next, renew);
      return response;
    }));
    queue = result.catch(() => {});
    return result;
  }

  function insert(profiles, input) {
    const profile = {
      id: randomUUID(), name: profileName(input.name), provider: input.provider,
      values: profileValues(input.provider, input.values),
      publicUrl: cleanUrl(Object.hasOwn(input, 'publicUrl') ? input.publicUrl : ''),
      revision: randomUUID()
    };
    assertUniqueName(profiles, profile);
    profiles.push(profile);
    return publicProfile(profile);
  }

  return {
    async list() { return (await readLocked()).profiles.map(publicProfile); },
    async get(id) { return publicProfile(findProfile((await readLocked()).profiles, id)); },
    async resolve(id) { return findProfile((await readLocked()).profiles, id); },
    create(input) {
      return mutate(profiles => {
        checkFields(input, ['name', 'provider', 'values', 'publicUrl']);
        return insert(profiles, input);
      });
    },
    update(input) {
      return mutate(profiles => {
        checkFields(input, ['id', 'revision', 'name', 'provider', 'values', 'publicUrl']);
        const profile = currentProfile(profiles, input);
        if (Object.hasOwn(input, 'provider') && input.provider !== profile.provider) throw invalid();
        const next = {
          ...profile,
          name: Object.hasOwn(input, 'name') ? profileName(input.name) : profile.name,
          values: Object.hasOwn(input, 'values') ? profileValues(profile.provider, input.values, profile.values) : profile.values,
          publicUrl: Object.hasOwn(input, 'publicUrl') ? cleanUrl(input.publicUrl) : profile.publicUrl,
          revision: randomUUID()
        };
        assertUniqueName(profiles, next);
        profiles[profiles.indexOf(profile)] = next;
        return publicProfile(next);
      });
    },
    remove(input) {
      return mutate(profiles => {
        checkFields(input, ['id', 'revision']);
        profiles.splice(profiles.indexOf(currentProfile(profiles, input)), 1);
        return { ok: true };
      });
    },
    duplicate(input) {
      return mutate(profiles => {
        checkFields(input, ['id', 'revision', 'name']);
        const profile = currentProfile(profiles, input);
        return insert(profiles, { ...profile, name: input.name ?? (profile.name + '（副本）') });
      });
    },
    async importUpload(input) {
      checkFields(input, ['provider', 'profileId', 'name']);
      const schema = providerSchema(input.provider);
      if (typeof input.profileId !== 'string' || !input.profileId) throw invalid();
      let source;
      try {
        source = await uploadStore.inspect(config => {
          const list = config.uploader?.[input.provider]?.configList;
          const profile = Array.isArray(list) && list.find(item => item?._id === input.profileId);
          return profile ? structuredClone(profile) : null;
        });
      } catch { throw problem('无法读取上传配置', 500); }
      if (!source) throw problem('找不到指定的上传配置', 404);
      const values = uploadValues(input.provider, source);
      return mutate(profiles => insert(profiles, {
        provider: input.provider, name: input.name ?? source._configName,
        values,
        publicUrl: uploadPublicUrl(input.provider, source, values, schema.url)
      }));
    }
  };
}
