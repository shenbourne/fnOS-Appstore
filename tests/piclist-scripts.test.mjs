import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm, symlink, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, isAbsolute } from 'node:path';
import { createScriptManager } from '../piclist/app/panel/scripts.mjs';

const lifecycleStages = ['preProcess', 'beforeTransform', 'transform', 'beforeUpload', 'upload', 'afterUpload'];
const hash = value => createHash('sha256').update(value).digest('hex');
const validContent = 'async function main(ctx, extra) { return ctx; }\n';
const changedContent = 'async function main(ctx, extra) { return extra; }\n';
const status = expected => error => error.status === expected;

function storeStub(file, controls) {
  let queue = Promise.resolve();
  const getConfig = async () => {
    const text = await readFile(file, 'utf8');
    return { text, revision: hash(text) };
  };
  return {
    getConfig,
    transaction(input, operation) {
      const pending = queue.catch(() => {}).then(async () => {
        const original = await getConfig();
        if (!input?.revision || input.revision !== original.revision) {
          throw Object.assign(new Error('配置版本冲突'), { status: 409 });
        }
        const config = JSON.parse(original.text);
        let revision = original.revision;
        let persistCount = 0;
        const persist = async () => {
          persistCount++;
          if (persistCount === controls.failPersistAt) throw new Error('persist failed');
          if ((await getConfig()).revision !== revision) {
            throw Object.assign(new Error('external config edit'), { status: 409 });
          }
          await controls.onPersist?.(config, persistCount);
          const text = JSON.stringify(config);
          await writeFile(file, text);
          revision = hash(text);
        };
        try {
          const result = await operation({ config, persist });
          if (controls.failCommit) throw new Error('commit failed');
          await persist();
          return { ...result, revision, backup: 'configuration-backup.json', serviceReady: !controls.restartFailed };
        } catch (error) {
          if ((await getConfig()).revision === revision) await writeFile(file, original.text);
          throw error;
        }
      });
      queue = pending;
      return pending;
    }
  };
}

