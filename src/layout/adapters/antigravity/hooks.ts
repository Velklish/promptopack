import type { HookFormat } from '../../../hooks/format.js';
import { descriptor } from './descriptor.js';

function safeGroup(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.trim() === value &&
    !/\p{Cc}/u.test(value) &&
    value !== 'prototype' &&
    !Object.hasOwn(Object.prototype, value)
  );
}

export const hooks: HookFormat = {
  path: descriptor.hooks.path,
  namedGroups: true,
  grouped: false,
  groupIndices: () => [],
  empty: () => ({}),
  accepts: (shell, callback) =>
    Object.keys(shell).length === 1 &&
    safeGroup(shell.group) &&
    callback.type === 'command' &&
    Object.keys(callback).every((key) => ['type', 'command', 'timeout'].includes(key)) &&
    (callback.timeout === undefined ||
      (typeof callback.timeout === 'number' && Number.isSafeInteger(callback.timeout) && callback.timeout > 0)),
  slots: (event, eventIndex, list, group) =>
    list.map((value, callbackIndex) => ({
      event,
      shell: { group },
      value,
      list,
      location: { eventIndex, groupIndex: null, callbackIndex },
    })),
  matches: (a, b) => a.command === b.command,
  append: (list, entry) => {
    list.push(entry.callback);
  },
  entry(owner, event, command, matcher, group = 'promptopack') {
    if (matcher !== undefined || !safeGroup(group)) throw new TypeError('Invalid Antigravity workspace hook');
    return { owner, event, shell: { group }, callback: { type: 'command', command } };
  },
};
