---
'@cogitator-ai/wasm-tools': patch
---

The package ships its compiled WASM modules again. Since 0.7.0 the 18 `.wasm` files on npm were empty, so every pre-built tool failed. The release now compiles them, and refuses to publish a package with an empty file.
