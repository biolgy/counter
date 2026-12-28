<div align="center">

# Counter · Beta

**Better results. Lower cost. One workspace.**

Bring coding CLIs and model APIs into one desktop workspace. Pick up where you left off across chats and repositories.

**English** · [简体中文](README.zh.md) · [Download](https://github.com/biolgy/counter/releases) · [Run from source](#run-from-source) · [User guide](docs/user/index.md)

</div>

![Counter desktop with an app, a writable plugin repository and a read-only reference folder](docs/images/counter.png)

Would you pay your most expensive model to search an entire repository for one button?

Give a low-cost model the search, save deep reasoning for architecture decisions, and let a UI specialist draft the interface. **Describe the work once. The agent decides when to switch roles, explore a second approach, or delegate.** You stay in the same window.

## Flow · Pick the models. Let the agent run the handoffs.

A coding CLI can lead the conversation. In **Flow**, assign each role a CLI or API, a model, and a reasoning level where supported. Try DeepSeek for research, High for planning, and Medium for UI design. Several roles can share a model.

![Flow shows Main, Developer, Research, UI Designer and Atlas with the UI Designer model selected](docs/images/flow.png)

| Action | When it helps | What happens to context |
| --- | --- | --- |
| **Switch** | Planning gives way to design or implementation | The next role takes over in the same conversation. |
| **Fork** | Two approaches depend on the discussion so far | A child session branches from the current context with the same model and reasoning level. It explores independently and reports back. |
| **Subagent** | A focused investigation or review can run separately | A specialist gets a fresh context with the task and relevant background. Its findings come back to the main chat. |

**See who took over.** Here Main handed the conversation to UI Designer. The transition stays in the chat after a reload, even when the CLI handled compaction itself.

![Main switched to UI Designer on Gemini Helium Low and compacted context](docs/images/switch.png)

Changing only the role or reasoning level on the same provider and model keeps the conversation in place and preserves a reusable prefix. Actual KV cache hits depend on the provider. When the model or provider changes, Counter hands off the task automatically, compacting first when context length and integration support warrant it. Each CLI retains control of its own agent loop.

## Atlas · Start with the right lines of code

> Where does the sidebar fetch and display the remaining quota?

Give broad searches to a low-cost, read-only Atlas model. It searches repositories, checks symbols, and consults implementation records linked to Timeline. The main chat gets file paths, line ranges, and call relationships. It can read the relevant code while search logs and unrelated files stay in the research session.

![After switching to Research, the chat identifies the quota service, refresh method and routes](docs/images/research.png)

In Counter's own source, the investigation found [getSnapshots](packages/bundle/web-app/src/counter-quota-service.ts#L813) and [refreshAll](packages/bundle/web-app/src/counter-quota-service.ts#L849). For a display change, start at the [sidebar component](packages/client/ui-settings-models/src/client/CounterSidebarQuota.tsx#L295).

## Timeline · Start a new chat without explaining the project again

“Only show quota reported by the provider. Never infer it from token counts.” Confirm that decision once and keep it with the project.

![Timeline brings together constraints, progress, the next task and recent decisions](docs/images/timeline.png)

Timeline connects tasks, decisions, and implementation history. A new chat can resume unfinished work with the relevant constraints in context. Atlas can use the linked implementation records the next time someone asks where a feature lives. That means fewer handoff documents to maintain.

<details>
<summary>See the decision history behind this workspace</summary>

![Timeline records decisions about quota sources, visible switches and CLI sign-in](docs/images/history.png)

</details>

## UI Design · Point at the change before writing code

“Make the remaining quota the first number I see.” Click the number in the interactive draft and leave that note directly on it. Try the different states and confirm the version you want to build.

![An annotation attached to the remaining quota in an interactive usage panel draft](docs/images/design.png)

## Bring your subscriptions and API keys

Open **Settings → Models** to select an installed CLI or enter an API endpoint and key using a provider template. Fetch the available models from there. For another CLI, start with the [integration template](packages/bundle/web-app/src/cli-templates/TEMPLATE.example.json).

| Discover installed CLIs | Connect a model API |
| --- | --- |
| ![Antigravity, Codex and Claude Code detected locally](docs/images/cli.png) | ![OpenRouter API setup and model discovery](docs/images/api.png) |

<img align="right" width="262" src="docs/images/quota.png" alt="Antigravity CLI weekly and five-hour limits, reset times and refresh action">

### Check your quota before switching

Open the sidebar usage panel to check remaining quota and reset times by model group. Refresh on demand or configure an optional quota query for an API source.

Available fields and reporting windows depend on the provider and integration.

<br clear="right">

## Work across repositories with separate permissions

Keep the app, its plugins, and a reference repository in one workspace. Mention `@app`, `@plugins`, or `@docs` to narrow the scope. The agent sees the access level for each folder. **New attachments allow edits by default.** Set reference folders to read-only.

<p align="center"><img width="540" src="docs/images/workspace.png" alt="Writable plugins and read-only reference code in one workspace"></p>

## Download

Open the newest **Beta** in this repository’s [**Releases**](https://github.com/biolgy/counter/releases) and expand **Assets**. Choose the installer for your system. GitHub’s Source code archives contain only the source files.

| System | Filename ending | Installation |
| --- | --- | --- |
| Windows x64 | `win-x64-unsigned.exe` | Run the installer |
| Mac · Apple Silicon | `mac-arm64-unsigned.dmg` | Open the disk image and drag Counter into Applications |
| Mac · Intel | `mac-x64-unsigned.dmg` | Open the disk image and drag Counter into Applications |

Beta installers lack a publisher signature and Apple notarization. Your system may show a security warning. Check the download against `SHA256SUMS.txt` from the same release before installing.

## Run from source

From the repository root, use Node.js 24.22.3 or a later 24.x release and pnpm 11.28.5.

```sh
pnpm install
pnpm run dev:desktop
```

Add a source in **Settings → Models**, create a workspace, and choose models for Main and Atlas in **Flow**. Try asking “Where does sign-in start in this project? Find the code without editing it.”

Screenshots come from the Counter desktop beta. Tasks, decisions, and amounts in the design draft are demo data. The quota popover shows a live CLI query. Features vary by integration.

## Credits and license

Counter is an independently maintained derivative of [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). It builds on the upstream Cordis architecture, agent loop, plugin system, and session infrastructure. Counter adds its desktop workspace, CLI and API integrations, Flow, Atlas, Timeline, and UI Design. It is unaffiliated with DeepSeek's official releases.

[MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
