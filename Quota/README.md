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

Quota calls OpenAI and xAI itself. API keys live in DSH.

Parts are adapted from other MIT projects, named in `THIRD_PARTY_NOTICES.md`.

## Behaviour to know about

- **Add accounts on the Subscriptions tab.** Add account signs in through your browser, and Quota keeps that login itself. If the Codex app on this Mac is signed in, its login can be used too: Quota then only reads it and leaves renewing to the Codex app, because two apps renewing the same login can sign both out.
- **With two accounts or more, Pooling picks the one for a new chat.** Earliest reset first uses up the account that resets first; Round robin takes turns. A chat stays on its account while it can, which keeps the provider's cache of it. With pooling off you pick: the model menu of each chat then has an Account entry, and a chat never moves to another account by itself. Subagents use the account and speed of their chat.
- **Fast mode is a switch in the model menu**, there for the models that have a higher speed. Like the account it belongs to one chat, and new chats start with the latest pick. Most models use up more of the plan at that speed. Subscription value still counts them at the normal price.
- **Paid credits are off until you allow them.** With Use credits on, an account whose plan is used up goes on with its credits, but only when no other included account has plan left. Quota reads what is left every five minutes at most, so a plan can run out in between, and the provider may then use credits before Quota sees it.
- **A reset is only used after you confirm it on the Quota page.** Models and tools cannot use one, and an unclear result is never sent twice.
- **Add APIs in DSH's own model settings.** They then appear in Quota. Spend and limits are for providers whose prices DSH knows, such as OpenAI, Anthropic, OpenRouter and Google. Servers and gateways of your own have neither.
- **Limits cover DSH only.** Before each request DSH sends, Quota checks that provider's estimated spend this month and refuses it once the limit is reached. Requests already running are not stopped, so several at once, as with subagents, can go over. The same key used in another app is not seen, so set a hard limit with the provider too.
- **Subscription value is not spend.** It is what the same traffic would cost at list price, and is always shown apart from API-key spend.

## Decision models for other plugins

Decision ("System One") models answer choice, score and yes/no questions about a state and pictures quickly enough to steer an app step by step. Quota does not use them itself. It offers those of the APIs set up in DSH to other plugins, as the service `quotaDecisions`, and counts and limits their use like any other:

```js
export const inject = ['quotaDecisions']
export async function apply(ctx) {
  const [first] = await ctx.quotaDecisions.list() // { provider, providerName, model, name, images }
  const answers = await ctx.quotaDecisions.decide({
    provider: first.provider,
    model: first.model,
    state: { goal: 'Save the file', buttons: ['Save', 'Cancel'] },
    questions: { next: { type: 'choice', instructions: 'Which button is next?', criteria: { save: 'Save', cancel: 'Cancel' } } },
  })
}
```

`state`, `images`, `questions` and the answers are those of `classify` in `@earendil-works/pi-ai`, whose catalogue also decides which models there are. Today that covers OpenAI and OpenRouter among the usual providers. Quota adds Google's own, which work with a Gemini API key.
