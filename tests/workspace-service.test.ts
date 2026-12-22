import { registerWorkspaceCases, registerHistoricalWorkspaceCopy } from "./helpers/workspace-service-cases.ts";
import { identityEngines, identitySkip } from "./helpers/identity-fixture.ts";

registerWorkspaceCases("sqlite", false);
for (const engine of identityEngines) registerHistoricalWorkspaceCopy(engine, identitySkip(engine));
