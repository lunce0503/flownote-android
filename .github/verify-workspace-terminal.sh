#!/usr/bin/env bash
set -euo pipefail
cd "$RUNNER_TEMP"
host=https://flownote-react-staging.vercel.app
package=com.flownote.mobile.staging
component="$package/com.flownote.mobile.MainActivity"
curl --retry 5 --retry-all-errors -fsS "$host/downloads/flownote-1.3.4-staging.apk" -o previous.apk
curl --retry 5 --retry-all-errors -fsS "$host/updates/staging/android.json" | jq -r .payload | base64 -d > feed.json
jq -e '.versionCode == 13600 and .channel == "staging" and .artifacts.apk.url == "https://flownote-react-staging.vercel.app/downloads/flownote-1.3.6-staging.apk"' feed.json >/dev/null
adb install previous.apk
adb shell run-as "$package" mkdir -p files
printf 'workspace profile retained\n' | adb shell run-as "$package" tee files/workspace-release-probe.txt >/dev/null
adb shell am start -n "$component"
expected=$(jq -r .artifacts.apk.sha256 feed.json)
for attempt in $(seq 1 90); do
  if adb exec-out run-as "$package" cat files/updates/update.apk > downloaded.apk 2>/dev/null &&
    test "$(sha256sum downloaded.apk | cut -d ' ' -f1)" = "$expected"; then
    break
  fi
  sleep 2
done
printf '%s  downloaded.apk\n' "$expected" | sha256sum -c -
wc -c < downloaded.apk | tr -d ' ' | diff - <(jq -r .artifacts.apk.size feed.json)
adb install -r downloaded.apk
adb shell dumpsys package "$package" | tr -d '\r' > current-package.txt
grep 'versionCode=13600' current-package.txt
test "$(adb shell run-as "$package" cat files/workspace-release-probe.txt | tr -d '\r')" = 'workspace profile retained'
echo 'PASS existing signed Android staging app downloaded the signed update, OS installed it and app data persisted'
adb shell am start -n "$component"
for attempt in $(seq 1 45); do
  android_pid=$(adb shell pidof "$package" | tr -d '\r' || true)
  test -n "$android_pid" && adb shell cat /proc/net/unix | grep -q "webview_devtools_remote_$android_pid" && break
  sleep 1
done
cdp_port=$(adb forward tcp:0 "localabstract:webview_devtools_remote_$android_pid")
trap 'adb forward --remove "tcp:$cdp_port" || true' EXIT
FOT_WEBVIEW_PORT="$cdp_port" node "$GITHUB_WORKSPACE/.github/verify-workspace-terminal.mjs"
