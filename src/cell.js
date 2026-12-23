import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from './app.js';
import { cellConfig } from './config.js';
import { Queue } from './queue.js';

// One cell: one process that owns a set of branches, each in its own SQLite file.
const config = cellConfig(process.env);
mkdirSync(config.dataDir, { recursive: true });

const branches = new Map(config.branches.map((branch) =>
  [branch.id, { branch, queue: new Queue(join(config.dataDir, `${branch.id}.db`), branch) }]));

function cleanup() {
  for (const [id, { queue }] of branches) {
    // One broken branch must not stop the others from being cleaned up.
    try { queue.cleanup(Date.now()); } catch (error) {
      console.error(JSON.stringify({ level: 'error', job: 'cleanup', branch: id, error: error.stack }));
    }
  }
}
cleanup();
const job = setInterval(cleanup, 60_000);

const server = createApp({ ...config, branches });
server.listen(config.port, () => {
  console.log(JSON.stringify({ level: 'info', port: server.address().port, branches: branches.size }));
});

function shutdown() {
  clearInterval(job);
  server.close(() => {
    for (const { queue } of branches.values()) queue.close();
    process.exit(0);
  });
  server.closeIdleConnections();
  setTimeout(() => server.closeAllConnections(), 5000).unref();
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
