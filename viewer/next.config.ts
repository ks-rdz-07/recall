import type { NextConfig } from 'next';
import path from 'node:path';

const config: NextConfig = {
  // db.mjs lives outside this folder (../plugin/scripts), so the bundler root is the repo root.
  turbopack: { root: path.resolve(__dirname, '..') },
  outputFileTracingRoot: path.resolve(__dirname, '..'),
  serverExternalPackages: ['node:sqlite'],
  // Self-contained server (server.js + only the files it needs) for the prebuilt viewer in each release.
  output: 'standalone',
};
export default config;
