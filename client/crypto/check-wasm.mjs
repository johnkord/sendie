import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import process from 'node:process';

const dir = resolve(process.argv[2]);
const { default: load } = await import(pathToFileURL(`${dir}/tls.mjs`));
const lib = await load({ wasmBinary: await readFile(`${dir}/tls.wasm`) });
assert.match(lib.UTF8ToString(lib._version()), /^OpenSSL 3\.5\.10 /);
assert.equal(lib._sframe_known_answer(), 1, 'RFC 9605 Appendix C suite 5 positive and negative vectors');
process.stdout.write('PASS compiled OpenSSL 3.5.10 + RFC 9605 SFrame known answer and altered-tag refusal\n');
