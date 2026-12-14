# Chat workspace and owner setup

## Direction

The supplied **Viktor mobile screenshots are the reference**, not an invitation to invent another theme. Chat uses a near-black `#09090b` canvas, neutral rounded `#1f1f22` composer, white round send control, the existing custom-model sheet layout. Inside the model sheet only, the stepped effort rail and three-stop preset rail now borrow the dashboard’s glass surfaces and liquid-glass palette (`#6fe9ff`, `#8f7bff`, `#ff7ad1`), replacing the former flat purple rail at the owner’s request. The photo box and the rest of Chat stay neutral and unchanged; the microphone now supports requested browser dictation, without changing attachment or send behavior. The dashboard/Settings retain their shipped glass system; owner setup uses those same surfaces. System/SF Pro font stack throughout; no fetched fonts or UI packages.

Start flow: open the site in Chat → secure first-owner setup or sign-in on that same screen (8 characters minimum) → paste one webhook inside the site → compose/model/effort/native attachment → wait honestly → completed answer/summary → past chats. Existing PIN owners get a one-time proof-of-ownership upgrade, not an anonymous reset. Up to five remembered browsers skip login until expiry, sign-out, password change or oldest-device eviction. Settings opens from `/dashboard#settings` (and the older `/#settings`), including after sign-in.

## Kit

This dependency-free app uses its inline stylesheets as component layers and semantic native controls intentionally. No Tailwind, React inline styles or second component library.

| Component | Role and states |
| --- | --- |
| `chat.html #locked.auth-panel`, `#gateForm` | Sign-in on the Chat home page, built from the connection sheet's field and button styles. First-owner setup / password login / legacy proof / password upgrade; labelled fields, character count, clear claim/recovery warning, error and disabled submit. |
| Dashboard `.drawer`, `.set-card` | Existing Settings glass; active connection and account first; advanced saved-only preferences collapsed. |
| `.info-button`, `.info-copy` | Circle (i), accessible name, expanded state and controlled explanation; tap/keyboard, not hover-only. |
| Chat `.topbar`, `.tabs`, `.sidebar` | Active tab, desktop history, phone slide-in side menu, New, connection management and Lock. |
| `.welcome`, `.welcome-mark`, `.start-prompts` | Calm new-chat greeting and optional prompt starters that fill the composer but never send. |
| `.notice`, `#connectionDialog` | Missing/connected/fixture states; password-type write-only URL input, save/disconnect/status. |
| `.composer`, `.attachments`, `.voice`, `.send` | Reference rounded neutral card, plus/model/mic/round white arrow. Mic is real browser dictation: idle/listening/finishing/error/unsupported states, pressed state and live status; audio privacy note before recording. Never auto-sends. Pending/stop, empty/disabled/send, attachment remove. Phone photos are locally resized to a transport-sized JPEG, with preview and ready/preparing state; originals never upload. |
| `.chat-options`, `.chat-modes`, `.planning-toggle` | Neutral message-box controls: Basic AI / Viktor pressed buttons, shared Plan first checkbox, plain scope/cost helper; preference-only browser storage with a safe fallback, disabled while preparing/sending. Independent of the model sheet and its presets. |
| `#modelDialog`, `.preset-card`, `.custom-card`, `.model-row` | Native modal/bottom sheet, working Balanced / Smart / Ultra presets, collapsible Custom model, searchable actual handler catalog grouped by provider; explicit checked selection, relative price tiers and fast marks. |
| `.energy`, `.stop-dots`, `.levels` | Exact four/five levels; glass channel, smooth left-origin fill with a clipped rotating helix and travelling highlight using the dashboard palette; transparent native range thumb (no orb); documented Recommended label only, with a subtle halo. Motion quickens at higher effort; all motion and transitions off under reduced-motion. |
| `.message`, `details`, `.pending`, `.error` | Safe plain text, attached images, completed agent-written reasoning summary, optional expanded Plan above the answer, honest asynchronous waiting/error. Plans use safe text like answers; no live-thought simulation. Never fake live thoughts. |

The model sheet uses real Claude spark, OpenAI, Gemini star and Grok model logos. Voice uses the browser SpeechRecognition API (prefixed fallback for Android Chrome); permission only after a tap, one utterance per tap, interim text stays in status and final words append to the draft. Busy/preparing, navigation, tab hiding and sign-out stop recognition; stale events cannot write into another chat. Balanced sends `gpt-6.1-sol/medium`, Smart sends `claude-opus-5-5/medium`, Ultra sends `claude-opus-5-5/high`. Presets reuse the existing send path; custom selection is remembered while switching modes. Search filters only, never silently changes the selection. Relative price tiers and fast flags are reference metadata, not live prices or latency guarantees. Unsupported “Not recommended” models are omitted because no handlers exist. All icon-only actions have accessible names, focus-visible styling and native dialog focus handling. Browser password fields clear after use; tokenized links are never populated back into the page. A data flag marks local fixtures.

## Verification

