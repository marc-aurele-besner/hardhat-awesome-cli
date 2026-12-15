---
"hardhat-awesome-cli": patch
---

Fix the interactive menus, which could not be opened at all. `inquirer` v14 removed the `list` prompt (v15 and v16 keep it removed), so every `type: 'list'` question under `src/menus/` threw `UnknownPromptTypeError` and the top-level menu never rendered.

All 20 call sites across 9 files now use the `select` prompt, which is the direct replacement: it resolves with the choice's `value` (or its `name` for a plain string choice) — the same scalar the old `list` prompt returned — so no answer handling had to change.

- `src/menus/customCommands.ts` (4) — the command manager, the `{ name, value }` "Command kind" question and its `default`, the remove picker and the run picker.
- `src/menus/mockContracts.ts` (4) — the contract picker and the deployment / test / Foundry switches.
- `src/menus/verifyContract.ts` (4) — the network, source, address-book and constructor-arguments pickers.
- `src/menus/moreSettings.ts` (2) — the "More settings" and workflow pickers.
- `src/menus/plugins.ts` (2) — the plugin install and uninstall pickers.
- `src/menus/fileSelector.ts` (1) — the file browser.
- `src/menus/mainMenu.ts` (1) — the top-level menu.
- `src/menus/network.ts` (1) — the network picker.
- `src/menus/settings.ts` (1) — the settings picker.
