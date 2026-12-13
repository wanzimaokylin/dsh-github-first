# GitHub 优先开发助手（dsh-github-first）

一个 DeepSeek Harness（DSH）插件：收到技术开发类任务时，先去 GitHub 检索现成项目，再决定「直接复用 / 二次开发 / 自行实现」，并把结论与候选仓库如实记录。

- 平台：DeepSeek Harness 0.3.0-rc.1（`dsh.bundle.patch` 插件规范）
- 形态：纯 Node.js 插件，零第三方依赖，只读 GitHub 公共 REST API
- 版本：1.0.0

## 它做什么

插件注册 5 个工具，并把一段流程提示词注入系统提示词：

| 工具 | 作用 |
| --- | --- |
| `github_first_search` | 根据任务生成多组检索词，搜索 GitHub 仓库，返回固定格式报告 |
| `github_first_inspect` | 核验单个仓库：README 节选、最近提交、依赖清单、许可证、已知风险 |
| `github_first_decide` | 记录路线结论（`reuse` / `fork` / `build`）与理由；配置不允许自动二开时返回 `blocked` |
| `github_first_config` | 读写配置、清空检索记录 |
| `github_first_history` | 查看最近的检索与决策记录 |

`github_first_search` 的返回状态是语义化的：

- `ok`：检索完成，且至少有一个候选通过相关性门槛；
- `empty`：检索完成，但没有候选覆盖足够多的关键词（**这才是「没有现成项目」**）；
- `unfinished`：网络不通、被限流、Token 失效等导致检索没完成，**不能**当成「没有现成项目」；
- `disabled`：用户关闭了自动搜索。

## 触发规则

系统提示词要求：开发软件、脚本、工具、网站、插件、自动化流程等技术任务先检索；普通聊天、翻译、润色、资料查询、解释概念不触发。

## 安装

### 方式一：已安装 DSH 内的插件管理器（推荐）

```text
plugin_manager(install_bundle, target="link:<本插件目录的绝对路径>")
```

安装后插件立即生效（无需重启），`application` 字段应为 `applied`。

### 方式二：手动登记

把本目录放到任意位置，然后在 profile 的 `package.json` 里加依赖并登记 bundle：

```json
{
  "dependencies": {
    "dsh-github-first": "link:<本插件目录的绝对路径>"
  },
  "dsh": {
    "profile": {
      "bundles": ["dsh-github-first"]
    }
  }
}
```

## 启用 / 停用 / 卸载

- 启用：`plugin_manager(set_bundle, target="dsh-github-first", enabled=true)`
- 停用：`plugin_manager(set_bundle, target="dsh-github-first", enabled=false)`
- 卸载：`plugin_manager(remove_bundle, target="dsh-github-first")`

修改插件源码后 **不会热更新**，需要停用再启用一次（`enabled=false` → `true`）。

## 配置

配置文件：`<DSH_HOME>/data/dsh-github-first/config.json`（Windows 下默认 `%USERPROFILE%\.dsh\data\dsh-github-first\config.json`；权限 0600，目录与文件均为用户私有）
记录文件：同目录下的 `history.jsonl`

用 `github_first_config` 读写，也可直接编辑 JSON（下次读取时生效）。支持字段：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 自动搜索总开关 |
| `token` | `""` | GitHub Token，可选，仅用于提高 API 限额 |
| `maxCandidates` | `5` | 候选展示数量（1~10） |
| `preferMaintained` | `true` | 是否偏好近期仍在维护的项目 |
| `allowAutoSecondaryDev` | `true` | 是否允许自动进入二次开发；关掉后 `fork` 会返回 `blocked` |
| `keepHistory` | `true` | 是否保留检索记录 |
| `minStars` | `0` | 最低 star 过滤 |
| `requestTimeoutMs` | `15000` | 单次请求超时（1000~60000） |
| `retries` | `2` | 网络错误重试次数（0~5） |

### Token 安全

- 优先级：配置项 `token` > 环境变量 `GITHUB_TOKEN` > `GH_TOKEN`。
- Token 只存在本地配置文件里，文件权限 0600；**不写入**日志、历史记录、工具输出或前端。
- 工具输出只显示掩码（如 `ghp_…abcd`）与来源（`config` / `env:GITHUB_TOKEN` / `none`）。
- 未配置 Token 时走匿名接口（每小时 60 次检索），限流时会返回重置时间。

## 四种场景的测试

```powershell
# 有 node 时
node test/run.mjs

# 没有独立 node 时，用 DSH 自带的 Electron 运行时
$env:ELECTRON_RUN_AS_NODE='1'
& '<DSH 安装目录>\DeepSeek Harness.exe' test/run.mjs
```

测试使用伪造的 `fetch` 与临时 profile 目录，不访问网络、不写真实配置。覆盖：

1. **找到成品**：相关仓库命中 → `reuse`；
2. **可二开项目**：部分命中 + `preferMaintained` → `fork`（含 `allowAutoSecondaryDev=false` 时的 `blocked`）；
3. **无合适项目**：搜索结果全是清单仓库/不相关 → `empty` → `build`；
4. **GitHub 无法访问**：所有请求网络失败 → `unfinished`，且提示「不能判断为没有成品」；
5. **附加：API 限流** → `unfinished`，附重置时间；
6. **配置读写与记录**：Token 掩码、历史写入、清空历史。

实际输出见交付说明。

## 已知限制

- 搜索相关性依赖关键词质量：任务描述太短时可能只命中泛词，工具会返回 `empty` 并建议补充更具体的英文关键词。
- 匿名 API 限额很低（10 次/分钟、60 次/小时），高频使用建议配置 Token。
- `github_first_inspect` 只读 README 前 8KB 与依赖清单，不做代码级安全审计；来源不明的代码、安装脚本仍需人工确认后再执行。
- 不自动执行任何克隆、安装或构建命令。
- 许可证以 GitHub API 字段为准，部分仓库会显示「未标注」。

## 提交到 dsh-market（社区目录）

`dsh-market`、`awesome-dsh-plugin.com` 和 DSH 官方「发现」共用同一份目录数据，所以只需要向
[awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 提一个 PR：

```powershell
# 1. 先看发布计划（不发请求）
$env:GITHUB_TOKEN='ghp_xxx'
$env:ELECTRON_RUN_AS_NODE='1'
& '<DSH 安装目录>\DeepSeek Harness.exe' publish/publish-to-dsh-market.mjs --dry-run

# 2. 正式发布
& '<DSH 安装目录>\DeepSeek Harness.exe' publish/publish-to-dsh-market.mjs
```

脚本会：创建公开仓库 → 上传文件 → 设置 `dsh-plugin` topic → fork 目录仓库 →
写入 `data/plugins/<owner>__dsh-github-first.yml` → 提 PR。Token 只经环境变量传入，
不写任何文件；需要 `Contents`、`Administration`、`Pull requests` 的写权限。
