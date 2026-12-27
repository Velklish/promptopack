import { grouped } from '../../../hooks/grouped.js';
import { descriptor } from './descriptor.js';
export const hooks = { ...grouped, acceptsLegacyJson: true as const, path: descriptor.hooks.path };
