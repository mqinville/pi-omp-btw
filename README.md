# pi-omp-btw

[oh-my-pi](https://github.com/can1357/oh-my-pi)'s `/btw` for [pi](https://github.com/earendil-works/pi): ask a side question about the current session while the agent works. The answer stays out of the main conversation, and you can reopen it, follow it up, or continue it in a new [Rex](https://www.superlogical.com/rex) tab.

```bash
pi install git:github.com/mqinville/pi-omp-btw
```

Then restart any pi that is already open, or run `/reload` in it. Remove other packages that register `/btw` (such as `npm:pi-btw`) first: with two, pi renames them `/btw:1` and `/btw:2`, and the `b` key below stops working.

It works in pi's interactive terminal UI and does nothing in print, JSON and RPC modes. Tested with pi 1.11.0 on macOS. Rex is needed only to open exports in a tab.

## Use

| Input | Effect |
| --- | --- |
| `/btw <question>` or `? <question>` | Ask a new, independent question |
| `/btw` | Open this session's side questions |

A bare `?`, or text starting with `??`, is a normal prompt.

| Key | Effect |
| --- | --- |
| `Esc` | Cancel the answer and keep what it had; then close the panel |
| `c` | Copy the answer |
| `f` | Follow up, with the main conversation as it is now |
| `b` | Continue in this pane, in a new session: the main conversation plus this question and answer |
| `Alt+I` | Send the instruction the answer drafted ("tell the agent to …") to the main agent |
| `e` | Export to a new Rex tab |

The panel's footer lists the keys that work right now. Letter keys act only while the chatbox is empty, so close the panel before typing a message that starts with one of them.

`b` needs a finished answer without follow-ups, a saved session (not `--no-session`), an idle agent, and a main conversation that has not changed since you asked. If the answer is finished but something else is missing, the panel tells you what.

The same keys work in the history. There, `↑`/`↓` select a topic or scroll, `Tab`, `←` and `→` switch panes, the page keys move faster, and `Enter` also follows up. `b` works there only for the question you asked last.

Side questions go to the session's current model with the whole main conversation, so they cost tokens; the session's cost includes them. The side model may `read`, `grep` and `find`, never change anything. Models that cannot take new tools mid-conversation get only those of the three that are already active, if any.

## Export

`e` saves a normal pi session: the main conversation up to the point where you asked the topic's latest answered question, a hidden note telling the model not to carry on the original session's work, then the side questions and answers. It opens in a new tab of the Rex session your pane is in, and nothing runs until you type. Outside Rex, or if the tab cannot be opened, the session is still saved and the command that opens it goes to your clipboard.

> **The exported tab and the original session work in the same folder and can edit the same files.** Neither knows what the other changes.

## Settings

Optional, in `~/.pi/agent/omp-btw.json`. These are the defaults:

```json
{ "inject": true, "injectKey": "alt+i" }
```

`inject: false` stops answers from drafting instructions. If Option+I types a character instead, make Option send Alt in your terminal (Rex: Settings → Terminal → Keyboard → Option key) or choose another key: a combination with `ctrl`, `alt` or `super`, or a function key such as `f8`.

Side questions, answers and attached images are saved unencrypted in `~/.pi/agent/btw-history/<session-id>/`, readable only by you. pi does not delete them with the session. With `--no-session` they stay in memory. If you set `PI_CODING_AGENT_DIR`, both paths are in that folder instead.

## Development

`npm test` links the installed pi's packages and runs the tests. It needs a Node that runs TypeScript directly (23.6 or later), and `PI_NODE_MODULES` set to pi's `node_modules` if pi was not installed with its own installer. `pi -e .` tries the extension without installing it.

It relies on internals that pi does not document, so a pi update may need changes here: `SessionManager`'s `flushed` and `_rewriteFile`, the TUI's focused component, the editor's `actionHandlers`, and the `pi-clipboard-…` names of pasted images. With [pi-omp-chatbox](https://github.com/mqinville/pi-omp-chatbox), image chips in a question also depend on that extension's attachment registry.

MIT. Ported from oh-my-pi, see [LICENSE](LICENSE).
