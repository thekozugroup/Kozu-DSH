<div align="center">
  <img src="Quota/plugin/icon.svg" width="72" height="72" alt="Quota" />
  &nbsp;&nbsp;
  <img src="Headline/icon.svg" width="72" height="72" alt="Headline" />
  &nbsp;&nbsp;
  <img src="Remote/plugin/icon.svg" width="72" height="72" alt="Remote" />
  &nbsp;&nbsp;
  <img src="Squeaky/plugin/icon.svg" width="72" height="72" alt="Squeaky" />
  <h1>Kozu-DSH</h1>
</div>

<div align="center">
  <img src="https://img.shields.io/badge/DeepSeek_Harness-0.4.0--rc.1_or_later-4d6bfe?style=flat-square" alt="DeepSeek Harness 0.4.0-rc.1 or later" />
  <img src="https://img.shields.io/badge/macOS-Apple_silicon_and_Intel-black?style=flat-square&logo=apple" alt="macOS, Apple silicon and Intel" />
</div>

<div align="center">
  <br />
  <a href="#install-inside-deepseek-harness"><b>Install</b></a> ·
  <a href="#install-everything-with-one-command">Install everything with one command</a> ·
  <a href="#updates">Updates</a>
</div>

<br />

**Kozu-DSH** is a set of plugins for [DeepSeek Harness](https://deepseek.com/harness) (DSH) on the Mac. They look and work like part of the app. Install the ones you want from inside the app, or all of them with one command.

<br />
<div align="center">
  <img src="docs/images/quota-overview.png" alt="The Quota page in DeepSeek Harness, with sample data" width="800" />
</div>
<br />

## Plugins

| | Plugin | What it does | Guide |
| :---: | --- | --- | --- |
| <a href="docs/quota.md"><img src="Quota/plugin/icon.svg" width="40" height="40" alt="" /></a> | **Quota** | Uses the AI subscriptions you already pay for as models in DSH, such as Codex, Grok, Kimi, GLM and MiniMax, and pools several Codex or Grok accounts. Shows what is left of every limit, what your APIs cost, and stops an API at a monthly limit. | [Set up and use Quota](docs/quota.md) |
| <a href="docs/headline.md"><img src="Headline/icon.svg" width="40" height="40" alt="" /></a> | **Headline** | Puts your own logo, an icon, text, the computer's name or the date at the top of the sidebar and on the new-chat page. | [Set up and use Headline](docs/headline.md) |
| <a href="docs/remote.md"><img src="Remote/plugin/icon.svg" width="40" height="40" alt="" /></a> | **Remote** | Runs workspaces on your other Macs and Linux computers and shows them in the sidebar of this Mac. With an app for Android phones. | [Set up and use Remote](docs/remote.md) |
| <a href="docs/squeaky.md"><img src="Squeaky/plugin/icon.svg" width="40" height="40" alt="" /></a> | **Squeaky** | Shows which projects are fully committed and pushed, and removes the ones you no longer need on this Mac. Keeps temporary files out of your projects, clears caches, and can remove old archived threads and projects by itself. | [Set up and use Squeaky](docs/squeaky.md) |

## Before you install

- **DeepSeek Harness 0.4.0-rc.1 or later** in the Applications folder, opened at least once.
- **Git.** If your Mac does not have it, macOS offers to install it the first time it is needed. Then try again.

> [!NOTE]
> Plugins run on your Mac with your permissions. Install only plugins from people you trust.

## Installation

### Install inside DeepSeek Harness

This is the recommended way. It needs no Terminal, and DSH shows an **Update** button when a new version of a plugin is out.

1. Open **Plugins**. Under **Experimental**, choose **Custom plugin indexes**, then **Enable**.
2. Open the **Discover** tab, choose **Add index source**, and add this address:

   ```text
   git+https://github.com/thekozugroup/Kozu-DSH.git?ref=plugins
   ```

3. Choose **Install** beside a plugin, then **Enable now**.

You add the address once. It lists every plugin here, and new ones as they come.

<div align="center">
  <img src="docs/images/discover.jpg" alt="The Discover tab with the Kozu-DSH plugins" width="800" />
</div>

### Install everything with one command

Quit DeepSeek Harness, open **Terminal**, and paste this:

```bash
curl -fsSL https://raw.githubusercontent.com/thekozugroup/Kozu-DSH/plugins/install.sh | sh
```

Open DeepSeek Harness again. The plugins are on, and each guide above says what to set up.

### Install one plugin with a command

Quit DeepSeek Harness, then paste the command of the plugin into **Terminal**.

<details>
<summary><img src="Quota/plugin/icon.svg" width="18" height="18" alt="" /> <b>Quota</b></summary>
<br />

```bash
curl -fsSL https://raw.githubusercontent.com/thekozugroup/Kozu-DSH/plugins/install.sh | sh -s quota
```

Next: [set up Quota](docs/quota.md#set-up).

</details>

<details>
<summary><img src="Headline/icon.svg" width="18" height="18" alt="" /> <b>Headline</b></summary>
<br />

```bash
curl -fsSL https://raw.githubusercontent.com/thekozugroup/Kozu-DSH/plugins/install.sh | sh -s headline
```

Next: [set up Headline](docs/headline.md#set-up).

</details>

<details>
<summary><img src="Remote/plugin/icon.svg" width="18" height="18" alt="" /> <b>Remote</b></summary>
<br />

```bash
curl -fsSL https://raw.githubusercontent.com/thekozugroup/Kozu-DSH/plugins/install.sh | sh -s remote
```

Next: [set up Remote](docs/remote.md#set-up).

</details>

<details>
<summary><img src="Squeaky/plugin/icon.svg" width="18" height="18" alt="" /> <b>Squeaky</b></summary>
<br />

```bash
curl -fsSL https://raw.githubusercontent.com/thekozugroup/Kozu-DSH/plugins/install.sh | sh -s squeaky
```

Next: [set up Squeaky](docs/squeaky.md#set-up).

</details>

## Updates

Open **Plugins**, then **Discover**, and choose **Update** beside a plugin. Settings, accounts and data are kept.

If you installed with a command, [add the address](#install-inside-deepseek-harness) once, and the plugins update there too. Running the command again also updates them.

A copy installed from a file or a folder does not update by itself. Run the install command once to replace it.

## Remove

Open **Plugins**, choose the plugin, and choose **Uninstall** in its **…** menu.

## Repository layout

| Path | What it is |
| --- | --- |
| [`docs`](docs) | A guide for each plugin |
| [`Quota`](Quota), [`Headline`](Headline), [`Remote`](Remote), [`Squeaky`](Squeaky) | The source of each plugin |
| [`publish.mjs`](publish.mjs), [`install.sh`](install.sh) | Publishing and installing |
| Branch [`plugins`](https://github.com/thekozugroup/Kozu-DSH/tree/plugins) | The built plugins, which DSH downloads |

To build or publish a plugin, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Third-party code

Kozu-DSH is not made by DeepSeek. Quota adapts parts of other open source projects, named in its [notices](Quota/THIRD_PARTY_NOTICES.md). Squeaky contains the libraries in [its notices](Squeaky/THIRD_PARTY_NOTICES.md). Headline includes the DeepSeek logo under [its notice](Headline/DEEPSEEK-LICENSE.txt).
