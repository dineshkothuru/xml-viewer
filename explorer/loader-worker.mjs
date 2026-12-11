// Runs the loader off the server's main thread so the page stays responsive.
import { parentPort, workerData } from 'node:worker_threads';
import { buildDatabase } from './loader.mjs';

try {
  const summary = buildDatabase(workerData.folder, workerData.dbPath, (p) => parentPort.postMessage({ type: 'progress', p }), workerData.decisions || []);
  parentPort.postMessage({ type: 'done', summary });
} catch (e) {
  parentPort.postMessage({ type: 'error', message: e.message });
}
