import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('the edge checker package and image select the same Playwright browsers', () => {
  const read = file => readFileSync(new URL(file, import.meta.url), 'utf8');
  const image = /^FROM mcr\.microsoft\.com\/playwright:v(\d+\.\d+\.\d+)-[\w.-]+@sha256:[a-f0-9]{64}$/m.exec(read('Dockerfile'));
  assert.ok(image, 'Expected a versioned, digest-pinned Playwright image in deploy/check/Dockerfile');
  const lock = JSON.parse(read('package-lock.json')).packages;
  for (const version of [JSON.parse(read('package.json')).dependencies['playwright-core'],
    lock[''].dependencies['playwright-core'], lock['node_modules/playwright-core'].version]) {
    assert.equal(version, image[1], 'Update deploy/check/Dockerfile, playwright-core and its npm lock together');
  }
});
