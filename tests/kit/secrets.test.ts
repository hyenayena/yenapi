import assert from 'node:assert/strict';
import {test} from 'node:test';
import {maskKeys, maskSecrets, noopLog, scanText} from '../../src/kit.js';

const a = (n: number): string => 'aB3'.repeat(n).slice(0, n);
const KEYS: Record<string, string> = {
	anthropic: `sk-ant-api03-${a(40)}`,
	openai: `sk-proj-${a(40)}`,
	github: `ghp_${a(36)}`,
	aws: 'AKIAABCDEFGHIJKLMNOP',
	google: `AIza${a(35)}`,
	'google auth key': `AQ.${a(30)}`,
	xai: `xai-${a(40)}`,
	elevenlabs: `sk_${'0a'.repeat(24)}`,
	slack: `xoxb-${a(20)}`,
	stripe: `sk_live_${a(24)}`,
	npm: `npm_${a(36)}`,
	pem: `-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----`,
	'cut pem': '-----BEGIN OPENSSH PRIVATE KEY-----\nabc',
};

test('every known kind of key is masked, in a chat and in the logs', () => {
	for (const [name, key] of Object.entries(KEYS)) {
		assert.equal(maskKeys(`x ${key}`, '[k]'), 'x [k]', name);
		assert.equal(maskSecrets(`x ${key}`), 'x [redacted]', name);
		assert.equal(noopLog.redact!(`x ${key}`), 'x [redacted]', name);
	}
});

test('what the protocol scanner stops, the mask hides', () => {
	for (const [name, key] of Object.entries(KEYS)) if (scanText(key)) assert.equal(scanText(maskKeys(key)), undefined, name);
});

test('the logs also mask by the place; ordinary text stays as it is', () => {
	assert.equal(maskSecrets('Authorization: Bearer abc.def'), 'Authorization: [redacted]');
	assert.equal(maskSecrets('https://user:pw@host/x git+ssh://git@host/x'), 'https://[redacted]@host/x git+ssh://git@host/x');
	assert.equal(maskSecrets('input_tokens: 120'), 'input_tokens: 120');
	for (const text of ['task-list and disk-usage', 'the ask-user question', 'sk-short', 'a normal sentence']) assert.equal(maskKeys(text), text);
});
