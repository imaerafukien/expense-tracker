# Mobile PWA Bottom Nav & Voice Copilot

Mobile Bottom Nav and Voice Copilot let a mobile user navigate primary views with one thumb, tap the elevated center `Record` button to open the Financial Copilot with voice recording active, and stage or confirm transactions against their default leaf account.

## Sub-features

- `mobile-nav-render` renders the fixed 5-slot `MobileBottomNav` (`Home`, `Insights`, `Record`, `Debts`, `Settings`) at viewports `<= 768px`.
- `mobile-record-trigger` opens `AiChatDrawer` and triggers voice recording (`autoRecordVoice: true`, `autoSubmitVoice: true`) when `Record` is tapped.
- `copilot-chat-staging` stages an unconfirmed transaction (`confirmed: false`) using the user's default leaf account and renders the `Confirm & Execute` / `Cancel` card.

## How to get to it (user POV)

- On a mobile viewport (`<= 768px`), tap the center `Record` button (`aria-label="Record expense with voice assistant"`) in the bottom navigation bar.
- On any viewport, click the `AI Co-Pilot` button in the `Topbar` (`title="Open Financial Copilot"`).

## Driving it with chrome-devtools-mcp

Preconditions:

- `node .cursor/skills/verify-expense-tracker/scripts/verify-stack.mjs doctor` reports `"ok": true`.
- User is signed in via `"⚡ Sign In as Emulator Test User"`.
- Viewport is resized to mobile (`width: 390, height: 844`) via `resize_page`.

- **Verify mobile bottom navigation.** Resize page to `390x844` and run `take_snapshot`. Confirm the navigation landmark `"Mobile quick navigation"` is present with links `"Home"`, `"Insights"`, `"Debts"`, `"Settings"`, and the button `"Record expense with voice assistant"`.
- **Trigger 1-tap Record button.** Click the button `"Record expense with voice assistant"`. Run `take_snapshot` and confirm `Financial Copilot` drawer opens (`ADK 2.0` status visible) and the voice input button attempts or starts microphone capture.
- **Verify mobile tab switching.** Close the Copilot drawer (`Close Copilot`), tap `"Settings"` in `"Mobile quick navigation"`, and confirm the route changes to `/settings` while `"Mobile quick navigation"` remains anchored at the bottom.
- **Proof.** Capture `artifacts/verify-expense-tracker/mobile-voice-copilot/mobile-record-drawer.aria.txt` via `take_snapshot` and `artifacts/verify-expense-tracker/mobile-voice-copilot/mobile-record-drawer.png` via `take_screenshot`.

## Gotchas

- `MobileBottomNav` is hidden (`display: none`) above `768px`. Always call `resize_page` with `width: 390, height: 844` before asserting mobile navigation elements.
- In headless or automated browser sessions without a physical microphone device, clicking `Record` opens `AiChatDrawer` and invokes `navigator.mediaDevices.getUserMedia`, which may transition `VoiceInputButton` to its microphone error state (`Microphone error: ...`) if no virtual audio input device is attached.
