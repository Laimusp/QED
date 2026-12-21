#!/bin/bash
# QED mini-agent (T-314) for macOS: takes files and commands from the QED board of the person's PC.
# Put here by the board's install line (install.sh), started by launchd (~/Library/LaunchAgents/qed.agent.plist),
# updated by the board itself. Nothing but bash 3.2, curl, base64 and osascript of macOS.
# The way: GET <url>/api/agent/poll waits for a job up to 25 s; a job is lines of text (SPEC «Мини-агент»).
QED_AGENT_VERSION=2

DIR="${QED_AGENT_DIR:-$HOME/.qed-agent}"
OS_NAME="${QED_AGENT_OS:-macos}"
RUN_SHELL="${QED_AGENT_SHELL:-/bin/zsh}"
LOG="$DIR/agent.log"
TMP="$DIR/tmp"
CFG="$DIR/curl.cfg"
LABEL="qed.agent"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
OUTPUT_MAX=262144
# the output of a command on the disk at most while it runs: more — it is stopped (the disk is the person's)
OUTPUT_DISK_MAX=67108864
# a command tells the board «still on» this often; the board says when the job ended there (its time, the device revoked)
BEAT="${QED_AGENT_BEAT:-10}"
case "$BEAT" in ''|*[!0-9]*) BEAT=10 ;; esac

URL=$(cat "$DIR/url" 2>/dev/null)
MYKEY=$(cat "$DIR/key" 2>/dev/null)
if [ -z "$URL" ] || [ -z "$MYKEY" ] || [ ! -f "$CFG" ]; then
  echo "QED: мини-агент не настроен — нет адреса или ключа в $DIR" >&2
  exit 0
fi
umask 077
mkdir -p "$TMP"
# the log of a long-lived agent stays small (at the start and on every poll)
trim_log() { if [ -f "$LOG" ] && [ "$(wc -c < "$LOG" | tr -d ' ')" -gt 1048576 ]; then : > "$LOG"; fi; }
trim_log

log() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >> "$LOG"; }

# one agent per folder: a second one (started by hand, a copy of the folder) would share its temporary files
LOCK="$DIR/run.lock"
lock_alive() {
  local c
  kill -0 "$1" 2>/dev/null || return 1
  c=$(ps -p "$1" -o command= 2>/dev/null) || return 0
  case "$c" in *agent.sh*) return 0 ;; esac
  return 1
}
i=0
until mkdir "$LOCK" 2>/dev/null; do
  OLD=$(cat "$LOCK/pid" 2>/dev/null)
  if [ -n "$OLD" ] && lock_alive "$OLD"; then
    # an older agent of a new install is still going away: a moment for it
    i=$((i + 1))
    if [ $i -ge 15 ]; then log "уже запущен (процесс $OLD) — этот выходит"; exit 0; fi
    sleep 1
  else
    rm -rf "$LOCK"
  fi
done
echo $$ > "$LOCK/pid"
# going away (launchd stops it, a new install): the command it runs goes too
CUR_PGID=""
WD_PID=""
HB_PID=""
release() {
  if [ -n "$CUR_PGID" ]; then kill -KILL -- -"$CUR_PGID" 2>/dev/null; fi
  for p in $WD_PID $HB_PID; do kill -- -"$p" 2>/dev/null || kill "$p" 2>/dev/null; done
  if [ "$(cat "$LOCK/pid" 2>/dev/null)" = "$$" ]; then rm -rf "$LOCK"; fi
}
trap 'release' EXIT
trap 'exit 0' TERM INT HUP
b64e() { printf '%s' "$1" | base64 | tr -d '\n'; }
b64d() { printf '%s' "$1" | base64 --decode 2>/dev/null; }
qcurl() { curl -sS -K "$CFG" --connect-timeout 15 "$@"; }

HOST_NAME=$(scutil --get ComputerName 2>/dev/null || hostname 2>/dev/null || echo "")
HOST_Q=$(b64e "$HOST_NAME" | tr '+/' '-_' | tr -d '=')

