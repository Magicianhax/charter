# Stage 3 of Built on Rattle: the host

Status: approved by Drew, 2026-12-23, daily collection included. Follows `2026-12-21-built-on-rattle-design.md` (the stages, the gates) and
`docs/rattle-stage-2-report.md` (the blocks this is built from).

## What and why

The program that runs homes on Charter's two servers is TypeScript. After this stage it is Rattle: leases, homes, disks,
sleep, web names, and the check of each payment. It goes before the door because it holds little money, and a failure is
one machine.

One small TypeScript program stays on each host, **the collector**. It holds the claim key and does the two things that
sign with it: collecting what the door owes the host, and giving an idle deposit back. It goes in stage 6, with signing.

## Decided by Drew

- Option 1 (2026-12-23): Rattle runs the host and checks each payment. Collecting stays TypeScript until stage 6.
- Checking signatures comes forward from stage 6. Signing does not.
- A helper outside Rattle only if it is truly needed. It is not: see "Disks".
- No shadow periods and no waiting periods (2026-12-23): checks that pass decide when the next step starts, not days. Merging, each switch, and anything that spends money need his yes, each time.
- No change to public wording about a helper. While any TypeScript is left, nothing says "all" or "100%".

## Goals

1. hel1 and the Rattle server run the Rattle host, with the collector as the only TypeScript process of Charter's there.
2. A renter and the door notice nothing: same addresses, same answers, same homes, same prices.
3. Going back to the TypeScript host takes one command and loses no lease, home or payment.
4. The Rattle host never opens the claim key.

## Not goals

- Signing. The door, the fund, the bots. New features for homes or hosts.
- Onion addresses for homes. Neither host has them on. The Rattle host refuses to start with `CHARTER_HOME_ONION=1`, or with
  homes and no `CHARTER_HOME_PUBLIC_HOST`, which also turns them on.
- Hosts run by other people. The TypeScript host stays in the repo for them: Rattle needs x86-64 Linux with AVX2, and some
  of them may not have it. Goal 1 of the main design is about Charter's own servers. The cost is a second copy to keep up
  for as long as we support them.

## What would make this a failure even if it ships

- A home's disk is lost, formatted twice, or mounted into another home.
- A renter pays and gets no time, or the door pays twice for one tick.
- Two host programs run on one machine at once.
- hel1's homes are down for longer than a host restart takes today.

## Approaches

1. **Rattle runs the host, TypeScript collects. Chosen.** The payment check moves now, and the key stays in code that has
   worked for months. Cost: two programs share the channel records, so Rattle must follow the x402 library's file format.
2. All payment work stays in TypeScript, behind a local socket. Quicker, but the money part of the host stays TypeScript,
   and each tick depends on two programs.
3. Move the claim key's signing now. No TypeScript is left, but new hand-written signing code is in charge of a real key
   before anything smaller has tested it.

## The programs

| Program | Language | Does | Holds |
|---|---|---|---|
| `charter-host` in `rattle/host/`, built to `rattle/bin/charter-host` | Rattle | All below but collecting | No key |
| `charter-host collect`, a new command of the TypeScript host | TypeScript | `startClaims`, and a claim at least once a day (see "Collecting") | The claim key |
| Caddy | not ours | HTTPS in, and out by `deploy/egress/Caddyfile` (the door and the facilitator; the host calls no RPC) | |

The Rattle host reads the same env file and the same data folder as today's: `leases.json`, `homes.json`,
`x402-channels/`, the homes folder. Same formats, no conversion. That is what makes going back possible.

A setting it does not support stops it at start, with the setting's name. Two in the shared env file are known and allowed:
`CHARTER_CLAIM_KEY_FILE`, which is the collector's and is never opened, and `CHARTER_CORE_PAID=on`, which is always so here.
`CHARTER_CORE_PAID` as `off` or `shadow` stops it too.

**One at a time.** Three systemd user units: the TypeScript host, the Rattle host, the collector. The two hosts declare
`Conflicts=` with each other, and the collector with the TypeScript host, which collects by itself. Both hosts also take a
lock on a file in the data folder and stop if it is held.

**The claim address.** The host must name the claim key's address in each request for payment, but not know the key.
It reads `CHARTER_CLAIM_ADDRESS`, new, which a TypeScript command prints at install. A wrong one would make the door refuse the
host. So the collector stops at start if the address is not its key's, and the host stops at start if a channel record on
disk names another.

## Who is let in

- Keccak-256 and secp256k1 public-key recovery, in `rattle/base`. They check two things: the door's signature on each
  request (a personal message), and the payer's on each voucher (typed data).
- The JSON lookup that takes the last of a repeated key, as JavaScript does.
- Refused, where today's host accepts or guesses: a second `Content-Type`, any `Content-Encoding`, a body that is not UTF-8,
  and a POST whose body is not JSON. The door sends none of these. Each is listed in `rattle/README.md`. A signature header
  that comes twice is refused, as today. A GET has no body, and its signature covers the empty text, as today.
