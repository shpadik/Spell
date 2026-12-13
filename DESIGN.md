# Chat workspace and owner setup

## Direction

The supplied **Viktor mobile screenshots are the reference**, not an invitation to invent another theme. Chat uses a near-black `#09090b` canvas, neutral rounded `#1f1f22` composer, white round send control, a purple custom-model sheet and a thick stepped purple rail with dark thumb. No cyan/rainbow chat glow. The dashboard/Settings retain their shipped glass system; owner setup uses those same surfaces. System/SF Pro font stack throughout; no fetched fonts or UI packages.

Start flow: secure first-owner setup (16+ characters recommended; 15 minimum for Google suggestions) → dashboard → Chat → paste one webhook inside the site → compose/model/effort/native attachment → wait honestly → completed answer/summary → past chats. Existing PIN owners get a one-time proof-of-ownership upgrade, not an anonymous reset. Remembered devices skip login until expiry, sign-out or another device's login.

## Kit

This dependency-free app uses its inline stylesheets as component layers and semantic native controls intentionally. No Tailwind, React inline styles or second component library.

| Component | Role and states |
| --- | --- |
| `page.html .gate` | First-owner setup / password login / legacy proof / password upgrade; labelled fields, character count, clear claim/recovery warning, error and disabled submit. |
| Dashboard `.drawer`, `.set-card` | Existing Settings glass; active connection and account first; advanced saved-only preferences collapsed. |
| `.info-button`, `.info-copy` | Circle (i), accessible name, expanded state and controlled explanation; tap/keyboard, not hover-only. |
| Chat `.topbar`, `.tabs`, `.sidebar` | Active tab, desktop history, mobile history dialog, New, connection management and Lock. |
| `.welcome`, `.welcome-mark`, `.start-prompts` | Calm new-chat greeting and optional prompt starters that fill the composer but never send. |
| `.notice`, `#connectionDialog` | Missing/connected/fixture states; password-type write-only URL input, save/disconnect/status. |
| `.composer`, `.attachments`, `.voice`, `.send` | Reference rounded neutral card, plus/model/mic/round white arrow. Mic honestly disabled. Pending/stop, empty/disabled/send, attachment remove. Phone photos are locally resized to a transport-sized JPEG, with preview and ready/preparing state; originals never upload. |
| `#modelDialog`, `.preset-card`, `.custom-card`, `.model-row` | Native modal/bottom sheet, inactive Not configured preset, selected Custom model, searchable actual handler catalog. |
| `.energy`, `.stop-dots`, `.levels` | Exact four/five levels; purple fill and rounded dark thumb; documented Recommended label only. Recommended gets distinctive premium violet shimmer, other levels increase motion, all motion off under reduced-motion. |
| `.message`, `details`, `.pending`, `.error` | Safe plain text, attached images, completed agent-written reasoning summary, honest asynchronous waiting/error. Never fake live thoughts. |

Provider-like star marks are decorative, not fabricated GitHub access. Presets/voice cannot be invoked. All icon-only actions have accessible names, focus-visible styling and native dialog focus handling. Browser password fields clear after use; tokenized links are never populated back into the page. A data flag marks local fixtures.

## Verification

`test/ui-chat.cjs` captures desktop and phone through actual controls, including first sign-in, Settings explanations and connection save/disconnect. It also covers async send/reload/poll/callback/history/delete/lock and 320/375/600/768/1024 widths. Main-before/new-after and reference-vs-built captures are carried on the pull request. Fixture captures are explicitly not live agent proof.

Runtime inline styles set only effort animation variables and existing dashboard meter animations. Raw HTML controls are the deliberate native component primitives; styling stays in the page kit. One dark theme; reduced motion covered. Real mobile OS picker integration, screen-reader audit, live callback/model availability and deployed Workers Free load/CPU limits need owner-environment verification.