# a window on the screen: «Разрешить» → 0; anything else (no, no answer in 60 s, no window) → 1, the reason in ASK_WHY
ASK_WHY=""
OSA='on run argv
  try
    set d to display dialog (item 1 of argv) with title "QED" buttons {"Отклонить", "Разрешить"} default button "Отклонить" cancel button "Отклонить" with icon caution giving up after 60
    if gave up of d then return "timeout"
    return button returned of d
  on error number n
    if n is -128 then return "no"
    return "error"
  end try
end run'
ask() {
  local r
  if [ -n "${QED_AGENT_ASK:-}" ]; then
    r="$QED_AGENT_ASK"
  else
    r=$(printf '%s' "$OSA" | /usr/bin/osascript - "$1" 2>/dev/null)
  fi
  case "$r" in
    yes|"Разрешить") return 0 ;;
    timeout) ASK_WHY="на устройстве никто не ответил за 60 с" ;;
    error|"") ASK_WHY="окно подтверждения на устройстве не открылось" ;;
    *) ASK_WHY="отклонено на устройстве" ;;
  esac
  return 1
}

base_dir() {
  case "$1" in
    desktop) printf '%s' "$HOME/Desktop" ;;
    downloads) printf '%s' "$HOME/Downloads" ;;
    documents) printf '%s' "$HOME/Documents" ;;
    *) printf '%s' "$HOME" ;;
  esac
}

# «name (2).ext» next to a file that is there already
unique() {
  local p="$1" d b ext stem i=2
  d=$(dirname "$p"); b=$(basename "$p")
  case "$b" in
    ?*.*) ext=".${b##*.}"; stem="${b%.*}" ;;
    *) ext=""; stem="$b" ;;
  esac
  while taken "$d/$stem ($i)$ext"; do i=$((i + 1)); done
  printf '%s' "$d/$stem ($i)$ext"
}

# a name taken: a file, a folder or a link (a dangling one too)
taken() { [ -e "$1" ] || [ -L "$1" ]; }
fsize() { stat -c %s "$1" 2>/dev/null || stat -f %z "$1" 2>/dev/null || wc -c < "$1" | tr -d ' '; }

# Only a positive reply from the board authorizes a job.
still_on() {
  local c
  c=$(qcurl --max-time 15 -o /dev/null -w '%{http_code}' -X POST -d '' "$URL/api/agent/jobs/$JOB_ID/alive" 2>/dev/null) || return 1
  [ "$c" = 204 ]
}

# a folder closed to bash by macOS (privacy): where the person allows it
TCC_WHY="нет доступа к папке — Системные настройки → Конфиденциальность и безопасность → Файлы и папки (или Полный доступ к диску) → разреши bash"
closed() { grep -qi 'not permitted\|permission denied' "$TMP/err" 2>/dev/null; }

# the process group of a command: TERM, then KILL what ignored it
stop_group() {
  kill -TERM -- -"$1" 2>/dev/null || kill -TERM "$1" 2>/dev/null
  sleep 3
  kill -KILL -- -"$1" 2>/dev/null || kill -KILL "$1" 2>/dev/null
}

# the result: header lines in $RES, the output (if any) in $TMP/out
RES=""
res() { RES="$RES$*
"; }
post_result() {
  { printf 'qed-result 1\n%s' "$RES"; if [ -f "$TMP/out" ]; then printf 'output\n'; cat "$TMP/out"; fi; } > "$TMP/result"
  local code tries=0
  while [ $tries -lt 3 ]; do
    code=$(qcurl --max-time 120 -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: text/plain; charset=utf-8' --data-binary @- "$URL/api/agent/jobs/$JOB_ID/result" < "$TMP/result" 2>>"$LOG")
    case "$code" in
      2*|404|401) return 0 ;;
      # too big for the board: it learns why at least
      413) printf 'qed-result 1\nerror %s\n' "$(b64e "ответ устройства больше, чем принимает доска")" > "$TMP/result"; tries=$((tries + 1)); continue ;;
      000|408|429|5*) ;;
      *) log "ответ на задание $JOB_ID не принят (код $code)"; return 0 ;;
    esac
    tries=$((tries + 1)); sleep 3
  done
  log "ответ на задание $JOB_ID не отправлен (код $code)"
}

