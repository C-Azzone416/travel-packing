export const REQUIRED_JOBS: string[];
export class Reject extends Error {}
export type Api = (path: string) => Promise<any>;
export function githubApi(token: string, fetchImpl?: typeof fetch): Api;
export function verify(input: {
  env: Record<string, string | undefined>;
  event: any;
  api: Api;
}): Promise<string>;
