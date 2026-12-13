const ADAPTED = Symbol.for('piclist.core.config-compat');
const PACKAGE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?picgo-plugin-[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const packageName = value => typeof value === 'string' && value.length <= 214 && PACKAGE.test(value);
const own = (object, key) => object !== null && typeof object === 'object' && Object.hasOwn(object, key);
const quote = name => `[${JSON.stringify(name)}]`;
const pluginPath = path => typeof path === 'string' && /^(?:@[^/]+\/)?picgo-plugin-/.test(path);

function flagName(path) {
  if (typeof path !== 'string') return undefined;
  const name = path.startsWith('picgoPlugins.') ? path.slice('picgoPlugins.'.length) :
    /^picgoPlugins\[([^\]"']+)\]$/.exec(path)?.[1];
  return packageName(name) ? name : undefined;
}

function knownPackages(engine, config, extra) {
  return [...new Set([
    ...Object.keys(config || {}),
    ...Object.keys(config?.picgoPlugins || {}),
    ...(engine.pluginLoader?.getFullList?.() || []),
    ...extra
  ].filter(packageName))].sort((left, right) => right.length - left.length);
}

export function adaptCore(PicGo) {
  const prototype = PicGo?.prototype;
  if (typeof PicGo !== 'function' || typeof prototype?.getConfig !== 'function' ||
      typeof prototype?.saveConfig !== 'function') {
    throw new TypeError('adaptCore requires a PicGo constructor with getConfig/saveConfig methods');
  }
  const previous = prototype[ADAPTED];
  if (previous?.getConfig === prototype.getConfig && previous?.saveConfig === prototype.saveConfig) return PicGo;
  const originalGet = prototype.getConfig, originalSave = prototype.saveConfig;

  function resolvePluginPath(engine, path, config, writing, extra = []) {
    const name = knownPackages(engine, config, extra)
      .find(candidate => path === candidate || path.startsWith(`${candidate}.`) || path.startsWith(`${candidate}[`));
    if (!name) return writing && packageName(path) ? quote(path) : path;
    const suffix = path.slice(name.length);
    if (own(config, name) || (!suffix && writing)) return quote(name) + suffix;
    if (writing && originalGet.call(engine, name) === undefined) return quote(name) + suffix;
    return path;
  }

  function getConfig(...args) {
    const path = args[0], name = flagName(path);
    if (name) {
      if (own(originalGet.call(this, 'picgoPlugins'), name)) args[0] = `picgoPlugins${quote(name)}`;
    } else if (pluginPath(path)) {
      args[0] = resolvePluginPath(this, path, originalGet.call(this), false);
    }
    return originalGet.apply(this, args);
  }

  function saveConfig(...args) {
    const input = args[0];
    if (input === null || typeof input !== 'object' || Array.isArray(input)) return originalSave.apply(this, args);
    const paths = Object.keys(input);
    const extra = paths.map(flagName).filter(Boolean);
    let config;
    const entries = paths.map(path => {
      const name = flagName(path);
      let resolved = path;
      if (name) resolved = `picgoPlugins${quote(name)}`;
      else if (pluginPath(path)) {
        config ??= originalGet.call(this);
        resolved = resolvePluginPath(this, path, config, true, extra);
      }
      return [resolved, input[path]];
    });
    if (entries.some(([path], index) => path !== paths[index])) args[0] = Object.fromEntries(entries);
    return originalSave.apply(this, args);
  }

  prototype.getConfig = getConfig;
  prototype.saveConfig = saveConfig;
  Object.defineProperty(prototype, ADAPTED, { value: { getConfig, saveConfig }, configurable: true });
  return PicGo;
}
