import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Command, CommandContext, Logger} from '../../src/api.js';
import {createEventBus} from '../../src/events.js';
import {currentTrace, noted, setHostLog, tracedCommand, withTrace} from '../../src/log/index.js';
import {SECRET, setup} from './helpers.js';

const ctx = {print() {}} as unknown as CommandContext;
const command = (run: Command['run']): Command => ({name: 'thing', description: 'x', subcommands: [{name: 'go', usage: 'thing go', description: 'x'}], run});

test('records of one action carry one trace, across modules and awaits; another action has its own', async () => {
	const {logger, records} = setup();
	const action = async () => {
		logger.child('chat').info('a');
		await new Promise(r => setTimeout(r, 1));
		logger.child('voice').info('b');
	};
	await Promise.all([withTrace(action), withTrace(action)]);
	logger.info('outside');
	const all = records();
	const ids = [...new Set(all.filter(r => r.msg !== 'outside').map(r => r.trace))];
	assert.equal(ids.length, 2);
	for (const id of ids) assert.deepEqual(all.filter(r => r.trace === id).map(r => r.scope), ['chat', 'voice']);
	assert.equal(all.at(-1)!.trace, undefined);
});

test('a trace goes on inside, starts anew when asked, and is taken up again by its id', () => {
	withTrace(() => {
		const outer = currentTrace()!;
		assert.match(outer, /^[0-9a-f]{8}$/);
		withTrace(() => assert.equal(currentTrace(), outer));
		withTrace(() => assert.notEqual(currentTrace(), outer), 'new');
		withTrace(() => assert.equal(currentTrace(), '0011aabb'), '0011aabb');
		withTrace(() => assert.equal(currentTrace(), outer), 'not an id\n');
	});
	assert.equal(currentTrace(), undefined);
});

test('details the level leaves out are written when their action fails, once, masked, and only its own', () => {
	const {logger, records} = setup();
	const log = logger.child('chat');
	withTrace(() => log.debug('other action'));
	withTrace(() => {
		log.debug('step one', {key: SECRET, prompt: 'hello'});
		assert.equal(records().length, 0);
		log.warn('failed');
		log.warn('failed again');
	});
	assert.deepEqual(records().map(r => [r.msg, r.kept]), [['step one', true], ['failed', undefined], ['failed again', undefined]]);
	assert.ok(!JSON.stringify(records()).includes(SECRET));
	assert.ok(!JSON.stringify(records()).includes('hello'));
});

test('without a trace a failure brings the recent details of its own module only', () => {
	const {logger, records} = setup();
	logger.child('chat').child('hub').debug('mine');
	logger.child('voice').debug('not mine');
	logger.child('chat').error('failed');
	assert.deepEqual(records().map(r => r.msg), ['mine', 'failed']);
});

test('with logging off nothing is kept or written', () => {
	const {logger, records} = setup({env: {YENA_LOG: 'off'}});
	logger.debug('a');
	logger.error('b');
	logger.setLevel('info');
	logger.error('c');
	assert.deepEqual(records().map(r => r.msg), ['level changed', 'c']);
});

test('a command leaves a record of how it ended, without the words of the user', async () => {
	const {logger, records} = setup();
	let fail: Error | undefined;
	const c = command(async () => {
		if (fail) throw fail;
	});
	assert.equal(tracedCommand(c, logger), c);
	tracedCommand(c, logger);
	await c.run(['go', 'my private words'], ctx);
	await c.run(['private'], ctx);
	fail = Object.assign(new Error('no such word'), {kind: 'usage'});
	await assert.rejects(async () => c.run(['go'], ctx), /no such word/);
	fail = new Error('broken');
	await assert.rejects(async () => c.run(['go'], ctx), /broken/);
	const ended = records().filter(r => r.msg === 'command');
	assert.deepEqual(ended.map(r => [r.level, r.data.sub, r.data.status]), [['info', 'go', 'ok'], ['info', undefined, 'ok'], ['info', 'go', 'refused'], ['warn', 'go', 'failed']]);
	assert.equal(ended[3]!.data.err.message, 'broken');
	assert.ok(records().some(r => r.msg === 'command started' && r.trace === ended[3]!.trace), 'what led to it is there');
	assert.ok(!JSON.stringify(records()).includes('private'));
});

test('an event handler that fails is in the log, and the others still run', async () => {
	const {logger, records} = setup();
	setHostLog(logger as Logger);
	const bus = createEventBus();
	const seen: string[] = [];
	bus.on('t', () => {
		throw new Error('sync');
	});
	bus.on('t', async () => {
		throw new Error('later');
	});
	bus.on('t', () => void seen.push('ran'));
	bus.emit('t', {});
	await new Promise(r => setTimeout(r, 5));
	assert.deepEqual(seen, ['ran']);
	assert.deepEqual(records().map(r => [r.msg, r.data.topic, r.data.err.message]), [['event handler failed', 't', 'sync'], ['event handler failed', 't', 'later']]);
});

test('noted gives the fallback and says why, but not for a missing file', async () => {
	const {logger, records} = setup({env: {YENA_LOG_LEVEL: 'debug'}});
	setHostLog(logger as Logger);
	assert.equal(await Promise.reject(new Error('disk')).catch(noted('not read', 7)), 7);
	assert.equal(await Promise.reject(Object.assign(new Error('x'), {code: 'ENOENT'})).catch(noted('not read', 7)), 7);
	assert.deepEqual(records().map(r => [r.level, r.msg, r.data.err.message]), [['debug', 'not read', 'disk']]);
});
