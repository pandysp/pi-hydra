# Changelog

## Unreleased

- Heads think as hard as the main assistant again on Pi 1.8. Since pi-ai 1.8, a model call that asks for no thinking level sends Anthropic no thinking effort, so a head's check ran at the model's default effort instead of the main assistant's. Heads now ask for a thinking level whenever the main assistant's request set an effort, and still take that request's effort. Hydra now also refuses a check whose request would go out without the main assistant's effort, instead of sending it. Tested against Pi 1.8.0, which development and CI now pin. <!-- pi session 71e424e8 head pi18-port, 2026-12-08 -->
- A project head (`.pi/hydra`) now runs only after you turned it on yourself, with `/hydra-heads <name>`, the picker or `--hydra-heads <name>`. Before, a repo could ship a head with `autostart: true` and all your tools that started on its own and followed the repo author's instructions; pi's folder trust does not cover `.pi/hydra`. Autostart, a saved session set and the `hydra` tool leave an unapproved project head off and say how to approve it. Hydra remembers the approval in `~/.pi/agent/hydra-approvals.json` and asks again when the project changes the head's `tools:` line. See [Project heads need your approval](docs/heads.md#project-heads-need-your-approval).

- Heads that end on a condition (`ends_when`) are gone: the design did not hold up in practice. For a single check or job, add a head with `lifetime: "once"`; for watching over several steps, use a head file and remove it when the work is done. A head without a file now needs `lifetime: "once"`, and the `hydra` tool rejects `ends_when` and `done` like any field it does not know. A session saved by 0.1.1 or 0.1.2 can still list such heads: Hydra does not restore them, since a head meant to end would otherwise check forever, and it warns once with their names, so you can add them again if you still want them.
- Heads work with a pi virtual model, such as one that adds a faster service tier or routes between models. Before, every check was skipped without a word: Hydra compared the selected virtual model with the model that answered, and took the difference for a model switch. Heads now check on the model that answered each request, and Hydra warns once when a model switch does skip a head's check. An extension that changes requests in `before_provider_request`, as such a virtual model may, has to load before Hydra, or heads miss its change ([Supported provider boundary](docs/providers.md#supported-provider-boundary)).
- Cancelling a run while a head's feedback is still queued no longer warns that the feedback "never reached the driver". pi keeps that feedback: it sends it with the next prompt, or in the TUI, Escape puts it in the editor for you to send or delete. Hydra now waits for the next run that ends without a cancel before it decides. Before, it warned at once and forgot the feedback, so feedback that did arrive later went unrecorded. Two cases now get no warning: quitting right after the cancel, and an SDK or RPC client switching branches, where pi then sends the feedback on the new branch without a record.
- The example navigator and simplifier heads now split one question each: the navigator decides whether a claim is proven, the simplifier whether effort or structure is needed. Run together, they used to steer the main assistant both ways on the same point.
- Pi's background cache refresh no longer costs the run-end check. Pi keeps the prompt cache warm by replaying the last request, and Hydra used to take that replay for the request to review; when the refresh came after the final answer, no run-end check ran. Pi's catalog refreshes only Anthropic models; if the model in use gets a cache lifetime on another route, Hydra now warns once, since it cannot recognize that refresh.
- The footer, the `hydra` tool's replies and `/hydra-heads` in a run without a UI now list a one-off head (`lifetime: "once"`) as `name (once)`, from the moment it is added until its check has finished or was skipped. Before, it never appeared there, so it was easy to miss that a check was still coming.
- When a one-off head ends without a message of its own, Hydra now tells the main assistant: the check found nothing, failed, stopped early or did not start. Before, a head that found nothing said nothing, and a main assistant that stopped to wait for it never heard back. See [Heads for a moment](docs/heads.md#heads-for-a-moment).

## 0.1.2

- The `hydra` tool draws its own row: `hydra add critic` when collapsed, every argument when expanded, then the result. Extensions that redraw tool rows, for example to hide finished ones, can now handle it, which they cannot do with pi's generic row.
- A head that lists a tool the main assistant doesn't have no longer runs and quietly fails: Hydra turns it off, or refuses to add it, with a warning naming the missing tools and the fix. pi turns `grep`, `find` and `ls` off by default, so a head with `tools: read, grep` now needs `"+grep"` in `defaultTools`. See [Tools](docs/heads.md#tools).
- When a head's file disappears while it is active, Hydra now tells the main assistant with a note instead of a steer, so the notice no longer wakes an idle main assistant.
- Hydra no longer warns about unsupported tools in head files that aren't on; it blocks such a head when it is turned on.
- The example `tuner` head no longer lists `ls`, which pi turns off by default. A copy you made earlier still lists it, so Hydra now turns it off; remove `ls` from its `tools:` line, or add `"+ls"` to `defaultTools`.
- The `hydra` tool now says that a head without a tool list gets the main assistant's tools, not all tools.
- `/hydra-heads` marks a head that can use tools with `tools` instead of `acting`.

## 0.1.1

- The main assistant can add a head for a moment without writing a head file: `lifetime: "once"` for one check, or `ends_when` for a head that checks after every response until it reports `done` for that condition and removes itself. See [Heads for a moment](docs/heads.md#heads-for-a-moment). In `pi -p`, a run now waits at its end for the one-off checks it asked for, so the main assistant still gets their feedback. Adding a head is refused while a check under its name is still running or a diagnostic head is active, and going back in the conversation no longer keeps heads from the branch you left ([#54](https://github.com/pandysp/pi-hydra/pull/54)).
- A failed check from a head without tools no longer sends an "automatic notice" to the main assistant, which had nothing to do with it. Hydra still warns you, and `/hydra-stats` now counts failed checks by type.

## 0.1.0

First release on npm: `pi install npm:pi-hydra`. See the [README](README.md) for what Hydra does and what it supports.

- The example `quality` head no longer has `autostart: true`, so a fresh copy of the examples starts no head on its own. Copies you made earlier keep their setting.
