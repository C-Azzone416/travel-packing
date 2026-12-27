export const REQUIRED_JOBS: string[];
export class Reject extends Error {}
export type Api = (path: string) => Promise<unknown>;
export function githubApi(token: string, fetchImpl?: typeof fetch): Api;
export function verify(input: {
  env: Record<string, string | undefined>;
  event: unknown;
  api: Api;
}): Promise<string>;
