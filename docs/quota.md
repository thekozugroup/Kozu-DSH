<div align="center">
  <img src="../Quota/plugin/icon.svg" width="96" height="96" alt="Quota" />
  <h1>Quota</h1>
  <p>Your subscriptions and APIs in one place, inside DeepSeek Harness.</p>
  <a href="#install">Install</a> · <a href="#set-up">Set up</a> · <a href="#use">Use</a> · <a href="#good-to-know">Good to know</a> · <a href="../README.md">All plugins</a>
</div>

<br />

**Quota** lets DeepSeek Harness (DSH) use the subscriptions you already pay for, such as Codex, Grok, Kimi, GLM and MiniMax. It can put several Codex or Grok accounts together, shows what is left of every limit, and keeps count of what your API keys cost.

<div align="center">
  <img src="images/quota-overview.png" alt="Quota's Overview tab, with sample data" width="760" />
</div>

## What it works with

| Kind | Works with | What you get |
| --- | --- | --- |
| **Subscriptions, several accounts together** | Codex, with a ChatGPT plan that includes it. Grok, with a plan from xAI | Their models in DSH, what is left and when it resets, pooling, resets and paid credits |
| **Other subscriptions, one of each** | Kimi Code, GLM Coding Plan, MiniMax M Plan | Their models in DSH, what is left and when it resets |
| **More subscriptions, without what is left** | Qwen Token Plan, GitHub Copilot, OpenCode Go | Their models in DSH. Quota does not show how much is used |
| **APIs with known prices** | OpenAI, Anthropic, OpenRouter, Google and others whose prices DSH knows | Use, estimated spend, monthly limits. For OpenRouter also the limit that is set on the key |
| **Your own servers and gateways** | Any that you added to DSH | Use only. They have no known prices, so no spend and no limit |
| **Images and video** | Grok subscriptions | The agent can make images and short videos, on your Grok plan |

## Install

In DeepSeek Harness, open **Plugins**, then **Discover**, and choose **Install** beside **Quota**. The first time, [add the address of these plugins](../README.md#install-inside-deepseek-harness) there.

Or quit DSH and paste this into **Terminal**:

```bash
curl -fsSL https://raw.githubusercontent.com/thekozugroup/Kozu-DSH/plugins/install.sh | sh -s quota
```

[Before you install](../README.md#before-you-install) lists what your Mac needs.

**Quota** is then in the sidebar.

## Set up

### 1. Add your subscriptions

1. Open **Quota**, then **Subscriptions**, and choose **Add subscription**.
2. Choose **Sign in** beside Codex or Grok, and sign in in your browser.

Do this once for each account. For another plan, choose **Add** beside it: DSH's own form opens with that plan chosen, and asks for its key or a sign-in. DSH keeps these plans itself, one of each, so they are not pooled. Change or remove them in **Settings**, **Models**.

> [!WARNING]
> Z.ai allows the GLM Coding Plan [only in the tools it lists](https://docs.z.ai/devpack/faq), and DeepSeek Harness is not one of them. It says that use elsewhere can restrict your plan.

**Claude** plans are not offered. Anthropic [does not allow other apps](https://code.claude.com/docs/en/legal-and-compliance) to use a Claude Pro or Max sign-in. Add Claude with an Anthropic API key instead, as in step 3.

If the Codex app on this Mac is signed in, that account is listed under **Found on this Mac**: choose **Import** to use it as it is.

### 2. Decide how accounts are shared

With two accounts or more, open **All** to see each one, and pick a rule under **Pooling**:

| Pooling | What happens |
| --- | --- |
| **Off** | You pick the account for each chat, in the chat's model menu |
| **Earliest reset first** | New chats use up the account that resets first |
| **Round robin** | New chats take turns between the accounts |

A chat stays on its account while it can. Switch off **Use this account** to leave one out.

<div align="center">
  <img src="images/quota-subscriptions.png" alt="The Subscriptions tab with two Codex accounts, with sample data" width="760" />
</div>

### 3. Add your API keys

1. Open **Quota**, then **APIs**, and choose **Add API provider**. This opens DSH's own form.
2. Pick the provider, enter its key, and choose **Apply**.
3. Choose **Set limit** beside it to stop it at an amount for each month.

If an OpenRouter key has a limit of its own, Quota shows it with how much of it is spent. You change that limit at OpenRouter.

> [!TIP]
> Both buttons are also in DSH under **Settings**, **Models**.

<div align="center">
  <img src="images/quota-apis.png" alt="The APIs tab with monthly limits, with sample data" width="760" />
</div>

## Use

- **Pick a model.** In a chat, open the model menu and choose one under **Codex** or **Grok**.
- **Go faster.** Models with a higher speed have a **Fast mode** switch in that menu. Most use up more of your plan that way.
- **Change the account of a chat.** With pooling off, the model menu has an **Account** entry.
- **See what is left.** **Overview** has a bar for every limit: of a plan, of an OpenRouter key, and those you set. Accounts that are pooled share one bar; with pooling off, each has its own. It also shows your spend, and charts of your tokens by source and by model, for today, 7 days or 30 days. **Show table** opens the exact numbers.
- **Use a reset.** If your plan has resets to spend, the account shows them. Choose **Use reset** and confirm. It cannot be undone.
- **Go on when a plan is used up.** Quota shows how many paid credits a Codex account has left. Switch on **Use credits** for an account with paid credits. It is off until you do.
- **Make images and videos.** Ask for one in any chat, once a Grok account is added.

## Good to know

- **Each Mac needs its own sign-in.** Do not copy DSH's data to another Mac: two Macs renewing the same login can sign both out.
- **Limits cover DSH only.** Quota does not see the same key used in another app, and requests already running are not stopped. Set a hard limit with the provider too.
- **Subscription value is not spend.** It is what the same use would have cost at list price.
- **Credits can start a little early.** Quota reads what is left every five minutes at most, so a plan can run out in between, and the provider may use credits before Quota sees it.
- **An imported Codex login stays with the Codex app.** Quota reads it, and Codex renews it. If it expires, choose **Sign in here**.
- **Not tried with a live account yet:** using a reset, using paid credits, making a video, and what is left of a Kimi, GLM or MiniMax plan. If Quota cannot read it, it says so, and the models still work.

## If something is wrong

| You see | Do this |
| --- | --- |
| **Signed out** | Choose **Sign in again**, or **Sign in here** for an imported login |
| **Out of date** | The provider did not answer. Choose **Refresh** |
| **Blocked** | The API reached its limit. Raise the limit, or wait until next month |
| No Codex or Grok models in a chat | Check that at least one account has **Use this account** switched on |

## Update and remove

To update, choose **Update** beside **Quota** in [Discover](../README.md#updates). Accounts, limits and history are kept.

To remove Quota, first choose **Remove** on each account, so that its login is forgotten. Then open **Plugins**, **Quota**, and choose **Uninstall** in the **…** menu.

---

For developers: [how Quota is built](../Quota/README.md).
