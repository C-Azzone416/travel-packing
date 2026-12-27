export const SDK: string;
export class Reject extends Error {}
export function derive(
  packageText: string,
  lockText: string,
): { packageText: string; lockText: string };
export function anonymousEnv(
  env: Record<string, string | undefined>,
  scratch: string,
): Record<string, string | undefined>;
export function install(options?: {
  cwd?: string;
  env?: Record<string, string | undefined>;
  run?: (
    file: string,
    args: string[],
    options: { cwd: string; env: Record<string, string | undefined> },
  ) => number;
}): number;
