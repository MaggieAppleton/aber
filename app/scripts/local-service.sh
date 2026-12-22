#!/bin/bash
# Always-on local Aber on 127.0.0.1:3000 as a launchd user agent, against ~/aber-data.
# Runs from a private copy of `main` in ~/aber-release, so edits or builds in the
# checkout never affect the running server. Secrets stay in the checkout's .env.
#
# Usage: local-service.sh install|update|restart|stop|start|status|logs|uninstall
set -euo pipefail

LABEL=local.aber
CHECKOUT=${ABER_CHECKOUT:-$HOME/Projects/aber}
RELEASE=${ABER_RELEASE_DIR:-$HOME/aber-release}
DATA=${ABER_DATA_DIR:-$HOME/aber-data}
LOGS=$HOME/Library/Logs/Aber
PLIST=$HOME/Library/LaunchAgents/$LABEL.plist
DOMAIN=gui/$(id -u)
NODE=${ABER_NODE:-$(command -v node)}

build() {
  local sha dir
  sha=$(git -C "$CHECKOUT" rev-parse --short main)
  dir=$RELEASE/$sha
  mkdir -p "$RELEASE"
  if [ ! -f "$dir/app/dist/server/index.js" ]; then
    rm -rf "$dir"; mkdir -p "$dir"
    git -C "$CHECKOUT" archive main | tar -x -C "$dir"
    # Prefer a copy-on-write clone of the checkout's dependencies when the lockfile matches; else npm ci.
    if cmp -s "$CHECKOUT/app/package-lock.json" "$dir/app/package-lock.json" && [ -d "$CHECKOUT/app/node_modules" ]; then
      cp -Rc "$CHECKOUT/app/node_modules" "$dir/app/node_modules"
    else
      (cd "$dir/app" && npm ci --no-audit --no-fund)
    fi
    (cd "$dir/app" && npm run build)
  fi
  ln -sfn "$dir" "$RELEASE/current"
  echo "release: $sha"
}

write_plist() {
  mkdir -p "$LOGS" "$DATA" "$(dirname "$PLIST")"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$NODE</string><string>dist/server/index.js</string></array>
  <key>WorkingDirectory</key><string>$RELEASE/current/app</string>
  <key>EnvironmentVariables</key><dict>
    <key>ABER_DATA_DIR</key><string>$DATA</string>
    <key>ABER_ENV_FILE</key><string>$CHECKOUT/.env</string>
    <key>PORT</key><string>3000</string>
    <key>NODE_ENV</key><string>production</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>StandardOutPath</key><string>$LOGS/aber.log</string>
  <key>StandardErrorPath</key><string>$LOGS/aber.log</string>
</dict></plist>
EOF
}

load() { launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true; launchctl bootstrap "$DOMAIN" "$PLIST"; }

case "${1:-status}" in
  install) build; write_plist; load ;;
  update) build; launchctl kickstart -k "$DOMAIN/$LABEL" ;;
  restart) launchctl kickstart -k "$DOMAIN/$LABEL" ;;
  start) load ;;
  stop) launchctl bootout "$DOMAIN/$LABEL" ;;
  uninstall) launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true; rm -f "$PLIST" ;;
  status) launchctl print "$DOMAIN/$LABEL" 2>/dev/null | grep -E "state|pid|last exit" || echo "not loaded"
          curl -fsS -o /dev/null -w "healthz %{http_code}\n" http://127.0.0.1:3000/healthz || true ;;
  logs) tail -n 100 -f "$LOGS/aber.log" ;;
  *) echo "usage: $0 install|update|restart|start|stop|status|logs|uninstall" >&2; exit 1 ;;
esac
