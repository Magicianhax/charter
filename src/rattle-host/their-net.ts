/** For src/host/main.ts in tests: the door that it is told of, `https://door.example`, is the stand-in on this port. All else of `fetch` stays. */
const port = process.env.TEST_DOOR_PORT;
const usual = globalThis.fetch;
globalThis.fetch = (input, init) => usual(typeof input === 'string' ? input.replace(/^https:\/\/door\.example(?=\/)/, `http://127.0.0.1:${port}`) : input, init);
export {};
