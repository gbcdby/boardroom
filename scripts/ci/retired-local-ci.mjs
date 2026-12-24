// Historical full/mixed test aliases are deliberately disabled. A retired
// command is NOT_RUN, never a successful narrower replacement.
console.error("RETIRED/NOT_RUN: historical mixed local tests are disabled. Use ci:local -- --type-build or an explicitly qualified PostgreSQL entry.");
process.exitCode = 2;
