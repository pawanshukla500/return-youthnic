#!/usr/bin/env bash
# Local gate: run before every ship on this machine.
# Node/server part always runs. Android part runs only if JDK+SDK are present in /tmp/test-env.
# DB-backed parts need TEST_DATABASE_URL (dedicated DB with 'test' in name) — CI runs them.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "== 1/5 typecheck (4 projects) =="
npm run typecheck

echo "== 2/5 npm test =="
npm test

echo "== 3/5 build (vite + server bundle) =="
npm run build

JDK=/tmp/test-env/jdk-21.0.13.1+2
SDK=/tmp/test-env/android-sdk
if [ -x "$JDK/bin/java" ] && [ -d "$SDK/platforms/android-34" ]; then
  echo "== 4/5 android unit tests =="
  export JAVA_HOME="$JDK" ANDROID_HOME="$SDK" ANDROID_SDK_ROOT="$SDK"
  (cd android && ./gradlew testDebugUnitTest lintDebug --no-daemon)
  # Debug variant uses the debug keystore; clear release env so no release signer can leak in.
  echo "== 5/5 android review APK (debug-signed) =="
  (cd android && env -u RS_KEYSTORE -u RS_KEYSTORE_PASSWORD -u RS_KEY_ALIAS -u RS_KEY_PASSWORD ./gradlew assembleDebug --no-daemon)
else
  echo "== 4-5/5 android skipped locally (no JDK/SDK in /tmp/test-env) — CI runs testDebugUnitTest + lintDebug + assembleRelease =="
fi

echo "DB-backed npm tests and the Claim Image Store emulator run remain CI-only unless TEST_DATABASE_URL is set to a dedicated test DB (name must contain 'test')."
echo "All local steps passed."
