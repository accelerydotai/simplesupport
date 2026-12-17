#!/usr/bin/env node
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createSupportHandler } from './index.js';

const path = process.env.SUPPORT_CONFIG ?? './support.config.mjs';
try {
  const { default: config } = await import(pathToFileURL(resolve(path)).href);
  createServer(createSupportHandler(config)).listen(Number(process.env.PORT ?? 8080), '0.0.0.0');
} catch {
  console.error('Support startup failed. Check the configuration module and required environment settings.');
  process.exitCode = 1;
}
