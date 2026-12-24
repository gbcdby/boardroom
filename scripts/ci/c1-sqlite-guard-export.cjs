'use strict';
const assert = require('node:assert/strict');
const guarded = globalThis[Symbol.for('boardroom.c1.sqlite-guard')];
assert.equal(typeof guarded, 'function', 'C1 SQLite guard preload required');
module.exports = guarded;
