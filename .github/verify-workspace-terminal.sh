#!/usr/bin/env bash
set -euo pipefail
cd "$RUNNER_TEMP"
host=https://flownote-react-staging.vercel.app
package=com.flownote.mobile.staging
component="$package/com.flownote.mobile.MainActivity"
curl --retry 5 --retry-all-errors --max-time 70 -fsS "$host/downloads/flownote-1.3.6-staging.apk" -o candidate.apk
printf '%s  candidate.apk\n' 482a321e3a0f2a3e8f6f42fb966cb43d19da414ae90b13a11a803db46c59aa01 | sha256sum -c -
adb install candidate.apk
adb shell am start -n "$component"
for attempt in $(seq 1 45); do
  android_pid=$(adb shell pidof "$package" | tr -d '\r' || true)
  test -n "$android_pid" && adb shell cat /proc/net/unix | grep -q "webview_devtools_remote_$android_pid" && break
  sleep 1
done
cdp_port=$(adb forward tcp:0 "localabstract:webview_devtools_remote_$android_pid")
trap 'adb forward --remove "tcp:$cdp_port" || true' EXIT
FOT_WEBVIEW_PORT="$cdp_port" node "$GITHUB_WORKSPACE/.github/verify-workspace-terminal.mjs"
