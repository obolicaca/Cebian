<div align="center">

<img src="./public/icon/128.png" alt="Cebian" width="96" height="96" />

# Cebian

**An AI assistant that lives in your browser side panel**

[简体中文](./README.md) | English

[![GitHub Release](https://img.shields.io/github/v/release/obolicaca/Cebian?style=for-the-badge&logo=github&logoColor=white&label=Release&labelColor=2B2B2B&color=2EA043)](https://github.com/obolicaca/Cebian/releases/latest)

**Upstream official store builds / 上游官方商店版** (published by the upstream author; versioned separately from this fork's releases)

[![Chrome Web Store](https://img.shields.io/chrome-web-store/v/dnfmklmdbipiahdjiogaoemjaiodomdf?style=for-the-badge&logo=googlechrome&logoColor=white&label=Chrome&labelColor=2B2B2B&color=4285F4)](https://chromewebstore.google.com/detail/dnfmklmdbipiahdjiogaoemjaiodomdf)
[![Edge Add-on](https://img.shields.io/badge/dynamic/json?style=for-the-badge&logo=microsoftedge&logoColor=white&label=Edge&labelColor=2B2B2B&color=0078D7&query=%24.version&url=https%3A%2F%2Fmicrosoftedge.microsoft.com%2Faddons%2Fgetproductdetailsbycrxid%2Fkakfgcmbiacmclkjboijakkhlhioopcd)](https://microsoftedge.microsoft.com/addons/detail/kakfgcmbiacmclkjboijakkhlhioopcd)
[![Firefox Add-on](https://img.shields.io/amo/v/cebian-ai-side-panel-agent?style=for-the-badge&logo=firefoxbrowser&logoColor=white&label=Firefox&labelColor=2B2B2B&color=FF7139)](https://addons.mozilla.org/zh-CN/firefox/addon/cebian-ai-side-panel-agent/)

</div>

---

## 📌 About this fork

> [!NOTE]
> This repository is a personally maintained fork of [maotoumao/Cebian](https://github.com/maotoumao/Cebian), independently modified and released by [obolicaca](https://github.com/obolicaca), with no affiliation to the upstream author.
> Thanks to the original author for creating and open-sourcing Cebian. Original project: <https://github.com/maotoumao/Cebian>.

---

## 🚀 Latest fork updates

**v1.12.2** (2026-12-19) · [Release downloads](https://github.com/obolicaca/Cebian/releases/latest)

- **Virtual shell sandbox**: the AI can run Unix pipelines such as `grep`, `jq`, `awk`, and `sed` inside the browser's virtual file system, with `curl`/`wget` networking and read/write access to the whole VFS (system directories protected) — no access to your computer's files and no new permissions; ships with a terminal tool card and a File Manager "terminal drawer", plus a settings toggle and a strict read-only mode.
- **1–3 pane multi-model sidebar**: independent side-by-side chats, drag to reorder and resize, shortcuts like `Alt+1/2/3`, and a new "keep running in the background when the sidebar closes" policy.
- **6 new themes**: Classic Default, Apple Mono, Parchment, Frosted Glass, Mist Slate, and Sage Green, each supporting Light / Dark / System, with text contrast across all 12 theme combinations raised to WCAG AAA.
- **Unified approval rules**: approvals now depend on the kind of operation instead of the tool type — Assist only asks before deletions, overwrites, or commands it cannot understand in advance; "Always allow" covers the same kind of operation, and switching to Full access mid-run takes effect immediately.
- **Context compaction upgrade**: an interactive 80% reminder card, optional focus notes, and compaction reports showing token savings and archive indexes; the composer `/` menu is split into Commands and Skills.
- **Translation & floating ball upgrades**: selection translation with a choice of AI models or translation services, 10 keyless services, bilingual preview and vocabulary learning; the floating ball can send summaries into chat, read pages bilingually, group tabs, and show running-status dots.
- **Backup & restore improvements**: older backups can no longer downgrade newer built-in skills, floating ball and browser MCP settings are included, OAuth tokens are optional, and backup size is trimmed with cross-environment state cleaned up.
- **Bug fixes**: quoting or copying Markdown from table selections no longer emits raw HTML; fixed Firefox background startup errors, monochrome site favicons invisible under mismatched light/dark themes, and selection-toolbar drag freezes.

Full bilingual changelog: [CHANGELOG.md](./CHANGELOG.md).

---

## 📥 Download & install

Latest version: **v1.12.2** · [All releases](https://github.com/obolicaca/Cebian/releases)

| Browser | Package |
| :-- | :-- |
| Chrome / Edge | [cebian-1.12.2-chrome.zip](https://github.com/obolicaca/Cebian/releases/download/v1.12.2/cebian-1.12.2-chrome.zip) |
| Firefox | [cebian-1.12.2-firefox.zip](https://github.com/obolicaca/Cebian/releases/download/v1.12.2/cebian-1.12.2-firefox.zip) |

Install steps (load an unpacked extension):

1. Download the zip for your browser and extract it to a permanent folder.
2. Open the extensions page: `chrome://extensions` in Chrome, `edge://extensions` in Edge.
3. Enable "Developer mode" in the top-right corner, click "Load unpacked", and select the extracted folder.
4. Firefox: open `about:debugging#/runtime/this-firefox`, click "Load Temporary Add-on", and pick `manifest.json` in the extracted folder (temporary add-ons are removed on restart; for a persistent install use the upstream store build).

> Store builds are published by the upstream author (see the "Upstream official store builds" badges at the top) and follow a different release cadence than this fork.

---

## 🗓️ Release history

| Version | Date | Summary | Link |
| :-- | :-- | :-- | :-- |
| v1.12.2 | 2026-12-19 | Virtual shell sandbox, 1–3 pane sidebar, 6 new themes, unified approvals | [Release](https://github.com/obolicaca/Cebian/releases/tag/v1.12.2) |
| v1.12.1 | 2026-12-12 | MCP config import and snippet favorites (upstream release) | [Release](https://github.com/obolicaca/Cebian/releases/tag/v1.12.1) |
| v1.12.0 | 2026-12-11 | MCP connection management, follow-up suggestions, session webpages (upstream release) | [Release](https://github.com/obolicaca/Cebian/releases/tag/v1.12.0) |
| v1.11.0 | 2026-12-06 | Automatic tasks, Office document read/write, archive import (upstream release) | [Release](https://github.com/obolicaca/Cebian/releases/tag/v1.11.0) |

Earlier versions: [CHANGELOG.md](./CHANGELOG.md).

---

## 🛠️ Development

### Requirements

| Tool | Version |
| :--: | :--: |
| Node.js | >= 22.19.0 |
| pnpm | 10.22.0 (per `packageManager` in `package.json`) |

### Quick start

```bash
# Clone this repository
git clone https://github.com/obolicaca/Cebian.git
cd Cebian

# Install dependencies
pnpm install

# Chrome dev mode
pnpm run dev

# Firefox dev mode
pnpm run dev:firefox
```

Dev mode auto-loads the unpacked extension from `.output/chrome-mv3/` (or the Firefox equivalent); you can also load it manually from your browser's extensions page.

### Common commands

| Command | Description |
| :-- | :-- |
| `pnpm run dev` | Chrome dev build |
| `pnpm run dev:firefox` | Firefox dev build |
| `pnpm run check` | Type-check + i18n lint + unit tests (also runs as a pre-commit) |
| `pnpm run build` | Production build |
| `pnpm run zip` | Package the extension zip |

---

## 💖 Original author & credits

> The following belongs to the upstream author [maotoumao](https://github.com/maotoumao) (一只猫头猫). All support channels and payment methods belong to the original author and are unrelated to this fork. Original project: <https://github.com/maotoumao/Cebian>

> [!IMPORTANT]
> **Project usage notes**
>
> This project is open-sourced under the [AGPL-3.0](./LICENSE) license. Please respect the license when using the code. In particular:
>
> 1. When redistributing or repackaging, **keep the source attribution**: <https://github.com/maotoumao/Cebian>
> 2. For closed-source or commercial use, please reach out via GitHub for a commercial license.
> 3. Any future change to the license will be announced in this repository — there will be no separate notification.

### 💖 Support the project

If you like Cebian:

1. ⭐ Star the repo and tell a friend
2. Open an issue or PR — feedback and contributions are very welcome
3. Follow my other channels:

| WeChat Official Account | Blog | Bilibili | Xiaohongshu | X |
| ---- | ---- | ---- | ---- | ---- |
| [一只猫头猫](./public/sponsor/wechat_channel.jpg) | [catcat.work](https://blog.catcat.work) | [不想睡觉猫头猫](https://space.bilibili.com/12866223) | [一只猫头猫](https://www.xiaohongshu.com/user/profile/5ce6085200000000050213a6?xhsshare=CopyLink&appuid=5ce6085200000000050213a6&apptime=1714394544) | [@maotoumao0_0](https://x.com/maotoumao0_0) |

### 🎁 Sponsors

If this project has been helpful, you're welcome to buy me a coffee~

[![WeChat Reward](./public/sponsor/wechat-button.png)](./public/sponsor/wechat-qr.jpeg)

[![Ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/maotoumao)

### 🌟 Ultimate Sponsor

> **My girlfriend** — for the late nights, the cold dinners, and
> every "just five more minutes." Thank you, always. ❤️

### 💝 Sponsors

<!-- Sponsors: hand-maintained. To add one, copy a <td> (put the avatar at public/sponsor/avatars/<login>.png). -->
<table>
  <tr>
    <td align="center"><a href="https://github.com/nameless-name" title="名もなき何もかも"><img src="./public/sponsor/avatars/nameless-name.png" width="72" height="72" alt="" /><br /><sub><b>名もなき何もかも</b></sub></a></td>
  </tr>
</table>

---

## 📄 License

Cebian is licensed under the **GNU Affero General Public License v3.0 only** (AGPL-3.0-only). Full text: [LICENSE](./LICENSE).

In short:

- You are free to use Cebian.
- If you **modify and distribute** Cebian — including **running it as a network service** — you must release the complete source of your modifications under the same AGPL-3.0 license.
- For use cases that cannot comply with AGPL-3.0, please contact the maintainer via GitHub to discuss.
