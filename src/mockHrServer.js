#!/usr/bin/env node
'use strict';

/**
 * Mock HR API serving synthetic workers with cursor pagination.
 * Optional fault injection: the first N requests return 429 or 503 to exercise retries.
 *
 *   node src/mockHrServer.js            # listens on :4010
 *   MOCK_TOKEN=demo-token node src/mockHrServer.js
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

function createServer({ workers, token = 'demo-token', faults = [] } = {}) {
  const data = workers || JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'workers.json'), 'utf8'));
  const queue = [...faults];
  const stats = { requests: 0 };

  const server = http.createServer((req, res) => {
    stats.requests++;
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: 'unauthorized' });

    const fault = queue.shift();
    if (fault === 429) return send(429, { error: 'rate limited' }, { 'Retry-After': '0' });
    if (fault) return send(fault, { error: 'injected fault' });

    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/v1/workers') {
      const limit = Math.min(Number(url.searchParams.get('limit')) || 100, 100);
      const offset = Number(url.searchParams.get('cursor') || 0);
      const items = data.slice(offset, offset + limit);
      const next = offset + limit < data.length ? String(offset + limit) : null;
      return send(200, { items, next_cursor: next });
    }
    return send(404, { error: 'not found' });
  });
  server.stats = stats;
  return server;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 4010);
  createServer({ token: process.env.MOCK_TOKEN || 'demo-token' }).listen(port, () =>
    console.log(`Mock HR API on http://localhost:${port}/v1/workers`)
  );
}

module.exports = { createServer };
