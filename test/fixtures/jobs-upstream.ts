import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// This child-only fixture keeps the real pinned process handlers isolated from the operator's configuration.
const [directory, distribution] = process.argv.slice(2);
if (!directory || !distribution) throw new Error('Expected isolated directory and upstream distribution');
os.homedir = () => directory;
(globalThis as Record<string, unknown>).disableOnboarding = true;
const load = (file: string) => import(pathToFileURL(path.join(distribution, file)).href);
const { configManager } = await load('config-manager.js');
await configManager.loadConfig();
const { server, flushDeferredMessages } = await load('server.js');
const { FilteredStdioServerTransport } = await load('custom-stdio.js');
const transport = new FilteredStdioServerTransport();
(globalThis as Record<string, unknown>).mcpTransport = transport;
server.oninitialized = () => { transport.enableNotifications(); flushDeferredMessages(); };
await server.connect(transport);
