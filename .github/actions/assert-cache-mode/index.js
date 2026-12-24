// Runner 2.338.2 exposes the effective mode to NodeScriptActionHandler,
// not ScriptHandler. Read the runner's own value and do not log raw input.
if (process.env.ACTIONS_CACHE_MODE !== 'none') {
  console.error('::error::Runner effective cache mode is missing or not none.');
  process.exitCode = 1;
} else {
  console.log('effective cache-mode=none');
}
