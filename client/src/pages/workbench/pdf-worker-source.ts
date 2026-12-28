/// <reference types="vite/client" />
// Loaded lazily as a standard .js chunk so CDNs that serve .mjs as binary/octet-stream never break PDF rendering.
// oxlint-disable-next-line import-js/no-unresolved
import workerSource from 'pdfjs-dist/build/pdf.worker.min.mjs?raw';

export default workerSource;
