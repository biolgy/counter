---
kind: upgrade-guide
description: Counter stops automatically importing browser-only CLI commands and quota settings.
---

# Counter model settings

English | [中文](guide.zh.md)

## Change

Older clients copied `counter.model-hub.extras.v3` from browser storage when the host configuration was empty. Counter now requires an explicit import. Existing host data in `$DSH_HOME/counter-model-hub.json` takes priority.

## Migration

1. Open Settings → Models on a writable host in the browser profile that stored the commands.
2. If the host has no CLI sources or quota settings, select **Import CLI commands and quotas from this browser** only if you trust those commands. If the host already has settings, add missing sources individually.
3. Reopen Models and verify the expected CLI sources and quota settings. If saving fails, retry or cancel to reload the host data.
