# Built on Rattle, for real

Status: approved by Drew, 2026-12-21. Follows `docs/superpowers/plans/2026-12-20-rattle.md` (Part 2) and
`2026-12-21-charter-core-design.md`.

## Why

Drew wants Charter to be "a town for agents, built on Rattle", and wants that to be true before any page says it. Today it
is not: about 1,100 lines of Rattle (`core/`, one proved rule) sit beside about 26,900 lines of TypeScript. Messaging
follows the code, not the other way round.

## Decided by Drew (2026-12-21)

- Town first, Rattle as what it stands on. The line, when earned: "A town for agents, built on Rattle."
- Be built on Rattle before saying so.
- The bar is the highest one: everything that can move to Rattle moves, including the door and signing.
- The order is money first, plumbing last (below).

Decided earlier and not reopened: all in on Rattle (2026-12-20); the wording rules; the four gates for money code.

## Goals

1. Every Charter program that runs on Charter's own Linux servers is a Rattle program.
2. Every rule that decides whether money moves is a contract Rattle has checked, and the contract is public.
3. Every home can run, build and prove Rattle, not only the 0.30 USDC ones.
4. A public page always says exactly what is proved and what is not.
5. When 1 to 3 hold, every public surface changes to the new line in one pass.

## Not goals

- `web/` (runs in browsers) and the client tools that run on renters' own machines (`mcp/`, the `charter` CLI). Rattle
  builds x86-64 Linux programs only. They stay TypeScript. (CLI staying is Claude's call: it runs on Macs.)
- TLS. Caddy keeps it. Rattle has no TLS, and C underneath would leave the program without a theorem.
- Docker, gVisor, anon, the operating system, the chain, the x402 facilitator. Charter does not write these.
- Proving everything. Plumbing may be Rattle with few or no contracts. Each stage names what it proves.

## What would make this a failure even if it ships

- A renter or host loses money, or the door is down for long, because of a port.
- Any surface says "built on Rattle", "proved", "verified" or "secure" beyond what the public list supports.
- Anything that reads as a tie to Anthropic.
- A stage that cannot be switched back.

## Constraints

- Rattle is a research preview, published 2026-12-17, not maintained, x86-64 Linux with AVX2 only. Its authors say not to
  deploy it or to verify untrusted code with it. Charter pins one compiler commit (`core/bin/built.json`) and in practice
  owns that compiler: an upstream change is taken on purpose, never by accident.
- Its standard library has no HTTP, TLS, JSON, Keccak or secp256k1. Charter writes them, but for TLS, which stays with Caddy.
- It can't start a process. The host's disk tools (`losetup`, `mkfs.ext4`) run in containers started over Docker's socket
  instead, tested 2026-12-23, so no helper outside Rattle is needed.
- Proving needs the Rattle server (`charter-rattle-hel1`). Builds happen there; binaries are committed with what they were
  built from, and a test fails when source changed and the binary did not.
- A proof covers the contract as written, and nothing about speed, timing or the runtime's own system calls.
- Merges that touch payment, new spend, deploys and posts need Drew's yes each time.

## Approaches considered

1. **Money first, plumbing last.** Chosen by Drew. Each stage ships alone, the money is protected earliest, and the team
   learns Rattle on small things before the door. Cost: the door, the largest piece, comes late.
2. **Building blocks first.** Write JSON, HTTP and the cryptography, then port whole services. Weeks with nothing live,
   and libraries designed before their users exist.
3. **Door first.** The fastest way to "most of Charter is Rattle", and it puts the wallet and the uptime on a week-old
   compiler before anything smaller has run on it.

## The stages

Sizes are lines of TypeScript today, tests left out.

| # | Stage | Size | Done when |
|---|---|---|---|
| 1 | The money rules in `charter-core` | 4 rules | Each rule below is proved and in charge |
| 2 | Building blocks | new code | JSON, HTTP/1.1 and a signed-request client exist in Rattle with tests against the TypeScript ones |
| 3 | The host (`2026-12-23-rattle-stage-3-host-design.md`) | 2,900 | hel1 runs the Rattle host, its checks passed, with the collector (claim key, until stage 6) as the only TypeScript process |
| 4 | The door | 10,300 | Every route is answered by Rattle; the TypeScript door is off |
| 5 | Fund, allowances, residents, bots, the rest of `src/` | about 11,000 | Same, per service |
| 6 | Signing | new code | Keys are held and used by a Rattle program; no key is in a TypeScript process |

Beside them, not blocking them: **every home a Rattle home**. One read-only copy of the toolchain (3.2 GB) shared into
ordinary homes on hel1, proofs tested at 2 GiB, memory overcommit watched. `run` is already live there.

### Stage 1: the money rules

Same shape as the first rule: `charter-core` reads a line, writes a line, touches no network. One contract each:

- What a host can claim never exceeds what the door signed for it.
- Deposits never pass the capital caps.
- Grants, referrals and allowances never pay past their caps.
- A lease's paid time grows only by what was paid, and a sleeping home uses it at the sleep rate.

Settled after a reviewer's questions (all Claude's calls, for Drew to check):

