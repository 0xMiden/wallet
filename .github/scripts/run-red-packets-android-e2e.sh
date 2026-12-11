#!/usr/bin/env bash
set -euo pipefail

adb install -r android/app/build/outputs/apk/debug/app-debug.apk
adb install -r android/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk

adb shell 'rm -f /sdcard/demo_part_*.mp4' || true

RECORD_DEMO="${RECORD_DEMO_MP4:-false}"
STOP_FLAG="$PWD/demo-video/android/.stop-recording"
REC_LOOP_PID=""

stop_recording_loop() {
  if [[ -n "$REC_LOOP_PID" ]]; then
    mkdir -p demo-video/android
    touch "$STOP_FLAG"
    adb shell pkill -2 screenrecord || true
    kill "$REC_LOOP_PID" 2>/dev/null || true
    wait "$REC_LOOP_PID" 2>/dev/null || true
    REC_LOOP_PID=""
  fi
}
trap stop_recording_loop EXIT

if [[ "$RECORD_DEMO" == "true" ]]; then
  mkdir -p demo-video/android
  rm -f "$STOP_FLAG"
  (
    idx=0
    while [[ ! -f "$STOP_FLAG" ]]; do
      idx=$((idx + 1))
      adb shell screenrecord --time-limit 170 "/sdcard/demo_part_${idx}.mp4" || break
    done
  ) &
  REC_LOOP_PID=$!
  sleep 1
fi

TEST_CLASS='com.miden.wallet.RedPacketShareAndClaimTest'
TEST_METHOD='incomingClaimDeepLinkRendersSealedEnvelopeAndMessengerShareBridge'
set +e
OUT=$(adb shell am instrument -w -r \
  -e class "$TEST_CLASS#$TEST_METHOD" \
  com.miden.wallet.test/androidx.test.runner.AndroidJUnitRunner 2>&1)
RC=$?
set -e
OUT=${OUT//$'\r'/}
printf '%s\n' "$OUT"

if [[ "$RECORD_DEMO" == "true" ]]; then
  sleep 1
  stop_recording_loop
  sleep 3
  mkdir -p demo-video/android/parts demo-video/android/list
  : > demo-video/android/list/parts.txt
  while IFS= read -r remote; do
    [[ -z "$remote" ]] && continue
    local_file="demo-video/android/parts/$(basename "$remote")"
    adb pull "$remote" "$local_file"
    if [[ -s "$local_file" ]]; then
      echo "file '$PWD/$local_file'" >> demo-video/android/list/parts.txt
    fi
  done < <(adb shell 'ls -1 /sdcard/demo_part_*.mp4 2>/dev/null | sort' | tr -d '\r')
  if [[ -s demo-video/android/list/parts.txt ]]; then
    ffmpeg -y -f concat -safe 0 -i demo-video/android/list/parts.txt -c copy demo-video/android/android-demo.mp4 || \
      ffmpeg -y -err_detect ignore_err -f concat -safe 0 -i demo-video/android/list/parts.txt -c:v libx264 -pix_fmt yuv420p -r 30 demo-video/android/android-demo.mp4
  fi
fi

if [[ "$RC" -ne 0 ]] || grep -qF 'FAILURES!!!' <<< "$OUT" || ! grep -qxF 'OK (1 test)' <<< "$OUT"; then
  exit 1
fi

awk -v className="$TEST_CLASS" -v methodName="$TEST_METHOD" '
  /^INSTRUMENTATION_STATUS: class=/ { correctClass = ($0 == "INSTRUMENTATION_STATUS: class=" className) }
  /^INSTRUMENTATION_STATUS: test=/ { correctMethod = ($0 == "INSTRUMENTATION_STATUS: test=" methodName) }
  /^INSTRUMENTATION_STATUS_CODE:/ {
    if ($0 == "INSTRUMENTATION_STATUS_CODE: 0" && correctClass && correctMethod) completed++
    correctClass = correctMethod = 0
  }
  END { exit (completed != 1) }
' <<< "$OUT"
