---
name: lightweight-graph-mcp
description: Build and query local code graphs with Lightweight Graph MCP to inspect symbols, calls, imports, inheritance, god nodes, communities, import cycles, shortest paths, and change impact. Use for codebase architecture overview, caller/callee tracing, dependency analysis, and graph indexing.
---

# Lightweight Graph MCP (`lightweight-graph-mcp`)

Supports 54 language/format strategies, 44 Tree-sitter WASM grammars, and 135 file extensions (JS/TS, Python, Java, Go, Rust, C/C++, C#, Objective-C, CUDA, Ruby, Kotlin, Scala, PHP, Swift, Lua, Zig, PowerShell, Elixir, Julia, Groovy, Dart, Fortran, Bash, R, OCaml, Lisp, Erlang, Solidity, Verilog, Pascal, plus component/config/project/doc formats). VB.NET, COBOL, DreamMaker, and Robot provide partial structural extraction; PDF/image/media semantic inference is not supported. Outputs are stored under `<project>/.tools/.graphify/` (`graph-cache.json`, `graph.json`, `GRAPH_REPORT.md`, `graph.html`, `graph-data/*.js`). Check `get_index_status` for the exact `supportedLanguages` and `supportedExtensions`, and rebuild after upgrading.

## MCP Tools (14)

All tools accept an optional `project_path` (absolute path to the target project root). Large responses are automatically bounded to `max_chars` (default `10000`) with valid JSON truncation metadata. For mixed/monorepo workspaces, pass `path_prefix` and `exclude_paths` to scope queries to a specific subproject.

First verify that MCP tools are available in the current session. If unavailable, inform the user to check the MCP server connection and fall back to reading `<project>/.tools/.graphify/GRAPH_REPORT.md` if present.

- `get_index_status({ project_path })`: Check index readiness (`Ready` / `NotBuilt`), counts, supported languages, and output paths.
- `build_index({ project_path })`: Build or refresh the code graph, report, and split HTML viewer under `.tools/.graphify/`.
- `get_project_overview({ path_prefix, max_chars, project_path })`: Summarize files, symbols, relations, communities, import cycles, detected subprojects, and cross-project links.
- `query_graph({ question, mode: "bfs" | "dfs", depth, max_nodes, seeds, path_prefix, exclude_paths, demote_docs, max_chars, project_path })`: Traverse a neighborhood subgraph from keyword matches or explicit `seeds` (`exclude_paths` blocks nodes from both seeding and bridging; `demote_docs` defaults to `true`).
- `shortest_path({ source, target, max_hops, path_prefix, exclude_paths, project_path })`: Find the highest-confidence shortest path between two symbols or files.
- `get_god_nodes({ top_n, path_prefix, exclude_paths, project_path })`: List the most connected core abstraction symbols.
- `get_communities({ community_id, limit, path_prefix, exclude_paths, max_chars, project_path })`: List module communities with cohesion (default `limit: 30`) or inspect members of a single community.
- `import_cycles({ top_n, path_prefix, max_chars, project_path })`: List file-level import cycles sorted shortest-first.
- `search_symbols({ query, max_nodes, path_prefix, exclude_paths, max_chars, project_path })`: Search symbols by name or ID pattern, ranked by match quality.
- `get_symbol_info({ symbol, project_path })`: Return exact definition location (`filePath`, `range`) and kind for a symbol.
- `get_callers({ target, path_prefix, exclude_paths, limit, max_chars, project_path })` / `get_callees({ target, ... })`: Trace incoming callers or outgoing callees (default `limit: 50`).
- `get_impact({ target, max_depth, path_prefix, exclude_paths, limit, max_chars, project_path })`: Trace upstream symbols impacted by modifying `target` (default `limit: 100`).
- `get_dependencies({ target, path_prefix, exclude_paths, limit, max_chars, project_path })`: List outgoing calls, imports, and inheritance edges for a symbol or file.

## Recommended AI Workflow (Token-Efficient)

1. Call `get_index_status` first; if `NotBuilt` or stale after recent edits, run `build_index`.
2. For architecture overview or mixed workspaces, read `.tools/.graphify/GRAPH_REPORT.md` or call `get_project_overview` to identify target subproject `path_prefix` values.
3. Narrow down the relevant code with `path_prefix` and `exclude_paths` via `query_graph` (or explicit `seeds`), `import_cycles`, `shortest_path`, and `get_impact` before reading source files.
4. If a response returns `truncated: true`, narrow `path_prefix`/`exclude_paths` or adjust `limit`/`max_chars` and retry.
