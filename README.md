# pi-omp-btw

[oh-my-pi](https://github.com/can1357/oh-my-pi)'s `/btw` for [pi](https://github.com/earendil-works/pi): ask a side question about the current session while the agent works. The answer stays out of the main conversation, and you can reopen it, follow it up, or continue it in a new [Rex](https://www.superlogical.com/rex) tab.

```bash
pi install "/path/to/pi-omp-btw"
```

Remove other packages that register `/btw` (such as `npm:pi-btw`) first: with two, pi renames them `/btw:1` and `/btw:2`.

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
| `b` | Continue here as a new branch: one-question topics only, while the agent is idle and nothing has changed since |
| `Alt+I` | Send the instruction the answer drafted ("tell the agent to …") to the main agent |
| `e` | Export to a new Rex tab |

Letter keys act only while the chatbox is empty, so a message that starts with one of them needs the panel closed first. In the history, `↑`/`↓` select, `Tab`, `←` and `→` switch panes, the page keys scroll, and `Enter` follows up.

The side model may `read`, `grep` and `find`, never change anything. Models that cannot take new tools mid-conversation get only those of the three that are already active.

## Export

`e` saves a normal pi session: the main conversation up to your latest answered question, then the side questions and answers. It opens in a new tab of the Rex session your pane is in, and nothing runs until you type. Outside Rex, the command that opens it goes to your clipboard.

> **The exported tab and the original session work in the same folder and can edit the same files.** Neither knows what the other changes.

## Settings

Optional, in `~/.pi/agent/omp-btw.json`:

```json
{ "inject": true, "injectKey": "alt+i" }
```

`inject: false` stops answers from drafting instructions. If Option+I types a character instead, make Option send Alt in your terminal (Rex: Settings → Terminal → Keyboard → Option key) or choose another key.

Side questions are saved in `~/.pi/agent/btw-history/<session-id>/`, readable only by you. pi does not delete them with the session. With `--no-session` they stay in memory.

## Development

`npm test` links the installed pi's packages and runs the tests. `pi -e .` tries the extension without installing it.

MIT. Ported from oh-my-pi, see [LICENSE](LICENSE).
