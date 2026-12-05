import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { createAudit, nativeWarningText, readInvite } from './admission.mjs';
import { captureAuthResponse } from './driver.mjs';

function fixtureInvite() {
  const origin = 'http://127.0.0.1:8080';
  const id = randomBytes(16).toString('base64url'), k = randomBytes(16).toString('base64url');
  const a = randomBytes(32).toString('base64url'), h = randomBytes(32).toString('hex');
  return { origin, link: `${origin}/v3/s/${id}#k=${k}&a=${a}&h=${h}` };
}

test('recognizes disclosures before learning an invitation and never echoes the matched value', () => {
  const { link, origin } = fixtureInvite(), invite = readInvite(link, origin), audit = createAudit();
  audit.beginInvite();
  audit.observe('log', `prefix${invite.a}suffix`);
  audit.observe('HTTP request', Buffer.concat([Buffer.from('prefix'), Buffer.from(invite.h, 'hex')]));
  audit.remember(invite);
  assert.throws(() => audit.assertClean(), e => e.message.includes('log') && e.message.includes('HTTP request') &&
    ![invite.k, invite.a, invite.h].some(secret => e.message.includes(secret)));
});

test('allows the server token in admission, but not the browser pin or authorization key', () => {
  const { link, origin } = fixtureInvite(), invite = readInvite(link, origin);
  for (const [surface, value] of [['SignalR frame', invite.h.toUpperCase()],
    ['HTTP response', Buffer.from(invite.a, 'base64url').toString('base64')], ['URL', invite.k]]) {
    const audit = createAudit();
    audit.remember(invite);
    audit.observe('HTTP response', JSON.stringify({ secret: invite.k }));
    audit.observe('SignalR frame', JSON.stringify({ arguments: [invite.id, invite.k, 3] }));
    audit.assertClean();
    audit.observe(surface, value);
    assert.throws(() => audit.assertClean(), /values withheld/);
  }
});

test('distinguishes Gecko document-location metadata from actual native, JS and server message bodies', () => {
  const { link, origin } = fixtureInvite(), invite = readInvite(link, origin);
  const evidence = { engine: 'firefox', level: 'warning', args: 1, origin,
    location: { url: link, lineNumber: 0, columnNumber: 1 } };
  const wrapper = body => `[JavaScript Warning: "${body}" {file: "${link}" line: 0}]`;
  const audit = text => {
    const a = createAudit(); a.remember(invite);
    a.observe('log', text); a.assertClean();
  };
  audit(nativeWarningText(wrapper('Browser warning'), evidence));
  for (const actualMessage of [
    nativeWarningText(wrapper(`Browser warning containing ${link}`), evidence),
    nativeWarningText(link, evidence),
    nativeWarningText(wrapper('Lookalike JS warning'), { ...evidence, location: { ...evidence.location, url: `${origin}/assets/app.js` } }),
    nativeWarningText(wrapper('Lookalike console arguments'), { ...evidence, args: 2 }),
    wrapper('An unmodified fixture server log'),
  ]) assert.throws(() => audit(actualMessage), /values withheld/);
});

test('a 401 with misleading Content-Length cannot hide a secret in the actual forwarded auth body', async () => {
  const { link, origin } = fixtureInvite(), invite = readInvite(link, origin), audit = createAudit();
  audit.remember(invite);
  const bytes = Buffer.from(invite.a), captured = new WeakMap(), request = {};
  let forwarded = false;
  const response = { status: () => 401, headers: () => ({ 'content-length': '0' }), body: async () => bytes, dispose() {} };
  await captureAuthResponse({ fetch: async () => response, request: () => request, fulfill: async options => {
    forwarded = options.response === response && options.body === bytes;
  } }, audit, captured);
  assert.ok(forwarded && captured.get(request) === bytes.length);
  assert.throws(() => audit.assertClean(), /auth upstream body \[a\]/);
});
