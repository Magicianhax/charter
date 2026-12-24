import { fileURLToPath } from 'node:url';
import { askProgram, type Answer, type Question } from '../rattle-base/check.js';

/** The host in Rattle (rattle/host/src/main.rt). x86-64 Linux with AVX2 only. */
export const HOST_PROGRAM = fileURLToPath(new URL('../../rattle/bin/charter-host', import.meta.url));

/** Asks one `charter-host ask` every question in turn. Its operations are in rattle/host/src/ask.rt. */
export const askHost = (questions: Question[], limitMs?: number): Promise<Answer[]> => askProgram(HOST_PROGRAM, ['ask'], questions, limitMs);
