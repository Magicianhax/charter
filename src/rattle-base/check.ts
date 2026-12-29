import { spawn } from 'node:child_process';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Answers questions about rattle/base (rattle/check/src/main.rt). x86-64 Linux with AVX2 only. */
export const CHECK_PROGRAM = fileURLToPath(new URL('../../rattle/bin/base-check', import.meta.url));

/** One byte, a length as 4 bytes with the lowest first, and that many bytes: a question, and an answer too. */
function frame(first: number, bytes: Uint8Array): Buffer {
  const head = Buffer.alloc(5);
  head.writeUInt8(first, 0);
  head.writeUInt32LE(bytes.length, 1);
  return Buffer.concat([head, bytes]);
}

/** `op` is one ASCII character. */
export type Question = { op: string; bytes: Uint8Array };
/** The bytes of a refusal are its name. */
export type Answer = { ok: boolean; bytes: Buffer };

/**
 * Asks one process of a program that answers as rattle/base/src/framed.rt does every question in turn, and gives its answers in
 * that order. Fails when the program ends with a status other than 0, or with another number of answers, or has not ended
 * after `limitMs`, when it is stopped.
 */
export async function askProgram(program: string, args: string[], questions: Question[], limitMs = 60_000): Promise<Answer[]> {
  const name = basename(program);
  const child = spawn(program, args, { stdio: ['pipe', 'pipe', 'inherit'] });
  const chunks: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
  // A program that ended early takes no more input. Its status says why.
  child.stdin.on('error', () => {});
  child.stdin.end(Buffer.concat(questions.map((q) => frame(q.op.charCodeAt(0), q.bytes))));
  let late = false;
  const timer = setTimeout(() => { late = child.kill('SIGKILL'); }, limitMs);
  const ended = await new Promise<string>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (status, signal) => resolve(signal ?? `status ${status}`));
  }).finally(() => clearTimeout(timer));
  if (late) throw new Error(`${name} did not end within ${limitMs} ms`);
  if (ended !== 'status 0') throw new Error(`${name} ended with ${ended}`);

  const out = Buffer.concat(chunks);
  const answers: Answer[] = [];
  let at = 0;
  while (at < out.length) {
    const end = at + 5 + out.readUInt32LE(at + 1);
    answers.push({ ok: out[at] === 0, bytes: out.subarray(at + 5, end) });
    at = end;
  }
  if (at !== out.length || answers.length !== questions.length) throw new Error(`${name} gave ${answers.length} answers to ${questions.length} questions`);
  return answers;
}

/** Asks one base-check, started with `args`, as `askProgram` does. */
export const ask = (questions: Question[], args: string[] = [], limitMs?: number): Promise<Answer[]> => askProgram(CHECK_PROGRAM, args, questions, limitMs);
