#!/usr/bin/env bash
# SessionStart hook: redirect TEMP/TMP/TMPDIR of everything agents run into <project>/.tmp

failed=0
settings_failed=0
root="${CLAUDE_PROJECT_DIR:-$PWD}"
is_windows=0
command -v cygpath >/dev/null 2>&1 && is_windows=1
[ "$is_windows" = 1 ] && root="$(cygpath -u "$root")"

# Fired again by a subagent's compaction: the main session's start already did all of this, so do nothing.
python=python3
[ "$is_windows" = 1 ] && python=python
[ ! -t 0 ] && "$python" -I "$(dirname "$0")/hook_agent.py" && exit 0

# Session started outside a project (home directory): do nothing.
[ "$(cd "$root" 2>/dev/null && pwd -P)" = "$(cd "$HOME" && pwd -P)" ] && exit 0

tmp="$root/.tmp"
inherited_temp="${TEMP:-${TMPDIR:-${TMP:-/tmp}}}"
inherited_value="$inherited_temp"
if [ "$is_windows" = 1 ]; then
  inherited_value="$(cygpath -m "$inherited_temp" 2>/dev/null || printf '%s' "$inherited_temp")"
fi

warn_temp=""
emit_warning() {
  local reasons="$1"
  printf 'WARNING: %s Bash TEMP is "%s"; project temp is "%s". Write scratch only under the project temp via $TEMP or the language temp API.\n' \
    "$reasons" "$inherited_value" "$value"
}

if ! mkdir -p "$tmp"; then
  value="$tmp"
  [ "$is_windows" = 1 ] && value="$(cygpath -m "$tmp")"
  emit_warning "Creating project .tmp failed."
  exit 0
fi

# Path understood by Git Bash and native Windows programs alike: the clone's .tmp directory
value="$tmp"
[ "$is_windows" = 1 ] && value="$(cygpath -m "$tmp")"

# 1) Bash commands: via CLAUDE_ENV_FILE (immediate, from the first command).
bash_step_failed=0
if [ -z "$CLAUDE_ENV_FILE" ]; then
  bash_step_failed=1
elif ! grep -q '# project-tmp hook' "$CLAUDE_ENV_FILE" 2>/dev/null; then
  if ! {
    echo '# project-tmp hook'
    printf 'export TEMP=%q\n'   "$value"
    printf 'export TMP=%q\n'    "$value"
    printf 'export TMPDIR=%q\n' "$value"
  } >> "$CLAUDE_ENV_FILE"; then
    bash_step_failed=1
  fi
fi

# 2) Whole Claude Code process (PowerShell, MCP, Bash): env block in .claude/settings.local.json.
if [ "$is_windows" = 1 ]; then
  ps=powershell.exe
  command -v pwsh.exe >/dev/null 2>&1 && ps=pwsh.exe
  # The settings script sits next to this hook in the clone; the hook is not copied anywhere else.
  hook_dir="$(cd "$(dirname "$0")" && pwd)"
  "$ps" -NoProfile -ExecutionPolicy Bypass \
    -File "$(cygpath -w "$hook_dir/project-tmp-settings.ps1")" \
    -ProjectDir "$(cygpath -w "$root")" -TmpPath "$value" >/dev/null 2>&1 \
    || { echo "project-tmp: failed to update .claude/settings.local.json" >&2; failed=1; settings_failed=1; }
else
  settings="$root/.claude/settings.local.json"
  mkdir -p "$(dirname "$settings")"
  python3 -c 'exec("import json, os, pathlib, sys, tempfile\np=pathlib.Path(sys.argv[1])\nraw=p.read_text(encoding=\"utf-8\") if p.is_file() else \"\"\nd=json.loads(raw) if raw.strip() else {}\nif not isinstance(d, dict): raise ValueError(\"settings must be an object\")\ne=d.setdefault(\"env\", {})\nif not isinstance(e, dict): raise ValueError(\"env must be an object\")\nv=sys.argv[2]\nchanged=any(e.get(k) != v for k in (\"TEMP\", \"TMP\", \"TMPDIR\"))\nif changed:\n e.update({k:v for k in (\"TEMP\", \"TMP\", \"TMPDIR\")})\n with tempfile.NamedTemporaryFile(mode=\"w\", encoding=\"utf-8\", dir=p.parent, prefix=p.name+\".\", delete=False) as f:\n  json.dump(d, f, ensure_ascii=False, indent=2)\n  tmp=f.name\n try: os.replace(tmp, p)\n finally:\n  if os.path.exists(tmp): os.unlink(tmp)")' "$settings" "$value" >/dev/null 2>&1 \
    || { echo "project-tmp: failed to update .claude/settings.local.json" >&2; failed=1; settings_failed=1; }
