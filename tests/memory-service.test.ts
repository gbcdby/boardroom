import { registerMemoryCases, registerLegacyInjectionCase } from "./helpers/memory-service-cases.ts";

registerMemoryCases("sqlite");
registerLegacyInjectionCase();
