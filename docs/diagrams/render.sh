#!/usr/bin/env bash
# Renders every docs/diagrams/*.mmd to SVG for pages (e.g. Confluence) that cannot render Mermaid.
set -euo pipefail
cd "$(dirname "$0")"
for src in *.mmd; do
  npx --yes @mermaid-js/mermaid-cli@11 -c mermaid-config.json -i "$src" -o "${src%.mmd}.svg" -b white
done
