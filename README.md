<div align="center">

<img src="./public/icon/128.png" alt="Cebian" width="96" height="96" />

# Cebian

**AI 驱动的浏览器侧边栏助手**

简体中文 | [English](./README.en.md)

[![GitHub Release](https://img.shields.io/github/v/release/obolicaca/Cebian?style=flat-square&logo=github&logoColor=white&label=Release&labelColor=2B2B2B&color=2EA043)](https://github.com/obolicaca/Cebian/releases/latest)
[![License](https://img.shields.io/badge/License-AGPL--3.0--only-blue?style=flat-square&labelColor=2B2B2B)](./LICENSE)

上游官方商店版（由上游作者发布，与本 fork 的 Release 版本不同）：

[![Chrome Web Store](https://img.shields.io/chrome-web-store/v/dnfmklmdbipiahdjiogaoemjaiodomdf?style=flat-square&logo=googlechrome&logoColor=white&label=Chrome&labelColor=2B2B2B&color=4285F4)](https://chromewebstore.google.com/detail/dnfmklmdbipiahdjiogaoemjaiodomdf)
[![Edge Add-on](https://img.shields.io/badge/dynamic/json?style=flat-square&logo=microsoftedge&logoColor=white&label=Edge&labelColor=2B2B2B&color=0078D7&query=%24.version&url=https%3A%2F%2Fmicrosoftedge.microsoft.com%2Faddons%2Fgetproductdetailsbycrxid%2Fkakfgcmbiacmclkjboijakkhlhioopcd)](https://microsoftedge.microsoft.com/addons/detail/kakfgcmbiacmclkjboijakkhlhioopcd)
[![Firefox Add-on](https://img.shields.io/amo/v/cebian-ai-side-panel-agent?style=flat-square&logo=firefoxbrowser&logoColor=white&label=Firefox&labelColor=2B2B2B&color=FF7139)](https://addons.mozilla.org/zh-CN/firefox/addon/cebian-ai-side-panel-agent/)

</div>

---

## 📌 关于本仓库

> [!NOTE]
> 本仓库是 [maotoumao/Cebian](https://github.com/maotoumao/Cebian) 的个人维护 fork，由 [obolicaca](https://github.com/obolicaca) 独立修改与发版，与上游作者无从属关系。感谢原作者创作并开源了 Cebian，原项目出处：<https://github.com/maotoumao/Cebian>。

---

## 🚀 本分支最新更新

**v1.12.3+**（2026-12-20）· [Release 下载页](https://github.com/obolicaca/Cebian/releases/latest)

1. **VFS 预览态页内编辑与实时 Markdown 渲染** — HTML / Markdown / CSV 预览直接点击编辑并自动保存；`.md` 预览支持标题、列表、任务复选框、引用、分割线、代码块与行内格式的实时语法渲染、中文输入法兼容、点击任意块间空白/文末自由新起行，并修复失焦重复追加问题；同步加固 HTML 沙箱编辑（元素选取隔离与切视图防抖刷盘）、CSV 多行与输入法回车保护、JSON/YAML 划词防误跳源码。
2. **VFS 划词工具条、元素选取与侧边栏截图** — VFS 内容区支持完整划词动作与收藏来源记录，侧边栏 `@` 引用 VFS 文件直带正文，支持在 VFS 页（含 HTML 沙箱内）元素指针选取与区域截图。
3. **Shell / 工具卡片视觉重构** — 折叠态统一收束为极简单行命令/工具栏；展开态将产物文件、溢写日志与全部变更文件整合进统一「文件」分区（产物置顶卡片带下载，撤销按钮对齐分区标题右侧），信息层级更清爽。
4. **Magpie 思考档位全自动发现与适配** — 支持自定义 Magpie 地址、全协议与后台冷启动同步，按端点隔离缓存 `/v1/models` 声明的 `reasoning_levels`（含 `none`、稀疏档位、`xhigh`/`max`/`ultra` 与显式空数组 `[]`）并自动夹取；上游模型未开通（`product is not activated`）时给出清晰可读提示。
5. **窄窗与跨平台交互修复** — 修复窄窗口下划词工具条与结果卡片溢出视口、以及 Windows Vivaldi 下 `Shift+Enter` / `Ctrl+Enter` 误触发发送的问题。

完整双语更新日志见 [CHANGELOG.md](./CHANGELOG.md)。

---

## 📥 下载与安装

最新版本：**v1.12.3** · [全部 Release](https://github.com/obolicaca/Cebian/releases)

| 浏览器 | 安装包 |
| :-- | :-- |
| Chrome / Edge | [cebian-1.12.3-chrome.zip](https://github.com/obolicaca/Cebian/releases/download/v1.12.3/cebian-1.12.3-chrome.zip) |
| Firefox | [cebian-1.12.3-firefox.zip](https://github.com/obolicaca/Cebian/releases/download/v1.12.3/cebian-1.12.3-firefox.zip) |

安装步骤（加载已解压的扩展）：

1. 下载对应浏览器的 zip 并解压到一个固定文件夹。
2. 打开扩展管理页：Chrome 输入 `chrome://extensions`，Edge 输入 `edge://extensions`。
3. 打开右上角「开发者模式」，点击「加载已解压的扩展程序」，选择解压出来的文件夹。
4. Firefox：打开 `about:debugging#/runtime/this-firefox`，点击「临时载入附加组件」，选择解压目录中的 `manifest.json`（临时加载在浏览器重启后失效；需要持久安装请使用上游商店版）。

> 商店版本由上游作者发布（见顶部「上游官方商店版」徽章），更新节奏与本 fork 的 Release 不同。

---

## 🗓️ 历史更新

| 版本 | 日期 | 摘要 | 链接 |
| :-- | :-- | :-- | :-- |
| **v1.12.3** | 2026-12-20 | VFS 预览编辑与实时 Markdown 渲染、Shell 卡片重构、Magpie 思考档位自动适配与划词/换行修复 | [Release](https://github.com/obolicaca/Cebian/releases/tag/v1.12.3) |
| v1.12.2 | 2026-12-19 | 虚拟 Shell 沙箱、1–3 栏侧边栏、6 套新主题与审批规则统一 | [Release](https://github.com/obolicaca/Cebian/releases/tag/v1.12.2) |
| v1.12.1 | 2026-12-12 | MCP 配置导入与片段收藏（上游发布） | [Release](https://github.com/obolicaca/Cebian/releases/tag/v1.12.1) |
| v1.12.0 | 2026-12-11 | MCP 连接管理、追问建议与会话网页（上游发布） | [Release](https://github.com/obolicaca/Cebian/releases/tag/v1.12.0) |
| v1.11.0 | 2026-12-06 | 自动任务、办公文档读写与压缩包导入（上游发布） | [Release](https://github.com/obolicaca/Cebian/releases/tag/v1.11.0) |

更早的版本见 [CHANGELOG.md](./CHANGELOG.md)。

---

## 🛠️ 开发

### 环境要求

| 依赖 | 版本 |
| :--: | :--: |
| Node.js | >= 22.19.0 |
| pnpm | 10.22.0（以 `package.json` 的 `packageManager` 为准） |

### 快速开始

```bash
# 克隆本仓库
git clone https://github.com/obolicaca/Cebian.git
cd Cebian

# 安装依赖
pnpm install

# Chrome 开发模式
pnpm run dev

# Firefox 开发模式
pnpm run dev:firefox
```

开发模式启动后，浏览器会自动加载 `.output/chrome-mv3/`（或 Firefox 对应目录）下的未打包扩展，也可以在浏览器扩展管理页手动加载。

### 常用命令

| 命令 | 说明 |
| :-- | :-- |
| `pnpm run dev` | Chrome 开发模式 |
| `pnpm run dev:firefox` | Firefox 开发模式 |
| `pnpm run check` | 类型检查 + i18n lint + 单元测试（pre-commit 也会跑） |
| `pnpm run build` | 生产构建 |
| `pnpm run zip` | 打包扩展 zip |

---

## 🙏 原作者与致谢

> 以下使用约定来自原作者 [maotoumao](https://github.com/maotoumao)（一只猫头猫），原项目：<https://github.com/maotoumao/Cebian>。

> [!IMPORTANT]
> **项目使用约定**
>
> 本项目基于 [AGPL-3.0](./LICENSE) 协议开源，使用时请遵守开源协议。另外希望你在使用代码时已经了解以下说明：
>
> 1. 二次分发、打包请**保留代码出处**：<https://github.com/maotoumao/Cebian>
> 2. 如果希望闭源 / 商用，请通过 GitHub 联系作者获取商业授权
> 3. 如果开源协议变更，将在此仓库更新，不另行通知

---

## 📄 开源协议

本项目基于 **GNU Affero General Public License v3.0 only**（AGPL-3.0-only）开源，完整文本见 [LICENSE](./LICENSE)。

简单说：

- 你可以自由使用本软件
- 如果你**修改并分发** Cebian —— 包括**以网络服务形式对外提供** —— 你必须以同样的 AGPL-3.0 协议开源你修改的全部代码
- 如果你的使用场景无法满足 AGPL-3.0，可以通过 GitHub 联系作者
