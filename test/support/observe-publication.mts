// Wrap the real system operation in this test process; a success notification
// occurs only after the filesystem has completed the exchange or exclusive move.
import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

type Observer = (from: string, to: string) => void;
export function observePublication({ before, after }: { before?: Observer; after?: Observer }) {
  const getBuiltin = process.getBuiltinModule;
  const directories = new Map();
  const open = fs.openSync;
  fs.openSync = (file, flags, ...rest) => {
    const fd = open(file, flags, ...rest);
    if (typeof flags === 'number' && flags & fs.constants.O_DIRECTORY) directories.set(fd, file);
    return fd;
  };
  syncBuiltinESMExports();
  process.getBuiltinModule = (name: string) => {
    const module = getBuiltin(name) as typeof import('node:ffi');
    if (name !== 'node:ffi' || !module) return module;
    return {
      ...module,
      dlopen(...args: Parameters<typeof module.dlopen>) {
        const library = module.dlopen(...args);
        const wrapRename = (name: string) => {
          const rename = (library.functions as Record<string, (...args: (Buffer | number)[]) => number>)[name];
          if (!rename) return {};
          return {
            [name](fromFd: number, from: Buffer, toFd: number, to: Buffer, flags: number) {
              const paths: [string, string] = [
                path.join(directories.get(fromFd), from.toString('utf8', 0, from.length - 1)),
                path.join(directories.get(toFd), to.toString('utf8', 0, to.length - 1)),
              ];
              before?.(...paths);
              const result = rename(fromFd, from, toFd, to, flags);
              if (result === 0) after?.(...paths);
              return result;
            },
          };
        };
        return {
          ...library,
          functions: { ...library.functions, ...wrapRename('renameatx_np'), ...wrapRename('renameat2') },
        };
      },
    };
  };
}
