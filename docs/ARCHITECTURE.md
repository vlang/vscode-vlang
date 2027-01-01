# Architecture

```
VS Code client (src/)
  ├── engine selector (v.engine)
  │     ├── VLS client (langserver.ts)  [optional]
  │     └── Compiler worker (src/compiler/)  [fallback]
  │           ├── temp mirror (mirror.ts)
  │           └── v -check -json-errors (worker.ts)
  ├── diagnostic collection (compilerDiagnostics.ts)
  ├── providers: hover, color, semantic tokens, completion, embed hover
  ├── views: VEB routes, TODOs
  └── commands: Doctor, profiles, VPM, contributor mode, watch
```

## Prior art

- VDev (feature reference, GPL-3, reimplemented)
- Go/gopls, Zig/ZLS, Rust Analyzer, clangd, Gleam
