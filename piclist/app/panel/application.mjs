import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { createConfigStore, problem } from './config-store.mjs';
import { createBackendController, createJobs, runCoreWorker } from './runtime.mjs';
import { createScriptManager } from './scripts.mjs';
import { createCatalog } from './catalog.mjs';
import { readFavorites } from './favorites.mjs';
import { createCloudGallery } from './gallery-cloud.mjs';
import { createCloudConfig } from './cloud-config.mjs';
import { createCloudAdapters } from './cloud-adapter.mjs';
import { createWebdavAdapter } from './cloud-webdav.mjs';
import { createSftpAdapter } from './cloud-sftp.mjs';
import { createCloudJobs } from './cloud-jobs.mjs';
import { createCloudManager } from './cloud-manager.mjs';

function replaceConfig(config, updated) {
  if (config === updated) return;
  for (const key of Object.keys(config)) delete config[key];
  Object.assign(config, updated);
}

export function createManagementAdapter({ store, configPath, dataDir, controller, worker = runCoreWorker }) {
  const scripts = createScriptManager({ dataDir, store });
  const catalog = createCatalog({ dataDir });
  const jobs = createJobs();
  const readWork = operation => store.inspect(async (config, current) => {
    const response = await worker({ configPath, config, operation });
    return { ...response.result, revision: current.revision };
  });
  const writeWork = (operation, input, timeoutMs) => store.mutate(input, async config => {
    const response = await worker({ configPath, config, operation, input, timeoutMs });
    replaceConfig(config, response.config);
    return response.result;
  });
  return {
    ...store,
    async getState() {
      const data = await store.inspect(async (config, current) => {
        let response;
        try { response = await worker({ configPath, config, operation: 'state' }); }
        catch {
          response = { config, result: {
            current: config.picBed?.uploader || config.picBed?.current || '', preferences: config.fnosPanel?.preferences || {},
            providers: Object.entries(config.uploader || {}).filter(([, value]) => Array.isArray(value?.configList)).map(([id, value]) => ({
              id, name: `${id}（内核不可用）`, available: false, fields: [], profiles: value.configList, defaultProfileId: value.defaultId
            })), transformers: [], warning: '内核暂时不可用，可在通用设置的 data.json 编辑器中恢复配置后重试启动'
          } };
        }
        return { ...response, original: JSON.stringify(config), revision: current.revision };
      });
      let revision = data.revision;
      if (JSON.stringify(data.config) !== data.original) {
        const migrated = await store.mutate(data, config => replaceConfig(config, data.config));
        revision = migrated.revision;
      }
      return { ...data.result, favorites: readFavorites(data.config), revision, service: controller.status() };
    },
    getSettings: input => store.inspect(async (config, current) => ({
      ...(await worker({ configPath, config, operation: 'settings.read', input })).result, revision: current.revision
    })),
    saveSettings: input => writeWork('settings.save', input),
    async saveProvider(input) {
      if (input?.id === 'advancedplist' && input.values?.uploadScriptName) {
        const name = input.values.uploadScriptName;
        if (typeof name !== 'string') throw problem('请选择已有的上传脚本');
        await scripts.read({ stage: 'advancedplist', name: name.endsWith('.js') ? name : `${name}.js` });
      }
      return writeWork('provider', input);
    },
    changeProfile: input => writeWork('profile', input),
    setFavorite: input => store.mutate(input, async config => {
      const response = await worker({ configPath, config, operation: 'favorites', input });
      replaceConfig(config, response.config);
      return response.result;
    }, { restart: false }).then(result => ({ ok: true, revision: result.revision })),
    savePreferences: input => writeWork('settings.save', { ...input, scope: 'global', changes: {
      'fnosPanel.preferences.outputFormat': { value: input.outputFormat }, 'fnosPanel.preferences.autoCopy': { value: input.autoCopy },
      'settings.encodeOutputURL': { value: input.encodeOutputURL }, 'picBed.proxy': { value: input.proxy }
    } }),
    getPlugins: () => readWork('plugins.read'),
    savePluginConfig: input => writeWork('plugins.config', input),
    togglePlugin: input => writeWork('plugins.toggle', input),
    pluginOperation(input) {
      if (!input || !['install', 'update', 'uninstall'].includes(input.action)) throw problem('请选择有效的插件操作');
      return jobs.start(input.action, () => writeWork('plugins.operation', input, 600000));
    },
    getCatalog: () => catalog.get(),
    refreshCatalog: () => catalog.refresh(),
    listScripts: () => scripts.list(),
    readScript: input => scripts.read(input),
    saveScript: input => scripts.save(input),
    moveScript: input => scripts.move(input),
    deleteScript: input => scripts.remove(input),
    toggleScript: input => scripts.toggle(input),
    getJob: input => jobs.get(input.id),
    previewForm: input => store.inspect(async config => (await worker({ configPath, config, operation: 'form', input })).result),
    restartService: () => store.inspect(async () => { await controller.restart(); return { ok: true, serviceReady: true }; })
  };
}

