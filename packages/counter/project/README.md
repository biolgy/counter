---
description: "Counter project records, versioned assets and task context in SQLite."
kind: "package-reference"
---

# @counter/project

English | [中文](README.zh.md)

## Summary

Project storage maintains tasks, versioned assets, runs and context packs. Desktop packaging stages this private package from its compiled `lib` directory.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package


Read projects through `CounterProjectStore`. Call `close()` to release the SQLite connection.

Counter Host services resolve their data files through `COUNTER_ENV`, `resolveCounterRuntimeHome`, and `resolveCounterDataFilePath`. The canonical `COUNTER_RUNTIME_HOME` variable takes precedence over the legacy `DSH_HOME` alias; blank values are ignored, tilde forms expand against the user home, and an unset runtime home defaults to `~/.counter`. `resolveCounterDataFilePath` accepts only a direct child file name and rejects empty names, `.`, `..`, and path separators.

<a id="understand-the-implementation"></a>
## Understand the implementation

`buildContextPack` records the task revision, bound asset versions and additional references. Run records link to the task snapshot by pack ID.

<a id="further-exploration"></a>
## Further Exploration

[Flow delegation](../../bundle/web-app/src/counter-flow-delegation.ts) assembles a role assignment from the pack.

<a id="model-experience"></a>
## Model Experience

### Delegated context

#### What the model sees

The role receives the objective, acceptance criteria, `l1.constraints` and allowed write scope. The pack hash covers the deduplicated constraints used for delegation.

#### Token effect

Constraints and additional references increase input length. Recording a budget does not truncate the input.

#### KV Cache effect

A different task revision or pack ID changes the delegation message prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Older packs can lack constraints added after the original save. Historical records are unchanged.

<a id="dev-note"></a>
### Dev Note

Run `pnpm run test:counter` to check storage and delegation.
