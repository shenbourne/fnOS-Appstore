import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { adaptCore } from './core-compat.mjs';
import { captureGalleryUploads, recordInPanel } from './gallery-upload.mjs';

const modulePath = process.env.PICLIST_CORE_MODULE || '/usr/local/lib/node_modules/piclist/dist/index.js';
const core = await import(isAbsolute(modulePath) ? pathToFileURL(modulePath).href : modulePath);

export const PicGo = adaptCore(core.PicGo);
if (process.connected) captureGalleryUploads(PicGo, recordInPanel);