- The first test of this stage sends the same raw signed requests to both hosts. Both accept, both refuse, or the
  difference is on the list.

## A paid tick

The order is today's:

1. The door's signature, then the lease must exist, else 404 with no request for payment.
2. The payment is read: a `voucher` or a `deposit` in USDC on Base, to this host, with the door's address as both the payer and
   the one who signs vouchers, for this lease's price, and exactly that much over what the channel was charged before. With
   no record of the channel (a first deposit, or after a refund deleted it) the earlier total is taken from the voucher
   itself, as the library does, and the facilitator is always asked.
3. The signature is checked **in Rattle, every time**. Today's host skips its own check when it asks the facilitator. The
   facilitator is still asked when the library would ask it: for each deposit, and for a voucher when there is no record of
   the channel or its on-chain numbers are stale. Both must say yes.
4. The channel record is reserved, under the library's lock file.
5. The lease is credited, and on the first tick the box starts.
6. A voucher is charged in the record. A deposit is settled by the facilitator, then charged.
7. The answer is sent. If step 5 or 6 fails, the reservation is cleared and the tick taken back, as `undoTick` does.

**Kind 10 moves inside.** The paid-time rule of `charter-core` is compiled into the host, with its contract, from the same
source file. There is no second program to ask, so `CHARTER_CORE_PAID` has nothing to switch: the rule is always on.

**A `refund` sent on the tick route is refused** and changes nothing. Today's library signs it with the claim key. The door
never sends one: its deposit comes back from the collector after a quiet week, or by the door's own withdrawal on chain.

**A lock left by a crash.** The library holds a channel's lock for milliseconds, but waits for one without end. With two
programs, a crash of either could block a channel. Rattle waits 5 seconds, then answers 500 and nothing is charged. Every
10 seconds each program removes locks older than 60 seconds, and logs it, so such a lock lasts about 70 seconds at most.

**A reservation left by a crash.** The door has one channel for each host, so a reservation that a dead host left would refuse every
lease's ticks for up to 5 minutes. Today's host has this fault. The Rattle host clears all reservations at start, before it
answers anyone: it holds the data folder's lock, and the collector never makes one. It also marks those channels' on-chain
numbers as stale, so the facilitator is asked again.

**A hole that stays.** If the host dies between steps 5 and 6, the lease has an interval the host was not paid for.
Today's host has the same hole. It costs the host at most one interval and the renter nothing. If the door sends that tick
again it is a repeat: it is charged, and adds no time.

## Collecting

Today vouchers are collected when the channel has been quiet for 40 minutes. All homes on a host share one channel, so a
busy host may never be quiet that long. On 2026-12-23 hel1 had been charged 14.09 USDC and had collected 4.66, with six homes
running.

**The collector also collects when the oldest uncollected voucher is a day old.** This changes when money moves, not how much,
and is in the TypeScript host's own timer too, so other people's hosts get it. It is a small change that can ship before the
rest of this stage.

## Leases and homes

`src/lease.ts`, `src/sleep.ts`, `src/host/server.ts` and `src/host/loop.ts` move as they are, rule for rule: open, tick, web,
sleep, wake, status, output, closing, the hold on a closed home's disk, what happens after a reboot.

- Old leases are kept, as today: a home's paid time is summed from them. Stage 2's file code stops at 64 MiB. hel1's file is
  56 KB after a month, so nothing is pruned, and the host warns in its log and by an alert at 16 MiB.
- One lock guards the lease and home records. It is never held during a call to Docker or the facilitator, and what was
  read before such a call is read again after it.
- Ticks of one lease take turns.
- A mistake that Rattle calls a panic ends the whole program. systemd starts it again, the boxes keep running, and the
  start-up check finds them.

## Docker

The host speaks to Docker's socket instead of running the `docker` command. Each box must come out the same: the test makes
one of each kind with both hosts, on real Docker, and compares `docker inspect` field by field, leaving out ids and times.
Kinds: a fetch job, a Python job, a Rattle job, a home of each layout, and a home with a web port.

## Disks

A test on the Rattle server on 2026-12-23 settled this. Nothing outside Rattle and Docker is needed:

| Step | Today | Then |
|---|---|---|
| Make the empty disk file, read free space | `truncate`, Node | Rattle's own file calls |
| Format it | `mkfs.ext4` on the host | The same tool in a container with no privileges |
| Attach, find, detach | `sudo losetup` | The same tool in a container with full privileges |

- The tools come in a small image of our own, `charter-disk`: Debian's `e2fsprogs` and `util-linux`. It has no network, and is
  given only the folder of the one home, whose id is checked to be 16 hex digits. No renter's code runs in it.
- Full privileges are no new power: the host's user can already use Docker, which is as good as root. This is stated
  in `docs/ops.md`, not hidden.
