#!/bin/sh
# Bundle worker.js into dist-pages/_worker.js for Cloudflare Pages
# advanced mode. Uses wrangler's bundler so Node builtins resolve the
# way the Workers runtime expects. No account or login needed for a
# dry run bundle.
set -e
cd "$(dirname "$0")"
rm -rf dist-bundle
WRANGLER="${WRANGLER:-npx wrangler}"
$WRANGLER deploy --dry-run --outdir dist-bundle
rm -rf dist-pages
mkdir -p dist-pages
cp dist-bundle/worker.js dist-pages/_worker.js
# wrangler emits the imported page as its own text module next to the
# worker. It has to ship inside the bundle, not as a static asset.
for f in dist-bundle/*.html; do cp "$f" dist-pages/; done
cp public/index.html dist-pages/index.html
# The video and og.png are binary files hosted with the demo. They are
# not in the public repo, so a fresh clone has neither. Copy them when
# present, warn and carry on when they are not.
cp docs/snapsplit-demo-90s.mp4 dist-pages/snapsplit-demo-90s.mp4 2>/dev/null || echo "note: docs/snapsplit-demo-90s.mp4 not in this checkout, skipping (hosted with the demo)"
cp public/og.png dist-pages/og.png 2>/dev/null || echo "note: public/og.png not in this checkout, skipping (hosted with the demo)"
cp public/qr.js dist-pages/qr.js
cp public/passkey-kit.js dist-pages/passkey-kit.js
echo "built dist-pages/_worker.js"
