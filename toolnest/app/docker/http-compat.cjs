'use strict';

// The fixed release image owns its web directory as the node user. Install
// an external same-origin bootstrap before application modules execute.
if (process.env.FNOS_HTTP_COMPAT_WEB_ROOT) {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = process.env.FNOS_HTTP_COMPAT_WEB_ROOT;
  const entry = path.join(root, 'index.html');
  const tag = '<script src="/fnos-browser-compat.js"></script>';
  const html = fs.readFileSync(entry, 'utf8');
  fs.copyFileSync('/app/fnos-browser-compat.js', path.join(root, 'fnos-browser-compat.js'));
  if (!html.includes(tag)) {
    if (!html.includes('<head>')) throw new Error('ToolNest index.html is missing <head>');
    fs.writeFileSync(entry, html.replace('<head>', '<head>\n  ' + tag));
  }
}

// This fnOS package serves HTTP on port 8080. Helmet's default directive
// otherwise upgrades same-origin scripts/styles to an unavailable TLS port.
const { ServerResponse } = require('node:http');
const originalSetHeader = ServerResponse.prototype.setHeader;
ServerResponse.prototype.setHeader = function (name, value) {
  if (String(name).toLowerCase() === 'content-security-policy' && typeof value === 'string') {
    const directives = value.split(';')
      .filter(directive => !/^\s*upgrade-insecure-requests(?:\s|$)/i.test(directive))
      .map(directive => directive.trim()).filter(Boolean);
    function allow(name, sources) {
      const index = directives.findIndex(d => d.split(/\s+/)[0] === name);
      const existing = index < 0 ? [name, "'self'"] : directives[index].split(/\s+/);
      const merged = [...new Set([...existing, ...sources])].join(' ');
      if (index < 0) directives.push(merged);
      else directives[index] = merged;
    }
    // FFmpeg downloads only from its two configured origins, then loads
    // its single-thread WASM core through blob URLs inside a module worker.
    allow('connect-src', ['blob:', 'https://cdn.jsdelivr.net', 'https://unpkg.com']);
    allow('worker-src', ['blob:']);
    allow('script-src', ['blob:', "'wasm-unsafe-eval'"]);
    value = directives.join(';');
  }
  return originalSetHeader.call(this, name, value);
};
