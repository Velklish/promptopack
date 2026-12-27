import { grouped } from '../../../hooks/grouped.js';
import { descriptor } from './descriptor.js';
import { preferencePath, preferences } from './preferences.js';
export const hooks = { ...grouped, path: descriptor.hooks.path, preferences, preferencePath };
