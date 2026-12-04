#!/bin/sh
# Exercise the two components shipped inside the plugin using private test data.
set -eu
repo=$(CDPATH='' cd -- "$(dirname "$0")/.." && pwd)
cd "$repo"
python_bin=$(node components/core/run.mjs --python-path)
PYTHONPATH="$repo/components/core/engine" "$python_bin" -m pytest -q components/core/engine/tests
AB_TEST_ROOT=$(mktemp -d)
export AB_TEST_ROOT
trap 'rm -rf "$AB_TEST_ROOT"' EXIT
mkdir -p "$AB_TEST_ROOT/bin" "$AB_TEST_ROOT/state" "$AB_TEST_ROOT/work" "$AB_TEST_ROOT/proj"
cp components/agent-bridge/test/mock-cli.mjs "$AB_TEST_ROOT/bin/mock-cli.mjs"
chmod +x "$AB_TEST_ROOT/bin/mock-cli.mjs"
for agent in codex kimi opencode agy dsh; do
  ln -s "$AB_TEST_ROOT/bin/mock-cli.mjs" "$AB_TEST_ROOT/bin/$agent"
done
# Prevent login-shell PATH discovery from replacing the test executables.
export SHELL=/nonexistent
for suite in e2e resilience proxy; do
  node "components/agent-bridge/test/$suite.mjs"
done
