---
description: "Counter model sources, sidebar quotas, conversation cards and project panels."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-settings-models

English | [中文](README.zh.md)

## Summary

The model hub joins the provider directory, settings and credential status. API and CLI sources share one list. The sidebar reads quota snapshots directly from the host.

In Counter, choosing a provider template starts a fresh API draft and clears the entered key and model selection. Bulk selection applies to filtered results. Refresh keeps selected IDs, including manually added models. A reasoning warning reflects explicit provider metadata.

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


Leave the key blank to keep an existing credential. Replacing only the key skips the settings write. Removal clears only a writable managed key matching the route identifier. Custom references remain intact.

[Import old browser settings explicitly](../../../docs/upgrade-guide/v0.3.0-rc.1/counter-model-hub/guide.md). Read-only deployments allow inspection and disable mutations and CLI detection.

<a id="understand-the-implementation"></a>
## Understand the implementation

Edits patch changed fields against the opening revision and preserve additional properties of retained models. Reopen the editor after a conflict. If the key fails after settings commit, retry writes only the key. If removal fails after key deletion, retry removes only the settings.

The hub adopts the confirmed CLI and quota settings returned by the host and signals a sidebar refresh. Retry an unconfirmed save or cancel to reload. Cards dispatch `settings.models.provider-card` by adapter namespace. Page extensions use `settings.models.footer`.

<a id="further-exploration"></a>
## Further Exploration

[Settings](../ui-settings/README.md) maintains the configuration view. The [Web application](../../bundle/web-app/README.md) provides CLI and quota services.

<a id="model-experience"></a>
## Model Experience

None, as this package registers client views without adding model input.

#### KV Cache effect

None. This package does not assemble model requests.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Creating API sources requires protocols declared by `llm-pi-ai`. Settings, credentials and quotas commit separately and cannot roll back together.

<a id="dev-note"></a>
### Dev Note

Run `pnpm run test:counter` to check the hub and host services.
