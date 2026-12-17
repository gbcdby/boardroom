import { registerC1CommitFailures, registerC1CleanupFailures, registerC1PrefixCases } from "./fixtures/maintenance-capture-c1-failures.ts";

registerC1CommitFailures("sqlite");
registerC1CleanupFailures("sqlite");
registerC1PrefixCases("sqlite");
