import { registerWorkspaceCases, registerPathControls } from "./helpers/workspace-path-semantics-cases.ts";

registerPathControls();
registerWorkspaceCases("sqlite", false);
