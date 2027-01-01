import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Command} from '../../src/api.js';
import {withAutostart} from '../../src/link/channels/catalog.js';
import {createNotices, noticeOf} from '../../src/link/channels/notices.js';
import {LinkSession, type Message} from '../../src/link/session.js';

const noopLog = {debug() {}, info() {}, warn() {}, error() {}, child: () => noopLog} as never;

function fakeSession(device: string) {
	const sent: Message[] = [];
	const s = new LinkSession(device, {version: '0', log: noopLog, now: Date.now, handlerFor: () => undefined});
	s.send = (m: Message) => void sent.push(m);
	return {s, sent};
}

test('notices reach every app; alerts only an app that has just started', () => {
	const a = fakeSession('laptop');
	const b = fakeSession('phone');
	const n = createNotices({sessions: () => [a.s, b.s], log: noopLog});
	n.notice({text: 'Updates: chat 0.8.0', detail: 'mod update'});
	n.notice({text: '  '});
	n.notice('nothing');
	assert.deepEqual(a.sent, [{t: 'notice', text: 'Updates: chat 0.8.0', detail: 'mod update'}]);
	assert.deepEqual(b.sent, a.sent);
	n.setAlerts([{text: 'yenapi 1.2 is out'}, {}]);
	const c = fakeSession('tablet');
	n.onFresh(c.s, false);
	assert.deepEqual(c.sent, [], 'a session that could not resume is no start');
	n.onFresh(c.s, true);
	assert.deepEqual(c.sent, [{t: 'notice', text: 'yenapi 1.2 is out', alert: true}]);
	assert.equal(noticeOf({text: 'x'.repeat(400)})?.text.length, 300);
	const asked = createNotices({sessions: () => [], log: noopLog});
	asked.setAsk(add => [{text: 'Plans waits', needs: true}, 'nothing'].forEach(add));
	const d = fakeSession('desk');
	asked.onFresh(d.s, false);
	asked.onFresh(d.s, true);
	assert.deepEqual(d.sent, [{t: 'notice', text: 'Plans waits', needs: true, alert: true}], 'modules add theirs when an app starts');
});

test('the catalogue marks the commands a window starts, never the service\'s', () => {
	const cmd = (name: string, extra: Partial<Command> = {}): Command => ({name, description: '', run() {}, ...extra});
	const commands = [cmd('chat', {autostart: true}), cmd('web', {autostart: true, service: true}), cmd('task')];
	const provider = withAutostart(() => [{name: 'chat'}, {name: 'web'}, {name: 'task'}], commands);
	assert.deepEqual(provider(), [{name: 'chat', autostart: true}, {name: 'web'}, {name: 'task'}]);
});