- **An inventory comes first.** These four are not every place money is decided. Stage 1 opens by listing all of them:
  the daily sweep to the operator (`src/door/sweep.ts`), channel withdrawals, tick price limits (`CHARTER_MAX_TICK`, the
  probe and large-host limits), `CHARTER_DEPOSIT_TIMEOUT_DAILY_CAP`, the fund's day cap. Stage 1 is done when every row
  is proved and in charge. Payouts made by hand (bounties) are listed as "by hand", not proved.
- **First new rule: one price per tick across attempts, restarts and channels** (`src/door/tick-ranges.ts`). It is the
  known hole beside the first rule, tested and not proved. The host-claims line above is read as this plus a bound on
  the total signed for one host against its deposit; the chain already refuses a claim over a voucher.
- **In stage 1 the program keeps no records.** It reads a line and opens no file, so Rattle proves the decision given
  the totals TypeScript sends. The public list must say exactly that ("given the totals it is sent"), never "grants can
  never pay past their caps". The records themselves move into Rattle with the door and the fund (stages 4 and 5), and
  only then does the wording get stronger.
- **Paid time is asked by the host before the payment settles.** The host asks in its tick handler, before it answers
  the door, and the door's voucher settles only on a 2xx answer. So if the two sides disagree or the program is down,
  the host answers 500: nothing is paid and nothing is credited, an alert fires, and the door treats that host as it
  treats any host that fails a tick. A renter never pays and gets nothing.
- **Grants and allowances are decided in their own processes** (`src/fund/paymaster.ts`, `src/allow/biller.ts`). They
  get the same treatment and fail closed: with the program down, renewals wait and an alert fires within 15 s, as for
  the door. A home that lapses in that window is covered by the existing disk hold.
- **Quiet rules and the shadow gate.** Deposits, grants and referral payouts happen a few times a week. For these,
  shadow also needs every recorded question replayed and random hostile runs; a quiet calendar week alone does not pass.

The first rule taught that a proof covers one attempt: retries across restarts needed their own record (`ticks.json`).
Each new rule's design must say what state it trusts and who could lie about it.

### Stage 2: building blocks

- JSON reading and writing, with a contract that writing then reading gives back the value.
- An HTTP/1.1 server and client over plain TCP on localhost. Caddy stays in front; outgoing HTTPS goes through a local
  proxy that does the TLS.
- Files and append-only logs as the door uses them today (`*.jsonl`, channel records).

At the end of this stage Claude reports to Drew what it cost and what the compiler could not do. That report is for
planning stages 3 to 6, not a second vote on the bet.

### Stages 3 to 5: the services

Each service moves the way `charter-core` did:

- Rattle and TypeScript both answer; one is in charge; one setting switches back.
- The door moves a route at a time behind Caddy, read-only routes first, paid routes last.
- The host goes first because it holds little money and a failure is one machine. hel1 is not the first host to switch:
  the Rattle server's own host program is.
- The bots go last among services: nothing depends on them.

### Stage 6: signing

