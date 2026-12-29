# Modules

A module adds console commands to yena, for you and for the models. This is the one layout all of them have. `mod check` compares a module with it, and the repository [module-template](https://github.com/hyenayena/module-template) is a small module that follows it.

## Make one

1. `mod new <name> <folder>` writes a working module from the template into a new folder. You can ask a model for it in words: it knows the steps from the skill `modules`.
2. Change it. The template's notes command shows where a command, its data, its skill and its tests go.
3. `mod check <folder>` holds it to the rules and the layout; `mod test <folder>` checks its types and runs its tests beside the host and the modules it depends on.
4. `mod install <folder>` turns it on. A module runs with yena's own rights, so a model always asks you for this step.

It can stay local: `export` puts its code in the file. To share it, push the folder to a repository named after the module; others install it with `mod install <owner>/<repo>`.

## Layout

| Path | What it holds |
|---|---|
| `yena.json` | Name, version, `description`, `category`, the `host` versions it runs on, its modules, skills and packages |
| `src/index.ts` | The entry: takes what yena gives (`PluginHost`) and returns the commands. No logic |
| `src/commands.ts` | The commands: names, descriptions, what a model may run without asking (`agent`), and the call of the code behind them. Many commands: a file each in `src/commands/` |
| `src/<part>.ts` | What the commands do, one file for each part |
| `src/deps/<module>.ts` | The only way to another module; `host.ts` is the host's shared code, `core.ts` and `core-ui.ts` are core's kits |
| `src/public.ts`, `src/public-ui.ts` | What other modules may use |
| `src/ui/app.tsx` | Its views in the yena app |
| `skills/<skill>/SKILL.md` | How a model uses the commands; the description says when |
| `tests/<part>.test.ts` | Tests; each imports its own module only |
| `docs/`, `assets/`, `bin/`, `runtime/` | Long texts, pictures and sounds, programs, files of a tool it downloads |
| `README.md`, `LICENSE`, `.gitignore`, `.yenarules`, `package.json`, `tsconfig.json`, `tests/tsconfig.json`, `.github/workflows/ci.yml` | As in the template |

## What `mod check` tells

**Errors** make it fail: a `yena.json` yena cannot read, an import past another module's public entry, a failure dropped without a log record or a reason (`quiet:`), a skill that is broken or names a command that is not there, a command without its descriptions.

**Outside the guideline** is what works but differs from the layout. It does not fail, and stays named. Where a module differs on purpose, `yena.json` says why:

```json
"deviations": {"folders": "engine/ is a Python program with files of its own"}
```

The rules: `about`, `files`, `folders`, `entry`, `commands`, `scripts`, `skills` (`src/pm/layout.ts`).

## Your changes to a module

You need not change an installed module's code, where the next update would replace it. Your changes lie outside it, in `<YENA_DATA>/host/changes/<module>`, and `export` carries them.

1. `mod changes start <module> <folder>` writes them, or a start, into a new folder. Name files of the module after it to replace them.
2. Work in the folder:
   - `extend.ts` gets the module's commands and gives back those yena is to have: add a subcommand, wrap one, leave one out. This holds best across updates.
   - `skills/<name>/SKILL.md` adds a skill, or replaces the module's skill of that name.
   - `files/src/…` replaces that one file of the module. For what the other two cannot do.
3. `mod changes apply <module> <folder>` puts them to work at once. If they do not load, those before stay.

`mod changes drop <module>` runs the module without them, `mod changes back <module>` returns to the ones before, `mod changes list` shows what is in effect.

After an update of the module, a replaced file is merged with the new one. Where both changed the same lines, the module's own file runs and `mod changes start` gives a folder with both versions marked. Changes that no longer load are left out, and the module runs without them. Nothing of yours is deleted in either case. core, the console itself, takes no such changes.
