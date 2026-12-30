import assert from 'node:assert/strict';
import {mkdir, mkdtemp, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {missingCommands, readModuleSkills} from '../src/pm/skills.js';

test('a skill that is wrong is left out with the reason, the others stay', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'yena-skills-'));
	const put = async (name: string, head: string) => {
		await mkdir(path.join(dir, name), {recursive: true});
		await writeFile(path.join(dir, name, 'SKILL.md'), head);
		return `${name}/SKILL.md`;
	};
	const head = (name: string, more = '') => `---\nname: ${name}\ndescription: Do it. Use when asked.\n${more}---\n\ntext\n`;
	const files = [
		await put('good', head('good', 'commands: task, project\n')),
		await put('twin', head('good')),
		await put('bare', 'no head'),
		await put('shout', head('Shout')),
		await put('silent', '---\nname: silent\n---\n'),
		await put('odd', head('odd', 'commands: a b\n')),
		'gone/SKILL.md',
		'out/SKILL.md',
	];
	const outside = await mkdtemp(path.join(tmpdir(), 'yena-skills-out-'));
	await writeFile(path.join(outside, 'SKILL.md'), head('out'));
	await symlink(outside, path.join(dir, 'out'));
	const {skills, problems} = await readModuleSkills(dir, files);
	assert.deepEqual(skills.map(s => [s.name, s.commands]), [['good', ['task', 'project']]]);
	assert.deepEqual(problems.map(p => p.split('/')[0]), ['twin', 'bare', 'shout', 'silent', 'odd', 'gone', 'out']);
	assert.deepEqual(missingCommands(skills[0]!, [{name: 'task'}]), ['project']);
});
