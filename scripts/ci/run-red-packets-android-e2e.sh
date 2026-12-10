#!/usr/bin/env bash
set -euo pipefail
adb install -r android/app/build/outputs/apk/debug/app-debug.apk
adb install -r android/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk

REC_LOOP_PID=""
if [[ "${RECORD_DEMO_MP4:-false}" == "true" ]]; then
  mkdir -p demo-video/android
  (
    idx=0
    while true; do
      idx=$((idx + 1))
      adb shell screenrecord --time-limit 170 "/sdcard/demo_part_${idx}.mp4" || break
    done
  ) &
  REC_LOOP_PID=$!
fi

set +e
OUT=$(adb shell am instrument -w -r -e class com.miden.wallet.RedPacketShareAndClaimTest com.miden.wallet.test/androidx.test.runner.AndroidJUnitRunner 2>&1)
RC=$?
set -e
echo "$OUT"

if [[ -n "$REC_LOOP_PID" ]]; then
  adb shell pkill -2 screenrecord || true
  kill "$REC_LOOP_PID" 2>/dev/null || true
  wait "$REC_LOOP_PID" 2>/dev/null || true
  sleep 2
  mkdir -p demo-video/android/parts demo-video/android/list
  : > demo-video/android/list/parts.txt
  for remote in $(adb shell 'ls /sdcard/demo_part_*.mp4 2>/dev/null' | tr -d '\r'); do
    local_file="demo-video/android/parts/$(basename "$remote")"
    adb pull "$remote" "$local_file"
    echo "file '$PWD/$local_file'" >> demo-video/android/list/parts.txt
  done
  if [[ -s demo-video/android/list/parts.txt ]]; then
    ffmpeg -y -f concat -safe 0 -i demo-video/android/list/parts.txt -c copy demo-video/android/android-demo.mp4 || \
      ffmpeg -y -err_detect ignore_err -f concat -safe 0 -i demo-video/android/list/parts.txt -c:v libx264 -pix_fmt yuv420p -r 30 demo-video/android/android-demo.mp4
  fi
fi

if [[ "$RC" -ne 0 ]] || echo "$OUT" | grep -q "FAILURES!!!" || ! echo "$OUT" | grep -q "OK ("; then
  exit 1
fi
