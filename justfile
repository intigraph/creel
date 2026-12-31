# creel — static browser agent harness

# Serve the harness locally
serve port="8420":
    python3 -m http.server {{port}} --directory app

# Local DeepSeek CORS proxy (BYOK passthrough)
proxy port="8421":
    python3 proxy/local-proxy.py {{port}}

# Syntax-check every creel-authored JS file and the proxy
check:
    #!/usr/bin/env bash
    set -euo pipefail
    for f in app/*.js app/harness/*.js extension/*.js proxy/*.js tests/*.js tools/*.js; do
        node --check "$f"
    done
    # onepagent.html began as a vendored fork, but creel edits it constantly
    # and its scripts are inline — so they get parsed too, or a syntax error
    # in 16k lines only shows up as a blank page.
    node tools/check-html.js app/thread.html extension/popup.html
    # The harness is a stack of ordered parts; a part the service worker does
    # not know about works for whoever added it and breaks offline for everyone.
    node tools/check-shell.js
    node tools/check-forge.js
    node tests/test-forge-lint.js
    # The shared lint is read from a clone, which this recipe must not fetch.
    if [ -n "${TOOLS_CLONE:-}" ]; then
        just forge-lint
    else
        echo "shared forge lint skipped: set TOOLS_CLONE to a clone of intigraph/.github" >&2
    fi
    python3 -m py_compile proxy/local-proxy.py
    python3 -c "import json;json.load(open('extension/manifest.json'))"
    # The extension injects the app's locator engine into foreign pages, so
    # the two copies must be byte-identical or an agent gets one vocabulary
    # for creel tabs and a subtly different one for the web.
    if ! cmp -s app/creel-locator.js extension/creel-locator.js; then
        echo "extension/creel-locator.js has drifted from app/creel-locator.js — run: just sync-locator" >&2
        diff -u app/creel-locator.js extension/creel-locator.js | head -20 >&2
        exit 1
    fi
    echo "check ok"

# Run the shared forge lint at the commit in .forge-lint-revision, offline.
# TOOLS_CLONE is a local clone of https://github.com/intigraph/.github.
forge-lint:
    #!/usr/bin/env bash
    set -euo pipefail
    : "${TOOLS_CLONE:?set it to a local clone of https://github.com/intigraph/.github}"
    revision=$(cat .forge-lint-revision)
    if ! [[ "$revision" =~ ^[0-9a-f]{40}$ ]]; then
        echo ".forge-lint-revision must hold one full commit ID" >&2
        exit 1
    fi
    test "$(git -C "$TOOLS_CLONE" rev-parse --verify "$revision^{commit}")" = "$revision"
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    git -C "$TOOLS_CLONE" show "$revision:tools/forge_lint.py" > "$tmp/forge_lint.py"
    python3 "$tmp/forge_lint.py"
    echo "shared forge lint ok"

# Re-copy the locator engine into the extension after editing the app's copy.
sync-locator:
    cp -f app/creel-locator.js extension/creel-locator.js
    @echo "extension locator synced"

# Everything: fast logic tests, then the real page in real Chromium.
test: check
    node tests/test-browser-profile.js
    node tests/test-release.js
    node tests/test-sync-providers.js
    node tests/test-beads.js
    node tests/test-device.js
    node tests/test-governor.js
    node tests/test-setpoint.js
    node tests/test-admission-probe.js
    node tests/test-doctor.js
    node tests/test-metrics.js
    node tests/test-push-metrics.js
    node tests/test-ui-crosstab.js
    node tests/test-bridge.js
    node tests/test-leave-warning.js
    node tests/test-handoff.js
    node tests/test-durable-inbox.js
    node tests/test-features.js
    node tests/test-state.js
    node tests/test-fleet.js
    node tests/test-governor-browser.js
    node tests/test-doctor-browser.js
    node tests/test-metrics-browser.js
    node tests/test-sw.js
    node tests/test-render.js
    node tests/test-compact.js
    node tests/test-quipu.js
    node tests/test-ui-browser.js
    node tests/test-ui-surfaces.js
    node tests/test-bridge-browser.js

# Just the fast ones — routing, the bridge handshake, the beads store,
# device classification and the budget governor, against a DOM stub / temp dir.
test-unit: check
    node tests/test-extension-worker.js
    node tests/test-browser-profile.js
    node tests/test-release.js
    node tests/test-sync-providers.js
    node tests/test-beads.js
    node tests/test-device.js
    node tests/test-governor.js
    node tests/test-setpoint.js
    node tests/test-admission-probe.js
    node tests/test-doctor.js
    node tests/test-metrics.js
    node tests/test-push-metrics.js
    node tests/test-ui-crosstab.js
    node tests/test-bridge.js
    node tests/test-leave-warning.js
    node tests/test-handoff.js
    node tests/test-durable-inbox.js

# The real page and the real extension, in real headless Chromium, driven only
# through the tool surfaces an agent gets. Zero dependencies: Node's built-in
# WebSocket speaking CDP (tests/browser.js). Skips cleanly when no Chromium is
# installed; CHROME_PATH overrides discovery.
test-ui: check
    node tests/test-features.js
    node tests/test-state.js
    node tests/test-fleet.js
    node tests/test-governor-browser.js
    node tests/test-doctor-browser.js
    node tests/test-metrics-browser.js
    node tests/test-sw.js
    node tests/test-render.js
    node tests/test-compact.js
    node tests/test-quipu.js
    node tests/test-ui-browser.js
    node tests/test-ui-surfaces.js
    node tests/test-bridge-browser.js