async function waitForPort(port, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await new Promise(resolve => {
      const socket = connect(port, '127.0.0.1');
      socket.setTimeout(500);
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      const fail = () => { socket.destroy(); resolve(false); };
      socket.once('error', fail); socket.once('timeout', fail);
    })) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw problem('上传服务未能启动，请检查插件和配置', 503);
}

export async function startApplication({ key, createPanelServer }) {
  const dataDir = process.env.PICLIST_DATA_DIR || '/root/.piclist';
  const backendPort = Number(process.env.PICLIST_BACKEND_PORT || 36678);
  await mkdir(dataDir, { recursive: true });
  let configPath = join(dataDir, 'data.json');
  try { await readFile(configPath); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const legacy = join(dataDir, 'config.json');
    try { await readFile(legacy); configPath = legacy; }
    catch (legacyError) {
      if (legacyError.code !== 'ENOENT') throw legacyError;
      await writeFile(configPath, '{}\n', { mode: 0o600, flag: 'wx' });
    }
  }
  let server;
  const controller = createBackendController({
    start() {
      const child = spawn(process.execPath, ['--import', new URL('./core-bootstrap.mjs', import.meta.url).href, process.env.PICLIST_BACKEND_BIN || '/usr/local/bin/picgo-server', '--host', '127.0.0.1', '-p', String(backendPort), '-c', configPath, '-k', key], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
      child.on('message', async message => {
        if (typeof message?.galleryRecord !== 'string' || !Array.isArray(message.entries)) return;
        try { await server.recordGalleryUploads(message.entries); }
        catch (error) { console.error('PicList upload history write failed:', error.code || error.name); }
        if (child.connected) child.send({ galleryRecorded: message.galleryRecord }, () => {});
      });
      return child;
    },
    waitReady: () => waitForPort(backendPort)
  });
  const store = createConfigStore(configPath, () => controller.restart(), { beforeMutation: () => controller.drain(), onAborted: () => controller.restart() });
  const initial = await store.getConfig();
  try {
    await store.mutate(initial, async config => {
      const response = await runCoreWorker({ configPath, config, operation: 'state' });
      replaceConfig(config, response.config);
    }, { restart: false });
  } catch (error) { console.error('Initial Core discovery failed; management recovery remains available:', error.message); }
  const adapter = createManagementAdapter({ store, configPath, dataDir, controller });
  const cloudConfig = createCloudConfig({ dataDir, uploadStore: store });
  const cloudJobs = await createCloudJobs({ dataDir });
  const cloudManager = createCloudManager({
    configs: cloudConfig,
    adapters: createCloudAdapters({ webdavplist: createWebdavAdapter(), sftpplist: createSftpAdapter() }),
    jobs: cloudJobs
  });
  server = createPanelServer({ key, dataDir, adapter, backendPort, lifecycle: controller.lifecycle, cloud: createCloudGallery(store), cloudManager, capturesUploads: true });
  controller.start().catch(error => console.error('Upload service not ready:', error.message));
  server.on('error', async () => { await controller.close(); process.exit(1); });
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, async () => {
    server.close();
    const timer = setTimeout(() => process.exit(0), 8000);
    timer.unref();
    await cloudJobs.close().catch(error => console.error('Cloud job shutdown failed:', error.message));
    await server.drainCloudUploads?.().catch(error => console.error('Cloud upload cleanup failed:', error.message));
    await controller.close();
    process.exit(0);
  });
  server.listen(Number(process.env.PORT || 36677), '0.0.0.0', () => console.log('PicList management panel listening'));
  return { server, adapter, controller, cloudConfig, cloudManager, cloudJobs };
}
