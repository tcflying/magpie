---
name: billion-context
description: Set up, inspect or debug billion-context (npm `billion-context`, CLI `bili`) context compression for a coding agent — Claude Code, Codex, OpenCode, OMP, Hermes, DeepSeek Harness (dsh) and the rest of the official client matrix. Use when a request mentions billion-context, bili, the `/bili/` prefix, `/acp`, a session that ran out of context, or magpie's Library billion-context tab. Covers the native-plugin vs launcher choice, the host's own auto-compaction switch, context-window thresholds and magpie's Agent switch — not magpie's routing or model catalog.
---

# billion-context

## What it does

`billion-context` (npm package `billion-context`, CLI `bili`) compresses an
agent's conversation while it runs: consumed turns are folded into layered
summaries the model can open again, so one session can run for days inside one
context window. It never rewrites the client's stored history — only what is
sent to the model.

Upstream is the source of truth for everything below:
<https://github.com/ranxianglei/billion-context> ·
[clients](https://github.com/ranxianglei/billion-context/blob/master/docs/clients.md) ·
[configuration](https://github.com/ranxianglei/billion-context/blob/master/docs/configuration.md)

Never work from a remembered matrix. Check what is installed first:

```bash
bili --version
npm view billion-context version
bili doctor
bili plugin list
```

## Two layers, two switches

**Layer 1 — the host's own auto-compaction.** It lives inside the client:
Claude Code's auto-compact, OpenCode's `compaction.auto`, dsh's
`compaction-basic`, omp's and pi's session compaction. If it runs beside
bili, two compressors fight over one history: double compression, lost turns,
or "Prompt is too long" with nothing sent.

**Layer 2 — magpie's control plane.** The Library's billion-context tab
(`GET`/`POST /api/library/bili`). What the switch does depends on the lane.
For a plugin-lane agent (Pi, omp, OpenCode, Claude Code) switching it on runs
`bili plugin install <agent>` and switching it off runs
`bili plugin remove <agent>`. For a URL-lane agent (Zed, Hermes, dsh) no
plugin is installed: switching it on points the agent's magpie provider at
the `/bili/` prefix and keeps a resident `bili` proxy (`bili start`, port
8787) answering there, and switching it off points the provider back at the
gateway and ends that proxy when no URL-lane agent is left on.

The two switches are independent. The magpie switch decides whether bili is
installed for an agent and how its traffic reaches bili; the host switch
decides whether the client also compacts on its own. Turning the magpie
switch on does not turn the host's compaction off, and turning it off does
not restore a host setting magpie never changed.

magpie's lanes (`internal/library/bili.go`, `internal/library/bili_url.go`):

| Lane | Agents | What magpie does |
| --- | --- | --- |
| Plugin | Pi, omp, OpenCode, Claude Code | runs bili's own installer for the agent and takes it back on switch-off |
| URL | Zed, Hermes, dsh | magpie's provider address goes behind `http://127.0.0.1:8787/bili/`, and magpie keeps `bili start` alive while one of them is on |

magpie does not offer Codex, ZCode or Kimi Code as plugin lanes: Codex's lane
is an MCP server only, ZCode's routes only its own provider, and Kimi Code's
renames its default model. All three are still official billion-context
clients — see the matrix.

## One access method per client

1. **Native plugin** — `bili plugin install <client>`. bili's plugin is
   registered in the client's own config; the client then starts as usual.
2. **Launcher** — `bili <client>`. One command: bili starts a proxy on its
   own port and injects the config or env the client needs.
3. **`/bili/` URL prefix** — pure proxy, no tools. The model's base URL
   becomes `http://127.0.0.1:8787/bili/<the address>` and bili's resident
   proxy answers there.

**Native mode and standalone extensions are mutually exclusive.** The
standalone in-process extensions (`billion-context-pi`, `opencode-acp`) and
a host-native plugin must never both compress the same history. The
installer swaps the legacy entries and snapshots the original config to
`.bili-bak`; a project-local install is not touched — remove that one by
hand. A native entry sets `BILLION_CONTEXT_NATIVE=<host>` at load so a
standalone extension stands down at action time, and the launcher exports
`BILLION_CONTEXT_PROXY`, which client-side plugins read as "stand down".

## Client matrix

Status is from upstream's current matrix; "native" means a
`bili plugin install <client>` that registers bili inside the client.

| Client | Official access | Native | Host auto-compaction to disable |
| --- | --- | --- | --- |
| Claude Code | `bili plugin install claude`, `bili claude`, `/bili/` prefix | yes (managed settings block + `SessionStart` hook + MCP shell) | yes — bili's install writes `env.DISABLE_AUTO_COMPACT=1`; the launcher instead sets `CLAUDE_CODE_AUTO_COMPACT_WINDOW` to bili's effective window, which in the manual `/bili/` mode you must set yourself |
| Codex | `bili codex`, `bili plugin install codex` (MCP tools only), `/bili/` prefix | tools only — it never routes Codex's traffic | no — Codex's own compaction is intercepted by bili by default (`codexCompact: "intercept"`); `"pass"` forwards it |
| OpenCode | `bili plugin install opencode`, `bili opencode`, `/bili/` prefix | yes (1.x and 2.x) | yes — `"compaction": { "auto": false }`; the installer writes it, manual compaction stays |
| omp | `bili plugin install omp`, `bili omp` (built-in plugin) | yes (self-spawning extension) | auto compaction is cancelled in-extension, but only on positive evidence the proxy carries the conversation; manual `/compact` stays the user's |
| Hermes | `bili plugin install hermes`, `bili hermes`, `/bili/` prefix | yes (Python plugin) | none documented — do not invent a key; if Hermes compacts on its own, report it |
| dsh (DeepSeek Harness) | `bili plugin install dsh` (≡ `dsh plugin --profile <name> add billion-context`), `bili dsh`, `/bili/` prefix | yes | yes, automatically — bili's patch sets `compaction-basic` to `auto: false` and the web-profile preset rows to `disabled: true`; manual `/compact` stays in non-web profiles |
| Pi | `bili plugin install pi`, `bili pi`, `/bili/` prefix | yes | the pi-style hosts cancel auto compaction in-extension on the same positive-evidence rule |
| Kimi Code | `bili plugin install kimi`, `bili kimi`, `/bili/` prefix | yes (Kimi Code ≥ 2.0.0) | none documented |
| ZCode | `bili plugin install zcode`, cert-MITM via the GUI's Settings → Network, `/bili/` prefix | yes | none documented |
| WorkBuddy | `bili plugin install workbuddy` | yes (wire mode only, no host tool face) | yes — the install sets `autoCompactEnabled: false`; manual compaction survives |
| jcode, aider, mcode | `bili jcode` / `bili aider` / `bili mcode`, `/bili/` prefix | **no native mode** — no plugin, MCP or tool-injection seam | not applicable |
| gemini, goose | `bili gemini` / `bili goose` | **launcher-only** — goose cannot be cert-MITM (rustls trusts no CA file) and rides plain-HTTP base-URL redirects | not applicable |
| antigravity, copilot, amp, kiro, crush, zed | `bili antigravity` / `bili copilot` / `bili amp` / `bili kiro` / `bili crush` / `bili zed` | **no plugin seam** — launcher only | not applicable |
| iflow, qwen, codebuddy, qoder, trae | `bili iflow` / `bili qwen` / `bili codebuddy` / `bili qoder` / `bili trae`, `/bili/` prefix | no native plugin listed upstream | not applicable |
| any other client with a settable model base URL | `bili <client>`, or the `/bili/` prefix | no | not applicable |

`bili zed` is Linux-only and leaves a loopback provider direct, so magpie's
gateway never passes through it; on every system the `/bili/` prefix is the
route for a client whose model address can be edited.

### Notes for the six clients magpie is asked about most

- **Claude Code.** The native posture writes a managed settings block plus a
  `SessionStart` hook that re-pins the managed URL each session, so port
  drift self-heals. bili's install also writes `DISABLE_AUTO_COMPACT=1` into
  the shared settings file, which leaves a session bili does not fold (the
  Claude desktop app's Code tab sets its own `ANTHROPIC_BASE_URL`; a window
  larger than the one magpie serves) with no compaction at all and every
  message answered "Prompt is too long". magpie therefore keeps auto-compact
  on (`DISABLE_AUTO_COMPACT=0`) and aligns the window
  (`CLAUDE_CODE_AUTO_COMPACT_WINDOW`) instead — see
  `internal/library/bili.go` (`biliCompact`, `biliKeepCompact`).
- **Codex.** `bili plugin install codex` writes an MCP server entry into the
  Codex config (`[mcp_servers.bili]` in `~/.codex/config.toml`): tools only.
  Start bili first — the shell never spawns a proxy and never routes Codex's
  own traffic, so Codex's model traffic still has to reach it (launcher,
  `/bili/` prefix, or your own proxy env).
- **OpenCode.** The native install writes `compaction.auto: false` itself.
  A hand-made entry that misses it double-compresses. On a 2.x host the
  install routes the traffic by writing the provider's `baseURL` into the
  opencode config, pinned to the live lane port. The standalone
  `opencode-acp` extension remains usable on OpenCode 1.x — never beside
  the native entry.
- **omp.** `bili omp` is pi-style and file-free: the base URLs ride an env
  manifest the extension reads at load, and auto compaction is cancelled
  in-extension. `bili plugin install omp` registers an extensions entry
  instead. Nothing in the user's own omp folder is rewritten.
- **Hermes.** The native plugin is a pure-stdlib Python module: the install
  copies it into Hermes's plugin folder, writes a sidecar, and Hermes must
  enable it (`hermes plugins enable billion-context`). The plugin routes
  Hermes by setting `HTTPS_PROXY` in its own process, which is why magpie
  puts Hermes behind the `/bili/` prefix instead.
- **dsh.** Both lanes are the same plugin: the launcher injects it through a
  `--patch` overlay, the installer adds it as a dsh bundle to a profile.
  dsh's own auto-compaction is switched off by that patch. On old dsh builds
  the `openai-codex` provider defaults to a WebSocket transport that never
  reaches bili's fetch leg; set dsh's existing
  `providers.openai-codex.transport` to `sse`.

## Context windows and thresholds

**The window comes from the model, per client, per route. No client has a
fixed global window, and no window number is a global default.** 272K is
upstream's bundled fallback for an unknown Codex model; 512K is the same
kind of per-model declaration. Both are examples for one model on one route.
Read the window; never hardcode one.

bili resolves the window in this order: what the client reports per request
(plugin or launcher runtime report) → the model's own declaration
(`models.<name>.context` in bili's config) → the models.dev registry cache →
the built-in table → the legacy global `modelContextLimit` (200000), which is
the last-resort fallback only.

Thresholds then follow from that window:

- The first soft compaction fires on **growth**, not on absolute position:
  `compress.nudgeGrowthTokens` (default 50000) past the session's boot
  content. The first compaction therefore lands near *boot + 50k*, whatever
  the window is.
- The forced-compression line is `compress.maxContextLimit` (default `75%`)
  of the effective window.
- Oversized tool output is truncated at `compress.emergencyThresholdPercent`
  (default `95%`).
- `compress.outputHeadroomMaxPct` (default 0.25 of the window) is reserved
  above the forced line for the reply.

Per client, the window is read from: Codex — `models_cache.json` and
`config.toml` under `CODEX_HOME`, where `model_context_window` is capped by
the model's `max_context_window` and then reduced by
`effective_context_window_percent` (Codex's default 95), falling back to the
bundled table; Claude Code — the model's own window, and Claude Code's
auto-compact window is the smaller of its own value and
`CLAUDE_CODE_AUTO_COMPACT_WINDOW`; OpenCode, omp, Hermes, dsh — what the
plugin reports at runtime; a model reached through a routing gateway — the
gateway's name is opaque to bili's lookup, so declare it under
`models.<name>.context` for that provider.

## Inspect before changing

Read-only first. Every command here changes nothing.

```bash
bili --version
bili doctor                 # lanes, versions, advisories, live processes
bili plugin list            # one row per agent: installed, or why not
bili --help                 # the commands this version has
```

`bili doctor` reports each lane (`ok`, `absent`, `stale`, `frozen`,
`broken`), which reference backs it, how it updates, and every live process
with its port. `bili plugin list` reports the install state per agent
(`installed`, `not installed`, or the partial state in between). In magpie,
the same state is on the Library's billion-context tab, and the tab's
Settings change bili's own config file.

The proxy's own health endpoint answers `{"ok":true}`:

```bash
curl -s http://127.0.0.1:8787/__bili/health
```

Inside a session, `/acp` shows the live status (`acp_status` for the
programmatic view).

## Changing config

1. Inspect first, so the change is aimed at a real gap.
2. Prefer the official installer over hand-editing. `bili plugin install
   <client>` writes the documented keys and `bili plugin remove <client>`
   takes back exactly what it wrote, leaving the user's own keys alone; it
   snapshots the previous state to `.bili-bak` beside the file.
3. In magpie, switch the agent on or off in the Library's billion-context
   tab instead of calling the installer yourself. magpie keeps a record of
   what it wrote (`bili-plugins.json` in magpie's config folder) and only
   ever takes back what it wrote — a file changed since stays changed.
4. For bili's own config (`billion-context.json`, found via `BILI_CONFIG_FILE`
   or `$XDG_CONFIG_HOME/billion-context/`), change only documented keys:
   `compress.nudgeGrowthTokens`, `compress.requireNudge`,
   `compress.externalSummary.enabled` and `.targets`,
   `compress.prompts.compressPhilosophy` (with
   `compress.acknowledgePromptsRisk`) and `compress.visibilityMarkers`. That
   is the set magpie's Settings tab writes. **Never invent a config key**:
   bili reads the file as JSON or JSONC, an unknown key is ignored and an
   invalid value falls back to the default instead of failing loudly, so a
   typo changes behaviour quietly — read the file back after writing it.
5. Reload a running bili with `POST /__bili/config/reload` on each instance
   (magpie's Settings tab does this), or restart it.

## Restart and new-session boundaries

- A native plugin is loaded by the client at start: restart the client after
  installing or removing it (Hermes, dsh, WorkBuddy, OpenCode, Claude Code).
- Claude Code's `SessionStart` hook re-pins the managed URL every session,
  so a new session picks up a moved lane; a running session keeps the old
  one.
- A disk update of a self-updating plugin (OpenCode's cache copy) needs the
  client reloaded or restarted before the new version is used.
- dsh loads its profile bundles at start; a bundle that changed version is
  used after dsh restarts.
- magpie's `/bili/` lanes need bili's resident proxy alive; magpie starts
  one while such an agent is on and ends it when none is.
- Compression is per session. A session that started before the plugin was
  installed keeps its old behaviour; start a new one to see the change.

## Acceptance, in four levels

A green config is not a working setup. Say which level was reached.

1. **Config parsed.** The file is valid and bili accepted it: the lane
   reads `ok` in `bili doctor`, the client's own config parses, and no
   setting was refused. This proves nothing about traffic.
2. **Connection and health.** The proxy answers (`/__bili/health` returns
   `{"ok":true}`), `bili doctor` lists the lane's process and port, and
   `/acp` shows the session bound to a live lane.
3. **Fresh-session behaviour.** In a **new** session the client loads the
   plugin: bili's tools or hook are present, the host's own auto-compaction
   is off (or intercepted), and the request path shows bili handling the
   model's turn.
4. **Long-session pressure.** The session crosses the growth gate and
   compresses; the fold appears in `/acp` or `/__bili/overview`, the host
   did not compress the same history a second time, and no turn is lost to
   "Prompt is too long".

Levels 3 and 4 need a real session against a real model. Levels 1 and 2 can
be checked offline and must not be reported as proof that compression runs.

## Guardrails

- Keep the user's config and this repository's changes. bili's installer
  backs up; do not delete a `.bili-bak` or a magpie record.
- Say plainly when a client has no official integration, and say when it has
  no native mode. Do not invent a config key, a plugin name or a CLI flag.
- Do not run `bili plugin remove` for an agent magpie owns; use magpie's
  switch, or magpie's record and the file will disagree.
- Never print a token, a key or a session log while inspecting. Report
  non-secret ids, ports and paths only.
- Two compressors on one history is the failure to design against: check
  the host's auto-compaction before blaming the network.

## Links

- Upstream: <https://github.com/ranxianglei/billion-context>
- Clients: <https://github.com/ranxianglei/billion-context/blob/master/docs/clients.md>
- Configuration:
  <https://github.com/ranxianglei/billion-context/blob/master/docs/configuration.md>
- npm: <https://www.npmjs.com/package/billion-context>
- Standalone extensions (mutually exclusive with native mode):
  <https://github.com/ranxianglei/billion-context-pi>,
  <https://github.com/ranxianglei/opencode-acp>
- magpie: <https://github.com/yetone/magpie> — the Library's billion-context
  tab is documented in `docs/subsystems/library.md`.
