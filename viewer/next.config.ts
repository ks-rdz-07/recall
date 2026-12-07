import type { NextConfig } from 'next';
import path from 'node:path';

const config: NextConfig = {
  // db.mjs lives outside this folder (../plugin/scripts), so the bundler root is the repo root.
  turbopack: { root: path.resolve(__dirname, '..') },
  outputFileTracingRoot: path.resolve(__dirname, '..'),
  serverExternalPackages: ['node:sqlite'],
  // Self-contained server (server.js + only the files it needs) for the prebuilt viewer in each release.
  output: 'standalone',
  // No next/image in the viewer: leave sharp's platform binaries (~19 MB, Linux-only from CI) out of the bundle.
  images: { unoptimized: true },
  outputFileTracingExcludes: { '*': ['node_modules/sharp/**', 'node_modules/@img/**'] },
};
export default config;
