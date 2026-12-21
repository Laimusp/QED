#!/bin/bash
# QED (T-033, T-034): the VPS side of the channel PC <-> devices (src/skills/remote.ts).
# `qed remote` runs it as root over the admin SSH alias: ssh <alias> 'bash -s -- <command> ...' < vps.sh
#
#   check <domain|-> [<port>...]              read-only: what the setup would find (sshd, the ports, nginx)
#   setup <type> <b64> <domain> <port>       the channel user, its key, sshd_config.d/qed.conf and the nginx route
#   status                                   the channel, its listener and nginx
# - qed-pc has no shell, and may only listen for the TLS listener on loopback.
# - The sshd config is checked with `sshd -t` before the reload; a broken one is put back.
# - The route of nginx (T-034): nginx routes 443 by the name in the TLS hello (stream, ssl_preread, `map
#   $ssl_preread_server_name $sni_upstream { … }` — a VPN or proxies of the owner may live there). Only two things change:
#   the file /etc/nginx/qed-sni.conf (`<domain> 127.0.0.1:<port>;`) and the line `include /etc/nginx/qed-sni.conf;`
#   inside that map block of /etc/nginx/nginx.conf. A config nginx refuses already → no change; a copy
#   nginx.conf.bak-qed-<time> before the edit; `nginx -t` after it, and only then the reload; a refused test or reload
#   puts both files back. No nginx, no ssl_preread, two such map blocks, the domain routed there already → a refusal
#   before any change.
#   A VPS without such a router (T-186: no map block and no `stream` block in nginx.conf, port 443 free): the run appends
#   its own `stream` block to nginx.conf — that map with the include and a server on 443 passing by the name — under
#   the same copy, `nginx -t` and put-back; after the reload nginx must hold 443 (else both files go back), and an
#   active ufw is told to let 443/tcp in. The next run finds that map block and changes only qed-sni.conf.
#   nginx never decrypts it: TLS ends on the PC.
# - A refusal or a failed command halfway puts back what this run changed and has not confirmed (put_back on exit).
# Output for qed: `key=value` lines; a refusal — `error=<code>` (+ `detail=…`) and exit code 3.
# QED_VPS_LIB=1: the functions only, nothing runs (tests source them; only then QED_NGINX, QED_NGINX_CONF and
# QED_SNI_FILE stand for the binary and the files of nginx).
set -euo pipefail
umask 022
# ranges like [a-z] and the tools' messages (ufw, ss) by bytes and in English: under ru_RU.UTF-8 or en_US.UTF-8 a regex
# [a-z] may take capitals too (bash of MSYS, older glibc), and «QED.example.com» would pass as a domain
# The checks of what comes from outside (valid_domain, valid_port…) use ranges such as [a-z]: only in the C locale do
# they mean ASCII — in ru_RU.UTF-8 or en_US.UTF-8 bash's [a-z] took «QED.example.com» too (Git Bash, 05.11). Not
# only the checks: exported, the programs this script runs keep their own locale no more — they answer in C too.
export LC_ALL=C

PC_USER=qed-pc
CONF=/etc/ssh/sshd_config.d/qed.conf
MAIN=/etc/ssh/sshd_config
TAG_PC=qed-pc
NGINX_CONF=/etc/nginx/nginx.conf
SNI_FILE=/etc/nginx/qed-sni.conf
NGINX_FORCED=""
SS_FORCED=""
if [ "${QED_VPS_LIB:-}" = 1 ]; then
  NGINX_CONF=${QED_NGINX_CONF:-$NGINX_CONF}
  SNI_FILE=${QED_SNI_FILE:-$SNI_FILE}
  NGINX_FORCED=${QED_NGINX:-}
  SS_FORCED=${QED_SS:-}
fi
# `ss` (who listens on a port): QED_SS stands for it in tests; has_ss — false where there is none (the tests' Windows)
ss_run() { if [ -n "$SS_FORCED" ]; then "$SS_FORCED" "$@"; else ss "$@"; fi; }
has_ss() { [ -n "$SS_FORCED" ] || command -v ss >/dev/null 2>&1; }
SSHD=/usr/sbin/sshd
NOLOGIN=/usr/sbin/nologin

