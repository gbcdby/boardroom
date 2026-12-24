"use strict";
const stub = globalThis[Symbol.for("boardroom.identity.pg-denied-sqlite")];
if (typeof stub !== "function") throw new Error("fixed identity PG SQLite denial preload required");
module.exports = stub;
