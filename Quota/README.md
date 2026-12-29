# Quota

A DeepSeek Harness (DSH) plugin, part of Kozu-DSH. It shows and manages model quota, API-key spend and usage in one native DSH page.

This page is for developers. To install, set up and use Quota, see [its guide](../docs/quota.md).

## How it fits together

| Part | Where | Job |
| --- | --- | --- |
| Subscription engine | `plugin/subscriptions/` | Codex and Grok accounts: logins, pooling, quota, resets, and the models DSH uses |
| Core (Rust) | `src/` | Usage ledger, spend and monthly limits |
| Host half | `plugin/lib/` | Runs in DSH: starts the core, serves the page, manages DSH's own API providers, meters every DSH request and applies limits |
| Page | `plugin/client/` | The Quota page and its sidebar entry |

`plugin/client/types.ts` is the contract for the page. `plugin/subscriptions/contract.ts` is the contract for code that needs an account.

Quota calls OpenAI and xAI itself. API keys live in DSH. So do the other plans: DSH sends their requests, and `plugin/lib/keys.js` only asks OpenRouter, Kimi, Z.ai and MiniMax how much of a key's limit is used.

Parts are adapted from other MIT projects, named in `THIRD_PARTY_NOTICES.md`.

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

## Subscriptions on another computer

Another plugin can lend a subscription to another computer of the user, which then uses its models while this Mac cannot be reached. [Remote](../Remote/README.md) does. Quota offers this as the service `quotaLoans`:

```js
export const inject = ['quotaLoans']
export async function apply(ctx) {
  for (const id of ctx.quotaLoans.providers) { // as DSH calls them, such as quota-codex
    const loan = await ctx.quotaLoans.lend(id) // { until, module, data }, or undefined if no account works
  }
  const stop = ctx.quotaLoans.onChange(() => {}) // an account or a pick is new, so lend again
}
```

A loan is plain JSON. `until` is how long every chat can use it, in milliseconds. `module` is the text of an ES module, made from `plugin/subscriptions/loan.ts`. A plugin in the DSH of the other computer imports it, and `borrow(ctx, data)` then gives the `LlmAdapter` of the provider, with the accounts, the rule and the picks the user has here.

A loan is worth as much as a login, so it must only go where the user wants it. It holds access tokens, but never what renews them: that works once, and using it on two computers can end the login on both. Quota first renews its own logins that have less than half of their life left. So a loan lasts at least 5 days for Codex, whose tokens last 10, and at least 3 hours for Grok, whose tokens last 6. The login of the Codex app goes along as it is. Requests made there do not appear in **Usage**.
