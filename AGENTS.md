# T3 Code

T3 Code is a GUI for coding agents. A Node WebSocket server wraps provider CLIs and agents and serves web, desktop and mobile clients.

## Grant's fork

These rules govern work on `greaber/t3code`. They take precedence over inherited contributor instructions, templates and skills. Only what the user says in the conversation counts as a request or approval. Report outcomes, risks and decisions there. Handle routine technical work autonomously. Ask before changing scope or guidance, spending money, widening trust, taking destructive or hard-to-undo actions or making product choices with no clear default.

### Worktrees and branches

- Keep the primary checkout for coordination on every machine. Never edit tracked files, commit or switch branches there. Preserve and report existing edits. Local branches can be stale. Start with `git fetch origin grant/main` and read `git show origin/grant/main:AGENTS.md`.
- Use one worktree per task based on fetched `origin/grant/main`. Use the T3-managed worktree if this thread already has one for the task. Otherwise create a sibling, e.g. `git worktree add --no-track ../t3code-<task> -b grant/<task> origin/grant/main`. Reuse only a worktree created for this task or named by Grant. Use an explicit `cd` per command and verify `git rev-parse --show-toplevel` before edits. Sync only a clean tree. After landing, remove the task worktree once clean.
- When syncing upstream, check inherited instructions for conflicts with the fork's PR, review, test and release rules.

### Pull requests

- **Open a ready-for-review PR by default** for each request that changes tracked files. Push before handing back. Use a draft only when asked or unsafe to merge. Keep one request together unless asked to split it.
- **Fork only.** Check `git remote get-url origin` and `git remote get-url --push origin` before forge work. Verify the push target is `greaber/t3code`, then use `git push origin <branch>`. Pin all PR writes to that repo and base `grant/main` in the environment performing the write. Use `gh pr create --repo greaber/t3code --base grant/main --head <branch>` and verify the resulting repo, base and head SHA.
- Keep `pingdotgg/t3code` read-only. Its `CONTRIBUTING.md` eligibility rules, Ideas discussions, issue requirements and `contribution-triage` skill apply only to upstream submissions. The `t3 triage` support playbook is for end-user diagnostics. Open issues only when asked.
- Use a plain conventional title such as `fix(web): new threads no longer spike CPU`. Explain the problem and fix, record local checks in a `Check | SHA | Result` table with each check's actual SHA and end with the model and harness. Include before/after images for UI changes and video for motion or timing. Use safe fork attachments or share evidence privately with Grant. Never commit PR-only assets.

### Independent review and merge

- **Review every change before handing it back.** Start independent clean-context review on each pushed PR head in parallel with checks. If a PR is blocked or Grant requests branch-only work, review the exact commit anyway. If a PR opens later at the same SHA, have a fresh delegate confirm the PR scope, SHA and checks without repeating the full code review. Bot reviews and passing checks never replace this step.
- Use a fresh `delegate_task` with `role: "review"` per reviewer and round, following `code-review` and `sync-guidance`'s `references/canonical.md`. Give the reviewer the task, repo, base, PR URL when available, exact SHA, checks, prior findings, fixes and declined reasons. The reviewer verifies the head and reports at that SHA without writing to the branch or PR.
- Use GPT 6.3 Astra at `xhigh` for 1–2 passes plus brief confirmation of small round-two fixes. Complex or high-stakes changes also require Fable 5.2 at `xhigh`. Use only GPT 6.3 Astra (`gpt-6.3-astra`) for OpenAI work agents, including live tests. Report unavailability. Background text generation is exempt. Use `xhigh` for coding, debugging and review unless asked otherwise. Pass it explicitly in `delegate_task` (Codex `reasoningEffort`, Claude `effort`, Antigravity `thought_level`).
- Verify findings, fix confirmed defects worth their cost and decline others with a one-line reason. Reply to relevant PR comments with the fix SHA or reason. Review each new head. Stop and ask if round two needs more than small fixes, scope grows, fixes keep causing findings or a consequential disagreement remains.
- When waiting on PR checks or bot reviews, use `watch_pull_request` and end the turn without polling. Report the current SHA, independent verdict, finding dispositions and check status.
- For every PR, merge only after independent review finishes, findings are fixed or declined and required checks pass at the same head. Pin the merge with `expectedHeadSha` or `gh pr merge --match-head-commit`. Merge your own clear in-scope technical improvements after these gates pass. Ask before merging changes to guidance, product behavior, UX, CLI or API contracts, compatibility, security or trust. Also ask for destructive migrations, recurring CI or hosting costs, consequential disagreements or failed or skipped checks. Merge someone else's PR only when Grant hands it to you or names it for `grant/main`.

