# Chat workspace and owner setup

## Direction

The owner asked for **one page in the pearl “viktor-router-look” style, 1:1** (https://passivism-reunion362-s.viktor.page/viktor-router-look). Its tokens (`--page`, `--surface`, `--border`, `--ring`, `--iris`, `--nacre`, system font stack), the pearl background image (inline WebP data URL, `.mesh` + `.mesh-core` with its slow drift), top bar, message bubbles, glass message box, iridescent send pearl, bottom sheets, `.rowlink`, `.done` and the WebGL aura slider (Helix style, with its still nacre fallback) are copied verbatim from that preview. This replaces the former dark Chat and the dark glass dashboard. No fetched fonts, packages or runtime asset requests.

One page, no other screens: `/` holds sign-in, chat, the Model sheet, the connection sheet, the ☰ chats drawer and the workspace strip, job and project sheets and the ⚙ Settings sheet. `/dashboard` and browser visits to `/settings` redirect to `/#settings`; `/chat` to `/`. The preview is a 390px phone; wider screens centre the same column (max 780px) over the full-bleed pearl background, and sheets centre at max 560px.

Additions the preview did not show, kept in its language: the microphone (an icon button beside the model chip, hidden status until it has news), Custom model list and effort track (the preview's no-WebGL pearl track over a native range), and Settings panels (`.panel` cards on `--surface`). The preview's “Slider style” picker was a sketch control and is not shipped; Helix is used.

Start flow: open the site → secure first-owner setup or sign-in on that same screen (8 characters minimum) → paste one webhook inside the site → compose/model/effort/native attachment → wait honestly → completed answer/summary → past chats. Existing PIN owners get a one-time proof-of-ownership upgrade, not an anonymous reset. Up to five remembered browsers skip login until expiry, sign-out, password change or oldest-device eviction. Settings opens from ⚙, ☰ or `/#settings`, including after sign-in.

## Kit

This dependency-free app uses its one inline stylesheet as the component layer and semantic native controls intentionally. No Tailwind, React inline styles or second component library.

| Component | Role and states |
| --- | --- |
| `.mesh`, `.mesh-core` | Preview background image and veil; fixed, full-bleed, drift off under reduced motion. |
| `#locked.auth`, `#gateForm` | Sign-in card on the glass `.box` surface; setup / login / legacy proof / upgrade, labelled `.field-input`s, count, warning, error, disabled `.done`. |
| `.top`, `.ib` | Preview top bar: ☰ chats, title, ⚙ Settings; 40–44px icon buttons with accessible names. |
| `.welcome`, `.start-prompts`, `.notice` | Empty state with a pearl mark, chip starters that fill but never send, connection notice. |
| `.message.user` / `.message.assistant`, `details`, `.pending`, `.error` | Preview `.me` bubble and `.them` text; safe text, images, plan/reasoning disclosures, honest waiting. |
| `.box.composer`, `.row`, `.model`, `.send`, `.voice` | Preview message box: plus, model chip (provider mark + preset or model name), iridescent send; mic and stop-waiting slot in when relevant. |
| `.workspace`, `.project-pick`, `.pool-pill`, `.job-banner` | Native project picker and folder shortcut, credit pools with freshness and sync, Make a Job, active status. Two rows on phones, one at 640px; the banner and messages span both. |
| `.sheet` (model, connection, Settings, job, project, endpoint) | Native modal bottom sheets with grab bar, `.sh` header and close; Settings has a scroll region and sticky save footer. |
| `.aura`, `.stops` | Preview aura slider (role=slider, drag/tap/arrow keys) with Balanced / Smart / Ultra stop buttons. |
| `.styles`, `.styles-g`, `.check` | Preview dashed group, used for Answer style and Plan first. |
| `.rowlink`, `.done` | Secondary row button (Custom model, connection, Lock, danger variant) and nacre primary button. |
| `.energy`, `.stop-dots`, `.levels` | Pearl knob on a nacre track over a native range; exact levels and Recommended label. |
| `.drawer`, `.history` | Chats list sheet from the left: New chat, places, past chats, Lock. |
| `.integration-card`, `.integration-workspace`, `.integration-actions` | Shared Settings/Chat native setup card: disconnected, pending, link ready, reported connected, error; external authorization, explicit confirmation, Router-only reset, disabled unconfirmed endpoint. |
| `.disclosure-pill`, `.edit-card`, `.context-pill` | Chat code review: collapsed Plan / Reasoning summary rows, file change card (summary bar, per-file rows, unified diff), composer code-context toggle (Attached / Off). |
| `.panel`, `.credit-pools`, `.looks`, `.options`, `.toggle`, `.slots`, `.disclosure`, `.info-button` | Settings cards and controls on the preview tokens: credit pools, segmented choices, option cards, pearl switches, backup slots, collapsible sections, (i) explanations. |

The model sheet uses the preview's inline provider symbols (Anthropic, OpenAI, Gemini, xAI) via `<use>`. Voice uses the browser SpeechRecognition API (prefixed fallback for Android Chrome); permission only after a tap, one utterance per tap, interim text stays in status and final words append to the draft. Busy/preparing, navigation, tab hiding and sign-out stop recognition; stale events cannot write into another chat. Balanced sends `gpt-6.1-sol/medium`, Smart sends `claude-opus-5-5/medium`, Ultra sends `claude-opus-5-5/high`. Presets reuse the existing send path; custom selection is remembered while switching modes. Search filters only, never silently changes the selection. All icon-only actions have accessible names, focus-visible styling and native dialog focus handling. Browser password fields clear after use; tokenized links are never populated back into the page.

## Verification

`test/ui-jobs.cjs` covers job settings, dispatch, reattachment, guardrails, failover and the bus with synthetic callbacks. `test/ui-home.cjs` and `test/ui-navigation.cjs` drive the one page (sign-in, ☰, ⚙ Settings, old-address redirects); `test/ui-chat.cjs` captures desktop and phone through actual controls, including first sign-in, Settings explanations and connection save/disconnect. It also covers async send/reload/poll/callback/history/delete/lock and 320/375/600/768/1024 widths. Main-before/new-after and reference-vs-built captures are carried on the pull request. Fixture captures are explicitly not live agent proof.

Runtime inline styles set only effort animation variables and existing dashboard meter animations. Raw HTML controls are the deliberate native component primitives; styling stays in the page kit. One light pearl theme; reduced motion covered. Real mobile OS picker integration, screen-reader audit, live callback/model availability and deployed Workers Free load/CPU limits need owner-environment verification.

## Provider assets

Provider marks are the inline SVG symbols from the pearl preview (`#p-anthropic`, `#p-openai`, `#p-google`, `#p-xai`; Lobe Icons artwork, MIT), drawn with `<use>`. They replaced the earlier data-URL model-family SVGs from `@lobehub/icons-static-svg` 1.107.0. No runtime asset requests or new dependencies. Provider names/logos remain the respective owners’ trademarks; use identifies providers, not an endorsement. Source: https://github.com/lobehub/lobe-icons (MIT); notice in `THIRD_PARTY_NOTICES.md`.

## Answer style and planning

The ordinary Chat composer always uses Viktor without a plan step. Plan first is a Jobs default under Settings → Jobs. Returned plans and reasoning remain readable but are excluded from conversation replay. The workspace handler owns tool permissions.

## Phone account Settings

Keep system typography, native dialogs and native form controls. The Settings sheet uses a Persistent Mode switch, four keyboard-navigable tabs (Credits, Jobs, Connections, Account), draft indicators and a save/discard footer. Account actions and connection changes apply immediately, independently of job defaults. The account card separates password change from remembered-device facts and the destructive sign-out-everywhere action. Password change expands inline with labelled 16px fields and a full-width button; `current-password` / `new-password` semantics and the fixed owner identity are shared with sign-in. The drawer uses dynamic viewport height, a shrinking scroll region and non-shrinking header/footer; narrow credit-header actions wrap rather than hide Settings. No new visual palette, assets or dependencies.

## Phone navigation and flowing bars

The ☰ opens a native modal drawer from the left at every width: New chat, Projects & Context Bus, Recent jobs, Credits & settings, Viktor connection, saved chats and Lock. Close button, backdrop and Escape exit with matching slide motion; native modal focus is contained and restored. Selecting a chat or New closes the drawer. Settings opens the connection sheet on top of itself; the one page owns the `#settings` hash.

Presets use the preview's aura slider (drag, tap along the track, arrow keys; role=slider with value text) plus three stop buttons; the effort bar keeps a native range under the preview's still pearl knob and nacre track, gliding with an ease-out transition. All transitions/animations turn off for reduced motion; WebGL failure falls back to the preview's still track.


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
view is unchanged. The strip checks cached status while visible, never scheduling paid syncs. No new palette, font or dependencies.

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


## Coding run controls

The pearl native-control kit gains Mode, Maximum milestones and Wrap-up floor fields;
a Coding runs drawer entry; a live run sheet with milestone/role records, readable dense
handoff cards and pause/resume/stop. Start job preserves the existing focused Agent path;
the run sheet's Start job also supports a tracked Agent. Top center is deliberately blank:
no replacement mark or logo. Endpoint rows show priority/status/latency with explicit
same-workspace confirmation. No cross-account pool language or fabricated credit total.
The handoff body uses a shared wrapping/preformatted class, not runtime inline styling.
320/390/768/1440 fixture checks cover overflow, reload, native dialogs and the complete
launch-to-handoff path. Live agent quality, remote role permission enforcement, installed
cron execution and deployed CPU/load remain unverified without an authorized deployment.

## Organized Settings

The chat header keeps only the job picker, Start job and active-job status. Pool balances,
freshness, sync and workspace runway live in Settings → Credits; expand Pool status & runway
for snapshot detail. Material low-credit, protected-balance and stale-snapshot warnings still
surface above chat. Settings groups saved job defaults under Jobs, connection actions and
delivery defaults under Connections, and password/devices under Account with optional
Diagnostics. Persistent Mode scrolls with Jobs rather than occupying every tab. The existing
pearl kit, keyboard tabs and explicit save/discard safeguards are unchanged.

## Iridescent display type and Settings

The owner asked for the pearl look pushed further, after their two liquid-pearl references
(white with pink, cyan and lilac sheen in soft folds); the reference images are not shipped.
One display face joins the system stack: **Great Vibes** (SIL OFL 1.1), subset to Latin and
inlined as a WOFF2 data URL as `"Router Script"` (`--script`), so there is still no runtime
font request. It is for display words only, never body text, labels or numbers.

- Home: “Where should we start?” is set in the script with iridescent ink (`--ink`, `.script-ink`)
  that writes itself in (mask sweep), then flows slowly; a flourish draws under it, and the tagline
  ends with a cursive word that cycles (your next idea / the right words / a tricky topic / whatever
  comes next). The full sentence stays in the DOM for screen readers; the cycling words are
  `aria-hidden`. The pearl mark floats with a soft glow; starters rise in.
- Settings: pearl sheet with corner sheen, script title, icon tabs with an iridescent selected ring,
  glass panels, iris-dot group labels, iridescent switches, chevron disclosures and a glass footer.
  The credits panel is an iridescent “pearl card” with slow liquid folds; pools are glass tiles
  (rows on phones, three columns above 480px, equal value size); actions are pills.
- Reduced motion: every animation is off and each element rests in its finished state
  (text fully written, flourish drawn, last tagline word shown).
- Model and effort bars: unchanged design. They suppress tap highlight, text selection and the
  touch callout, and their focus ring is a round ring shown for keyboard focus only
  (`input:focus-visible ~ .energy-liquid`), so tapping or dragging draws no box.

## Code drawer — Frontend Part A

Chat remains the landing surface. The header's compact pearl `Code` pill opens an
opaque pearl sheet below 900px and a right split pane at/above 900px. Files, Editor
and Preview share existing native controls, glass, border, nacre and focus tokens;
file rows and drawer actions have 44px touch targets. Mobile contains focus and
makes Chat inert; desktop leaves Chat usable. Escape restores the opener. There
are no webhook or proposal-card changes.

Files supports inline creation and native rename/delete prompts. The Editor uses
pinned CodeMirror 6 / language ESM entries from esm.sh, with an immediately usable
16px native textarea and a bounded CDN timeout. Both share the 900ms autosave queue,
status/retry controls and touch symbol strip. Drafts live only in this tab; closing,
file changes and job changes flush the captured owner, and unsaved drafts warn on
page exit. Lock clears editor/preview/console state. There is no cross-device edit
conflict resolution in this slice.

Live Preview bundles referenced local CSS and JS from saved files into an opaque
`allow-scripts` srcdoc sandbox, with a deny-network CSP. Console output is bounded
and rendered as text; messages require both iframe source and a per-render token, with an exact parent
origin target. Preview starts only in its view, runs each saved revision once,
clears stale output on rerender and stops when closed or another view is selected.
ZIP uses pinned fflate with a no-dependency ZIP32 store/UTF-8/CRC-32 fallback.
Late imports cannot export the previously selected job. Parent CSP adds
only esm.sh scripts and same-origin frames; no eval, connect, origin or auth change.

`test/ui-code.cjs` exercises real Worker/SQLite seed/save/preview/console/CRUD,
queued writes, failed-save retry, job isolation, unconfigured Python and ZIP errors,
plus canonical filename collisions, stale/delayed GET preservation, fresh opens,
failed-load creation guards, Unicode ZIP content verification and Python
completed/stdout/stderr/queued/failed fixtures. Widths: 320/390/768/899/900/1440px,
plus a long title at a keyboard-sized 360×405px. CI blocks the CDN to prove fallback; `CODE_CDN=1`
separately verifies the actual pinned module graph and ZIP download. Browser fixtures
are synthetic; real Brave Android keyboard/IME and live Python are not verified. Mobile sheet geometry
tracks VisualViewport height/offset (geometry-only inline CSS variables) so a
visual-viewport-only Android keyboard resize keeps the symbol strip reachable.

## Chat code review — Frontend B1

Assistant structure follows Codex's thread view: subtle pearl-glass disclosure rows
(`▸ Plan`, `▸ Reasoning summary`) sit above the answer, collapsed by default, with a
rotating chevron and a height transition (`::details-content`, off for reduced motion).
Proposed edits follow the answer in one glass card: a summary bar with nacre **Apply All**
/ **Revert All**, then 44px file rows (monospace path, status badge, green/red counts,
**Open**, **Apply** / **Revert**, an **Applied** marker). Rows expand into a unified diff with
green-tinted additions, red-tinted removals and collapsed unchanged runs. Below 520px the
row's actions wrap under the path. The composer gains one glass pill naming the open file
and file count; off is shown with a muted, struck-through label. Existing tokens only; no
new palette, fonts, dependencies or runtime requests.



## Private owner account update

App workflow, not a new visual theme: retain the pearl preview's exact existing tokens, native fields, `.done` actions and sheets. Normal visits show one email/password form → Chat → approved tools, without a second unlock. Account adds a read-only email and editable optional display name before password/session controls. A one-time private setup/migration form is separate from ordinary sign-in; it explains the operator-issued setup key and existing-credential proof, with a compact blocked state when unconfigured. No public signup, OTP or multi-account navigation is shown. Names use textContent and bounded, ellipsized account labels. Checks cover keyboard fields, 320/390/768/1440px, setup blocked, migration, signout/reload and malicious name text.


### Migration validation feedback

Keep the existing pearl/native form and its ownership requirements. Existing-password
guidance distinguishes the previous workspace password from the private setup key and
new password. Generic existing-credential rejections focus and mark only that proof
field; an unusable populated value is not described as empty. Feedback clears while
editing, and responses to an older input revision do not invalidate the edited form.
No password-manager heuristics, autocomplete changes or authentication changes.


## GitHub repository files

Reuse the pearl panels and native labelled controls; this is one owner connection
for ordinary chats, not a per-chat approval or private file-preview workflow.
Order: honest operator-provisioning state → browser App setup (or optional pinned
preinstallation) → selected repositories and exact saved trusted Viktor endpoints
reviewed together → explicit consent to share requested code with their models →
connected state with repository/destination scope and disconnect/manage actions.
Keep the existing GitHub/Cloudflare metadata bridge unchanged. No new theme,
assets, dependencies, token inputs or browser-visible provider credentials.

Existing and new ordinary owner chats inherit the approved scope. The backend
adds repository instructions; a model requests bounded reads using only a fenced
`router_github` JSON answer through the ordinary callback. Router fetches and
continues ordinary `chat.message`; no manual counterpart setup or provider-read
URL is exposed. Jobs, role runs and failover do not receive provider reads and
must filter GitHub-derived replies.

Explain disclosure before connecting: repository names, paths and contents are
untrusted data; fetched file context is ephemeral, but final derived answers are
saved/tagged and may quote source. Revocation stops future authorized use and
replay, not past disclosures or saved answers. Show scope changes as needing
review, not silently inherited access. State the bounds: 1–100 repositories,
64 KiB per regular UTF-8 file, 3 requests per round, 3 rounds and 128 KiB context
per turn, directory listings capped at 80 entries, commit-pinned reads and no
symlinks/submodules. Keep operator provisioning distinct from owner consent;
offline fixtures do not imply a live installation, configuration or deployment.


## Shared GitHub coding extension

Workflow structure: keep GitHub first in Connections → honest credential/setup
state → explicit all-current-and-future OR individually selected repository
review → exact existing destination/model consent → saved scope → owner approval
queue. No new theme, tokens, assets or dependencies; retain pearl panels,
native labelled checkboxes, `.done` actions and mobile sheets.
The existing App stays read-only. The PAT Worker secret is entered only in
Cloudflare, never this UI. Destructive/merge/test requests display immutable
JSON as text and require a separate owner control; chat text cannot approve.
All-repository choice is unchecked and changing it clears disclosure consent.
No live runner configuration is implied by fixture screenshots.
