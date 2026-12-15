# Vendored mediasoup 3.34.1 (patched installer)

This is a trimmed copy of the official `mediasoup@3.34.1` npm package
(`node/lib` runtime + `npm-scripts.mjs` installer) with ONE behavioral change
in `npm-scripts.mjs`:

- The postinstall worker download tries, in order: the exact host-kernel
  prebuild (`-kernel<N>`), then `-kernel6`, then `-kernel7` tarballs from the
  official versatica/mediasoup GitHub release.
- If no prebuilt worker can be downloaded/verified, the install **fails with a
  clear error instead of compiling the C++ worker locally**. The upstream
  local meson/ninja build (`-j` = all CPU cores) OOM-killed Render builds
  (8 GB limit). Building locally is intentionally removed.

Everything else is unmodified upstream code (ISC license, see LICENSE).

The downloaded worker binary lands in `worker/out/Release/` at install time
(git-ignored; never commit it).

To update: re-copy from a fresh `npm pack mediasoup@<version>`, re-apply the
patch above, redo the trimmed `package.json`, and re-test with a clean
`npm ci --omit=dev` plus a `createWorker` smoke test.
