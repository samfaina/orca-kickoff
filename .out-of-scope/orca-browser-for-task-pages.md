# Orca's browser for task pages

Kickoff opens a task page, from the task key on the task's card, through a
plain `Link` with `href`. It does not open task pages in Orca's built-in
browser itself, and it has no setting of its own to choose the browser.

## Why this is out of scope

Orca decides where a link opens with its **Link routing** setting (Settings →
Browser, `openLinksInApp`). It is off by default, so most people get the
system browser, and those who turn it on expect Orca's browser everywhere. A
plugin's `Link` with `href` goes through the host method
`shell.openExternal`, which always opens the system browser and never reads
that setting. That is the real problem, and it is Orca's to fix:
[stablyai/orca#62922](https://github.com/stablyai/orca/issues/62922).

Kickoff can't follow the setting on its own:

- The plugin API has no method that reads Orca's global settings, and no
  method that opens a URL in Orca's browser. The CLI has no settings command.
- A `Press` handler gets no modifier keys, so Kickoff can't offer Orca's
  Shift-click either.

The two ways around it would each make things worse:

- **Always Orca's browser**, by sending the press to the worker and running
  `orca tab create --url <url> --worktree id:<active worktree> --focus`. This
  ignores Link routing the other way round: everyone who left it off, which is
  the default, would get Orca's browser. Orca's browser also uses its own
  profiles, so a Jira or Linear page may ask the person to sign in again, while
  Orca sends sign-in pages to the system browser on purpose. It would also add
  a request, a CLI call and new errors on the card (no worktree selected, the
  tab not created) for something a link does today.
- **A Kickoff setting** such as "Open task pages in Orca's browser" would be a
  second switch that copies Orca's and can disagree with it, and it would cover
  only the task key, not other plugins' links.

Once Orca routes plugin links through Link routing, the task key follows the
person's choice with no change in Kickoff. If Orca adds a plugin method instead,
such as one that opens a URL the way Link routing says, the task key can use it
then.

## Prior requests

- #186: "Open task card links in Orca's browser instead of the system browser"
- #187: "Open task card links in Orca's browser" (pull request implementing #186)
