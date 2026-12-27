# Quota

A DeepSeek Harness (DSH) plugin, part of Kozu-DSH. It shows and manages model quota, API-key spend and usage in one native DSH page.

## How it fits together

| Part | Where | Job |
| --- | --- | --- |
| Subscription engine | `plugin/subscriptions/` | Codex and Grok accounts: logins, pooling, quota, resets, and the models DSH uses |
| Core (Rust) | `src/` | Usage ledger, spend and monthly limits |
| Host half | `plugin/lib/` | Runs in DSH: starts the core, serves the page, manages DSH's own API providers, meters every DSH request and applies limits |
| Page | `plugin/client/` | The Quota page and its sidebar entry |

`plugin/client/types.ts` is the contract for the page. `plugin/subscriptions/contract.ts` is the contract for code that needs an account.

Quota does not need opencodex. It calls OpenAI and xAI itself, and API keys live in DSH. opencodex is only a place to import logins and keys from.

Parts are adapted from [dsh-plugin-subscriptions](https://github.com/V1ki/dsh-plugin-subscriptions) and [opencodex](https://github.com/lidge-jun/opencodex), both MIT. See `THIRD_PARTY_NOTICES.md`.

## Behaviour to know about

- **Imported logins are followed, not taken.** These logins renew with single-use tokens, so two apps renewing the same one can sign both out. Quota reads an imported login where it lives and leaves renewing to the app that owns it. To make Quota the owner, either sign in through Quota, or turn opencodex off and choose Move to Quota. Turning it off takes `ocx service uninstall`, and `ocx codex-shim uninstall` if its Codex shim is installed. `ocx service stop` is not enough: opencodex starts again at the next Mac login, so Quota refuses the move.
- **After a move, keep opencodex stopped or remove that account from it.** If it wakes up and renews with its old copy, the provider may sign the account out everywhere.
- **A reset is only used after you confirm it on the Quota page.** Models and tools cannot use one, and an unclear result is never sent twice.
- **Add APIs in DSH's own model settings.** They then appear in Quota with their usage and limit. Quota itself only imports from opencodex.
- **Limits cover DSH only.** Before each request DSH sends, Quota checks that provider's estimated spend this month and refuses it once the limit is reached. Requests already running are not stopped, so several at once, as with subagents, can go over. The same key used in another app is not seen, so set a hard limit with the provider too.
- **Subscription value is not spend.** It is what the same traffic would cost at list price, and is always shown apart from API-key spend.
