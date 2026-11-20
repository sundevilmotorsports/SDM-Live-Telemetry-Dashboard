# Shared runtime logger config

`LoggerConfigStore` is framework-independent and does not fetch until the host asks it to. Keep one instance per application run. Supply host CAN `extensions`, a `prepare` hook that maps catalog names to host channels, and a **synchronous** `beforeActivate` hook that stops and clears raw processing. Treat returned `mapping` data as immutable. Restart from a ready snapshot after its generation changes; compare generations before accepting late results from an old session.

`ensureLoaded()` deduplicates startup and does not retry errors. `retry()`, `loadGitHubConfig()`, `applyFile()` and `applyText()` are explicit actions. A replacement leaves the ready runtime in use while `pending` is set. A failed reset invalidates the previous generation, exposes no runtime, and requires `resetRawTelemetry()`, a new replacement, or an app reload. A superseded operation cannot reset or activate. Async host hooks receive an `AbortSignal`; honor it when possible so obsolete host work stops too. No store action starts from inside a synchronous hook or subscriber notification.

Inputs are capped at 256 KiB of UTF-8. The decoding projection supports at most 512 CAN devices, 256 mux groups per device, 128 signals per group, 4,096 total CAN signals, and 256 ADC entries. Names are limited to 128 characters. Unrelated logger settings do not enter the decoding projection. The optional canonical SHA-256 includes the original logger JSON (including unrelated settings), excludes extensions, and is unavailable if the platform lacks Web Crypto, the digest stalls, or nesting exceeds the hash's 64-level guard.

CAN IDs must be unique by ID and extended flag because incoming frames have no bus selector. CAN names are unique across all frames and mux groups; ADC names must be unique within ADC metadata. A same-name CAN broadcast intentionally supersedes the ADC catalog entry. Catalog ordering is device → mux group → signal, then remaining ADC entries. Catalog limits are full-scale metadata, not host-specific chart limits.

`__fixtures__/loggerConfig.json` is an exact upstream snapshot for tests only; it is not a runtime fallback.
