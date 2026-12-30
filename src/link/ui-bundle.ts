import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {builtinModules} from 'node:module';
import path from 'node:path';

/**
 * A module's views bundled for a yena app: CommonJS code that `require`s only what the app gives it (SHARED, KIT).
 * `inputs`: the absolute paths of the files that went in, so a cache can tell when it must build again.
 */
export type UiBundle = {code: string; sha256: string; size: number; inputs?: string[]};

export const BUNDLE_BYTES = 8 * 1024 * 1024;
/** What the app gives a bundle: its own react and ink, so the views draw in its tree. */
export const SHARED = ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'ink'] as const;
/** core's kit as the app's core has it (the bundle's `require` name). */
export const KIT = 'yena:kit';
const KIT_FILE = /^core\/src\/kit\/ui\.(js|ts)$/;
/** core's text kit (widths, sanitising), which views use too. */
export const TEXT = 'yena:text';
const TEXT_FILE = /^core\/src\/kit\/text\.(js|ts)$/;
const BUILTIN = new Set([...builtinModules, ...builtinModules.map(m => `node:${m}`)]);

type Esbuild = typeof import('esbuild');

/**
 * Bundles a module's `ui` file (`entry`, inside `moduleDir`). Its own files and its packages go in; react, ink and core's
 * kit stay outside for the app to give; node's modules and any other file outside the module are refused, so the views
 * reach the server only through their calls. `present` gives the file a module's file is read from (the user's own,
 * where they changed it).
 */
export async function bundleUi(moduleDir: string, entry: string, esbuild?: Esbuild, present: (file: string) => string = f => f): Promise<UiBundle> {
	const build = esbuild ?? (await import('esbuild'));
	const root = path.resolve(moduleDir);
	const modulesRoot = path.dirname(root);
	const inside = (file: string): boolean => file === root || file.startsWith(root + path.sep);
	const changed: string[] = [];
	const result = await build.build({
		entryPoints: [path.join(root, entry)],
		absWorkingDir: root,
		bundle: true,
		write: false,
		format: 'cjs',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		target: 'es2022',
		jsx: 'automatic',
		legalComments: 'none',
		logLevel: 'silent',
		metafile: true,
		plugins: [
			{
				name: 'yena-ui',
				setup(b) {
					b.onLoad({filter: /\.[jt]sx?$/}, async args => {
						const file = present(args.path);
						if (file === args.path) return undefined;
						changed.push(file);
						return {contents: await readFile(file, 'utf8'), loader: path.extname(file).slice(1) as 'ts' | 'tsx' | 'js' | 'jsx', resolveDir: path.dirname(args.path)};
					});
					b.onResolve({filter: /.*/}, args => {
						if (args.kind === 'entry-point') return undefined;
						const spec = args.path;
						if ((SHARED as readonly string[]).includes(spec)) return {path: spec, external: true};
						if (BUILTIN.has(spec)) return {errors: [{text: `"${spec}": a module's views run in the yena app; they reach the server through their calls, not node's modules`}]};
						if (!spec.startsWith('.') && !path.isAbsolute(spec)) return undefined;
						const file = path.resolve(args.resolveDir, spec);
						const rel = path.relative(modulesRoot, file).split(path.sep).join('/');
						if (KIT_FILE.test(rel)) return {path: KIT, external: true};
						if (TEXT_FILE.test(rel)) return {path: TEXT, external: true};
						if (inside(file)) return undefined;
						return {errors: [{text: `"${spec}": a module's views import their own files, react, ink and core's kits (core/src/kit/ui.js, core/src/kit/text.js) only`}]};
					});
				},
			},
		],
	});
	const out = result.outputFiles?.[0];
	if (!out) throw new Error('the ui bundle came out empty');
	const code = out.text;
	const size = Buffer.byteLength(code);
	if (size > BUNDLE_BYTES) throw new Error(`the ui bundle is ${size} bytes; at most ${BUNDLE_BYTES}`);
	const inputs = Object.keys(result.metafile?.inputs ?? {}).map(f => path.resolve(root, f)).concat(changed);
	return {code, size, sha256: createHash('sha256').update(code).digest('hex'), inputs};
}
