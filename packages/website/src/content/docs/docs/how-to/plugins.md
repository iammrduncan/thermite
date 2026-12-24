---
title: Check installed plugins
description: Find out which extensions are available on this Control and which are enabled.
---

Open **Setup → Plugins** on your Control. The [public directory](/plugins/) describes possible extensions. Your installation determines which ones you can use.

## Check the status

1. Look for the extension under **Installed plugins**. Check whether it is enabled.
2. If it is missing, look under **Available bundled plugins**. Check its version and requirements before installing.
3. If the extension requires a paid plan, [compare plans](/pricing/) and confirm availability with sales.

## Verify a change

Enable the installed extension in Setup. Reopen the feature it adds. For example, a theme should appear under **Setup → Appearance**. If you cannot see it, confirm you are connected to the same Control and have the required permissions.

From the CLI, `thermite plugins list` reads the [installed plugin list](/api/plugins/list/). For actions provided by enabled plugins, check the live `/v1/catalog.json` on your Control.
