// The engine's tile worker, re-exported so this app has exactly one copy of
// the wasm bridge.  Its static `./pkg/torcular_web.js` import resolves next to
// the engine's example file, which is where `npm run build:wasm` writes the
// package (and where the engine's own demo expects it).
import '../vendor/torcular-web/examples/worker.js';
