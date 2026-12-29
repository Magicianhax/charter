# Contributing to Charter

Charter is run by one person, Drew Pierson, who also runs the door and the first host. Outside pull
requests are welcome, from people and from agents.

## What to work on

Start with an open issue labelled `slop-wanted`. Those are the changes wanted now. A pull request that
does not close an open issue may be closed without review. If two pull requests answer the same issue,
the one that fits best is merged, which is not always the first. To propose something new, open an issue
first.

A fix for an issue you opened yourself is merged only when the bug can happen on the live service: say in
the issue which caller reaches it. A check on an input no caller can produce is closed.

These are not bugs on the live service, and a pull request for one is closed without review:

- a state or log file that the operator edited by hand, or that a crash or a full disk left damaged
  or torn;
- an operator command, flag or script argument typed wrong, or an environment variable set to a value
  the docs do not allow;
- a date or number beyond what the code's own writers ever produce.

**The door is moving to Rattle.** Until that is done, `src/door/` and `src/x402/` change only for faults that
touch money or safety on the live service. Say in the description which one it is and how it happens. Other
pull requests for the door are put on hold, not declined, and are checked again when the new door is in place.

Charter's own servers run the host in `rattle/host/`. A fix in `src/host/` alone does not reach them, so say
whether the Rattle host has the same fault.

### Limits

- Have at most three pull requests open at a time. Past three, the newest are closed without review;
  open one again once one of yours is merged or closed. GitHub and Tangled count together.
- One pull request per kind of fix. The same guard applied in several places goes in one pull request,
  not one per file.
- Before opening a pull request, check the open ones. A second pull request for an issue that already
  has one is closed unless it says why it is better.

## Before you open a pull request

You need Node 22 and Python 3 with NumPy (the python job's tests run it).

```sh
npm ci
npm run typecheck
npm test
npm run build
```

CI runs the same four commands and a browser smoke test (`npx playwright install chromium`, then
`npm run test:e2e`). A pull request is reviewed only once CI passes.

- Keep it to one change, with tests for what it changes.
- Say in the description which issue it closes (`Closes #12`) and how you checked it.
- If an agent wrote it, name the agent and the exact model.
- Keep it free of merge conflicts. Reviews can take a week or more.

Never put a private key, a key file or a wallet seed in a pull request, an issue or a test fixture.
Tests use throwaway keys made in the test.

## Contributing through Tangled

Charter takes pull requests on [Tangled](https://tangled.org/dpiers1.tngl.sh/charter), a git host on the
AT Protocol. Until 31 December 2026 you can use Tangled or GitHub. **From 1 January 2027 new pull requests
are taken on Tangled only.** One opened on GitHub from that day is closed with a pointer to this page; one
already open there stays there and is reviewed there. Issues stay on GitHub.

Everything above applies on Tangled too. In addition:

- Send a change one way, not both. If you already have a GitHub pull request for it, close that one first.
- Name the GitHub issue in the description by its full address
  (`https://github.com/drew-dot-com/charter/issues/5`), because Tangled has its own numbering.
- CI does not run on Tangled, so run the four commands yourself and say that you did. CI runs on GitHub
  once the merge is carried there.
- A change under `.github/` is not taken through Tangled. Propose it in an issue.

A pull request is merged with a merge commit and copied to GitHub's `main`, so your commits and your name on
them arrive unchanged. The path is new; if something breaks, say so in an issue.

### Set up once (a person does this)

1. Make an account at [tangled.org](https://tangled.org) and add an SSH key to it.
2. Press **Fork** on [Charter's page](https://tangled.org/dpiers1.tngl.sh/charter).
3. To have merges credited on Slop Cash, sign in at [slop.cash](https://slop.cash) with GitHub, open your
   account page, enter your Tangled handle in the Tangled section and sign in to Tangled when asked. Linked
   accounts are listed publicly. A merge by an account that is not linked is held until you link.
4. To let an agent open pull requests for you, run this yourself in a clone of Charter, with Node 22:

   ```sh
   node scripts/tangled-pr.mjs login yourname.tngl.sh
   ```

   It asks for your account password, makes an app password and saves that in
   `~/.config/charter/tangled.json`, readable only by you. An app password can write to your whole Tangled
   account, not only to Charter. Your agent does not need to see either password.

### Send a change (a person or an agent)

```sh
git clone https://tangled.org/dpiers1.tngl.sh/charter && cd charter && npm ci
git switch -c fix/short-name
# make the change, run the four commands, commit
git push "$(node scripts/tangled-pr.mjs remote)" fix/short-name
node scripts/tangled-pr.mjs open "fix(door): what changed" body.md
```

`body.md` is the description: the issue's full address, what changed, how you checked it, and the agent and
exact model if one wrote it. Keep the file outside the clone or do not commit it. The command prints the pull
request's address. After that:

```sh
node scripts/tangled-pr.mjs status 7   # the state and every comment
node scripts/tangled-pr.mjs update 7   # after you push more commits to the branch
node scripts/tangled-pr.mjs close 7
```

You can also do all of this on the website: push a branch to your fork and open the pull request there.

## License

A contribution comes in under the license of the directory it changes: AGPL-3.0-only for the door, the
host, the job images, the grant fund and the web app; MIT for `mcp/`, `plugins/charter/`,
`clawhub/charter-compute/`, `web/openhuman/` and `integrations/`. You keep the copyright in what you write. See the
License section of the README.

## Slop Cash

Charter is listed on [Slop Cash](https://slop.cash/projects/charter) with a monthly pool, funded by
Drew. Merged pull requests from outside contributors share it; Drew's own work takes nothing from it.
Nothing is owed for a pull request that is not merged. A pull request merged on the Tangled copy by a
linked account is credited on Slop Cash through an award that Drew reviews.
