<div align="center">
  <img src="../Quota/plugin/icon.svg" width="96" height="96" alt="Quota" />
  <h1>Quota</h1>
  <p>Your subscriptions and APIs in one place, inside DeepSeek Harness.</p>
  <a href="#install">Install</a> · <a href="#set-up">Set up</a> · <a href="#use">Use</a> · <a href="#good-to-know">Good to know</a> · <a href="../README.md">All plugins</a>
</div>

<br />

**Quota** lets DeepSeek Harness (DSH) use the Codex and Grok subscriptions you already pay for. It puts several accounts together, shows what is left on each, and keeps count of what your API keys cost.

<div align="center">
  <img src="images/quota-overview.png" alt="Quota's Overview tab, with sample data" width="760" />
</div>

## What it works with

| Kind | Works with | What you get |
| --- | --- | --- |
| **Subscriptions** | Codex, with a ChatGPT plan that includes it. Grok, with a plan from xAI | Their models in DSH, what is left and when it resets, several accounts together |
| **APIs with known prices** | OpenAI, Anthropic, OpenRouter, Google and others whose prices DSH knows | Use, estimated spend, monthly limits |
| **Your own servers and gateways** | Any that you added to DSH | Use only. They have no known prices, so no spend and no limit |
| **Images and video** | Grok subscriptions | The agent can make images and short videos, on your Grok plan |

## Install

Quit DeepSeek Harness, then paste this into **Terminal**:

```bash
D=$(mktemp -d) && git clone -q --depth 1 -b plugins https://github.com/thekozugroup/Kozu-DSH.git "$D" && sh "$D/install.sh" quota
```

[Before you install](../README.md#before-you-install) lists what your Mac needs. You can also [install it inside DSH](../README.md#install-inside-deepseek-harness).

Open DSH again. **Quota** is now in the sidebar.

## Set up

### 1. Add your subscriptions

1. Open **Quota**, then **Subscriptions**, and choose **Add subscription**.
2. Choose **Sign in** beside Codex or Grok, and sign in in your browser.

Do this once for each account. If the Codex app on this Mac is signed in, that account is listed under **Found on this Mac**: choose **Import** to use it as it is.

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

> [!TIP]
> Both buttons are also in DSH under **Settings**, **Models**.

<div align="center">
  <img src="images/quota-apis.png" alt="The APIs tab with monthly limits, with sample data" width="760" />
</div>

## Use

- **Pick a model.** In a chat, open the model menu and choose one under **Codex** or **Grok**.
- **Go faster.** Models with a higher speed have a **Fast mode** switch in that menu. Most use up more of your plan that way.
- **Change the account of a chat.** With pooling off, the model menu has an **Account** entry.
- **See what is left.** **Overview** shows every limit, your spend and your use for today, 7 days or 30 days.
- **Use a reset.** If your plan has resets to spend, the account shows them. Choose **Use reset** and confirm. It cannot be undone.
- **Go on when a plan is used up.** Switch on **Use credits** for an account with paid credits. It is off until you do.
- **Make images and videos.** Ask for one in any chat, once a Grok account is added.

## Good to know

- **Each Mac needs its own sign-in.** Do not copy DSH's data to another Mac: two Macs renewing the same login can sign both out.
- **Limits cover DSH only.** Quota does not see the same key used in another app, and requests already running are not stopped. Set a hard limit with the provider too.
- **Subscription value is not spend.** It is what the same use would have cost at list price.
- **Credits can start a little early.** Quota reads what is left every five minutes at most, so a plan can run out in between, and the provider may use credits before Quota sees it.
- **An imported Codex login stays with the Codex app.** Quota reads it, and Codex renews it. If it expires, choose **Sign in here**.
- **Not tried with a live account yet:** using a reset, using paid credits, and making a video.

## If something is wrong

| You see | Do this |
| --- | --- |
| **Signed out** | Choose **Sign in again**, or **Sign in here** for an imported login |
| **Out of date** | The provider did not answer. Choose **Refresh** |
| **Blocked** | The API reached its limit. Raise the limit, or wait until next month |
| No Codex or Grok models in a chat | Check that at least one account has **Use this account** switched on |

## Update and remove

To update, run the install command again, or choose **Update** in [Discover](../README.md#install-inside-deepseek-harness). Accounts, limits and history are kept.

To remove Quota, first choose **Remove** on each account, so that its login is forgotten. Then open **Plugins**, **Quota**, and choose **Uninstall** in the **…** menu.

---

For developers: [how Quota is built](../Quota/README.md).
