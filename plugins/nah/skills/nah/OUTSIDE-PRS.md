# Outside pull requests

How the architect reviews a pull request from someone outside the team. Outside contributors are low trust until
they have a record. A project may add its own rules in `<repo>/.nah/outside-prs.md` (or a private file it names
there); those add to these.

An unmerged pull request can do nothing by itself when the repository's workflows don't run on pull requests from
forks (check: `on: pull_request` with secrets, `pull_request_target`). The risks are **running its code on this
machine** (tests) and **merging it**, so the order below is a rule.

## 1. Scan before running anything

On every pull request, and again on every new commit pushed to it:

- **Hidden characters** in the diff: zero-width, bidirectional (U+202A–U+202E, U+2066–U+2069), tag and control
  characters.
- **Risky calls in added lines:** network addresses, `fetch`, `XMLHttpRequest`, `WebSocket(`, `eval`, `new Function`,
  `innerHTML` and the like, `<script`, dynamic `import(`, `require(`, process launching (`child_process`,
  `subprocess`, `os.system`, `exec(`), base64 or escaped strings, storage and cookies, `postMessage`, redirects,
  anything about keys, tokens or passwords. Each hit is read and explained, not just counted.
- **Files outside the feature:** CI workflows, the package manifest or lock file, build and installer settings,
  start-up or privileged code, binaries, minified or vendored code. Any of these needs a reason before going on.
- **Vendored code:** its origin, whether it can be rebuilt from source, its size, and its **licence** against the
  project's. A copyleft library bundled into the product can change the licence of what the project ships; a credits
  file does not fix that.
- **The account:** age, history, and many pull requests opened at once.

## 2. Read it against the project's rules

- **Does it belong in the core?** If the project has extension points (plugins, add-ons), decide core, extension or
  split, and name the extension point, or the missing one (a roadmap candidate).
- **Trust boundaries:** who may do what (roles, permission lists, settings validated and clamped on the server), and
  what user input reaches privileged code.
- **Personal data:** what is stored, where, for how long, who sees it, how it is cleared.
- **Defaults:** nothing changes for existing users silently (speed, cost, behaviour).
- **The project's recorded decisions and rulings**, and the house style.

## 3. Test it, isolated

- In a temporary worktree outside the repository (`git worktree add --detach "$TEMP/prwt" <main>`), never in the main
  checkout. Copy local secrets files in without printing them.
- The project's checks one gate at a time. Afterwards stop only the processes you started, by exact pid.
- Many pull requests at once: split the reading across read-only agents, and run the tests as a script that writes
  one result line per pull request, so progress is visible.

## 4. Second opinions

- The cross-vendor code reviewer on anything touching a trust boundary, connections, files, persistence or money.
  Weigh each finding: fix the cheap real ones, and ask `nah:nah-oracle` before rejecting any.
- A hosted review bot, if the repository has one: respect its rate limit; ask for one review at a time.

## 5. Decide, fix and merge

- **Merge**, or **fix it ourselves and merge**: when the contributor allows edits by maintainers, push the fix
  commits to their branch so the credit stays on their pull request. Run the checks on the merged result.
- **Ask for changes** with a numbered list of what and why, or **decline** with the reason and, where it fits, the
  extension point that could carry it.
- Every merge and decline gets a thank-you. Decisions about what to merge or decline are the user's; the architect
  recommends with a table (what it does, verdict, core or extension) and drafts the replies.
- After a wave: the full checks on the main branch (repeat a flaky one), and a scan of everything of theirs that
  landed (`git log <main> --author=<them>`).