do_put() {
  local e n rest size rel want dest part code got q existing="" count=0 i
  # the files the window names: only they are replaced (one that comes meanwhile gets « (2)»)
  : > "$TMP/existing"
  if [ "$REPLACE" = 1 ]; then
    for e in "${FILES[@]}"; do
      rel=$(b64d "${e##* }")
      if taken "$TARGET/$rel"; then
        printf '%s\n' "$rel" >> "$TMP/existing"
        count=$((count + 1))
        if [ $count -le 10 ]; then existing="$existing
$rel"; fi
      fi
    done
    if [ $count -gt 10 ]; then existing="$existing
…и ещё $((count - 10))"; fi
  fi
  # one window: what QED asked to confirm, and the files it would replace
  q="$CONFIRM"
  if [ $count -gt 0 ]; then q="${q:+$q

}QED заменит на этом Mac файлы ($count) в «$TARGET»:$existing"; fi
  if [ -n "$q" ]; then
    if ! ask "$q

Разрешить?"; then res "refused $(b64e "$ASK_WHY")"; return; fi
  fi
  if ! still_on; then res "error $(b64e "ПК не подтвердил задание — файлы не записаны")"; return; fi
  if ! mkdir -p "$TARGET" 2>"$TMP/err"; then
    if closed; then res "error $(b64e "$TCC_WHY")"; else res "error $(b64e "папка не создаётся: $TARGET — $(head -c 300 "$TMP/err")")"; fi
    return
  fi
  for e in "${FILES[@]}"; do
    n=${e%% *}; rest=${e#* }; size=${rest%% *}; rel=$(b64d "${rest#* }")
    want="$TARGET/$rel"; dest="$want"
    if ! mkdir -p "$(dirname "$want")" 2>"$TMP/err"; then
      if closed; then res "placed $n err $(b64e "$TCC_WHY")"; else res "placed $n err $(b64e "папка не создаётся: $(head -c 300 "$TMP/err")")"; fi
      continue
    fi
    if [ "$REPLACE" = 1 ] && [ -d "$want" ]; then res "placed $n err $(b64e "на месте файла папка: $want")"; continue; fi
    # its own name while it comes: a file of the person never gets cut
    part="$(dirname "$want")/.qed-$JOB_ID-$n.qedpart"
    # no limit on the whole file (a big one at a slow link takes long), only on a stall
    code=$(qcurl --speed-limit 1 --speed-time 120 -o "$part" -w '%{http_code}' "$URL/api/agent/jobs/$JOB_ID/files/$n" 2>"$TMP/err")
    got=$(wc -c < "$part" 2>/dev/null | tr -d ' ')
    if [ "$code" != 200 ] || [ "$got" != "$size" ]; then
      rm -f "$part"
      # the device revoked or the job over at the board: the rest is not asked for
      case "$code" in 401|404|410) log "передача файлов прервана: задание снято на ПК (код $code)"; return ;; esac
      if closed; then res "placed $n err $(b64e "$TCC_WHY")"; else res "placed $n err $(b64e "не скачан (код $code, байт $got из $size)")"; fi
      continue
    fi
    if ! still_on; then rm -f "$part"; res "error $(b64e "ПК не подтвердил задание — передача остановлена")"; return; fi
    if [ "$REPLACE" = 1 ] && grep -Fxq -- "$rel" "$TMP/existing"; then
      # a file the window named — replaced; a folder that took its place meanwhile is not
      if [ -d "$dest" ]; then rm -f "$part"; res "placed $n err $(b64e "на месте файла папка: $want")"; continue; fi
      if mv -f "$part" "$dest" 2>"$TMP/err"; then res "placed $n ok $(b64e "$dest")"; else rm -f "$part"; res "placed $n err $(b64e "$(head -c 300 "$TMP/err")")"; fi
      continue
    fi
    # never over what is there (it may have come meanwhile): the next free «name (2).ext»
    i=0
    while [ $i -lt 20 ]; do
      if taken "$dest"; then dest=$(unique "$want"); fi
      mv -n "$part" "$dest" 2>"$TMP/err"
      if [ ! -e "$part" ] || ! taken "$dest"; then break; fi
      i=$((i + 1))
    done
    if [ -e "$part" ]; then rm -f "$part"; res "placed $n err $(b64e "не перенесён: $(head -c 300 "$TMP/err")")"; else res "placed $n ok $(b64e "$dest")"; fi
  done
}

