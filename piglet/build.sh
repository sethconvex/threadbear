#!/bin/bash
# Signed with your Apple Development certificate when there is one, so macOS remembers the microphone and calendar answers.
set -euo pipefail
cd "$(dirname "$0")"
swift build -c release --disable-sandbox
app="Piglet.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp .build/release/Piglet "$app/Contents/MacOS/"
sips -Z 256 ../shared/icons/threadbear.png --out "$app/Contents/Resources/threadbear.png" >/dev/null
cp update.sh "$app/Contents/Resources/"
cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>Piglet</string>
  <key>CFBundleIdentifier</key><string>com.sethconvex.piglet</string>
  <key>CFBundleName</key><string>Piglet</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSMicrophoneUsageDescription</key><string>Hold the mic on a thread to answer it by voice. Records your side of a call when you ask for notes.</string>
  <key>NSSpeechRecognitionUsageDescription</key><string>Turns what you say into text, on this Mac.</string>
  <key>NSAppleEventsUsageDescription</key><string>Pauses music and video while you hold the mic, and sees when a browser tab is a call.</string>
  <key>NSCalendarsFullAccessUsageDescription</key><string>Shows your next meeting, with a Join button when it starts.</string>
</dict></plist>
PLIST
if [ -n "${PIGLET_TREE:-}" ]; then
  plutil -insert PigletRepo -string "$PIGLET_REPO" "$app/Contents/Info.plist"
  plutil -insert PigletTree -string "$PIGLET_TREE" "$app/Contents/Info.plist"
fi
identity="$(security find-identity -v -p codesigning | awk '/Apple Development/ {print $2; exit}')"
codesign --force --sign "${identity:--}" "$app"
echo "Built $PWD/$app"
