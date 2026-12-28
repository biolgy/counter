---
description: "Counter client components and Design preview runtime."
kind: "package-reference"
---

# @counter/ui

English | [中文](README.zh.md)

## Summary

Counter desktop and Design previews share shadcn/ui controls and AI Elements.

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


Import components from `@counter/ui/client`. The model hub uses Select for protocols, Checkbox for model selection, Textarea for quota scripts and AlertDialog for deletion.

<a id="understand-the-implementation"></a>
## Understand the implementation

The desktop and isolated previews share [primitives.ts](src/client/primitives.ts). Importing components from `@counter/ui/client` activates the Counter theme in a design. Chat cards, Timeline, the active design and its comparison follow the desktop theme. The sandbox excludes plugin registration and showcase samples.

Tailwind scans this package and the settings contributors listed in counter-ui.css. The desktop shortcut reference uses [shadcn/ui Kbd and KbdGroup](https://ui.shadcn.com/docs/components/radix/kbd) from the new-york-v4 registry, with local imports and typed keyboard attributes. Shared styles use Counter color variables and respect reduced motion. The standard build also emits `@counter/ui/sandbox-runtime` for Design previews. The macOS title bar uses the shared Button and PanelLeft icon. The desktop runtime includes the compiled private package and its Design sandbox.

<a id="further-exploration"></a>
## Further Exploration

[Model settings](../ui-settings-models/README.md) owns configuration and credential state. The [Web application](../../bundle/web-app/README.md) assembles previews.

<a id="model-experience"></a>
## Model Experience

### Client components

#### What the model sees

Components from `@counter/ui/client` render in the browser and contribute no model messages.

#### Token effect

Rendering consumes no model tokens.

#### KV Cache effect

None. This package does not assemble model requests.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The Design sandbox exposes a subset of icons and limited motion support.

<a id="dev-note"></a>
### Dev Note

Run `pnpm run build` to check the client and preview artifacts.

The Host reads the compiled Design sandbox as text. React, Radix and styling libraries are browser build inputs, so desktop installation only needs the compiled assets.
