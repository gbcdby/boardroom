import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TEST_GLOB } from './linux-test-partitions.mjs';
import { auditInventory, digestBlob } from './linux-test-scope-audit.mjs';

const root = new URL('../../', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('./linux-test-scope-inventory.json', import.meta.url), 'utf8'));
const paths = globSync(TEST_GLOB, { cwd: fileURLToPath(root), exclude: name => name === 'node_modules' });
const result = auditInventory(paths, manifest, path => digestBlob(readFileSync(fileURLToPath(root) + path)));
process.stdout.write(JSON.stringify({ schema: 'boardroom-linux-test-scope-audit/v1', ...result }, null, 2) + '\n');
