#!/usr/bin/env bash

start_mainnet_loop() {
  local base=$1 success_marker=$2
  shift 2
  (
    local code=0 receipt
    "$@" > "$base.log" 2>&1 || code=$?
    if [[ "$code" == 0 && -n "$success_marker" ]]; then
      touch -- "$success_marker" || exit 1
    fi
    receipt=$(mktemp "$base.exit.XXXXXX") || exit 1
    printf '%s\n' "$code" > "$receipt" && mv -- "$receipt" "$base.exit"
  ) &
  printf '%s\n' "$!" > "$base.pid"
}

mainnet_loop_pid_is_live() {
  local pid
  [[ -f "$1" ]] && read -r pid < "$1" && [[ "$pid" =~ ^[1-9][0-9]*$ ]] && kill -0 "$pid" 2>/dev/null
}

mainnet_loop_exit_code() {
  local receipt=$1.exit code extra
  [[ -f "$receipt" ]] || return 1
  {
    IFS= read -r code && ! IFS= read -r extra && [[ -z "$extra" && "$code" =~ ^(0|[1-9][0-9]{0,2})$ ]] &&
      (( code <= 255 )) && printf '%s\n' "$code"
  } < "$receipt"
}

wait_mainnet_loop() {
  local base=$1
  while [[ ! -f "$base.exit" ]] && mainnet_loop_pid_is_live "$base.pid"; do
    sleep 1
  done
  [[ $(mainnet_loop_exit_code "$base") == 0 ]]
}
