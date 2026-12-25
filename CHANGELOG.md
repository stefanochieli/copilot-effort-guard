# Changelog

## [0.22.1] — 2026-12-25

### Correzioni

- deliver the advice after a failed tool and publish with Trusted Publishing (#128)

## [0.22.0] — 2026-12-23

### Novità

- fairer calm advice and quality, table by agent, payload capture that expires (#126)

## [0.21.0] — 2026-12-22

### Novità

- parity with the VS Code extension (#124)

### Correzioni

- local-day history, probes after cd, install typo (#123)

## [0.20.12] — 2026-12-22

### Correzioni

- findings of the v0.20.11 review (#121)

## [0.20.11] — 2026-12-21

### Novità

- update the per-user hooks automatically (#119)

## [0.20.10] — 2026-12-16

### Sicurezza

- Hook cloud: download per SHA del commit con verifica sha256 dell archivio, cache privata 700 verificata, stato nella cache (niente /tmp). Il workflow release allega effort-guard-cloud-hooks.json. Dopo l aggiornamento, nei progetti BipxTech rilanciare autorun-check --trust.

## [0.20.9] — 2026-12-15

### Novità

- add gap_min column and human-gate tests (#115)

### Altro

- chore(deps): Bump gradle-wrapper from 9.9.3 to 9.9.4 in /intellij-plugin (#114)

## [0.20.8] — 2026-12-14

### Correzioni

- lane 'last hook' counts the queue worktree sessions (#112)

## [0.20.7] — 2026-12-09

### Correzioni

- close agent-window turns on the VS Code stop, forgive plan check scripts, name pauses in the panel (#110)

### Altro

- chore(deps): Bump org.jetbrains.kotlin.jvm in /intellij-plugin (#109)

## [0.20.6] — 2026-12-07

### Altro

- chore(deps): Bump the github-actions group across 1 directory with 5 updates (#41)
- chore(deps): Bump org.junit.jupiter:junit-jupiter from 5.10.2 to 6.1.3 in /intellij-plugin (#73)
- chore(deps): Bump org.jetbrains.intellij.platform from 2.5.0 to 2.20.1 in /intellij-plugin (#71)
- chore(deps): Bump gradle-wrapper from 8.14.3 to 9.9.3 in /intellij-plugin (#95)

## [0.20.5] — 2026-12-05

### Correzioni

- turn rows written at agentStop with their own time; missing-path probes not errors (#106)

## [0.20.4] — 2026-12-04

### Correzioni

- rework from files and results only, session on gap rows, turn closed at sessionEnd (#104)

## [0.20.3] — 2026-12-04

### Correzioni

- queue rows without false rework/re-edits, test result from text, denied apart (#102)

## [0.20.2] — 2026-12-03

### Correzioni

- agent and plan from CHAIN_AGENT/CHAIN_PLAN, queue bookkeeping out of re-edits, missing reads apart (#100)

## [0.20.1] — 2026-12-03

### Correzioni

- log rows carry the session that ran the turn; rework and re-edits stay in one session (#98)

## [0.20.0] — 2026-12-02

### Novità

- Agent lane, queue worktree sessions and long pauses in the panel (#96)

## [0.19.0] — 2026-11-30

### Novità

- GitHub Copilot app sessions get their own App lane (#93)

## [0.18.0] — 2026-11-28

### Novità

- suggest the rerun of the failed tests only in the advice to the model
- actionable advice for the model, effort/model advice for the person

## [0.17.0] — 2026-11-24

### Novità

- Copilot sessions of the VS Code Chat panel count in the Chat lane (#88)

## [0.16.0] — 2026-11-23

### Novità

- --cloud install writes only the hook file and downloads the release in the sandbox (#86)

## [0.15.0] — 2026-11-23

### Novità

- support Copilot cloud agent; calm note for an empty Chat lane (#84)

## [0.14.1] — 2026-11-20

### Correzioni

- Flusso di release: workflow prepare-release, release-guard e release (come claude-effort-guard) al posto di release-please

## [0.14.0](https://github.com/stefanochieli/copilot-effort-guard/compare/v0.13.0...v0.14.0) (2026-11-19)


### Features

* **vscode:** command to enable the hooks for Copilot Chat ([14d7a87](https://github.com/stefanochieli/copilot-effort-guard/commit/14d7a87472a3797cfda6a896f67172ab5917b56f))
* **vscode:** enable the hooks for Copilot Chat from the extension ([4233002](https://github.com/stefanochieli/copilot-effort-guard/commit/4233002638fa016286f098cc9a06de3e7c12406e))


### Bug Fixes

* apply_patch re-edit detection and Chat hook guidance ([63371a7](https://github.com/stefanochieli/copilot-effort-guard/commit/63371a7c61bd759d4d7386aae20a5ce033c57a18))
* parse apply_patch string args for re-edit detection; hint when Chat hooks are not loaded ([4355cad](https://github.com/stefanochieli/copilot-effort-guard/commit/4355cad9fb3e67bcef8c2f6183858aab8c56cd32))

## [0.13.0](https://github.com/stefanochieli/copilot-effort-guard/compare/v0.12.1...v0.13.0) (2026-11-17)


### Features

* capture and copy the hook payload summary from the VS Code and IntelliJ panels ([#68](https://github.com/stefanochieli/copilot-effort-guard/issues/68)) ([68a0790](https://github.com/stefanochieli/copilot-effort-guard/commit/68a0790029e97809c41eac033ce0d4bf88ade47b))


### Bug Fixes

* review fixes for hooks and IDE extensions, per-channel history ([#67](https://github.com/stefanochieli/copilot-effort-guard/issues/67)) ([c1eb6c3](https://github.com/stefanochieli/copilot-effort-guard/commit/c1eb6c309326bb12978d88901b124814b64cbc00))

## [0.12.1](https://github.com/stefanochieli/copilot-effort-guard/compare/v0.12.0...v0.12.1) (2026-11-13)


### Bug Fixes

* stop counting pauses, benign tool errors and green-test turns as struggle ([#64](https://github.com/stefanochieli/copilot-effort-guard/issues/64)) ([d8c816e](https://github.com/stefanochieli/copilot-effort-guard/commit/d8c816e9196dddef2f34960e78349f705e09725a))

## [0.12.0](https://github.com/stefanochieli/copilot-effort-guard/compare/v0.11.1...v0.12.0) (2026-11-13)


### Features

* track Copilot Chat and Copilot CLI side by side in the same folder ([#61](https://github.com/stefanochieli/copilot-effort-guard/issues/61)) ([92a580d](https://github.com/stefanochieli/copilot-effort-guard/commit/92a580de9483bb649258c547ca7a1382ecd52d60))

## [0.11.1](https://github.com/stefanochieli/copilot-effort-guard/compare/v0.11.0...v0.11.1) (2026-11-13)


### Bug Fixes

* tell VS Code chat sessions from Copilot CLI sessions ([#58](https://github.com/stefanochieli/copilot-effort-guard/issues/58)) ([d1810a6](https://github.com/stefanochieli/copilot-effort-guard/commit/d1810a6d3b80a287a85b2d6861b363b80e375cc7))

## [0.11.0](https://github.com/stefanochieli/copilot-effort-guard/compare/v0.10.0...v0.11.0) (2026-11-12)


### Features

* result quality signals with votes in both extensions ([#55](https://github.com/stefanochieli/copilot-effort-guard/issues/55)) ([6763de6](https://github.com/stefanochieli/copilot-effort-guard/commit/6763de6b264b753d39de9568962e466a80ef6b16))

## [0.10.0](https://github.com/stefanochieli/copilot-effort-guard/compare/v0.9.0...v0.10.0) (2026-11-11)


### Features

* faster extensions, hook installer, per-project thresholds and history ([#52](https://github.com/stefanochieli/copilot-effort-guard/issues/52)) ([3670f4e](https://github.com/stefanochieli/copilot-effort-guard/commit/3670f4eb9a106a0026f1923618c4d499231cc042))

## [0.9.0](https://github.com/stefanochieli/copilot-effort-guard/compare/v0.8.0...v0.9.0) (2026-11-10)


### Features

* read exit codes, red-then-green turns, payloads summary ([#49](https://github.com/stefanochieli/copilot-effort-guard/issues/49)) ([adbd2e1](https://github.com/stefanochieli/copilot-effort-guard/commit/adbd2e1a0cebfce0157504b65aeafdfd85ca29d1))


### Bug Fixes

* harden state handling, duplicate hooks, errorOccurred and test detection ([#48](https://github.com/stefanochieli/copilot-effort-guard/issues/48)) ([504da67](https://github.com/stefanochieli/copilot-effort-guard/commit/504da67220ce30db81f8227fc39a6a0758fd0e15))

## [0.8.0](https://github.com/stefanochieli/copilot-effort-guard/compare/v0.7.0...v0.8.0) (2026-11-04)


### Features

* IntelliJ plugin and a clearer extension description ([#39](https://github.com/stefanochieli/copilot-effort-guard/issues/39)) ([e9de8a1](https://github.com/stefanochieli/copilot-effort-guard/commit/e9de8a1cd8bebe0cc33a6000be59ce00c53515e6))

## [0.7.0](https://github.com/stefanochieli/copilot-effort-guard/compare/v0.6.0...v0.7.0) (2026-11-03)


### Features

* reset after changing model/thinking and list sessions in the panel ([#36](https://github.com/stefanochieli/copilot-effort-guard/issues/36)) ([4391659](https://github.com/stefanochieli/copilot-effort-guard/commit/4391659f26c47c2225dd4fbb51f794cb0a080452))

## [0.6.0](https://github.com/stefanochieli/copilot-effort-guard/compare/v0.5.0...v0.6.0) (2026-11-03)


### Features

* tell the user to raise the thinking, upgrade the model or downgrade ([#33](https://github.com/stefanochieli/copilot-effort-guard/issues/33)) ([de8474b](https://github.com/stefanochieli/copilot-effort-guard/commit/de8474b37194f36b57f2a5da761dd26fd042b6b0))


### Bug Fixes

* add a proper icon to the VS Code extension ([#31](https://github.com/stefanochieli/copilot-effort-guard/issues/31)) ([2fd60b4](https://github.com/stefanochieli/copilot-effort-guard/commit/2fd60b4eba155b42aae1929eeb07b73295f63fab))

## [0.5.0](https://github.com/stefanochieli/copilot-effort-guard/compare/v0.4.0...v0.5.0) (2026-11-03)


### Features

* colour bar in the VS Code extension and in the CLI status/watch ([#28](https://github.com/stefanochieli/copilot-effort-guard/issues/28)) ([74e8a2e](https://github.com/stefanochieli/copilot-effort-guard/commit/74e8a2e47bb90354f3e234df44266230e0a8bfb3))

## [0.4.0](https://github.com/stefanochieli/copilot-effort-guard/compare/v0.3.0...v0.4.0) (2026-11-02)


### Features

* sync the extension version with releases and publish it to the Marketplace ([#25](https://github.com/stefanochieli/copilot-effort-guard/issues/25)) ([1f91731](https://github.com/stefanochieli/copilot-effort-guard/commit/1f9173146209cfd5933bdd22dd0b28ee8d716fd2))

## [0.3.0](https://github.com/stefanochieli/copilot-effort-guard/compare/v0.2.1...v0.3.0) (2026-11-02)


### Features

* suggest a lighter model after a long run of clean turns ([#22](https://github.com/stefanochieli/copilot-effort-guard/issues/22)) ([64a243e](https://github.com/stefanochieli/copilot-effort-guard/commit/64a243e7a1d2a9a06d5cf0ebf33ce59558c571ad))

## [0.2.1](https://github.com/stefanochieli/copilot-effort-guard/compare/v0.2.0...v0.2.1) (2026-11-02)


### Bug Fixes

* package the VS Code extension without extra vsce flags ([#19](https://github.com/stefanochieli/copilot-effort-guard/issues/19)) ([ca5fad6](https://github.com/stefanochieli/copilot-effort-guard/commit/ca5fad661b05cdabed21738cb490774619de3d19))

## [0.2.0](https://github.com/stefanochieli/copilot-effort-guard/compare/v0.1.2...v0.2.0) (2026-11-02)


### Features

* VS Code status bar extension and readable doctor report ([#15](https://github.com/stefanochieli/copilot-effort-guard/issues/15)) ([94492e6](https://github.com/stefanochieli/copilot-effort-guard/commit/94492e66f3a329d41fec26aaa3a988da06f4a66e))

## [0.1.2](https://github.com/stefanochieli/copilot-effort-guard/compare/v0.1.1...v0.1.2) (2026-10-19)


### Bug Fixes

* document the config.json fallback when doctor shows no hook calls ([#11](https://github.com/stefanochieli/copilot-effort-guard/issues/11)) ([864d3ea](https://github.com/stefanochieli/copilot-effort-guard/commit/864d3ea84e97c3d78b4f9379535c81a4120ed6e5))
