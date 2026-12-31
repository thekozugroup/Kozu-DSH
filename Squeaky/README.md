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

1. Every commit of every branch, tag, note and linked worktree is on a server other than this computer, and nothing is stashed. The server itself has to say so. What Git remembers from the last fetch is no proof.
2. Nothing is changed, half merged or new. That includes files Git was told not to look at, with `assume-unchanged` or `skip-worktree`.
3. If there are Git LFS files, the server is one that refuses commits without them, such as GitHub.

These do not count as missing work, but they exist nowhere else. So the page lists them, and names them again before a project goes:

- What `.gitignore` leaves out, except caches and log files, which are told as a size.
- Files that never belong in Git: keys, `.env` files, address books, mailboxes, database dumps, and names the user adds. `src/names.rs` has the list. A private file that is in Git already is told as well.
- Tags that were not pushed, if their commits were.
- Commits that another tool keeps under names of its own, such as snapshots. A project with any does not go by itself in a regular cleanup.

A server is only asked about commits it was not asked about before, when the user wants to check again, and before a project is removed. A folder is measured once a day.

## When something is removed

- A project only goes if it is backed up, and that is checked again right before. If something would go that the user has not seen, it stays.
- It moves to the Trash as a whole, without its caches. These are set aside first, and deleted once the project is in the Trash. If it cannot go, they come back. Undo and **Put back** return the project with its threads.
- A project stays while a program or a thread works in it. So does a home folder, a whole disk, a part of a larger repository, and a folder that holds another project.
- Caches are deleted for good. So something has to show that a tool made them and can make them again: a `node_modules` needs a `package.json` beside it, a `.venv` its `pyvenv.cfg`. Git has to ignore them. If anything in one looks like a person's own, it is no cache. `src/caches.rs` has the rules.
- Threads are deleted by DSH itself, also for good.
- Without being asked, Squeaky only removes the temporary folders it made. Everything else waits until the user turns on regular cleanup.

`plugin/lib/removal.js` writes down what it is about to do before each step. So a removal that was cut short is finished or taken back at the next start.

## Temporary files

Every thread shares a folder with its subagents, `$DSH_SQUEAKY_SCRATCH`. The model is asked to put throwaway files there, and the sandbox lets it. The folder goes ten minutes after the thread is archived.

## Where Squeaky keeps things

| Folder | What is in it |
| --- | --- |
| `$DSH_HOME/data/squeaky` | What was removed, what was found in each project, when threads were archived, and what the last cleanup did |
| `$DSH_HOME/cache/squeaky` | What the engine needs for a moment: caches on their way out, a store for asking servers, receipts of removals |
| `squeaky-<id>` in the system's folder for temporary files | The folders of threads. The id stands for the user and `$DSH_HOME` |

## Development

```sh
cargo test                                # the engine
(cd plugin && npm install && npm run typecheck && npm test)
(cd plugin && npm run build)              # the page, with Bun
./pack.sh                                 # dist/kozu-dsh-squeaky-<version>.tgz, on a Mac or on Linux
SQUEAKY_PACKAGE=dist/<file>.tgz node --test tests/e2e/*.test.mjs
```

The last line runs Squeaky in a real DSH, with a Git server and a model of its own, all in a temporary folder. The tests of the page need [Playwright](https://playwright.dev) and are left out without it. `tests/e2e/lab.mjs` lists the settings.

To try an engine you just built, set `DSH_SQUEAKY_CORE` to its path before you start DSH.