do_run() {
  local pid wd hb rc size cut=""
  if [ -n "$CONFIRM" ]; then
    if ! ask "$CONFIRM"; then res "refused $(b64e "$ASK_WHY")"; return; fi
  fi
  if ! still_on; then res "error $(b64e "ПК не подтвердил задание — команда не запущена")"; return; fi
  if [ ! -d "$TARGET" ]; then res "error $(b64e "папки нет: $TARGET")"; return; fi
  rm -f "$TMP/timedout" "$TMP/stopped" "$TMP/flood"
  ( cd "$TARGET" && exec "$RUN_SHELL" -l -c "$CMD" ) > "$TMP/out" 2>&1 < /dev/null &
  pid=$!
  CUR_PGID=$pid
  ( sleep "$TIMEOUT"; touch "$TMP/timedout"; stop_group "$pid" ) > /dev/null 2>&1 &
  wd=$!
  WD_PID=$wd
  # every second: the output on the disk stays bounded; every BEAT — «still on» to the board, and the job ended there
  # (its time, the device revoked) stops the command
  ( t=0
    while sleep 1; do
      t=$((t + 1))
      if [ "$(fsize "$TMP/out")" -gt $OUTPUT_DISK_MAX ]; then touch "$TMP/flood"; stop_group "$pid"; break; fi
      if [ $((t % BEAT)) -eq 0 ]; then
        if ! still_on; then touch "$TMP/stopped"; stop_group "$pid"; break; fi
      fi
    done ) > /dev/null 2>&1 &
  hb=$!
  HB_PID=$hb
  wait "$pid"; rc=$?
  kill -- -"$wd" 2>/dev/null || kill "$wd" 2>/dev/null
  kill -- -"$hb" 2>/dev/null || kill "$hb" 2>/dev/null
  wait "$wd" 2>/dev/null
  wait "$hb" 2>/dev/null
  WD_PID=""; HB_PID=""
  # stopped: what of the command ignored TERM goes too (the watchdog is gone before its KILL)
  if [ -f "$TMP/timedout" ] || [ -f "$TMP/stopped" ] || [ -f "$TMP/flood" ]; then kill -KILL -- -"$pid" 2>/dev/null; fi
  CUR_PGID=""
  size=$(fsize "$TMP/out")
  if [ "$size" -gt $OUTPUT_MAX ]; then tail -c $OUTPUT_MAX "$TMP/out" > "$TMP/out.cut" && mv -f "$TMP/out.cut" "$TMP/out"; cut=1; fi
  if [ -f "$TMP/stopped" ]; then res "exit none"; printf '\nQED: команда остановлена — ПК не подтвердил задание\n' >> "$TMP/out"
  elif [ -f "$TMP/flood" ]; then res "exit none"; printf '\nQED: команда остановлена — вывода больше %s МБ\n' $((OUTPUT_DISK_MAX / 1048576)) >> "$TMP/out"
  elif [ -f "$TMP/timedout" ]; then res "exit none"; printf '\nQED: команда остановлена — дольше %s с\n' "$TIMEOUT" >> "$TMP/out"
  else res "exit $rc"; fi
  if [ -n "$cut" ]; then res "cut 1"; fi
}

do_update() {
  local code
  code=$(qcurl --max-time 120 -o "$TMP/new.sh" -w '%{http_code}' "$URL/api/agent/script?os=$OS_NAME" 2>>"$LOG")
  if [ "$code" != 200 ] || [ "$(head -n 1 "$TMP/new.sh")" != '#!/bin/bash' ] || ! grep -q '^QED_AGENT_VERSION=' "$TMP/new.sh"; then
    log "обновление не скачано (код $code)"
    return
  fi
  cp "$TMP/new.sh" "$DIR/agent.sh.new" && chmod 700 "$DIR/agent.sh.new" && mv -f "$DIR/agent.sh.new" "$DIR/agent.sh" || { log "обновление не записано"; return; }
  log "обновлён — перезапуск"
  exit 75
}

