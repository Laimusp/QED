#!/bin/bash
# QED mini-agent (T-314): the install for macOS. The board gives it once with this device's key (the line
# `curl -fsSL '<url>' | bash` works once); it puts the agent into ~/.qed-agent, starts it with launchd at every login
# and waits until it connects. Run again — the agent of an older install is stopped and replaced.
set -eu
QED_URL='__QED_URL__'
QED_KEY='__QED_KEY__'
DIR="${QED_AGENT_DIR:-$HOME/.qed-agent}"
LABEL='qed.agent'
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
UIDN=$(id -u)

say() { printf 'QED: %s\n' "$*"; }
xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }

# all of it in a function: `curl … | bash` reads the whole script before the first command runs
main() {
  if [ -z "${QED_AGENT_NO_AUTOSTART:-}" ]; then
    launchctl bootout "gui/$UIDN/$LABEL" >/dev/null 2>&1 || launchctl unload "$PLIST" >/dev/null 2>&1 || true
  fi
  umask 077
  mkdir -p "$DIR"
  chmod 700 "$DIR"
  rm -f "$DIR/state"
  printf '%s' "$QED_URL" > "$DIR/url"
  printf '%s' "$QED_KEY" > "$DIR/key"
  printf 'header = "Authorization: Bearer %s"\n' "$QED_KEY" > "$DIR/curl.cfg"
  printf '%s' '__QED_AGENT_B64__' | base64 --decode > "$DIR/agent.sh.new"
  chmod 700 "$DIR/agent.sh.new"
  mv -f "$DIR/agent.sh.new" "$DIR/agent.sh"

  if [ -n "${QED_AGENT_NO_AUTOSTART:-}" ]; then
    say "мини-агент записан в $DIR (без автозапуска)"
    exit 0
  fi

  mkdir -p "$HOME/Library/LaunchAgents"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>$(xml "$DIR/agent.sh")</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$(xml "$DIR/agent.log")</string>
  <key>StandardErrorPath</key><string>$(xml "$DIR/agent.log")</string>
</dict>
</plist>
EOF
  chmod 644 "$PLIST"
  # switched off by hand before (launchctl disable, Login Items): on again; the older one may still be going away
  launchctl enable "gui/$UIDN/$LABEL" >/dev/null 2>&1 || true
  i=0
  until launchctl bootstrap "gui/$UIDN" "$PLIST" 2>/dev/null; do
    i=$((i + 1))
    if [ $i -ge 5 ]; then launchctl load -w "$PLIST"; break; fi
    sleep 1
  done

  say "мини-агент установлен, подключаюсь к доске…"
  i=0
  while [ $i -lt 30 ]; do
    if [ -f "$DIR/state" ]; then
      say "мини-агент на связи — он будет запускаться сам при входе в macOS"
      exit 0
    fi
    sleep 1
    i=$((i + 1))
  done
  say "мини-агент установлен, но к доске пока не подключился — журнал: $DIR/agent.log"
  exit 1
}

main
