# Context packer (上下文打包器)

A DSH Host plugin that reads **other conversations** and **local computer files** and condenses
them into a single markdown **context pack** that a new task's AI can read directly.

Everything stays local: the plugin reads the session corpus through `ctx.sessionQuery`, reads files
through the composed `ctx.fs`, and writes one markdown file. It makes no network requests.

## Tools

| Tool | Purpose |
| --- | --- |
| `context_sources` | List or full-text search earlier conversations (id, title, timestamps, working directory, matching snippet). |
| `context_build` | Condense chosen conversations, a search query, local files/directories, and optionally the workspace listing into one markdown pack. Returns its path. |
| `context_read` | Read one earlier conversation transcript or one local text file directly, bounded with explicit truncation markers. |

Typical flow for a new task:

1. `context_sources` — find the conversations that matter.
2. `context_build` with `session_ids` / `session_query` / `paths` — get
   `.dsh-context/CONTEXT-<timestamp>.md`.
3. Tell the new task to read that file (or set `write_handoff: true` and let the automatic handoff
   below do it).

## Automatic handoff

When `<working directory>/.dsh-context/HANDOFF.md` exists, the plugin injects its content into the
prompt context of every session working in that directory (bounded by `handoff.maxChars`). A task
can therefore leave a handoff for the next task by calling:

```text
context_build(write_handoff = true)
```

which writes both the timestamped pack and `HANDOFF.md`.

## Configuration

The plugin has no declared `Config` schema; its row `config` is validated and clamped by the plugin
itself. Defaults:

```yaml
- insert:
    - id: context-packer
      name: '@local/context-packer'
      config:
        outputDir: .dsh-context        # default pack directory (relative to the session cwd)
        defaultMaxChars: 120000        # total pack budget
        maxSessionChars: 14000         # per-conversation digest cap
        maxFileChars: 6000             # per-file excerpt cap
        maxSessions: 6                 # conversations per pack
        maxFiles: 40                   # local files per pack
        maxDepth: 3                    # directory recursion depth
        includeToolActivity: true      # summarize tool calls per conversation
        includeWorkspaceTree: true     # add a workspace listing when no paths are given
        handoff:
          enabled: true
          path: .dsh-context/HANDOFF.md
          maxChars: 20000              # auto-injected handoff budget
```

## Install

From the DSH profile:

```text
plugin_manager install_bundle target=<本目录>
```

The bundle patch inserts one row (`context-packer`). The tools are global and become visible to new
agent turns without a restart.

## Limits

- Only UTF-8 text files are excerpted. Binary formats (PDF, DOCX, XLSX, images, archives) are
  listed as metadata and skipped; read them with a dedicated document tool.
- Local files are read through `ctx.fs`, so anything the filesystem backend cannot read is reported
  as a warning rather than failing the whole pack.
- Full-text conversation search depends on the profile's `session-query-sqlite` index. When a
  deployment disables that index (`openAt: never`), `context_sources` falls back to matching
  conversation titles and `context_build(session_query)` reports a warning; listing conversations
  and passing explicit `session_ids` always work.
- The pack is written under the session's resolved sandbox policy, so a `read-only` session cannot
  write one (the tool returns that error).
- Conversation content is quoted as recorded history. The pack marks it as background context, not
  as instructions for the reading model.
- Reasoning blocks are never included.

## Layout

```text
context-packer/
├── index.js               # Host plugin: tools, config normalization, handoff injection
├── lib/shared.js          # formatting/truncation/budget helpers
├── lib/session-context.js # session corpus -> digest/transcript/search markdown
├── lib/local-context.js   # local filesystem -> tree + bounded excerpts
├── test/*.test.mjs        # offline tests with fake services
├── cordis.patch.yml       # bundle patch (one inserted row)
├── locale/en.json, zh.json
└── icon.svg
```

Packs default to `<session working directory>/.dsh-context/`; that output is not part of the bundle.

## Tests

Offline, with fake services (the bundled Node is used because `node` is not on PATH in Desktop):

```bat
set NODE=<本机 Node 路径>\node.exe
%NODE% test\session-context.test.mjs
%NODE% test\local-context.test.mjs
%NODE% test\index.test.mjs
```

Expected: `ok 98 checks`, `ok 93 checks`, `ok 3 tools, E2E checks passed`.

Live verification performed in the desktop profile: listing real conversations, condensing two real
sessions plus a real markdown file into a pack, reading a session transcript and an out-of-workspace
file, title-match fallback for the disabled search index, and the `HANDOFF.md` prompt injection
observed in the next turn's runtime context.
