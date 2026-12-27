import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
export function codexOwnerHome(home = os.homedir(), env: Readonly<NodeJS.ProcessEnv> = process.env) {
  return path.resolve(env.CODEX_HOME || path.join(env.HOME || env.USERPROFILE || home, '.codex'));
}
export const codexUserConfigFile = (home = codexOwnerHome()) => path.join(home, 'config.toml');
export const codexProjectKey = (root: string) => realpathSync(root);
