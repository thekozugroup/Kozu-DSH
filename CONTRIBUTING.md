# Contributing

## Branches

Each plugin lives in a folder of its own and is worked on in a branch of its own. The branch is merged into `main` when the plugin is final, then deleted.

The branch `plugins` holds the built plugins and is written only by `publish.mjs`. Do not edit it by hand, and do not delete it: every DSH that has a plugin from here reads it.

## Publish a new version

On `main`:

1. Raise `version` in the plugin's `package.json`. A published version never changes.
2. Pack it: `./pack.sh` in the plugin's folder, or `npm pack --ignore-scripts` where there is none.
3. Run `node publish.mjs <package>.tgz` with that file.

This puts the built plugin into a folder named after its package, and adds the version to `index.json`, which DSH and `install.sh` read. It leaves the other plugins and your checkout as they are. If someone else publishes at the same moment, the later one is refused: run it again.

Do not rename a published package, or DSH no longer finds its updates.

## Add a plugin

A plugin needs `dsh.bundle.patch` and an `icon` in its `package.json`, and a one-word `meta.title` in `locale/en.json`, which is also its name in the install command. Then:

1. Publish it as above.
2. Write `docs/<plugin>.md` with the same sections as the other guides.
3. Add it to the table and to **Install one plugin with a command** in the [README](README.md).

## Checks

After a change to `publish.mjs`, run `node --test publish.test.mjs`. It publishes to a temporary repository and needs the DSH app.