- Inside a container the tool shows the disk's path differently. A disk is therefore known by its device and inode number,
  never by the path in the tool's output.
- Never format a file that exists. A volume that points at the wrong device stops the open, as today.

## Web names

hel1 needs these, and the Rattle server does not. They can be built while the Rattle server is being switched.

- The Rattle web server learns to pass a request and its answer through in pieces, with no limit on size and little memory.
- Published files are served from Docker's copy of the folder, with today's limits and checks: no links followed, no hidden
  names, nothing written to the host's disk.
- A home taken down is cut off within 5 seconds, also in the middle of a download.
- They have their own port, connection limit and memory limit, so a flood on a home's page cannot stop a tick.

## What Rattle proves here, and what it does not

Contracts:

- **Paid time:** kind 10, unchanged.
- **Charging:** a voucher is charged only when it is signed for exactly the old total plus the price, and within the
  channel's balance; the new total is that number. With no record of the channel the old total comes from the voucher, so the
  contract then says nothing about earlier charges, and the public list says so.
- **Counting:** a tick is credited only when its number is the next one, so a repeat adds nothing. Taking a tick back at an
  unchanged rate gives the paid time and count from before it.
- **Slots:** a new lease is accepted only when the counts it is given are under the limits.

Tested, not proved: that signatures are judged rightly, the files, Docker, the network, and two things happening at once.
Each contract gets a row on the public list, with what it does not say. The totals come from the host's own records.

## Tests

- **Signatures:** published vectors, and 100,000 random cases against viem, damaged ones among them.
- **Whole host:** a script of requests goes to both hosts, with a stand-in for Docker and one for the facilitator. Answers,
  calls to Docker and records on disk must match, or the difference is listed. Hostile payments are in it: a wrong price, an
  old total, another payer, another host's channel, a repeat, a facilitator that fails, is slow, or says yes to a bad one.
- **Shared records:** the Rattle host and the real collector on one folder, thousands of ticks and collections at once, with
  either killed at random. No total goes down, and none is charged twice.
- **Killed host:** killed at each step of an open, a tick, a sleep and a wake. After a restart, by either host, no paid home is
  lost.
- **Real Docker:** the `docker inspect` comparison, and full lives of a home on scratch disks on the Rattle server.
- **Speed:** an open may take at most 2 seconds longer than today. One hour under load, with stage 2's memory test.

## Order

Each step ends in something that can be merged. Nothing is live before step 4.

1. JSON lookup, Keccak-256, signature checks, and the test of who is let in.
2. The payment check, the collector (with the daily collection), and the shared-records test.
3. Leases, homes, Docker and disks, without web names.
4. Switch the Rattle server.
5. Web names.
6. Switch hel1.

**Switching** is one script, `deploy/host/switch-host.sh rattle` or `ts`. It backs up the records, stops one, starts the
other, checks health, the offer and every running home, and goes back by itself if a check fails. Boxes are not touched. It is run
between ticks.

- **Rattle server:** when no renter has a lease there. Then one full life of a home, paid by us: open, renew, close, open again.
  Sleep is off there, so it is tested on scratch homes. The door's daily check is the other real payment.
- **hel1:** as soon as web names are done and the Rattle server's checks have passed, the same day if it can be. The first tick of
  each home is watched, as for rule 10.
- **Alerts:** the watch on `charter-core` is replaced on a switched host by one on the host and the collector: not running,
  a tick refused for a reason of our own, a lock removed, a voucher uncollected for 26 hours.

## Done when

hel1 runs the Rattle host with the collector as its only TypeScript process of Charter's, every home there has had a paid tick on it, one
home has slept and woken, and a collection has settled on Base. Stage 4 starts then. The public list then says: the host is Rattle,
with which rules checked, and collecting is still TypeScript.

The way back (the units, the `sudo losetup` permission, `charter-core` on the hosts) stays in place and holds nothing up. It is
removed when Drew says so. The TypeScript host stays in the repo for other operators.

## Risks

- **The x402 library changes its record format.** Its version is pinned, and a test reads and writes its records both ways. It
  is not upgraded on a host without that test.
- **Hand-written signature checking.** A mistake that says yes too often lets in a stranger. Deposits, and vouchers on stale
  numbers, still need the facilitator's yes. The door's signature on the request has no such second check, so its
  tests come first and are the largest.
- **Docker's socket differs from its command** in some default. The field by field comparison is there for that.
- **Two copies** of the host, for as long as other people run the TypeScript one.

## Left to the builder

- How the crate is split into files, and how threads are used, within the locking rules above.
- Whether the server's own 503 `capacity` needs another name, once it is known how the door reads it.
- Limits for web names, set by measuring on hel1's memory.
- Caddy in CI, or the run on the Rattle server as a required step before anything uses `deploy/egress/Caddyfile`.
