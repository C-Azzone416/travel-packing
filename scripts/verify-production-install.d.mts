export const SDK: string;
export class Reject extends Error {}
export function verify(options?: {
  cwd?: string;
  env?: Record<string, string | undefined>;
  run?: (
    file: string,
    args: string[],
    options: { cwd: string; env: Record<string, string | undefined> },
  ) => number;
}): number;