async function fixture(run, config = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'piclist-scripts-'));
  const file = join(dataDir, 'data.json');
  await writeFile(file, JSON.stringify(config));
  const controls = {};
  const store = storeStub(file, controls);
  const manager = createScriptManager({ dataDir, store });
  const scriptPath = (stage, name) => join(dataDir, 'scripts', stage === 'advancedplist' ? 'uploader/advancedplist' : stage, name);
  const seed = async (stage, name, content = validContent) => {
    const path = scriptPath(stage, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
    return { stage, name, version: hash(content) };
  };
  const input = async values => ({ revision: (await store.getConfig()).revision, ...values });
  const configuration = async () => JSON.parse((await store.getConfig()).text);
  try {
    await run({ manager, store, controls, dataDir, scriptPath, seed, input, configuration, file });
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

test('list exposes six lifecycle stages and the separate advanced uploader without creating files', async () => {
  await fixture(async ({ manager, dataDir }) => {
    const result = await manager.list();
    assert.deepEqual(result.items, []);
    assert.deepEqual(result.stages.map(stage => stage.id), [...lifecycleStages, 'advancedplist']);
    assert.ok(result.stages.every(stage => stage.label && stage.description));
    assert.deepEqual(await readdir(dataDir), ['data.json']);
  });
});

for (const stage of lifecycleStages) {
  test(`new ${stage} scripts are persisted disabled before the file exists`, async () => {
    await fixture(async ({ manager, controls, input, configuration, scriptPath }) => {
      let firstWrite = false;
      controls.onPersist = async (config, count) => {
        if (count !== 1) return;
        firstWrite = true;
        assert.ok(config.scripts.disabledList.includes(`${stage}/你好.js`));
        await assert.rejects(lstat(scriptPath(stage, '你好.js')), { code: 'ENOENT' });
      };
      const created = await manager.save(await input({ stage, name: '你好.js', content: validContent, version: null, enabled: true }));
      assert.equal(firstWrite, true);
      assert.equal(created.enabled, false);
      assert.equal(created.version, hash(validContent));
      assert.equal(typeof created.revision, 'string');
      assert.equal(created.backup, 'configuration-backup.json');
      assert.deepEqual((await configuration()).scripts, {
        unknown: { keep: true }, disabledList: ['afterUpload/missing.js', `${stage}/你好.js`]
      });
      assert.deepEqual(await manager.read({ stage, name: '你好.js' }), {
        stage, name: '你好.js', content: validContent, version: hash(validContent), enabled: false, revision: created.revision
      });
      assert.equal((await manager.list()).items[0].enabled, false);
    }, { scripts: { unknown: { keep: true }, disabledList: ['afterUpload/missing.js'] }, unrelated: 0 });
  });
}

test('save parses JavaScript without running top-level code or main', async () => {
  await fixture(async ({ manager, input }) => {
    const content = 'globalThis.__piclistScriptExecuted = true; throw new Error("must not execute"); async function main() { throw 1; }';
    await manager.save(await input({ stage: 'upload', name: 'safe.js', content }));
    assert.equal(globalThis.__piclistScriptExecuted, undefined);
  });
});

test('syntax errors leave existing contents, configuration and backup directories untouched', async () => {
  await fixture(async ({ manager, seed, input, file, dataDir, scriptPath }) => {
    const script = await seed('upload', 'valid.js');
    const original = await readFile(file, 'utf8');
    await assert.rejects(manager.save(await input({ ...script, content: 'async function main( {' })), status(400));
    assert.equal(await readFile(scriptPath(script.stage, script.name), 'utf8'), validContent);
    assert.equal(await readFile(file, 'utf8'), original);
    assert.deepEqual((await readdir(dataDir)).sort(), ['data.json', 'scripts']);
  });
});

test('editing preserves enabled state and backs up exact old UTF-8 bytes outside executable directories', async () => {
  await fixture(async ({ manager, seed, input, dataDir, configuration }) => {
    const script = await seed('preProcess', 'original.js');
    const result = await manager.save(await input({ ...script, content: changedContent }));
    assert.equal(result.enabled, true);
    assert.equal((await manager.read(script)).content, changedContent);
    assert.equal(result.version, hash(changedContent));
    assert.equal(await readFile(join(dataDir, result.scriptBackup), 'utf8'), validContent);
    assert.equal(isAbsolute(result.scriptBackup), false);
    assert.ok(relative(join(dataDir, 'scripts'), join(dataDir, result.scriptBackup)).startsWith('..'));
    assert.equal((await configuration()).scripts?.disabledList?.includes('preProcess/original.js') ?? false, false);
    assert.equal((await manager.list()).items.length, 1);
  });
});

test('save, move, remove and toggle require both configuration and existing content versions', async () => {
  await fixture(async ({ manager, seed, input, scriptPath }) => {
    const script = await seed('upload', 'existing.js');
    for (const method of ['save', 'move', 'remove', 'toggle']) {
      const values = { ...script, content: changedContent, targetStage: 'afterUpload', targetName: 'moved.js', enabled: false };
      await assert.rejects(manager[method]({ ...values }), status(409));
      await assert.rejects(manager[method](await input({ ...values, revision: 'stale' })), status(409));
      await assert.rejects(manager[method](await input({ ...values, version: 'stale' })), status(409));
      await assert.rejects(manager[method](await input({ ...values, version: undefined })), status(409));
    }
    await assert.rejects(manager.save(await input({ ...script, version: null, content: changedContent })), status(409));
    await assert.rejects(manager.save(await input({ ...script, name: 'missing.js', content: changedContent })), status(409));
    await writeFile(scriptPath(script.stage, script.name), changedContent);
    await assert.rejects(manager.remove(await input(script)), status(409));
    assert.equal((await manager.read(script)).content, changedContent);
  });
});

test('explicit enable and disable update only the exact lifecycle entry', async () => {
  await fixture(async ({ manager, seed, input, configuration }) => {
    const script = await seed('upload', 'script.js');
    await manager.toggle(await input({ ...script, enabled: true }));
    assert.deepEqual((await configuration()).scripts.disabledList, ['upload/other.js', 'beforeUpload/script.js', 'unknown/missing.js']);
    const result = await manager.toggle(await input({ ...script, enabled: false }));
    assert.equal(result.enabled, false);
    assert.deepEqual((await configuration()).scripts.disabledList, [
      'upload/other.js', 'beforeUpload/script.js', 'unknown/missing.js', 'upload/script.js'
    ]);
    await assert.rejects(manager.toggle(await input({ ...script, enabled: 'false' })), status(400));
  }, { scripts: { disabledList: ['upload/script.js', 'upload/script.js', 'upload/other.js', 'beforeUpload/script.js', 'unknown/missing.js'] } });
});

for (const enabled of [false, true]) {
  test(`moving a lifecycle script preserves enabled=${enabled} and exact unrelated disabled records`, async () => {
    const disabledList = ['beforeUpload/unrelated.js', ...(enabled ? [] : ['upload/source.js'])];
    await fixture(async ({ manager, seed, input, configuration, scriptPath, dataDir }) => {
      const script = await seed('upload', 'source.js');
      const moved = await manager.move(await input({ ...script, targetStage: 'afterUpload', targetName: 'renamed.js' }));
      assert.equal(moved.enabled, enabled);
      assert.equal(moved.stage, 'afterUpload');
      assert.equal(moved.name, 'renamed.js');
      assert.equal(await readFile(scriptPath('afterUpload', 'renamed.js'), 'utf8'), validContent);
      await assert.rejects(readFile(scriptPath('upload', 'source.js')), { code: 'ENOENT' });
      assert.equal(await readFile(join(dataDir, moved.scriptBackup), 'utf8'), validContent);
      assert.deepEqual((await configuration()).scripts.disabledList, [
        'beforeUpload/unrelated.js', ...(enabled ? [] : ['afterUpload/renamed.js'])
      ]);
    }, { scripts: { disabledList } });
  });
}

test('moving never overwrites an existing destination', async () => {
  await fixture(async ({ manager, seed, input }) => {
    const script = await seed('upload', 'source.js');
    await seed('afterUpload', 'target.js', changedContent);
    await assert.rejects(manager.move(await input({ ...script, targetStage: 'afterUpload', targetName: 'target.js' })), status(409));
    assert.equal((await manager.read(script)).content, validContent);
    assert.equal((await manager.read({ stage: 'afterUpload', name: 'target.js' })).content, changedContent);
  });
});

test('removing a script retains a non-executable backup and unrelated missing disabled records', async () => {
  await fixture(async ({ manager, seed, input, dataDir, configuration }) => {
    const script = await seed('upload', 'delete.js');
    const result = await manager.remove(await input(script));
    assert.equal(await readFile(join(dataDir, result.scriptBackup), 'utf8'), validContent);
    assert.deepEqual((await configuration()).scripts.disabledList, ['upload/missing.js']);
    assert.deepEqual((await manager.list()).items, []);
    await assert.rejects(manager.read(script), status(404));
  }, { scripts: { disabledList: ['upload/delete.js', 'upload/missing.js'] } });
});

const danglingConfigurations = [
  { uploader: { advancedplist: { defaultId: 'named', configList: [{ _id: 'named', _configName: 'Named', uploadScriptName: 'reserved' }] } } },
  { picBed: { uploader: 'local', advancedplist: { _id: 'active', uploadScriptName: 'reserved.js' } } },
  { picBed: { secondUploader: 'advancedplist', secondUploaderConfig: { _id: 'second', uploadScriptName: 'reserved' } }, settings: { enableSecondUploader: false } },
  { picBed: { current: 'advancedplist', advancedplist: { uploadScriptName: 'reserved' } } }
];

for (const [index, config] of danglingConfigurations.entries()) {
  test(`advanced dangling reference ${index + 1} reserves names for both creation and move`, async () => {
    await fixture(async ({ manager, seed, input, scriptPath }) => {
      await assert.rejects(manager.save(await input({ stage: 'advancedplist', name: 'reserved.js', content: validContent })), status(409));
      const source = await seed('upload', 'source.js');
      await assert.rejects(manager.move(await input({ ...source, targetStage: 'advancedplist', targetName: 'reserved.js' })), status(409));
      const advanced = await seed('advancedplist', 'source.js');
      await assert.rejects(manager.move(await input({ ...advanced, targetStage: 'advancedplist', targetName: 'reserved.js' })), status(409));
      await assert.rejects(lstat(scriptPath('advancedplist', 'reserved.js')), { code: 'ENOENT' });
    }, config);
  });
}

test('advanced scripts are unbound by default and never use the lifecycle toggle', async () => {
  await fixture(async ({ manager, input, configuration }) => {
    const created = await manager.save(await input({ stage: 'advancedplist', name: 'custom.js', content: validContent }));
    assert.equal(created.enabled, null);
    assert.deepEqual(created.boundTo, []);
    assert.deepEqual(await configuration(), { unrelated: { uploadScriptName: 'custom' } });
    assert.deepEqual((await manager.list()).items[0].boundTo, []);
    await assert.rejects(manager.toggle(await input({ ...created, enabled: true })), status(400));
  }, { unrelated: { uploadScriptName: 'custom' } });
});

test('advanced rename synchronizes named profiles, active and second copies without changing unrelated config', async () => {
  const config = {
    uploader: { advancedplist: { defaultId: 'one', unknown: false, configList: [
      { _id: 'one', _configName: 'Blog', uploadScriptName: 'old', secret: 'preserved' },
      { _id: 'two', _configName: 'Notes', uploadScriptName: 'old.js' },
      { _id: 'other', uploadScriptName: 'other' }
    ] } },
    picBed: { uploader: 'advancedplist', advancedplist: { _id: 'one', uploadScriptName: 'old' },
      secondUploader: 'advancedplist', secondUploaderConfig: { _id: 'two', uploadScriptName: 'old.js', keep: 0 } },
    unknown: { uploadScriptName: 'old' }
  };
  await fixture(async ({ manager, seed, input, configuration }) => {
    const script = await seed('advancedplist', 'old.js');
    const listed = (await manager.list()).items[0];
    assert.equal(listed.enabled, null);
    assert.equal(listed.boundTo.length, 4);
    assert.ok(listed.boundTo.every(binding => typeof binding.path === 'string'));
    await assert.rejects(manager.remove(await input(script)), status(409));
    await assert.rejects(manager.move(await input({ ...script, targetStage: 'upload', targetName: 'moved.js' })), status(409));
    const saved = await manager.save(await input({ ...script, content: changedContent }));
    const result = await manager.move(await input({ ...script, version: saved.version, targetStage: 'advancedplist', targetName: 'renamed.js' }));
    assert.equal(result.boundTo.length, 4);
    const actual = await configuration();
    assert.equal(actual.uploader.advancedplist.configList[0].uploadScriptName, 'renamed');
    assert.equal(actual.uploader.advancedplist.configList[1].uploadScriptName, 'renamed.js');
    assert.equal(actual.picBed.advancedplist.uploadScriptName, 'renamed');
    assert.equal(actual.picBed.secondUploaderConfig.uploadScriptName, 'renamed.js');
    assert.equal(actual.uploader.advancedplist.configList[2].uploadScriptName, 'other');
    assert.equal(actual.uploader.advancedplist.configList[0].secret, 'preserved');
    assert.equal(actual.picBed.secondUploaderConfig.keep, 0);
    assert.deepEqual(actual.unknown, { uploadScriptName: 'old' });
  }, config);
});

test('legacy advanced references are renamed and unrelated second-uploader fields stay untouched', async () => {
  await fixture(async ({ manager, seed, input, configuration }) => {
    const script = await seed('advancedplist', 'legacy.js');
    await manager.move(await input({ ...script, targetStage: 'advancedplist', targetName: 'new.js' }));
    assert.equal((await configuration()).picBed.advancedplist.uploadScriptName, 'new');
    assert.equal((await configuration()).picBed.secondUploaderConfig.uploadScriptName, 'legacy');
  }, { picBed: { advancedplist: { uploadScriptName: 'legacy' }, secondUploader: 'local', secondUploaderConfig: { uploadScriptName: 'legacy' } } });
});

test('advanced rename to a repeated .js suffix keeps Core references pointing to the actual file', async () => {
  await fixture(async ({ manager, seed, input, configuration }) => {
    const script = await seed('advancedplist', 'old.js');
    await manager.move(await input({ ...script, targetStage: 'advancedplist', targetName: 'new.js.js' }));
    const config = await configuration();
    assert.equal(config.picBed.advancedplist.uploadScriptName, 'new.js.js');
    assert.equal((await manager.list()).items[0].boundTo.length, 1);
    await assert.rejects(manager.remove(await input({ stage: 'advancedplist', name: 'new.js.js', version: script.version })), status(409));
  }, { picBed: { advancedplist: { uploadScriptName: 'old' } } });
});

test('unbound advanced scripts moved into lifecycle stages start disabled', async () => {
  await fixture(async ({ manager, seed, input, configuration }) => {
    const script = await seed('advancedplist', 'custom.js');
    const moved = await manager.move(await input({ ...script, targetStage: 'upload', targetName: 'custom.js' }));
    assert.equal(moved.enabled, false);
    assert.deepEqual((await configuration()).scripts.disabledList, ['upload/custom.js']);
  });
});

test('stage and filename validation reject traversal, absolute paths and non-JavaScript files', async () => {
  await fixture(async ({ manager, input, seed }) => {
    const source = await seed('upload', 'source.js');
    const invalid = [
      { stage: '../upload', name: 'a.js' }, { stage: 'uploader/advancedplist', name: 'a.js' },
      { stage: 'constructor', name: 'a.js' }, { stage: 'upload', name: '../escape.js' },
      { stage: 'upload', name: '..\\escape.js' }, { stage: 'upload', name: '/escape.js' },
      { stage: 'upload', name: 'C:\\escape.js' }, { stage: 'upload', name: 'C:escape.js' },
      { stage: 'upload', name: 'a.js:stream.js' }, { stage: 'upload', name: 'a.txt' },
      { stage: 'upload', name: 'a.js\0.js' }, { stage: 'upload', name: '.js' }
    ];
    for (const identity of invalid) {
      for (const method of ['read', 'save', 'remove', 'toggle', 'move']) {
        await assert.rejects(manager[method](await input({ ...source, ...identity, content: validContent, enabled: false, targetStage: 'upload', targetName: 'target.js' })), status(400));
      }
      await assert.rejects(manager.move(await input({ ...source, targetStage: identity.stage, targetName: identity.name })), status(400));
    }
  });
});

test('large scripts and invalid UTF-8 are rejected without changing files', async () => {
  await fixture(async ({ manager, seed, input, scriptPath }) => {
    await assert.rejects(manager.save(await input({ stage: 'upload', name: 'large.js', content: ' '.repeat(256 * 1024 + 1) })), status(413));
    await assert.rejects(manager.save(await input({ stage: 'upload', name: 'invalid.js', content: '\ud800' })), status(400));
    await seed('upload', 'invalid.js', Buffer.from([0xff]));
    await assert.rejects(manager.read({ stage: 'upload', name: 'invalid.js' }), status(400));
    await seed('upload', 'large.js', ' '.repeat(256 * 1024 + 1));
    await assert.rejects(manager.read({ stage: 'upload', name: 'large.js' }), status(413));
    assert.equal((await readFile(scriptPath('upload', 'invalid.js')))[0], 0xff);
  });
});

for (const component of ['scripts', 'stage', 'uploader', 'file', 'backups']) {
  test(`symlink ${component} cannot become a script or backup escape`, async context => {
    await fixture(async ({ manager, seed, input, scriptPath, dataDir }) => {
      const outside = await mkdtemp(join(tmpdir(), 'piclist-script-outside-'));
      try {
        await writeFile(join(outside, 'outside.js'), changedContent);
        let link;
        let target = outside;
        let stage = 'upload';
        if (component === 'scripts') link = join(dataDir, 'scripts');
        if (component === 'stage') {
          await mkdir(join(dataDir, 'scripts'));
          link = join(dataDir, 'scripts', 'upload');
        }
        if (component === 'uploader') {
          await mkdir(join(dataDir, 'scripts'));
          link = join(dataDir, 'scripts', 'uploader');
          stage = 'advancedplist';
        }
        if (component === 'file') {
          await mkdir(dirname(scriptPath(stage, 'outside.js')), { recursive: true });
          link = scriptPath(stage, 'outside.js');
          target = join(outside, 'outside.js');
        }
        if (component === 'backups') link = join(dataDir, 'fnos-script-backups');
        try {
          await symlink(target, link, component === 'file' ? 'file' : 'junction');
        } catch (error) {
          if (error.code !== 'EPERM') throw error;
          context.skip('This Windows account cannot create file symlinks');
          return;
        }
        if (component === 'backups') {
          const script = await seed('upload', 'source.js');
          await assert.rejects(manager.save(await input({ ...script, content: changedContent })), status(400));
          assert.equal((await manager.read(script)).content, validContent);
        } else {
          await assert.rejects(manager.read({ stage, name: 'outside.js' }), status(400));
          await assert.rejects(manager.save(await input({ stage, name: 'outside.js', content: validContent })), status(400));
          await assert.rejects(manager.list(), status(400));
        }
        assert.equal(await readFile(join(outside, 'outside.js'), 'utf8'), changedContent);
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });
  });
}

test('a failed initial disabled persist never creates a script', async () => {
  await fixture(async ({ manager, controls, input, configuration }) => {
    controls.failPersistAt = 1;
    await assert.rejects(manager.save(await input({ stage: 'upload', name: 'new.js', content: validContent })), /persist failed/);
    assert.deepEqual((await manager.list()).items, []);
    assert.deepEqual(await configuration(), {});
  });
});

for (const operation of ['create', 'edit', 'move', 'remove', 'advancedRename']) {
  test(`a failed configuration commit rolls back ${operation} file changes`, async () => {
    await fixture(async ({ manager, seed, input, controls, configuration, scriptPath, file }) => {
      const originalConfig = await readFile(file, 'utf8');
      const stage = operation === 'advancedRename' ? 'advancedplist' : 'upload';
      const script = operation === 'create' ? { stage, name: 'source.js' } : await seed(stage, 'source.js');
      controls.failCommit = true;
      const values = await input({ ...script, content: changedContent, targetStage: stage, targetName: 'destination.js' });
      const method = operation === 'create' || operation === 'edit' ? 'save' : operation === 'advancedRename' ? 'move' : operation;
      await assert.rejects(manager[method](values), /commit failed/);
      assert.equal(await readFile(file, 'utf8'), originalConfig);
      await assert.rejects(lstat(scriptPath(stage, 'destination.js')), { code: 'ENOENT' });
      if (operation === 'create') await assert.rejects(lstat(scriptPath(stage, 'source.js')), { code: 'ENOENT' });
      else assert.equal((await manager.read(script)).content, validContent);
      assert.equal((await configuration()).unknown, true);
    }, { unknown: true, picBed: { advancedplist: { uploadScriptName: 'source' } } });
  });
}

test('a post-commit restart failure preserves saved script and configuration', async () => {
  await fixture(async ({ manager, controls, input, configuration }) => {
    controls.restartFailed = true;
    const result = await manager.save(await input({ stage: 'upload', name: 'saved.js', content: validContent }));
    assert.equal(result.serviceReady, false);
    assert.equal((await manager.read(result)).content, validContent);
    assert.deepEqual((await configuration()).scripts.disabledList, ['upload/saved.js']);
  });
});