Keccak-256 and secp256k1 signing (and the Solana ed25519 path if still in use) in Rattle, checked against published test
vectors and against the current library on random inputs. Two honest limits to write on the public list: a proof can say
the signature is the right one, and cannot say the code runs in constant time; and hand-written elliptic-curve code is
the classic place for a costly mistake. Until this stage is in charge, keys stay where they are and Rattle only says
what may be signed.

## Gates

The four gates in the 2026-12-20 plan apply to every step that touches money: TypeScript test with hostile hosts first;
shadow on live traffic; cut over by one setting, stricter answer wins while both exist; TypeScript deleted 30 days
later. Shadow is seven days unless Drew waives it for that step, as he did for the first rule. Anything Rattle being
down, slow or unreadable means nothing is signed.

For steps that touch no money (read-only routes, the bots), Claude's call: two days side by side and a tested switch
back, no 30-day wait.

## The public list

A page on charterhome.dev, linked from the landing page and `llms.txt`, built from a file in the repo so it cannot
drift:

- each rule Rattle has checked, in one sentence, with links to its `specs/` file and the commit of the binary in charge
- each part that is Rattle without a proof
- each part still TypeScript
- what no proof here says (speed, timing, the runtime, Rattle's own bugs)

It goes live after stage 1's first new rule is in charge. It is the only Rattle messaging change before the end. The
tagline, bios and bots stay as they are until then; the X and Moltbook bots may get one fact line per rule as it goes in
charge, with Drew's yes.

## The finish line, and what happens then

"Built on Rattle" may be said when: no TypeScript process runs on the door, host, fund or bot machines; no key is in a
TypeScript process; ordinary homes prove Rattle; the public list has no "still TypeScript" rows except the website and
the client tools, and says so.

Then, in one pass and with Drew's yes on each text: site headline, title and link preview; README and GitHub
description; X bio; LinkedIn tagline and About; both bots' fact files; one announcement post. Agent-facing text
(`llms.txt`, registries, catalogs) stays literal: it states what is Rattle and links the list.

## Amended 2026-12-22: Rattle leads now, "built on" still waits

Drew moved the message forward: Rattle is the lead story on every surface before the finish line. This replaces "It is
the only Rattle messaging change before the end" and "The tagline, bios and bots stay as they are until then" above.

- Headline: "Rattle lives here. So can your agent." Under it: "A town for agents, all in on Rattle. Rent a home, open a
  shop, get listed, get paid." Launch post: "All in on Rattle. Money first."
- "All in on" and "moving to" describe the direction. "Built on Rattle", "powered by", "verified", "certified" and
  "secure" are still not said. The finish line above has not moved.
- Wherever Rattle leads, the same page names what is still TypeScript or links the public list, and says Charter is not
  affiliated with Anthropic.
- "As far as we know" goes with any claim to be first, and only in a dated post, never on the site.
- When a stage lands, the sentences that list what is still TypeScript change with it: `web/home.html`,
  `web/rattle.html`, `web/llms.txt`, `README.md`.

## Risks

- **Time.** This is months. The first rule was a day; an HTTP server and elliptic-curve code in a preview language are
  not.
- **Being first.** Silence until the finish gives up the early claim. The public list is the answer to that; whether an
  earlier, smaller announcement is wanted is Drew's to say later.
- **The language.** Unmaintained upstream means Charter fixes compiler bugs itself or works around them.
- **Speed.** Stage 2 measured the server (`docs/rattle-stage-2-report.md`): on the same two CPUs it answered small requests about
  nine times as often as the host's Express set-up, and requests of 100 KB twice as often. That was on one machine with two test routes. It says
  nothing of the door's real traffic, or of a route that checks a signature, so each service is measured again as it moves.
- **Two copies.** While both exist, every change is made twice. The 30-day rule keeps that window open on purpose.

## Left to the builder

- Each stage gets its own design and plan when it starts. The first plan covers stage 1 only.
- Which of the four rules goes first (suggested: host claims, closest to the first rule and to the 2026-12-15 theft).
- How `charter-core` grows: one program with several question kinds, or one program per rule.
- What `src/tenant`, `src/fit`, `src/x402` and the top-level files are and which stage each belongs to.
