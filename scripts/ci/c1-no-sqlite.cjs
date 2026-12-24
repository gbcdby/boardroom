'use strict';
// C1 uses the same fixed no-real-package guard as the identity PG batch.
// Keep the historical C1 trace labels, but never resolve the original module.
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const log = process.env.BOARDROOM_C1_GUARD_LOG;
assert.equal(typeof log, 'string');
assert.ok(path.isAbsolute(log) && /\/c1\/(?:guard|canary)\.log$/.test(log));
assert.ok(!process.env.BOARDROOM_IDENTITY_GUARD_LOG || process.env.BOARDROOM_IDENTITY_GUARD_LOG === log);
assert.equal(fs.existsSync(path.join(__dirname, '../../node_modules/better-sqlite3')), false,
  'C1 staged real SQLite package forbidden');
process.env.BOARDROOM_IDENTITY_GUARD_LOG = log;
require('./identity-pg-no-sqlite.cjs');
