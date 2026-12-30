import {EventEmitter} from 'node:events';
import type {EventBus} from './api.js';
import {hostLog} from './log/index.js';

export function createEventBus(): EventBus {
	const emitter = new EventEmitter();
	emitter.setMaxListeners(0);
	const key = (topic: string) => `ev:${topic}`;
	return {
		emit(topic, payload) {
			emitter.emit(key(topic), payload);
		},
		on(topic, handler) {
			// A handler that fails must not stop the others or the module that told the news.
			const failed = (err: unknown) => hostLog().warn('event handler failed', {topic, err});
			const wrapped = (payload: unknown) => {
				try {
					const result: unknown = handler(payload);
					if (result instanceof Promise) result.catch(failed);
				} catch (err) {
					failed(err);
				}
			};
			emitter.on(key(topic), wrapped);
			return () => {
				emitter.off(key(topic), wrapped);
			};
		},
	};
}
