---
kind: upgrade-guide
description: Counter development opens Electron directly and uses an isolated default workspace.
---

# Counter desktop startup

English | [中文](guide.zh.md)

## Change

`dev:counter` launches Electron directly. Browser launch options and the native sign-in window are gone. Flow replaces the manual team toggle and shared task board. Existing team records remain separate from Flow tasks.

Installed builds use `app.counter.desktop` and the `counter://open` link. The embedded account usage and top-up windows have been removed. Development and installed builds have separate default data directories.

The legacy `dev:desktop` and `start:desktop` commands now use the Counter development directory. Setting `DSH_HOME` alone no longer selects desktop data. Counter launch scripts write canonical `COUNTER_HOME`, `COUNTER_WORKSPACE_ROOT`, `COUNTER_RUNTIME_HOME`, and `COUNTER_DESKTOP_USER_DATA_DIR` variables and keep `DSH_HOME` and `DSH_DESKTOP_USER_DATA_DIR` as legacy aliases; readers prefer the canonical variable when it is nonblank. Desktop windows, menus, local builds, installers, and the installed `dsh` command launcher use the Counter product identity and bundle names.

## Migration

1. Keep the same `COUNTER_HOME` to reuse existing Host data and registered workspaces. Fresh installations create `workspaces/default-workspace` there. Counter does not copy data from `~/.dsh` or a browser profile.
2. Run `pnpm run dev:counter` without browser flags. Use `pnpm run start:counter` after building. Replace `make web` and `make dev-web` with `make desktop` and `make dev-desktop`. Verify the workspace path.
3. Configure sources in Settings → Models. Review outstanding team tasks before switching and request delegation in the main conversation. Manage roles in Flow.
4. Update shortcuts to `counter://open`. Use the model center for provider quotas. Replace old packaging presets with the Counter application ID and your own update origins. Local builds need no release credentials. Standalone Host and CLI launches honor `COUNTER_RUNTIME_HOME` before the legacy `DSH_HOME` alias; Desktop sets it to `COUNTER_HOME/runtime` and its Electron profile to `COUNTER_HOME/desktop-data`.

The desktop Host upgrades `runtime/counter.db` to schema 12. Version 10 adds review evidence and a task lookup index. Version 11 records rule version pins. Version 12 stores explicit rule conflicts. Existing rules start with no declared conflicts. Before an upgrade the Host saves a separate `counter.db.bak-*` snapshot including committed WAL data. Reopening the current schema skips this backup. If migration fails, the Host rolls back all pending steps. Keep the backup until you have verified your projects. For a downgrade, use a copy of the pre-upgrade backup in a separate, stopped Counter profile. Changes made after the backup remain in the newer database.

Earlier acceptance events remain visible. To accept work flagged for review, use `atlas_query` with `task_lookup` and the task ID. Verify the current requirements, then send `review_task` through `project_apply_change` with the returned `reviewKey` and verification summary. Only explicitly eligible rules support version pinning. Supply the active `expectedVersion` and a reason to `exclude_task`. Legacy exclusions require a recorded reason and eligible bound version.

Use `conflictsWith` in `apply_constraint` to declare incompatible confirmed rule IDs. Omit to inherit or pass `[]` to clear. If both rules apply, inspect their versions in `task_lookup` and revise the rules or their scope before retrying.
