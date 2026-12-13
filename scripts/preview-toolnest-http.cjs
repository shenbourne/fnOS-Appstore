'use strict';
// Temporary local preview of the NAS page with this package's header patch.
// No NAS configuration or files are modified.
const http = require('node:http');
require('../toolnest/app/docker/http-compat.cjs');
http.createServer((req, res) => {
  const upstream = http.request({ hostname: 'shenb-nas', port: 8080,
    path: req.url, method: req.method,
    headers: { ...req.headers, host: 'shenb-nas:8080' } }, response => {
    res.statusCode = response.statusCode;
    for (const [name, value] of Object.entries(response.headers)) {
      if (value !== undefined) res.setHeader(name, value);
    }
    response.pipe(res);
  });
  upstream.on('error', () => { res.statusCode = 502; res.end('NAS unavailable'); });
  req.pipe(upstream);
}).listen(18081, '127.0.0.1', () => console.log('Preview: http://127.0.0.1:18081/video-to-gif'));
