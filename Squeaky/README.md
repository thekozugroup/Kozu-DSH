# Squeaky

A DeepSeek Harness (DSH) plugin, part of Kozu-DSH. It tells which projects are safe on a server, removes the ones the user no longer needs on this computer, and clears what threads leave behind.

This page is for developers. To install, set up and use Squeaky, see [its guide](../docs/squeaky.md).

## How it fits together

| Part | Where | Job |
| --- | --- | --- |
| Engine (Rust) | `src/` | Everything that reads or removes files: asks Git, measures folders, finds caches, moves to the Trash and back |
| Host half | `plugin/lib/` | Runs in DSH: starts the engine, knows projects and threads, keeps the records, cleans up at regular times, serves the page |
| Page | `plugin/client/` | The page in Settings, and the marks in the sidebar |

`plugin/client/types.ts` is the contract for the page. The engine reads one JSON object per line and answers with one, see `src/main.rs`. Only the engine changes files outside Squeaky's own folder, and it contains no `unsafe` code.

## When a project counts as backed up

The folder and every repository in it have to pass all of these checks. What Squeaky cannot find out never counts as backed up.

1. Every commit of every branch, tag, note and linked worktree is on a server other than this computer, and nothing is stashed. The server itself has to say so. What Git remembers of it from the last fetch is no proof.
2. Nothing is changed, half merged or new. That includes files Git was told not to look at, with `assume-unchanged` or `skip-worktree`.
3. If there are Git LFS files, the server is one that refuses commits without them, such as GitHub.

What `.gitignore` leaves out does not count. Neither do files that never belong in Git: keys, `.env` files, exports with personal data, and names the user adds. Nor does a tag that was not pushed, if its commit was. The page lists all of these, because they exist nowhere else.

A server is only asked about commits it was not asked about before, when the user wants to check again, and before a project is removed. A folder is measured once a day.

## When something is removed

- A project only goes if it is backed up, and that is checked again right before. If something would go that the user has not seen, it stays.
- It moves to the Trash as a whole, after its caches are deleted. Undo and **Put back** return it with its threads.
- A project stays while a program or a thread works in it. So does a home folder, a whole disk, a part of a larger repository, and a folder that holds another project.
- Caches are deleted for good. So a file next to them has to show that a tool can make them again, and Git has to ignore them.
- Threads are deleted by DSH itself, also for good.
- Without being asked, Squeaky only removes the temporary folders it made. Everything else waits until the user turns on regular cleanup.

`plugin/lib/removal.js` writes down what it is about to do before each step. So a removal that was cut short is finished or taken back at the next start.

## Temporary files

Every thread shares a folder with its subagents, `$DSH_SQUEAKY_SCRATCH`. The model is told to put throwaway files there, and the sandbox lets it. The folder goes ten minutes after the thread is archived.

## Development

```sh
cargo test                                # the engine
(cd plugin && npm install && npm run typecheck && npm test)
(cd plugin && npm run build)              # the page, with Bun
./pack.sh                                 # dist/kozu-dsh-squeaky-<version>.tgz, on a Mac or on Linux
SQUEAKY_PACKAGE=dist/<file>.tgz node --test tests/e2e/*.test.mjs
```

The last line runs Squeaky in a real DSH, with a Git server and a model of its own, all in a temporary folder. The tests of the page need [Playwright](https://playwright.dev) and are left out without it. `tests/e2e/lab.mjs` lists the settings.
