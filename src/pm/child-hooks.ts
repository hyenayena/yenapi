import {readModuleMap, registerModuleHooks} from './module-hooks.js';

// Preloaded into a process a module starts (`moduleNodeArgs` in src/kit/child.ts names this file with its map).
const text = new URL(import.meta.url).searchParams.get('map');
if (text !== null) registerModuleHooks(readModuleMap(text));