say() { printf '%s\n' "$*"; }
die() {
  say "error=$1"
  [ $# -gt 1 ] && say "detail=$2"
  exit 3
}

# What this run changed and has not confirmed yet — put back on any exit before that (a refusal, a failed command):
PENDING_CONF=""       # qed.conf before the change: the path of its copy, «new» — there was none
PENDING_KEYS=""       # an authorized_keys before the change: the path of its copy, «new» — there was none …
PENDING_KEYS_FILE=""  # … and that file
PENDING_SNI=""        # qed-sni.conf before the change: the path of its copy, «new» — there was none
PENDING_NGINX=""      # nginx.conf before the edit: its copy nginx.conf.bak-qed-<time> …
PENDING_NGINX_FILE="" # … and the edited file (the real one behind a link)
PENDING_TMP=""        # a temp file not moved into place yet
PENDING_RELOAD=""     # nginx has reloaded with our own stream block: the files that go back need a reload too
put_back() {
  set +e
  [ -z "$PENDING_TMP" ] || rm -f "$PENDING_TMP"
  if [ -n "$PENDING_CONF" ]; then
    if [ "$PENDING_CONF" = new ]; then rm -f "$CONF"; else mv -f "$PENDING_CONF" "$CONF"; fi
    say "conf=restored"
  fi
  if [ -n "$PENDING_KEYS" ]; then
    if [ "$PENDING_KEYS" = new ]; then rm -f "$PENDING_KEYS_FILE"; else mv -f "$PENDING_KEYS" "$PENDING_KEYS_FILE"; fi
  fi
  if [ -n "$PENDING_SNI" ]; then
    if [ "$PENDING_SNI" = new ]; then rm -f "$SNI_FILE"; else mv -f "$PENDING_SNI" "$SNI_FILE"; fi
  fi
  if [ -n "$PENDING_NGINX" ]; then
    if cp -p "$PENDING_NGINX" "$PENDING_NGINX_FILE"; then rm -f "$PENDING_NGINX"; else say "nginx-restore=failed $PENDING_NGINX"; fi
  fi
  if [ -n "$PENDING_SNI$PENDING_NGINX" ]; then say "nginx=restored"; fi
  if [ -n "$PENDING_RELOAD" ]; then
    if command -v systemctl >/dev/null 2>&1; then systemctl reload nginx >/dev/null 2>&1; else "$NGX" -s reload >/dev/null 2>&1; fi
  fi
  PENDING_TMP="" PENDING_CONF="" PENDING_KEYS="" PENDING_SNI="" PENDING_NGINX="" PENDING_RELOAD=""
}
trap put_back EXIT

# Letters and digits spelled out, not as ranges: under en_US.UTF-8 or ru_RU.UTF-8 bash's `[a-z]` follows the collation
# order (aAbB…, é between e and f) and takes «QED.example.com» and «café» too; only C and C.UTF-8 keep it ASCII.
# The checks run in the C locale (`local LC_ALL=C`) as well, whatever LC_ALL a caller set after the top of the file:
# a range like [a-z] goes by the locale's collation — it takes «QED» and «é» too, and «QED.example.com» passed for an
# address
LOWER=abcdefghijklmnopqrstuvwxyz
UPPER=ABCDEFGHIJKLMNOPQRSTUVWXYZ
DIGITS=0123456789
valid_port() { local LC_ALL=C; [[ "$1" =~ ^[$DIGITS]{4,5}$ ]] && [ "$1" -ge 1024 ] && [ "$1" -le 65535 ]; }
# a comma list of ports, or «-» — none
valid_ports() {
  local LC_ALL=C
  [ "$1" = - ] && return 0
  [[ "$1" =~ ^[$DIGITS]+(,[$DIGITS]+)*$ ]] || return 1
  local p
  for p in ${1//,/ }; do valid_port "$p" || return 1; done
}
valid_domain() { local LC_ALL=C; [ ${#1} -le 253 ] && [[ "$1" =~ ^([$LOWER$DIGITS]([$LOWER$DIGITS-]{0,61}[$LOWER$DIGITS])?\.)+[$LOWER]{2,63}$ ]]; }
valid_type() {
  case "$1" in
    ssh-ed25519 | sk-ssh-ed25519@openssh.com | ecdsa-sha2-nistp256 | ecdsa-sha2-nistp384 | ecdsa-sha2-nistp521 | ssh-rsa) return 0 ;;
    *) return 1 ;;
  esac
}
valid_b64() { local LC_ALL=C; [[ "$1" =~ ^[$UPPER$LOWER$DIGITS+/]{40,}={0,2}$ ]]; }

# a shell that refuses to run anything; looked up once in main: a `die` inside $(…) would only leave the subshell
find_nologin() {
  local s
  for s in /usr/sbin/nologin /sbin/nologin /usr/bin/nologin /bin/false; do
    if [ -x "$s" ]; then
      NOLOGIN=$s
      return 0
    fi
  done
  die no-nologin
}

include_ok() {
  grep -Eiq '^[[:space:]]*Include[[:space:]]+(/etc/ssh/)?sshd_config\.d/\*\.conf' "$MAIN"
}

# who listens on <addr>:<port>: empty — nobody, else the first process name from `ss -p` (root sees them all); awk
# reads to the end: an early exit would kill ss with SIGPIPE, and pipefail would take that for a failure
listener() {
  ss_run -ltnp 2>/dev/null | awk -v p=":$1" '
    !found && substr($4, length($4) - length(p) + 1) == p {
      found = 1
      if (match($0, /users:\(\("[^"]*"/)) print substr($0, RSTART + 9, RLENGTH - 10)
      else print "?"
    }' || true
}

ensure_user() {
  local u=$1
  if ! id -u "$u" >/dev/null 2>&1; then
    useradd --system --create-home --home-dir "/home/$u" --shell "$NOLOGIN" "$u"
    say "user-created=$u"
  fi
  usermod -s "$NOLOGIN" "$u"
  # no password, but not «locked» either: sshd without PAM turns away an account whose password starts with «!»
  usermod -p '*' "$u"
  local home
  home=$(getent passwd "$u" | cut -d: -f6)
  [ -n "$home" ] && [ -d "$home" ] || die no-home "$u"
  chmod go-w "$home"
  install -d -m 755 -o root -g root "$home/.ssh"
  [ -f "$home/.ssh/authorized_keys" ] || install -m 644 -o root -g root /dev/null "$home/.ssh/authorized_keys"
  chown root:root "$home/.ssh/authorized_keys"
  chmod 644 "$home/.ssh/authorized_keys"
}

keys_file() { printf '%s/.ssh/authorized_keys' "$(getent passwd "$1" | cut -d: -f6)"; }

# replace the line whose last field is the tag $2 (or add it) in the authorized_keys of user $1; $3 — the new line,
# empty — remove. The file before the first change of this run is kept until the run holds (put_back, keys_hold).
put_key() {
  local file tmp copy
  file=$(keys_file "$1")
  tmp=$(mktemp "$file.qed.XXXXXX")
  PENDING_TMP=$tmp
  if [ -f "$file" ]; then awk -v t="$2" 'NF && $NF != t' "$file" >"$tmp"; fi
  if [ -n "$3" ]; then printf '%s\n' "$3" >>"$tmp"; fi
  chown root:root "$tmp"
  chmod 644 "$tmp"
  if [ -f "$file" ] && cmp -s "$tmp" "$file"; then
    rm -f "$tmp"
    PENDING_TMP=""
    return 0
  fi
  if [ -z "$PENDING_KEYS" ]; then
    if [ -f "$file" ]; then
      copy=$(mktemp "$file.qed-old.XXXXXX")
      cp -p "$file" "$copy"
      PENDING_KEYS=$copy
    else
      PENDING_KEYS=new
    fi
    PENDING_KEYS_FILE=$file
  fi
  mv -f "$tmp" "$file"
  PENDING_TMP=""
}

# the key changes of this run hold: the copy kept for put_back goes
keys_hold() {
  if [ -n "$PENDING_KEYS" ] && [ "$PENDING_KEYS" != new ]; then rm -f "$PENDING_KEYS"; fi
  PENDING_KEYS="" PENDING_KEYS_FILE=""
}

# the authorized_keys line of the PC: forwards only, listens only on <ports> (a comma list); «-» — nothing at all
pc_key_line() {  # <type> <b64> <ports|->
  local opts=restrict p
  if [ "$3" != - ]; then
    opts="restrict,port-forwarding"
    for p in ${3//,/ }; do opts="$opts,permitlisten=\"127.0.0.1:$p\""; done
  fi
  printf '%s %s %s %s\n' "$opts" "$1" "$2" "$TAG_PC"
}

# Only the TLS listener is forwarded.
conf_text() {
  local listen=none fwd=no p
  if [ "$1" != - ]; then
    listen=""
    for p in ${1//,/ }; do listen="$listen${listen:+ }127.0.0.1:$p"; done
    fwd=remote
  fi
  cat <<EOF
# QED (T-033, T-034): accounts that only forward the channel PC <-> devices. Written by \`qed remote vps\` on the PC.
# $PC_USER — the PC's ssh -R: listens on $listen only.
Match User $PC_USER
    AuthenticationMethods publickey
    PasswordAuthentication no
    KbdInteractiveAuthentication no
    AllowTcpForwarding $fwd
    PermitListen $listen
    PermitOpen none
    GatewayPorts no
    AllowAgentForwarding no
    AllowStreamLocalForwarding no
    X11Forwarding no
    PermitTTY no
    PermitTunnel no
    PermitUserRC no
    ForceCommand $NOLOGIN
    ClientAliveInterval 15
    ClientAliveCountMax 3
EOF
  # Do not accidentally lift restrictions on a retired account during an upgrade.
  if [ -f "$CONF" ] && grep -q '^Match User qed-jump$' "$CONF"; then
    cat <<EOF
Match User qed-jump
    DenyUsers *
    AllowTcpForwarding no
    PermitOpen none
    PermitListen none
    ForceCommand $NOLOGIN
EOF
  fi
}

write_conf() {
  local tmp backup="" out
  # next to sshd_config.d, not in it: a temp file there must never be taken for one of its *.conf
  tmp=$(mktemp "${CONF%/*/*}/qed.conf.XXXXXX")
  PENDING_TMP=$tmp
  conf_text "$1" >"$tmp"
  chmod 644 "$tmp"
  if [ -f "$CONF" ] && cmp -s "$tmp" "$CONF"; then
    rm -f "$tmp"
    PENDING_TMP=""
    say "conf=unchanged"
    return 0
  fi
  if [ -f "$CONF" ]; then
    backup="$CONF.qed-bak"
    cp -p "$CONF" "$backup"
    PENDING_CONF=$backup
  else
    PENDING_CONF=new
  fi
  mv -f "$tmp" "$CONF"
  PENDING_TMP=""
  # a refused config or reload: put_back returns the old file, the running sshd never saw the new one
  if ! out=$("$SSHD" -t 2>&1); then
    die sshd-test "$(printf '%s' "$out" | head -3 | tr '\n' ' ')"
  fi
  reload_sshd
  if [ -n "$backup" ]; then rm -f "$backup"; fi
  PENDING_CONF=""
  say "conf=written"
}

reload_sshd() {
  if command -v systemctl >/dev/null 2>&1; then
    local unit
    for unit in ssh sshd; do
      if systemctl is-active --quiet "$unit" 2>/dev/null; then
        systemctl reload "$unit" && { say "reload=$unit"; return 0; }
      fi
    done
  fi
  if [ -f /run/sshd.pid ]; then
    kill -HUP "$(cat /run/sshd.pid)" && { say "reload=hup"; return 0; }
  fi
  die no-reload
}

effective() {
  # what sshd will really apply to a connection of that user
  "$SSHD" -T -C "user=$1,host=localhost,addr=127.0.0.1" 2>/dev/null |
    grep -Ei '^(allowtcpforwarding|permitlisten|permitopen|permittty|clientaliveinterval|authenticationmethods) ' |
    tr '\n' ';' || true
}

status() {
  local u
  for u in "$PC_USER"; do
    if id -u "$u" >/dev/null 2>&1; then
      say "user=$u"
      local f
      f=$(keys_file "$u")
      if [ -f "$f" ]; then
        local line name
        while IFS= read -r line; do
          [ -n "$line" ] || continue
          name=${line##* }
          say "key=$u $name $(printf '%s\n' "$line" | sed -E 's/^[^ ]+ //' | ssh-keygen -lf - 2>/dev/null | cut -d' ' -f2)"
        done <"$f"
      fi
      say "effective=$u $(effective "$u")"
    fi
  done
  if [ -f "$CONF" ]; then
    say "conf=present"
    local p
    for p in $(grep -Eo '127\.0\.0\.1:[0-9]+' "$CONF" | sed 's/^.*://' | sort -u); do say "listener=$p $(listener "$p")"; done
  fi
  nginx_facts -
}

# lines of the main config that could turn our users away before any Match applies
access_rules() {
  grep -Eih '^[[:space:]]*(AllowUsers|AllowGroups|DenyUsers|DenyGroups)[[:space:]]' "$MAIN" /etc/ssh/sshd_config.d/*.conf 2>/dev/null |
    tr -s ' \t' ' ' | tr '\n' ';' || true
}

# ---------- the route of nginx (T-034) ----------------------------------------------------------------------------

# the nginx binary: PATH, else /usr/sbin/nginx (QED_NGINX in tests); empty — none
nginx_bin() {
  if [ -n "$NGINX_FORCED" ]; then
    printf '%s' "$NGINX_FORCED"
  elif command -v nginx >/dev/null 2>&1; then
    command -v nginx
  elif [ -x /usr/sbin/nginx ]; then
    printf '/usr/sbin/nginx'
  fi
}

# Facts of nginx.conf, a `key=value` line each: maps — blocks `map $ssl_preread_server_name $sni_upstream`; line — the
# line of the first one's `{`; closed — its `}` found; inline — `{` and `}` on one line; include — our include line in
# it; taken — entries of the domain in it that are not ours; pp — a stream server passing to $sni_upstream has
# proxy_protocol on (the PC would get a PROXY header before TLS); streams — `stream` blocks at the top level (a second
# one is an nginx error, so ours goes in only where there is none). A tokenizer, not a regex: statements end at `;`,
# blocks at `{ }`, `#` comments and quotes are followed; included files are not read (the block must be right here).
# POSIX awk only: the VPS has mawk.
nginx_scan() {  # <nginx.conf> <domain|->
  awk -v domain="$2" -v inc="$SNI_FILE" '
    function trim(s) { sub(/^[ \t\r]+/, "", s); sub(/[ \t\r]+$/, "", s); return s }
    function unq(s) { gsub(/["\047]/, "", s); return s }
    function statement(s,   n, f, k) {
      s = trim(s)
      if (s == "") return
      n = split(s, f)
      if (inmap && depth == mapdepth) {
        k = unq(f[1])
        if (k == "include" && n == 2 && unq(f[2]) == inc) has = 1
        else if (domain != "-" && tolower(k) == domain) taken = taken (taken == "" ? "" : " | ") s
      }
      if (kind[depth] == "server") {
        if (f[1] == "proxy_pass" && f[2] == "$sni_upstream") sni[depth] = 1
        if (f[1] == "proxy_protocol" && f[2] == "on") pp[depth] = 1
      }
    }
    function blockopen(h,   n, f) {
      h = trim(h)
      n = split(h, f)
      depth++
      kind[depth] = f[1]
      sni[depth] = 0
      pp[depth] = 0
      if (depth == 1 && f[1] == "stream") streams++
      if (n == 3 && f[1] == "map" && f[2] == "$ssl_preread_server_name" && f[3] == "$sni_upstream") {
        maps++
        if (maps == 1) { line = NR; mapdepth = depth; inmap = 1 }
      }
    }
    function blockclose() {
      if (depth == 0) return
      if (inmap && depth == mapdepth) { inmap = 0; closed = 1; if (NR == line) inline = 1 }
      if (kind[depth] == "server" && sni[depth] && pp[depth]) ppon = 1
      kind[depth] = ""
      depth--
    }
    {
      text = $0
      len = length(text)
      for (i = 1; i <= len; i++) {
        c = substr(text, i, 1)
        if (q != "") {
          buf = buf c
          if (c == "\\" && i < len) { i++; buf = buf substr(text, i, 1) }
          else if (c == q) q = ""
          continue
        }
        if (c == "\"" || c == "\047") { q = c; buf = buf c; continue }
        if (c == "#") break
        if (c == "{") { blockopen(buf); buf = ""; continue }
        if (c == "}") { statement(buf); buf = ""; blockclose(); continue }
        if (c == ";") { statement(buf); buf = ""; continue }
        buf = buf c
      }
      buf = buf " "
    }
    END {
      print "maps=" (maps + 0)
      print "line=" (line + 0)
      print "closed=" (closed ? "yes" : "no")
      print "inline=" (inline ? "yes" : "no")
      print "include=" (has ? "yes" : "no")
      print "taken=" taken
      print "pp=" (ppon ? "yes" : "no")
      print "streams=" (streams + 0)
    }' "$1"
}

NGX=""        # the nginx binary
NGX_TARGET="" # nginx.conf (the real file behind a link)
NGX_SCAN=""   # nginx_scan of it

# one field of NGX_SCAN (pure bash: a `| head` would SIGPIPE under pipefail)
scan_get() {
  local l
  while IFS= read -r l; do
    case $l in "$1="*)
      printf '%s' "${l#*=}"
      return 0
      ;;
    esac
  done <<<"$NGX_SCAN"
}

# what goes into qed-sni.conf (inside the map block: a comment and one entry)
sni_text() {  # <domain> <port>
  printf '# QED (T-034): the board by its domain -> the channel of the PC. Written by `qed remote vps` on the PC.\n%s 127.0.0.1:%s;' "$1" "$2"
}

# the stream block appended to nginx.conf of a VPS without an SNI router: the same map the route goes into (so the next
# run finds it like any other), the rest of the names to a closed port, IPv4 only (the domain gets only an A record)
stream_text() {
  printf '\n%s\n' '# QED (T-186): port 443 goes by the name in the TLS hello (nginx never decrypts it); the names are in'
  printf '%s\n' '# the include, more of yours may go next to it. Added by `qed remote vps` on the PC.'
  printf '%s\n' 'stream {' '    map $ssl_preread_server_name $sni_upstream {'
  printf '        include %s; # QED: the board by its domain (qed remote vps)\n' "$SNI_FILE"
  printf '%s\n' '        default 127.0.0.1:9;' '    }' '' '    server {' '        listen 443;' '        ssl_preread on;' '        proxy_pass $sni_upstream;' '    }' '}'
}

# nginx.conf with our include right after the line of the map block's `{`, one step deeper than that line
nginx_insert() {  # <nginx.conf> <line>
  awk -v at="$2" -v inc="include $SNI_FILE; # QED: the board by its domain (qed remote vps)" '
    { print }
    NR == at + 0 { match($0, /^[ \t]*/); print substr($0, 1, RLENGTH) "    " inc }' "$1"
}

nginx_running() {  # systemd says nginx runs; true where there is no systemd (tests)
  ! command -v systemctl >/dev/null 2>&1 || systemctl is-active --quiet nginx 2>/dev/null
}

NGX_CREATE="" # yes — no SNI router on this VPS: the route comes with our own stream block (stream_text)

# every refusal of the route before any change; sets NGX, NGX_TARGET, NGX_SCAN, NGX_CREATE
nginx_ready() {  # <domain>
  local v out maps
  NGX=$(nginx_bin)
  [ -n "$NGX" ] || die no-nginx
  v=$("$NGX" -V 2>&1 || true)
  case "$v" in *--with-stream_ssl_preread_module*) ;; *) die no-preread "$(printf '%s\n' "$v" | sed -n '1p')" ;; esac
  nginx_running || die nginx-down "$(systemctl is-active nginx 2>&1 || true)"
  [ -f "$NGINX_CONF" ] || die no-nginx-conf "$NGINX_CONF"
  NGX_TARGET=$(readlink -f "$NGINX_CONF")
  NGX_SCAN=$(nginx_scan "$NGX_TARGET" "$1")
  maps=$(scan_get maps)
  NGX_CREATE=""
  if [ "$maps" = 0 ]; then
    # a stream block of someone else's: a second one is an nginx error, and which one to extend is not ours to guess
    [ "$(scan_get streams)" = 0 ] || die no-map "$NGINX_CONF"
    out=$(listener 443)
    [ -z "$out" ] || die port-443-busy "$out"
    NGX_CREATE=yes
  else
    [ "$maps" = 1 ] || die map-many "$maps"
    [ "$(scan_get closed)" = yes ] || die map-open "$(scan_get line)"
    [ "$(scan_get inline)" = no ] || die map-inline "$(scan_get line)"
    [ -z "$(scan_get taken)" ] || die domain-taken "$(scan_get taken)"
    # a config nginx refuses already is not ours to touch — unless it is our include whose file went missing
    if [ "$(scan_get include)" = yes ] && [ ! -f "$SNI_FILE" ]; then return 0; fi
  fi
  if ! out=$("$NGX" -t 2>&1); then die nginx-broken "$(printf '%s' "$out" | grep -v 'test failed' | head -2 | tr '\n' ' ')"; fi
}

# our stream block took effect: nginx holds 443 (a reload that cannot bind keeps the old config and still says ok)
nginx_holds_443() {
  local i=0 who
  has_ss || return 0
  while :; do
    who=$(listener 443)
    [ "$who" = nginx ] && return 0
    i=$((i + 1))
    [ "$i" -lt 20 ] || die stream-bind "${who:-nobody}"
    sleep 0.25
  done
}

# an active ufw lets 443/tcp in: the devices come from the internet (only with our own stream block)
ufw_open_443() {
  command -v ufw >/dev/null 2>&1 || return 0
  ufw status 2>/dev/null | grep -q '^Status: active' || return 0
  if ufw allow 443/tcp >/dev/null 2>&1; then say "ufw=443-opened"; else say "ufw=443-failed"; fi
}

nginx_reload() {
  local out
  if command -v systemctl >/dev/null 2>&1; then
    out=$(systemctl reload nginx 2>&1) || die nginx-reload "$(printf '%s' "$out" | head -2 | tr '\n' ' ')"
    say "nginx-reload=systemctl"
  else
    out=$("$NGX" -s reload 2>&1) || die nginx-reload "$(printf '%s' "$out" | head -2 | tr '\n' ' ')"
    say "nginx-reload=signal"
  fi
}

# the route <domain> → 127.0.0.1:<port>: qed-sni.conf, and the include in the map block if it is not there yet;
# kept only once nginx -t takes it and nginx has reloaded, else both files go back (put_back)
nginx_route() {  # <domain> <port>
  local want has_inc tmp copy backup out
  nginx_ready "$1"
  want=$(sni_text "$1" "$2")
  has_inc=$(scan_get include)
  if [ "$has_inc" = yes ] && [ -f "$SNI_FILE" ] && [ "$(cat "$SNI_FILE")" = "$want" ]; then
    say "route=unchanged"
    return 0
  fi
  if [ -f "$SNI_FILE" ]; then
    copy=$(mktemp "$SNI_FILE.qed-old.XXXXXX")
    cp -p "$SNI_FILE" "$copy"
    PENDING_SNI=$copy
  else
    PENDING_SNI=new
  fi
  tmp=$(mktemp "$SNI_FILE.qed.XXXXXX")
  PENDING_TMP=$tmp
  printf '%s\n' "$want" >"$tmp"
  chmod 644 "$tmp"
  mv -f "$tmp" "$SNI_FILE"
  PENDING_TMP=""
  if [ "$has_inc" != yes ]; then
    backup="$NGX_TARGET.bak-qed-$(date +%Y%m%d-%H%M%S)"
    cp -p "$NGX_TARGET" "$backup"
    PENDING_NGINX_FILE=$NGX_TARGET
    PENDING_NGINX=$backup
    tmp=$(mktemp "$NGX_TARGET.qed.XXXXXX")
    PENDING_TMP=$tmp
    if [ -n "$NGX_CREATE" ]; then
      { awk '{ print }' "$NGX_TARGET"; stream_text; } >"$tmp"
    else
      nginx_insert "$NGX_TARGET" "$(scan_get line)" >"$tmp"
    fi
    chmod --reference="$NGX_TARGET" "$tmp" 2>/dev/null || chmod 644 "$tmp"
    chown --reference="$NGX_TARGET" "$tmp" 2>/dev/null || true
    mv -f "$tmp" "$NGX_TARGET"
    PENDING_TMP=""
  fi
  if ! out=$("$NGX" -t 2>&1); then
    # Debian and Ubuntu ship stream as a module of its own package
    case $out in *'unknown directive "stream"'*) [ -z "$NGX_CREATE" ] || die no-stream ;; esac
    die nginx-test "$(printf '%s' "$out" | grep -v 'test failed' | head -2 | tr '\n' ' ')"
  fi
  nginx_reload
  if [ -n "$NGX_CREATE" ]; then
    PENDING_RELOAD=yes
    nginx_holds_443
    PENDING_RELOAD=""
  fi
  # it holds: the copy of nginx.conf stays for the owner, the old qed-sni.conf goes
  if [ -n "$PENDING_NGINX" ]; then say "nginx-backup=$PENDING_NGINX"; fi
  if [ -n "$PENDING_SNI" ] && [ "$PENDING_SNI" != new ]; then rm -f "$PENDING_SNI"; fi
  PENDING_SNI="" PENDING_NGINX=""
  if [ -n "$NGX_CREATE" ]; then
    say "nginx-stream=added"
    ufw_open_443
  fi
  if [ "$has_inc" = yes ]; then say "route=updated"; else say "route=added"; fi
}

# what check and status tell of nginx (read-only)
nginx_facts() {  # <domain|->
  local v line
  NGX=$(nginx_bin)
  if [ -z "$NGX" ]; then
    say "nginx=none"
    return 0
  fi
  v=$("$NGX" -V 2>&1 || true)
  say "nginx=$(printf '%s\n' "$v" | sed -n '1s/^nginx version: //p')"
  case "$v" in *--with-stream_ssl_preread_module*) say "preread=yes" ;; *) say "preread=no" ;; esac
  if nginx_running; then say "nginx-active=yes"; else say "nginx-active=no"; fi
  if [ ! -f "$NGINX_CONF" ]; then
    say "nginx-conf=none"
    return 0
  fi
  NGX_SCAN=$(nginx_scan "$(readlink -f "$NGINX_CONF")" "$1")
  say "map=$(scan_get maps)"
  say "stream=$(scan_get streams)"
  # no router: who holds 443 decides whether our own stream block can go in
  if [ "$(scan_get maps)" = 0 ]; then say "https-holder=$(listener 443)"; fi
  say "map-closed=$(scan_get closed)"
  say "map-inline=$(scan_get inline)"
  say "route-include=$(scan_get include)"
  [ -z "$(scan_get taken)" ] || say "taken=$(scan_get taken)"
  [ "$(scan_get pp)" = no ] || say "proxy-protocol=on"
  if [ -f "$SNI_FILE" ]; then
    while IFS= read -r line; do
      case $line in '' | '#'*) continue ;; esac
      say "route=$line"
    done <"$SNI_FILE"
  fi
  if "$NGX" -t >/dev/null 2>&1; then say "nginx-test=ok"; else say "nginx-test=fail"; fi
}

# ---------- commands --------------------------------------------------------------------------------------------

main() {
  [ "$(id -u)" = 0 ] || die not-root "$(id -un)"
  SSHD=$(command -v sshd 2>/dev/null || true)
  [ -n "$SSHD" ] || SSHD=/usr/sbin/sshd
  [ -x "$SSHD" ] || die no-sshd
  find_nologin
  local cmd=${1:-} u p who type b64 domain https
  [ $# -gt 0 ] && shift
  case "$cmd" in
    check)
      domain=${1:--}
      [ $# -gt 0 ] && shift
      [ "$domain" = - ] || valid_domain "$domain" || die bad-domain "$domain"
      say "os=$(. /etc/os-release 2>/dev/null && printf '%s' "${PRETTY_NAME:-?}")"
      say "sshd=$("$SSHD" -V 2>&1 | head -1 || true)"
      if include_ok; then say "include=yes"; else say "include=no"; fi
      for u in "$PC_USER"; do
        if id -u "$u" >/dev/null 2>&1; then say "user=$u"; fi
      done
      if [ -f "$CONF" ]; then say "conf=present"; fi
      say "access=$(access_rules)"
      for p in "$@"; do
        valid_port "$p" || die bad-port "$p"
        say "listener=$p $(listener "$p")"
      done
      if [ "$domain" != - ]; then nginx_facts "$domain"; fi
      ;;
    setup)
      [ $# -eq 4 ] || die usage
      type=$1 b64=$2 domain=$3 https=$4
      valid_type "$type" || die bad-key-type "$type"
      valid_b64 "$b64" || die bad-key
      valid_port "$https" || die bad-port "$https"
      valid_domain "$domain" || die bad-domain "$domain"
      include_ok || die no-include "$MAIN"
      who=$(listener "$https")
      [ -z "$who" ] || [ "$who" = sshd ] || [ "$who" = sshd-session ] || die port-busy "$https $who"
      nginx_ready "$domain"
      ensure_user "$PC_USER"
      put_key "$PC_USER" "$TAG_PC" "$(pc_key_line "$type" "$b64" "$https")"
      say "pc-key=set"
      write_conf "$https"
      keys_hold
      say "effective=$PC_USER $(effective "$PC_USER")"
      nginx_route "$domain" "$https"
      say "ok=setup"
      ;;
    status)
      status
      say "ok=status"
      ;;
    *)
      die usage "$cmd"
      ;;
  esac
}

if [ "${QED_VPS_LIB:-}" != 1 ]; then main "$@"; fi
