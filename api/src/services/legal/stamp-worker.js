// The PDF work of one request. It runs in its own thread: a slow file must not hold the other requests of the API.
import { parentPort, workerData } from 'node:worker_threads';
import { stampPdf } from './pdf-stamp.js';

try {
  const pdf = await stampPdf(workerData.source, workerData.images, workerData.marks);
  parentPort.postMessage({ pdf }, [pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.byteLength)]);
} catch (error) { parentPort.postMessage({ error: error.code || 'PDF_INVALID' }); }
