export const c1PrivateFiles: readonly string[];
export function c1PrivatePostgresUrl(kind: 'sqlite' | 'postgres', env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform,
  argv?: string[], canonicalize?: (path: string) => string): string | undefined;
export function c1FixturePostgresUrl(kind: 'sqlite' | 'postgres', captured: string | undefined,
  env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, argv?: string[], canonicalize?: (path: string) => string): string | undefined;
