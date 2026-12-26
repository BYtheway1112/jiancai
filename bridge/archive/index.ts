import type { Archive } from '../contracts/index.js';
import { readRows } from './excel.js';
import { tools, verify } from './media.js';
import { append, history, reports } from './reports.js';
import { commit, directory, reusable, ensureSafeRoot } from './storage.js';
import { parseSource } from './url.js';

export {
    append,
    commit,
    directory,
    ensureSafeRoot,
    history,
    parseSource,
    readRows,
    reports,
    reusable,
    tools,
    verify,
};

export const archive: Archive = {
    readRows,
    parseSource,
    tools,
    verify,
    directory,
    commit,
    reusable,
    history,
    append,
    reports,
};