`test/ui-chat.cjs` captures desktop and phone through actual controls, including first sign-in, Settings explanations and connection save/disconnect. It also covers async send/reload/poll/callback/history/delete/lock and 320/375/600/768/1024 widths. Main-before/new-after and reference-vs-built captures are carried on the pull request. Fixture captures are explicitly not live agent proof.

Runtime inline styles set only effort animation variables and existing dashboard meter animations. Raw HTML controls are the deliberate native component primitives; styling stays in the page kit. One dark theme; reduced motion covered. Real mobile OS picker integration, screen-reader audit, live callback/model availability and deployed Workers Free load/CPU limits need owner-environment verification.

## Provider assets

Four model-family SVGs were downloaded from `@lobehub/icons-static-svg` **1.107.0** (`https://cdn.jsdelivr.net/npm/@lobehub/icons-static-svg@1.107.0/icons/{claude-color,openai,gemini-color,grok}.svg`) and embedded as data URLs in `chat.html`; The Claude spark stays orange and Gemini star stays multicolour; monochrome OpenAI/Grok marks use a neutral foreground for dark mode. No runtime asset requests or new dependencies. Provider names/logos remain the respective owners’ trademarks; use identifies providers, not an endorsement. Source: https://github.com/lobehub/lobe-icons (MIT); notice in `THIRD_PARTY_NOTICES.md`.

## Answer style and planning

Every model still runs through Viktor. Basic AI starts selected for the existing direct-answer behavior; Viktor requests workspace skills/files/read access, with no outside writes, sends or spending. Plan first is offered in either mode, starts off, and is independent of model presets. Both mode and planning preferences are remembered locally, not message data. The workspace handler owns the read-only/tool permission boundary; the site validates and forwards only the two contract values, not arbitrary tool instructions.

Returned plans appear as an expanded native details section before the answer (collapse/expand and keyboard-scroll supported). Plans and reasoning are saved for reading but excluded from later conversation replay. Completed replies label their actual Basic AI / Viktor mode, including after reload; old replies default to Basic AI. No external UI library or runtime asset request.

## Phone account Settings

Keep the shipped dashboard glass palette, system typography, native dialog and native form controls. Account comes first, then the private Chat connection, then explicitly saved-only Advanced routing. The account card separates password change from remembered-device facts and the destructive sign-out-everywhere action. Password change expands inline with labelled 16px fields and a full-width button; `current-password` / `new-password` semantics and the fixed owner identity are shared with sign-in. The drawer uses dynamic viewport height, a shrinking scroll region and non-shrinking header/footer; narrow credit-header actions wrap rather than hide Settings. No new visual palette, assets or dependencies.

## Phone navigation and flowing bars

The phone ☰ opens a native modal drawer from the left: New chat, Dashboard, Chat, Settings (`/dashboard#settings`), Viktor connection, saved chats and Lock. No fictitious jobs are added. Close button, backdrop and Escape exit with matching slide motion; native modal focus is contained and restored. Selecting a chat or New closes the drawer. Connection settings also link to all dashboard settings, distinguishing the webhook sheet from account/settings. The dashboard owns the settings hash target.

Both thinking and preset bars keep native keyboard/touch range controls, explicit stop labels and exact model pairs. Their orb handles are intentionally invisible at the owner's request; fill ends at the selected stop and glides with an ease-out transition. The clipped helix rotates inside the fill while a reflection sweeps left to right, with higher choices increasing flow speed. All transitions/animations turn off for reduced motion; no external assets or packages.


## Credit availability
The existing glass card/orb, system font and control styles stay unchanged. An em dash
with “Unavailable” replaces fictional credit figures; source/update text and per-webhook
usage are separate. There is no editable amount or invented grant/progress meter.
Verified future values require source and timestamp; failed refreshes say “Stale balance”.


## Workspace credit pools

SDK snapshots have no verified combined-total formula. The glass credit header
therefore presents Reward, Billing and Top-up as equal `.credit-pool` components,
reward first, with the same label/value/status typography. Stack all three on phones,
three columns above 480px. Unknown is an em dash, zero is genuine zero, stale is
explicit per pool. “Credit pools” replaces a misleading billing-only zero headline;
the decorative orb says “Pools”, never a fabricated sum. Shared-billing caveat stays
visible: payer credits apply there. The optional public API's authoritative balance
view is unchanged. No new palette, font, dependencies or timer.

## Keyless credits

The existing dashboard glass kit gains native `.linkbtn` Connect workspace credits,
Refresh credits and Disconnect credits controls, disabled/hidden according to
connection/session state. Reuse `.jobs`, `.addon-help` and `.addon-message` for source,
separate pool descriptions, consent/cost copy and polite action status. Keep no fake
balance/progress bar. Unknown remains an em dash, genuine zero is 0, stale is named.
Partial snapshots keep verified sibling fields current and unknown fields unavailable;
complete failures preserve old values as stale. No redesign or external font.
Local browser fixture covers real sign-in/connect/refresh/disconnect/Settings/Chat,
plus zero/stale/error/partial layouts at 1440/768/390/320px. These are explicitly
fabricated account values, not proof of live external billing delivery.
