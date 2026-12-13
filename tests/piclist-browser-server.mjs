import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { startApplication } from '../piclist/app/panel/application.mjs';
import { createPanelServer } from '../piclist/app/panel/server.mjs';

const root = resolve(process.argv[2]);
const dataDir = join(root, 'data');
const core = resolve('.verify/core-runtime/node_modules/piclist/dist/index.js');
await mkdir(dataDir, { recursive: true });
const names = process.argv.includes('--empty-plugins') ? []
  : ['picgo-plugin-verification-config', 'picgo-plugin-verification-links', 'picgo-plugin-verification-export'];
for (const name of names) {
  const pluginDir = join(dataDir, 'node_modules', name);
  await mkdir(pluginDir, { recursive: true });
  await writeFile(join(pluginDir, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: 'index.cjs' }));
  await writeFile(join(pluginDir, 'index.cjs'), `module.exports=ctx=>({
register(){ctx.helper.transformer.register('${name}',{name:'验收转换器',handle:async ctx=>ctx});},
config(){return [
{name:'mode',type:'list',message:'工作模式',default:'basic',choices:[{name:'基础',value:'basic'},{name:'扩展',value:'extended'}]},
{name:'prefix',type:'input',message:'链接前缀',default:''},
{name:'count',type:'number',message:'扩展数量',default:1,when:answers=>answers.mode==='extended'}
];}});`);
}
await writeFile(join(dataDir, 'package.json'), JSON.stringify({ dependencies: Object.fromEntries(names.map(name => [name, '1.0.0'])) }));
await writeFile(join(dataDir, 'data.json'), JSON.stringify({ picgoPlugins: Object.fromEntries(names.map(name => [name, false])) }));
const probe = createServer();
probe.listen(0, '127.0.0.1');
await once(probe, 'listening');
const backendPort = probe.address().port;
await new Promise(resolve => probe.close(resolve));
Object.assign(process.env, {
  PICLIST_DATA_DIR: dataDir, PICLIST_BACKEND_PORT: String(backendPort), PORT: '0',
  USERPROFILE: root, HOME: root, PICLIST_CORE_MODULE: core,
  PICLIST_BACKEND_BIN: join(dirname(dirname(core)), 'bin', 'picgo-server')
});
const application = await startApplication({ key: 'Browser_Verification_Key_2026', createPanelServer });
if (!application.server.listening) await once(application.server, 'listening');
await application.controller.start();
console.log(`VERIFICATION_URL=http://127.0.0.1:${application.server.address().port}`);
process.stdin.resume();
process.stdin.on('data', async () => {
  await application.controller.close();
  await new Promise(resolve => application.server.close(resolve));
  process.exit(0);
});