# the key was revoked on the PC: the agent leaves the device — unless a new install already put another key here
self_remove() {
  if [ "$(cat "$DIR/key" 2>/dev/null)" != "$MYKEY" ]; then exit 0; fi
  log "ключ отозван на ПК — мини-агент убирает себя"
  if [ -z "${QED_AGENT_NO_AUTOSTART:-}" ]; then rm -f "$PLIST"; fi
  rm -rf "$TMP"
  rm -f "$DIR/key" "$DIR/curl.cfg" "$DIR/url" "$DIR/agent.sh" "$DIR/state"
  exit 0
}

handle_job() {
  local f="$1" k a b c magic
  JOB_ID=""; KIND=""; CONFIRM=""; BASE="home"; SUBDIR=""; REPLACE=0; TIMEOUT=120; CMD=""; FILES=(); RES=""
  rm -f "$TMP/out"
  IFS= read -r magic < "$f"
  if [ "$magic" != "qed-job 1" ] || ! grep -qx 'end' "$f"; then log "задание не того вида или пришло не целиком"; return; fi
  while IFS=' ' read -r k a b c; do
    case "$k" in
      id) JOB_ID="$a" ;;
      kind) KIND="$a" ;;
      confirm) CONFIRM=$(b64d "$a") ;;
      base) BASE="$a" ;;
      dir) SUBDIR=$(b64d "$a") ;;
      replace) REPLACE="$a" ;;
      timeout) TIMEOUT="$a" ;;
      cmd) CMD=$(b64d "$a") ;;
      file) FILES[${#FILES[@]}]="$a $b $c" ;;
    esac
  done < "$f"
  case "$JOB_ID" in ''|*[!A-Za-z0-9_-]*) log "у задания нет номера"; return ;; esac
  case "$TIMEOUT" in ''|*[!0-9]*) TIMEOUT=120 ;; esac
  if [ "$BASE" = abs ]; then TARGET="$SUBDIR"; else TARGET=$(base_dir "$BASE"); [ -n "$SUBDIR" ] && TARGET="$TARGET/$SUBDIR"; fi
  case "$KIND" in
    update) do_update; return ;;
    ping) res "host $(b64e "$HOST_NAME")"; res "desktop $(b64e "$HOME/Desktop")"; res "exit 0" ;;
    put) do_put ;;
    run) do_run ;;
    *) res "error $(b64e "этот мини-агент не знает задания «$KIND» — обнови его: Настройки → Устройства → «Настроить агента»")" ;;
  esac
  post_result
  rm -f "$TMP/out" "$TMP/result"
}

set -m 2>/dev/null
log "запущен (версия $QED_AGENT_VERSION), доска $URL"
FAILS=0
ONLINE=""
LASTFAIL=""
while :; do
  trim_log
  rm -f "$TMP/job"
  CODE=$(qcurl --max-time 60 -o "$TMP/job" -w '%{http_code}' "$URL/api/agent/poll?v=$QED_AGENT_VERSION&os=$OS_NAME&host=$HOST_Q" 2>>"$LOG")
  case "$CODE" in
    200|204)
      FAILS=0; LASTFAIL=
      if [ -z "$ONLINE" ]; then ONLINE=1; printf 'online %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" > "$DIR/state"; log "на связи"; fi
      if [ "$CODE" = 200 ]; then handle_job "$TMP/job"; fi
      ;;
    401)
      if grep -q 'agent-revoked' "$TMP/job" 2>/dev/null; then self_remove; fi
      # another install took the device's key: here (then the key file changed) or on another computer
      if grep -q 'agent-replaced' "$TMP/job" 2>/dev/null; then sleep 30; self_remove; fi
      ONLINE=""; sleep 30
      ;;
    *)
      FAILS=$((FAILS + 1))
      # each new reason once, the first one too (the install sends the person here when the agent did not connect)
      if [ -n "$ONLINE" ] || [ "$CODE" != "$LASTFAIL" ]; then log "доска не ответила (код $CODE)"; fi
      ONLINE=""; LASTFAIL="$CODE"
      if [ $FAILS -lt 12 ]; then sleep $((FAILS * 5)); else sleep 60; fi
      ;;
  esac
done