fi

# Warn before the agent's first write if Bash did not receive the project temp.
temp_mismatch=0
if [ "$is_windows" = 1 ]; then
  [ "${inherited_value,,}" != "${value,,}" ] && temp_mismatch=1
else
  for candidate in "${TMPDIR:-}" "${TEMP:-}" "${TMP:-}"; do
    [ -z "$candidate" ] || [ "$candidate" = "$tmp" ] || temp_mismatch=1
  done
  if [ -z "${TMPDIR:-}${TEMP:-}${TMP:-}" ]; then
    temp_mismatch=1
  fi
fi
if [ "$bash_step_failed" = 1 ] && [ "$temp_mismatch" = 1 ]; then
  warn_temp="CLAUDE_ENV_FILE step failed or was unavailable."
fi
if [ "$settings_failed" = 1 ]; then
  warn_temp="${warn_temp:+$warn_temp }Updating .claude/settings.local.json step failed."
fi
[ -n "$warn_temp" ] && emit_warning "$warn_temp"

# 3) Keep .tmp/ and settings.local.json out of git without touching .gitignore.
if exclude="$(git -C "$root" rev-parse --git-path info/exclude 2>/dev/null)"; then
  case "$exclude" in /*) ;; *) exclude="$root/$exclude" ;; esac
  mkdir -p "$(dirname "$exclude")"
  for line in '.tmp/' '.claude/settings.local.json'; do
    grep -qxF "$line" "$exclude" 2>/dev/null || echo "$line" >> "$exclude"
  done
fi

# 4) Cleanup of .tmp, run from inside it so the top-level claude entry is pruned by its exact path. Links are never followed.
#    a) Files and links older than 3 days, at any depth.
#    b) Folders that were older than 3 days before (a) and are empty now, deepest first. The list is taken before (a)
#       because deleting files bumps a folder's mtime. rmdir refuses non-empty folders; the final scans report what stayed.
#    Output: a header and one path per entry that stayed behind or could not be read, on stdout for the session.
(
  export LC_ALL=C # find quotes paths in its error messages with plain ASCII quotes
  declare -A reported_seen=()
  declare -A is_stale=()
  reported=()
  stale_dirs=()
  scanned=()
  add_report() {
    [ -n "${reported_seen[$1]+x}" ] && return
    reported_seen[$1]=1
    reported+=("$1")
  }
  # Runs find: its paths go to scanned[]; an unreadable folder ("find: './x': reason") goes to the report.
  scan() {
    local line rest
    scanned=()
    while IFS= read -r line; do
      case "$line" in
        "find: '"*)
          rest="${line#"find: '"}"
          add_report "${rest%"': "*}" ;;
        *) scanned+=("$line") ;;
      esac
    done < <("$@" 2>&1)
  }

  if ! cd "$tmp" 2>/dev/null; then
    add_report .
  else
    scan find . -mindepth 1 -path ./claude -prune -o -type d -mtime +3 -print
    for dir in "${scanned[@]}"; do
      is_stale[$dir]=1
      stale_dirs+=("$dir")
    done
    find . -mindepth 1 -path ./claude -prune -o \( -type f -o -type l \) -mtime +3 -exec rm -f -- {} + 2>/dev/null
    if [ "${#stale_dirs[@]}" -gt 0 ]; then
      for ((i = ${#stale_dirs[@]} - 1; i >= 0; i--)); do printf '%s\0' "${stale_dirs[i]}"; done | xargs -0 rmdir 2>/dev/null
    fi
    scan find . -mindepth 1 -path ./claude -prune -o \( -type f -o -type l \) -mtime +3 -print
    for entry in "${scanned[@]}"; do add_report "$entry"; done
    scan find . -mindepth 1 -path ./claude -prune -o -type d -empty -print
    for entry in "${scanned[@]}"; do
      if [ -n "${is_stale[$entry]+x}" ]; then add_report "$entry"; fi
    done
  fi

  if [ "${#reported[@]}" -gt 0 ]; then
    shown=()
    for entry in "${reported[@]}"; do shown+=("$tmp/${entry#./}"); done
    echo "project-tmp: could not clean up these .tmp entries:"
    if [ "$is_windows" = 1 ]; then
      printf '%s\n' "${shown[@]}" | cygpath -m -f -
    else
      printf '%s\n' "${shown[@]}"
    fi
  fi
)

exit $failed