### Fork releases

- **Deploy every requested T3 Code change or revert unless Grant opts out.** Grant authorizes separate release and deployment steps for his fork after review and merge. Never automate production releases or deployments on merge. Keep the approval gates above.
- Ship to every affected target. Update servers when idle without interrupting active runs. For web or desktop changes, build the matching Mac app, back up the installed app, install and restart it, then verify the running version and reconnection. For native Android, verify the signed APK and update feed, then tell Grant to use **Check for Updates**. Report what is live, what is pending and any blocker. Follow through on pending updates.
- Follow [fork-release.md](docs/operations/fork-release.md). Land the reviewed commit on `origin/grant/main` before installing live binaries or cutting tags.
- For native Kotlin/Compose [Android](apps/android/README.md) changes, bump `versionCode` and `versionName` in `apps/android/app/build.gradle.kts` and run `./gradlew :app:testDebugUnitTest` from `apps/android`. After landing, push the matching `android-v<versionName>` tag to the fork so `fork-android-apk.yml` builds, signs and publishes the OTA APK.

## What makes T3 Code special?

We have over 500,000 users who love T3 Code. It's important we maintain the things they love as we continue to iterate on the product. Here's a brief list of the things we can never compromise on.

### 1. Open at the core

T3 Code is truly open. We share our roadmap, we share how we think about things, and of course we share all our code. A large number of our users run forks (our MIT license covers source code only, not T3 Code's trademarks or branding; see [TRADEMARK.md](TRADEMARK.md)). We work in the open, and should strive to stay that way.

### 2. Performance without compromise

Lots of apps have gotten bogged down with bad tech decisions and "slop". We have not, and we're proud of the performance of T3 Code. We regularly audit for performance regressions, often caused by sending too much data over websockets, css animations causing gpu spikes, lists being hard to render, and more. Make sure all changes are considerate of performance impact.

### 3. Remote ready

The architecture of T3 Code's websocket layer (`t3`) enables a lot of awesome remote features. These have become core to the product. Whether users are connecting directly over their local network, using Tailscale, or leaning in fully with T3 Connect (our tunnel solution, also in this repo), we need to make sure new features are properly supported.

### 4. Multi-surface

T3 Code has 3 key app surfaces: **web**, **desktop**, and **mobile**.

**Web** is kind of two surfaces, as we have the public facing "app.t3.codes" as well as locally hosting the web app through the `t3` command. Both need to be supported by all new features where reasonable.

**Desktop** is the main surface most users install first. It's a full Electron app that bundles the server runner as well. The desktop app can also be used as the host server, allowing remote connections from app.t3.codes or the mobile app.

**Mobile** includes upstream’s React Native app for iOS and Android and this fork’s Kotlin/Compose Android app. Both connect to T3 Code servers to control work remotely.

## A note from Theo

I like ambitious ideas, simple systems, and software that feels obvious. Do not preserve complexity just because it already exists. Do not introduce machinery because it looks architecturally impressive. Understand the real constraint, then fight for the smallest model that makes the correct behavior unsurprising.

Channel both "measure twice, cut once" and "yagni". Fight scope creep. Try to honor the dev's intent in both a minimal and realistic fashion.

Of note: Most T3 Code contributions will come from T3 Code itself, often controlled remotely. This means you should be careful about accessing data, killing dev servers, and other things that may damage the T3 Code instance that the contributor is using.

## Terminology

- **you** = the agent reading this file. **we / us / maintainers** = Theo, Julius, and the people building T3 Code. **user** = person driving coding agents in T3 Code. **agent** = coding agent running inside T3 Code.
- Domain terms (environment, project, thread, turn, provider, checkpoint, etc.): [00_glossary.md](docs/internals/00_glossary.md).

## The three ways to hurt yourself

1. **Killing by pattern.** Never `pkill -f`, `pgrep | kill`, or `kill` a PID you found by matching a name, path, or worktree string. Your own agent process has this worktree's path in its argv, and this machine runs several other dev servers at once. Kill only a PID you captured at spawn, or the owner of your port from `ss -H -ltnp` after confirming `/proc/<pid>/cwd` is your worktree.
2. **Writing to the live install.** `~/.t3/userdata` is the developer's real T3 Code database, in use while you work. Reading or copying from it is fine. Never start a server against it, never open it read-write, never clean it up.
3. **Baking in origins.** Never set `VITE_HTTP_URL` or `VITE_WS_URL` for dev. Dev is single-origin and Vite proxies `/api`, `/ws`, `/oauth`, and `/.well-known`. Setting them bakes localhost into the bundle and silently breaks every remote browser.

## Hit every surface

The most common defect in this repo is a change that works on the path you tested and is missing everywhere else. Before calling frontend work done, walk this list and say which entries applied:

- **Entry points.** Chat view, Settings, command palette, and keybindings. Fixing one is not fixing the feature.
- **Clients.** Check web, desktop, React Native (`apps/mobile`) and the fork's native Android client (`apps/android`). The TypeScript clients share `packages/client-runtime`. Check wire compatibility with Kotlin separately.
- **Providers.** Every provider adapter needs a decision, even if the decision is "not supported here".
- **Agents.** Capabilities a user triggers should be service methods reachable by MCP tools and scheduled tasks, not inline handler code.
- **Contracts.** Wire changes go in `packages/contracts` so server, web, mobile, and desktop follow.
- **Reverse states.** Every way in needs a way out and a way to see it (snooze/unsnooze, close/reopen). A one-way door is a bug.
- **Connection modes.** Local, remote/relay, and tunnel; multi-device and multi-environment.
- **Languages.** Translate user-facing copy in `apps/{web,mobile}/src/i18n/translations` (`vp run i18n:generate` / `vp run i18n:check`) and `apps/marketing/src/i18n`. See [14_i18n.md](docs/internals/14_i18n.md).
- **Docs.** Check whether the change makes existing guidance inaccurate. Follow [Documentation](#documentation).

## Dev servers and test data

See [00_development.md](docs/operations/00_development.md) for setup, ports, seeding (`vp run migrate-dev-db`), and [reusable dev auth](docs/operations/00_development.md#reusable-dev-credential). Agent-specific rules:

- **Worktree setup:** Wait while `.t3/setup-running` names a live PID; do not run `vp i` concurrently. If no `.t3/setup-*` marker exists, run `vp i` yourself.
- **Process lifecycle:** Start dev servers, Metro, and builds from your own shell so they exit with your session—never detach with `systemd-run`, `nohup`, `setsid`, or `tmux` unless asked. Stop background tasks with your harness's own stop (`vp` does not forward SIGTERM to child Vite/server processes).
- **Sharing (`vp run dev --share`):** Wait for `pairingUrl:` and hand the full URL to the user. Never wire `tailscale serve` by hand, open the URL yourself, or consume the user's one-time pairing link. Mint another with `node apps/server/src/bin.ts pair` if needed.
- **Test data:** Always copy in (never symlink) and refresh `statev2.sqlite`, not `state.sqlite`. Bring `secrets` / `settings.json` only if the flow under test needs them.
- Keep secrets out of commits and logs. Ask before changing visibility. Avoid private agent memory. Use bounded waits with progress and safe, specific paths for deletion.

## Verifying

- Flag every edit to a pre-existing test with its reason. Verify runtime behavior when code changes. Fix missing dependencies with pinned tools. Keep one clear implementation.
- Before pushing fork work, run `vp run check:changed origin/grant/main`. **Do not run repo-wide checks** (`vp check`, `vp run -r test`, `vp run -r typecheck`) unless asked—CI owns the full suite.
- Iterate with `vp test run <files>` (add `-t "<name>"` for large files) and `vp run typecheck` from the affected package. Run `node -e` snippets from the owning package (`effect` does not resolve from repo root).
- Follow [15_testing.md](docs/internals/15_testing.md) for what to test, bug-fix proof, draining async work (no sleeps/polling), web browser tests (`await using screen = await render(...)`), and real-app [Scenarios](docs/internals/15_testing.md#scenarios) (`vp run scenarios:prove <file> --base origin/grant/main`). For iOS scenarios, export `T3_NATIVE_CLIENT_BUILD=local` and `T3_NATIVE_CLIENT_CACHE=off` first because they prepare the dev client internally. Keep captures local by default.
- For user-visible frontend changes, the primary agent must inspect and exercise the flow in a real client, including layout and ergonomics. Use `test-t3-app` for web/desktop, `test-t3-mobile` for React Native and [native Android instructions](apps/android/README.md) for Kotlin. Follow the harness's browser permissions. Report gaps. Subagents do not start dev servers.
- Use free `Replay (dev)` unless the test needs a real provider. Follow the fork's work-agent rules for live tests. For React Native use `T3_NATIVE_CLIENT_BUILD=local T3_NATIVE_CLIENT_CACHE=off vp run mobile:install <ios|android> [device-id]` before Metro to avoid upstream workflow dispatch and cache writes.

## Evals

`evals/` checks how real models behave with T3 Code's model-facing text: agent instructions, MCP tool descriptions and schemas, and generated titles. Before changing that text, read [evals/README.md](evals/README.md) and run the evals it names. When fixing a model behavior bug, add a case that fails before the fix. Get approval for paid runs.

## Documentation

Most code changes do not need an internal documentation change. Agents can read the code.

- `docs/internals/` is for architectural decisions and their reasons, constraints that span components, and implementation traps that are hard to discover from the source. Before adding a paragraph, ask what a maintainer would get wrong without it. If reading the relevant code answers the question, leave it out.
- Do not document every feature, enumerate fields, methods, constants, timeouts, or migration numbers, narrate control flow, maintain file catalogs, or append PR summaries. Anything that can drift will drift; types, tests, and code already record the implementation. The glossary defines shared vocabulary; it is not a feature index.
- A local reason the code can't show goes in a short nearby code comment. Use an internal doc when the reasoning crosses boundaries or needs context the code cannot carry well. Link to the relevant source instead of copying it.
- When a documented decision or constraint changes, rewrite or remove the affected text. Do not append another account of the new behavior. A new internal page needs a distinct, durable reason to exist.
- `docs/user/` helps users accomplish tasks in the shipped product's voice, without implementation details or contributor tooling. Focus on what a feature does, how to start, and anything unintuitive—not descriptions of buttons, layouts, or UI tweaks.
- `docs/operations/` holds maintainer setup, release, and debugging runbooks. Keep end-user server instructions in `docs/user/`.

## Plans and work artifacts

- Do not commit implementation plans, research notes, or agent scratch files (keep temporary material outside the worktree).
- A merged PR is the implementation record.

## Where code lives

- `apps/server` - WebSocket, event-sourced orchestration (`Orchestrator` → `EventSink` → `EffectWorker`), providers, checkpointing. Read [02_effect-services.md](docs/internals/02_effect-services.md) and `.repos/effect/LLMS.md`.
- `apps/web` - React/Vite UI. `apps/desktop` wraps it; `apps/mobile` is React Native; `apps/marketing` is the site.
- `packages/contracts` - Effect/Schema wire contracts plus small derived helpers. No heavy runtime logic.
- `packages/shared` - shared runtime utils, subpath exports, no barrel.
- `packages/client-runtime` - client connection and domain state shared by web and mobile.
- `.repos/` - vendored read-only references. Never edit or import from them (`vpr sync:repos` updates them; if sparse-checked-out, read via `git show HEAD:.repos/<path>`).

### Internal docs by area

Read the matching doc before changing code in that area; code review enforces them.

| Area                                       | Read first                                                                                                                                                                                        |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Architecture & orchestration               | [00_glossary.md](docs/internals/00_glossary.md), [01_architecture.md](docs/internals/01_architecture.md)                                                                                          |
| Server Effect services & errors            | [02_effect-services.md](docs/internals/02_effect-services.md)                                                                                                                                     |
| Providers & ACP                            | [03_providers.md](docs/internals/03_providers.md)                                                                                                                                                 |
| Auth, MCP, guest links, assets, security   | [04_environment-auth.md](docs/internals/04_environment-auth.md), [SECURITY.md](SECURITY.md)                                                                                                       |
| Remote routes, peer links, previews        | [05_remote.md](docs/internals/05_remote.md)                                                                                                                                                       |
| T3 Connect & relay                         | [06_t3-connect.md](docs/internals/06_t3-connect.md)                                                                                                                                               |
| Server updates & crash recovery            | [07_server-updates.md](docs/internals/07_server-updates.md)                                                                                                                                       |
| Telemetry & analytics                      | [08_product-analytics.md](docs/internals/08_product-analytics.md)                                                                                                                                 |
| Client connection & sync runtime           | [09_connection-runtime.md](docs/internals/09_connection-runtime.md)                                                                                                                               |
| Web UI primitives, styles & React Compiler | [10_web-ui.md](docs/internals/10_web-ui.md)                                                                                                                                                       |
| Mobile layout, navigation & dev lifecycle  | [11_mobile-layout.md](docs/internals/11_mobile-layout.md), [12_mobile-navigation.md](docs/internals/12_mobile-navigation.md), [13_mobile-development.md](docs/internals/13_mobile-development.md) |
| Translations & UI copy                     | [14_i18n.md](docs/internals/14_i18n.md)                                                                                                                                                           |
| Writing & reviewing tests                  | [15_testing.md](docs/internals/15_testing.md)                                                                                                                                                     |
| Wire budgets, server metrics & perf        | [16_performance-regressions.md](docs/internals/16_performance-regressions.md)                                                                                                                     |
| Repo & package scripts                     | [17_scripts.md](docs/internals/17_scripts.md)                                                                                                                                                     |

## Taste

- Complexity belongs at the adapter boundary. Orchestration stays pure, UI stays dumb.
- Client mutations use `createEnvironmentRpcCommand`, declare protected methods in `CLIENT_GUARDED_RPC_SCOPES`, and gate UI with `permissionAtom` (server stays authoritative). Keep raw RPC clients inside `rpc/`.
- Server features are Effect services using `Effect.fn("Service.operation")` with thin transport handlers; see [02_effect-services.md](docs/internals/02_effect-services.md).
- `apps/web/src/components/ui` exports own their look (`shadcn/no-restyle` enforces this); see [10_web-ui.md](docs/internals/10_web-ui.md).
- Inferred types over annotations. `any` is the enemy.
- Default to no comment. Write one only for a constraint, external quirk, or invariant the code can't show (1–4 lines max; `t3code/no-low-value-comments` enforces this).
- React effects are only for synchronizing with external systems. Derive in render and act in handlers; any remaining effect states its reason via `// oxlint-disable-next-line t3code/no-unreasoned-state-sync -- <why>`.
- No continuously repainting animations; they peg the GPU on high-refresh displays.
- Security matters, but do not over-index on dev-mode or maintainer-only features. Read [SECURITY.md](SECURITY.md) before auditing or triaging reports.
- Follow the fork rules above when inherited guidance conflicts. Flag any remaining conflict and get sign-off before breaking a rule.

<!-- guidance-synced: 2331b2f8 -->
