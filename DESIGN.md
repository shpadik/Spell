# Chat workspace

## Direction

Preserve the shipped Settings/dashboard glass style: `#06070d` background, system/SF Pro stack, cyan `#5fe3ff`, violet `#8f7bff`, pink `#ff7ad1`, fine translucent borders and blurred panels. No new branding package or external fonts. The existing app has one dark theme and no component framework; the Chat page stays dependency-free.

Workflow: dashboard header → Chat → provider configuration notice or current model catalog → native attachments/model/effort → response → saved conversation. Phone history lives behind the top-left control; New remains available top-right. Desktop shows the history column. GitHub tools are explicitly not connected.

## Kit

The standalone `chat.html` stylesheet is the component layer. Semantic browser primitives are intentional here, not unstyled controls from a second UI library.

| Component | Purpose and states |
| --- | --- |
| `.glass`, `.notice` | Existing glass treatment; truthful no-key/configured/error guidance |
| `.topbar`, `.tabs` | Dashboard/Chat navigation, active underline and text, Lock |
| `.history`, `.history-dialog` | Saved titles; empty, active, disabled while answering; modal on phones |
| `.welcome`, `.suggestions` | Empty chat, suggested prompts that fill but never auto-send |
| `.composer`, `.attachments` | Message, native file picker, remove buttons, send/disabled/waiting/stop |
| `.message`, `details` | Safe plain-text conversation and optional provider-shared reasoning |
| `#modelDialog`, search, native select | Searchable runtime catalog, keyboard navigation, capability and price metadata |
| `.energy`, `.levels` | Only provider-supported Low → Max steps, explicit provider-default halo, increasing colour motion, reduced-motion fallback |
| `.error`, `.pending`, `.auth-panel` | Alert, honest non-streaming waiting status, signed-out state |

Buttons share hover, disabled and focus-visible styles. Native dialogs supply focus trapping and Escape. Every icon-only action is named. Runtime inline style writes set only the two effort animation custom properties; no layout or arbitrary colour values are written by JS. There is no Tailwind, React inline styling or external icon dependency. Unicode symbols are decorative or paired with accessible names; provider logos/repository controls are not fabricated.

## Verification

`test/ui-chat.cjs` walks the actual sign-in, tab, no-key state and opt-in fixture conversation with desktop and phone viewports, then checks 320/375/600/768/1024 widths. Fixture screenshots and text say they are local fixtures, not a paid model response. The shell's single dark theme and reduced-motion variant are covered. Live inference, native phone OS picker integration and assistive-technology testing still require the owner's environment.
