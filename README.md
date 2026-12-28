<div align="center">

# Counter · Beta

**Better results. Lower cost. One workspace.**

Counter is an open-source AI coding app for macOS and Windows. Bring coding CLIs and model APIs into one desktop workspace. Pick up where you left off across chats and repositories.

**English** · [简体中文](README.zh.md) · [Download](https://github.com/biolgy/counter/releases) · [Quick start](#quick-start) · [Run from source](#run-from-source) · [User guide](docs/user/index.md)

</div>

You pay for a coding CLI and have access to a cheaper API. Getting one model to plan and another to implement often means switching windows, copying file paths, and explaining the same decision twice.

**Keep one conversation from planning through review.** Choose the models you have. The agent can work directly, switch roles, or branch out when parallel work pays off. Come back in a new chat with your project decisions intact.

![Counter desktop with an app, a writable plugin repository and a read-only reference folder](docs/images/counter.png)

## Why start with one conversation?

Five concurrent agents can reduce waiting time. They can also mean five briefings, repeated searches, and a stack of reports for the lead model to reconcile. Planning, design, and implementation often depend on one another. Let the conversation move through those stages in sequence.

```mermaid
flowchart LR
    A["Plan · High"] -->|Switch| B["Design · Medium"]
    B -->|Switch| C["Build · Helium"]
    C -->|Switch| D["Review · High"]
```

For a small edit in a known file, working directly often wins. Open an extra session when isolation or parallelism earns its keep. This is an example configuration. The model decides which actions to take.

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

### Explore a second approach without repeating the investigation

```mermaid
flowchart LR
    A["Shared code and discussion"] --> B["Main · implement"]
    A --> C["Fork · try an alternative"]
    C -->|findings| B
```

A Fork is a child task with `fork: true`. It keeps the parent's model and reasoning level and can use a native session branch where supported. Git worktrees can isolate parallel edits. A shared prefix gives the provider a chance to reuse KV cache. Each branch still pays for new reasoning and output.

For an independent review, give a Subagent the diff scope and acceptance criteria. It can work with the Reviewer model without inheriting the entire design discussion.

## Atlas · Start with the right lines of code

> Where does the sidebar fetch and display the remaining quota?

Give broad searches to a low-cost, read-only Atlas model. It searches repositories, checks symbols, and consults implementation records linked to Timeline. The main chat gets file paths, line ranges, and call relationships. It can read the relevant code while search logs and unrelated files stay in the research session.

![After switching to Research, the chat identifies the quota service, refresh method and routes](docs/images/research.png)

In Counter's own source, the investigation found [getSnapshots](packages/bundle/web-app/src/counter-quota-service.ts#L813) and [refreshAll](packages/bundle/web-app/src/counter-quota-service.ts#L849). For a display change, start at the [sidebar component](packages/client/ui-settings-models/src/client/CounterSidebarQuota.tsx#L295).

```mermaid
flowchart LR
    A["Main asks"] --> B["Atlas searches separately"]
    B --> C["Paths, symbols, lines"]
    C --> D["Main reads selected code"]
```

<details>
<summary>Cost model · When does delegation pay off?</summary>

Assume a direct search processes S search tokens, Atlas returns I index tokens, and both paths ultimately read the same target code. Let Pₘ and Pₐ be average per-token costs for Main and Atlas, and H the extra setup and handoff cost. Offloading saves money when

**S × (Pₘ − Pₐ) > I × Pₘ + H**

The same trade-off applies to Switch. Savings over a stage must outweigh compaction, handoff, and potential rework. If you know the file and line, read them directly. Atlas can reduce work in the expensive chat even when total tokens across models increase.

This simplified model assumes comparable search work. Input and output pricing, cache hits, subscription limits, and retries all matter. We have no measured savings percentage for the beta.

</details>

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

### Updating Counter

In an installed build, open **Settings → General → Updates** and choose Beta or Stable. Checks are automatic by default. Start the download and Counter verifies the release signature and file hash. Finish running tasks before confirming installation. On Mac, launch from Applications. The ZIP is for the updater. If the OS blocks replacement or your build lacks an updater, install the full release manually.

## Quick start

1. **Import a model first.** In Settings → Models, select a signed-in CLI and its models, or enter an API endpoint and key, fetch models, and save. One source is enough.
2. **Create a workspace.** Choose the primary repository, attach related folders, and mark reference code read-only.
3. **Configure Flow.** Select a role and pick its source and model on the right. Start with Main, then assign a low-cost model to Atlas. Developer and Research can inherit Main. Give UI Designer a visual specialist if you have one. Reasoning controls depend on the source.
4. **Adjust responsibilities in the Main chat.** Try “Keep the existing roles. Add a Reviewer to check changes against Timeline constraints. Let Research investigate and Developer implement.” Inspect Flow and bind an imported model to the new role. Main can also restore a previous division of work.

**Try a task you can verify**

> Find the code that displays a failed sign-in error. Ask Atlas if the scope is unclear. Give me files, line numbers, and the trigger condition. No edits yet.

Follow the links to check the implementation. Confirm a constraint in Timeline and continue the task in a fresh chat. Check whether the next change follows it.

## Architecture and evidence

API models use the Harness agent loop. Each CLI owns its native loop. Counter projects the session, tool activity, and results into the desktop and exposes collaboration tools via MCP. Image support, native forks, compaction, and quota reporting vary across adapters.

[Flow](packages/bundle/web-app/src/counter-flow-tools.ts) · [Switch](packages/bundle/web-app/src/counter-role-handoff.ts) · [Fork & Subagent](packages/bundle/web-app/src/counter-subagent-v3.ts) · [CLI bridge](packages/bundle/web-app/src/counter-cli-hub.ts) · [Timeline & Atlas](packages/counter/project/src/store.ts) · [Updater](apps/desktop/src/updater/service.ts) · [Release guide](docs/releasing.md)

## Run from source

From the repository root, use Node.js 24.22.3 or a later 24.x release and pnpm 11.28.5.

```sh
pnpm install
pnpm run dev:desktop
```


Screenshots come from the Counter desktop beta. Tasks, decisions, and amounts in the design draft are demo data. The quota popover shows a live CLI query. Features vary by integration.

## Credits and license

Counter is an independently maintained derivative of [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). It builds on the upstream Cordis architecture, agent loop, plugin system, and session infrastructure. Counter adds its desktop workspace, CLI and API integrations, Flow, Atlas, Timeline, and UI Design. It is unaffiliated with DeepSeek's official releases.

[MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
