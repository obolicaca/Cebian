<div align="center">

<img src="./public/icon/128.png" alt="Cebian" width="96" height="96" />

# Cebian

**An AI assistant that lives in your browser side panel**

[简体中文](./README.md) | English

[![GitHub Release](https://img.shields.io/github/v/release/obolicaca/Cebian?style=flat-square&logo=github&logoColor=white&label=Release&labelColor=2B2B2B&color=2EA043)](https://github.com/obolicaca/Cebian/releases/latest)
[![License](https://img.shields.io/badge/License-AGPL--3.0--only-blue?style=flat-square&labelColor=2B2B2B)](./LICENSE)

Upstream official store builds (published by the upstream author; versioned separately from this fork's releases):

[![Chrome Web Store](https://img.shields.io/chrome-web-store/v/dnfmklmdbipiahdjiogaoemjaiodomdf?style=flat-square&logo=googlechrome&logoColor=white&label=Chrome&labelColor=2B2B2B&color=4285F4)](https://chromewebstore.google.com/detail/dnfmklmdbipiahdjiogaoemjaiodomdf)
[![Edge Add-on](https://img.shields.io/badge/dynamic/json?style=flat-square&logo=microsoftedge&logoColor=white&label=Edge&labelColor=2B2B2B&color=0078D7&query=%24.version&url=https%3A%2F%2Fmicrosoftedge.microsoft.com%2Faddons%2Fgetproductdetailsbycrxid%2Fkakfgcmbiacmclkjboijakkhlhioopcd)](https://microsoftedge.microsoft.com/addons/detail/kakfgcmbiacmclkjboijakkhlhioopcd)
[![Firefox Add-on](https://img.shields.io/amo/v/cebian-ai-side-panel-agent?style=flat-square&logo=firefoxbrowser&logoColor=white&label=Firefox&labelColor=2B2B2B&color=FF7139)](https://addons.mozilla.org/zh-CN/firefox/addon/cebian-ai-side-panel-agent/)

</div>

---

## 📌 About this fork

> [!NOTE]
> This repository is a personally maintained fork of [maotoumao/Cebian](https://github.com/maotoumao/Cebian), independently modified and released by [obolicaca](https://github.com/obolicaca), with no affiliation to the upstream author. Thanks to the original author for creating and open-sourcing Cebian. Original project: <https://github.com/maotoumao/Cebian>.

---

## 🚀 Latest fork updates

**v1.12.4** (2026-12-26) · [Release downloads](https://github.com/obolicaca/Cebian/releases/latest)

1. **Built-in Sogou & Sogou WeChat search engines** — added "Sogou" and "Sogou WeChat" as default built-in web search engines for both the chat `web_search` tool and page selection toolbar search; selection search follows the engine order and enabled state configured in Settings and prefers the enabled "Sogou WeChat" engine for WeChat Official Account queries.
2. **VFS live Markdown rendering & preview editing fixes** — `.md` in-preview editing now renders headings, lists, clickable task checkboxes, blockquotes, thematic breaks, fenced code blocks, and inline syntax in real time with IME support, click-between-blocks / end-of-doc new lines, and a fix for blur duplication; hardened HTML sandbox editing (echo handling, picker isolation & blur flush), CSV/TSV IME Enter / multiline cells, and selection-safe structured previews.
3. **Shell & tool card redesign** — collapsed cards stay a single clean header row without extra artifact strips or change-count badges; expanded cards unify command, themed file preview/download rows, the full changed-files list with one-click undo, and `stdout` / `stderr`.
4. **Magpie thinking-level auto-discovery** — supports custom Magpie URLs, all Magpie protocols, and background cold-start sync with per-endpoint catalog caching for `reasoning_levels` (`none`, sparse tiers, `xhigh`/`max`/`ultra`, and explicit `[]`) plus automatic clamping; upstream "product is not activated" errors display a clear localized notice alongside raw details.
5. **Original filename preservation across downloads & exports** — fixed downloads across VFS preview, Library, tool cards, image preview, and backups showing random UUIDs and losing extensions in the macOS Chromium / Vivaldi save dialog via `showSaveFilePicker` and `onDeterminingFilename` reinforcement, while unifying Skills / Prompts / Memory / session exports with Firefox fallback support.

Full bilingual changelog: [CHANGELOG.md](./CHANGELOG.md).

---

## 📥 Download & install

Latest version: **v1.12.4** · [All releases](https://github.com/obolicaca/Cebian/releases)

| Browser | Package |
| :-- | :-- |
| Chrome / Edge | [cebian-1.12.4-chrome.zip](https://github.com/obolicaca/Cebian/releases/download/v1.12.4/cebian-1.12.4-chrome.zip) |
| Firefox | [cebian-1.12.4-firefox.zip](https://github.com/obolicaca/Cebian/releases/download/v1.12.4/cebian-1.12.4-firefox.zip) |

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
| **v1.12.4** | 2026-12-26 | Built-in Sogou / Sogou WeChat search, VFS live Markdown & editing fixes, Shell card redesign, Magpie thinking auto-discovery, download filename fixes | [Release](https://github.com/obolicaca/Cebian/releases/tag/v1.12.4) |
| v1.12.3 | 2026-12-20 | VFS live Markdown & preview editing, Shell card redesign, Magpie thinking auto-discovery, viewport/Enter fixes | [Release](https://github.com/obolicaca/Cebian/releases/tag/v1.12.3) |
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

## 🙏 Original author & credits

> The following usage notes come from the upstream author [maotoumao](https://github.com/maotoumao) (一只猫头猫). Original project: <https://github.com/maotoumao/Cebian>.

> [!IMPORTANT]
> **Project usage notes**
>
> This project is open-sourced under the [AGPL-3.0](./LICENSE) license. Please respect the license when using the code. In particular:
>
> 1. When redistributing or repackaging, **keep the source attribution**: <https://github.com/maotoumao/Cebian>
> 2. For closed-source or commercial use, please reach out via GitHub for a commercial license.
> 3. Any future change to the license will be announced in this repository — there will be no separate notification.

---

## 📄 License

Cebian is licensed under the **GNU Affero General Public License v3.0 only** (AGPL-3.0-only). Full text: [LICENSE](./LICENSE).

In short:

- You are free to use Cebian.
- If you **modify and distribute** Cebian — including **running it as a network service** — you must release the complete source of your modifications under the same AGPL-3.0 license.
- For use cases that cannot comply with AGPL-3.0, please contact the maintainer via GitHub to discuss.
