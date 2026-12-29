# Built on Rattle, Stage 3 (the host) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Charter's two servers run a host written in Rattle, with one small TypeScript program left on each to collect earnings.

**Architecture:** A new crate `rattle/host/` built on `rattle/base/`. It reads the same env file and data folder as the TypeScript host, so either can take over from the other. It reaches Docker by its socket, and the door and the facilitator through Caddy on loopback. Its rules are pure functions that take the time as an argument. A test asks them the same questions as the TypeScript ones.

**Tech Stack:** Rattle (compiler pinned in `rattle/build.sh`), TypeScript with `node:test`, Docker API 1.45 or later, Caddy, systemd user units, x402 library 2.28.0.

**Spec:** `docs/superpowers/specs/2026-12-23-rattle-stage-3-host-design.md`. Read `rattle/README.md` too.

## Global Constraints

- **Each needs Drew's yes, each time:** a merge, anything on toonbox or hel1, a switch, spending, a post. No waiting periods: a step starts when the checks before it pass.
- Building and testing on the Rattle server only in `/root/charter-stage3/`, with at most 10 CPUs and 14 GB. Never touch `/srv/rattle`, or a container, volume or loop device you did not make. Publish no port on a public address.
- No foreign code and no axioms. Pure modules are under `#![never_panics]`. Socket and file code uses no `unwrap`, `expect`, indexing that can fail, or `panic!`.
- Every size from outside has a limit, checked before memory is taken for it.
- The Rattle host never opens `CHARTER_CLAIM_KEY_FILE`.
- The lease and home lock is never held during a call to Docker, the door or the facilitator. What was read before such a call is read again after it.
- A difference from the TypeScript host is refused by Rattle, listed in `rattle/README.md`, and pinned by a test.
- Money is `u64` micro-USDC. A larger number in a record or payment is refused.
- `@x402/*` stays at 2.28.0.
- Tests that need the programs skip through `coreRunsHere()`. A skip is not a pass: each task ends with its tests run on the Rattle server, 0 skipped.
- Wording: "Rattle checked this rule", only for what a contract states. Never "verified", "secure", "guaranteed", "all" or "100%". No em dashes.

## Review Focus

1. **The door's first payment to a host, or its first after a refund deleted the record.** Expected: the facilitator is asked, one price is charged, a repeat is refused. (Task 4)
2. **The facilitator takes a deposit but its answer is lost.** Expected: the tick is taken back, the reservation cleared, and the next voucher asks the facilitator instead of trusting the old balance. (Task 5)
3. **The disk is full when a paid tick is saved.** Expected: 500, nothing charged, the old file whole, and the host goes on answering. (Task 9)
4. **The server reboots and a home's disk comes back under another loop number.** Expected: the same disk in the same home, never another's, never formatted. (Task 8)
5. **Someone opens 500 slow connections to a home's page.** Expected: a paid tick still answers in time. (Task 10)

## Decisions made here

- **When the daily collection is due.** A channel record does not say how old its oldest uncollected voucher is. The collector remembers when each channel's `totalClaimed` last changed. A channel it sees on its first round after a start is due at once. So a restart can only bring a collection forward, and a failed one is tried again next round.
- **One host at a time.** Node has no file lock, so both units start their program under `flock -n -o <data folder>/host.lock`. The kernel lets go of it when the program dies.
- **Records in memory.** The host is the only writer of `leases.json` and `homes.json`. It reads them at start, and writes the file before a change is visible to anyone.
- **`charter-host ask`** answers framed questions about the pure rules, as `base-check` does. It opens no file and no socket. There is no test clock in the server itself: whole-host tests use short intervals.
- **The paid-time rule has one source.** `rattle/build.sh` copies `core/src/rules/paid.rt` and `core/specs/Paid.antt` into the crate. A test fails if the copy that was built is not the one in `core/`.

## File structure

| File | Responsibility |
|---|---|
| `src/x402/claims.ts`, `src/host/main.ts` | Daily collection; the commands `collect` and `claim-address` |
| `rattle/base/src/{base64,keccak,secp256k1,signer}.rt`, `json.rt` | Base64; hashing; key recovery; who signed a message; `get` |
| `rattle/host/src/config.rt`, `offer.rt` | Settings and the offer |
| `rattle/host/src/admit.rt` | The door's signature on a request |
| `rattle/host/src/payment.rt` | Reading a payment, and the charging rule. Pure |
| `rattle/host/src/channels.rt` | Channel records and their lock files, as the x402 library keeps them |
| `rattle/host/src/facilitator.rt` | `/verify` and `/settle` |
| `rattle/host/src/lease.rt`, `sleep.rt`, `slots.rt` | The lease rules. Pure |
| `rattle/host/src/records.rt` | `leases.json` and `homes.json` |
| `rattle/host/src/docker.rt`, `boxes.rt` | Docker's API; what each kind of box is made with |
| `rattle/host/src/disks.rt`, `homes.rt` | A home's disk, volume and folder |
| `rattle/host/src/routes.rt`, `rounds.rt`, `link.rt` | Answers; the one-second round, start-up and sweep; the door's address and registering |
| `rattle/host/src/web.rt`, `site.rt`, `rattle/base/src/http/relay.rt` | Web names; published files; passing a stream through |
| `rattle/host/src/ask.rt`, `main.rt` | The questions; the commands `run` and `ask` |
| `src/rattle-host/*.ts` | Comparisons with the TypeScript host, stand-ins for Docker and the facilitator |
| `jobs/disk/Dockerfile` | The image `charter-disk` |
| `deploy/host/` | Units, `switch-host.sh`, `charter-host-watch.sh` |

---

### Task 1: Collect at least once a day

Ships alone: branch `fix/collect-daily` from `origin/main`, its own pull request, then merged into this branch.

**Files:** Modify `src/x402/claims.ts`, `src/host/main.ts`, `docs/ops.md`. Test `src/x402/claims.test.ts`.

**Interfaces:**
- Produces: `export const COLLECT_AT_LEAST_MS = 86_400_000`; `export function overdueClaims(maxAgeMs: number): (channels: Channel[], now: number) => Channel[]`; `startClaims` takes `collectAtLeastMs?: number`. Only the host passes it. The door's collecting does not change.

- [ ] **Step 1: Write the failing tests:**
  - `overdueClaims: a channel seen on the first round is due`: one call at `NOW` with charged 15000 and claimed 0 gives it.
  - `overdueClaims: after totalClaimed moves, not due until a day later`: at `NOW + 1` with claimed 15000 and charged 20000 gives none; at `NOW + 1 + 86_400_000` gives it.
  - `overdueClaims: a claim that failed is due again next round`: two rounds with the same record both give it.
  - `overdueClaims: nothing owed, or a live pendingRequest, is not due`.
  - `startClaims: a channel that is never quiet is claimed with collectAtLeastMs, and not without it`: `lastRequestTimestamp` is always `now`.
  - `startClaims: a channel that is both quiet and overdue is given once`.
- [ ] **Step 2: Run** `node --test --import tsx src/x402/claims.test.ts`. Expected: FAIL, no export `overdueClaims`.
- [ ] **Step 3: Implement.** The selector keeps `Map<channelId, { claimed: string; since: number }>`. A channel first seen after the first round starts its day then.
- [ ] **Step 4: Run again,** then `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit, push, open the pull request.** Ask Drew to merge, and to update both hosts. On hel1, look for `x402 claimed` and `x402 settled` in the log within 10 minutes of the start, and for the USDC at the pay address on Base.

### Task 2: JSON `get`, base64, and who signed a message

**Files:** Create `rattle/base/src/{base64,keccak,secp256k1,signer}.rt`, `src/rattle-base/signer.test.ts`. Modify `json.rt`, `base.rt`, `rattle/base/specs/Json.antt` (the `IsLine` comment), `rattle/check/src/main.rt`, `src/rattle-base/json.test.ts`, `rattle/README.md`.

**Interfaces, in `base`:**
- `json::get<'a>(v: &'a Json, key: &str) -> Option<&'a Json>`: the last member with that key; `None` for anything but an object.
- `base64::encode(&[u8]) -> String`; `base64::decode(&str) -> Option<Vec<u8>>`, the standard alphabet with padding.
- `keccak::keccak256(&[u8]) -> [u8; 32]`
- `signer::Address` is `[u8; 20]`; `signer::parse_address(&str) -> Option<Address>`
- `signer::of_digest(digest: &[u8; 32], signature: &str) -> Option<Address>`; `signer::of_message(message: &str, signature: &str) -> Option<Address>` (EIP-191)
- `base-check` operations: `g` for `[object, key]`, `b` and `B` for base64, `k` for Keccak, `e` for `[message, signature]`, `E` for `[digest, signature]`.

- [ ] **Step 1: Write the failing tests:**
  - `get gives what JSON.parse gives`: 100,000 random objects, a third with a key two or more times, `__proto__` among the keys.
  - `base64 as Buffer writes it`, 0 to 300 bytes; damaged text is refused.
  - `the published Keccak-256 vectors`; `20,000 random inputs match viem's keccak256`, every length from 0 to 300.
  - `100,000 signatures: the signer is the one viem's recoverMessageAddress gives, or both refuse`. A third are damaged: a bit flipped, `r` or `s` as 0, n, n - 1 or n + 1, `s` in the upper half, `v` as 0, 1, 26, 27, 28 and 29, lengths of 64 and 66 bytes, no `0x`, upper-case hex.
  - `Wycheproof's secp256k1 cases`, kept as a file under `src/rattle-base/vectors/` with its source and license.
- [ ] **Step 2: Run them** on the Rattle server. Expected: FAIL, `refused: op`.
- [ ] **Step 3: Implement.** Field and scalar numbers are four `u64`. No secret is handled, so the time taken does not matter. Where viem accepts a form the door never sends, refuse it and list it.
- [ ] **Step 4: Add broken versions to `build.sh`** that must be refused: `get` giving the first member (contract `gives_the_last`); a Keccak block one word too long (`never_panics`).
- [ ] **Step 5: Build, run, commit.** Expected: PASS, and 1,000 recoveries in under a second.

### Task 3: The program, its settings, and who is let in

**Files:** Create `rattle/host/{src,specs,proofs}` with `main.rt`, `config.rt`, `offer.rt`, `admit.rt`, `routes.rt`, `ask.rt`; `src/rattle-host/{ask,programs,admit.test,config.test}.ts`. Modify `rattle/build.sh`, `src/rattle-base/built.test.ts`.

**Interfaces:**
- `config::read(env: &[(String, String)]) -> Result<Config, String>`: the text names the setting.
- `offer::json(c: &Config, free_homes: Option<u64>, now: u64) -> Json`
- `admit::admit(request: &Request, body: &[u8], origin: &str, door: Option<Address>, now: u64) -> Result<Json, Refusal>`; `enum Refusal { BadRequest, NotDoor }`, answered 400 `bad_request` and 401 `not_door`. A GET gives `Json::Null`.
- New settings: `CHARTER_CLAIM_ADDRESS`, `CHARTER_EGRESS_DOOR_PORT` (3781), `CHARTER_EGRESS_FACILITATOR_PORT` (3782).
- TypeScript: `askHost(questions)` in `ask.ts`, the shape of `ask` in `src/rattle-base/check.ts`; `startHosts(t, env)` in `programs.ts` gives `{ theirs, ours }`, each `{ port, dataDir, stop() }`.
- `built.json` gains `"paid"`, the hash of the two files copied from `core/`.

- [ ] **Step 1: Write the failing tests:**
  - `the same requests to both hosts`: each case of `src/rattle-base/door.test.ts`, and: no signature, either signature header twice, a time 60,000 ms off (accepted) and 60,001 ms (refused), another origin, path, method or body, a query, another signer, an unknown door, a GET with no body, a POST whose body is not JSON, `Content-Encoding: gzip`, and a second `Content-Type`. Status and body match, or the case is in the list `DIFFERENT` with its reason.
  - `GET /v1/offer and /v1/health match`, `expiresAt` within 2 seconds; an unknown path is 404 `not_found` on both.
  - `10,000 random env files: both refuse, or both give the same offer`.
  - `refused at start, by name`: `CHARTER_HOME_ONION=1`; homes with no `CHARTER_HOME_PUBLIC_HOST`; `CHARTER_CORE_PAID=off` and `shadow`; no `CHARTER_CLAIM_ADDRESS`; `CHARTER_HOME_WEB_DOMAIN`, until Task 10; any other `CHARTER_*` name it does not know.
  - `each setting name in both servers' env files is known`: read the names there (`cut -d= -f1`, never a value) into a list in the test.
  - `the claim key file is never opened`: the setting names a file that does not exist, and the host starts.
- [ ] **Step 2: Run, see them fail. Step 3: Implement. Step 4: Build, run.** Expected: PASS.
- [ ] **Step 5: Commit.**

### Task 4: The charging rule and the channel records

**Files:** Create `payment.rt`, `channels.rt`, `rattle/host/specs/Charge.antt` and its proof, `src/rattle-host/{payment,channels}.test.ts`.

**Interfaces:**
- `payment::read(header: &str) -> Option<Payment>`; `enum Kind { Voucher, Deposit { amount: u64 } }`. A `refund`, a Permit2 deposit, or an `authorization` beside a voucher gives `None`, answered 402 with nothing changed.
- `payment::channel_id(config: &ChannelConfig) -> [u8; 32]` and `payment::voucher_signer(channel: &[u8; 32], max: u64, signature: &str) -> Option<Address>`, both EIP-712 in the library's domain on chain 8453.
- `payment::charge(old: u64, price: u64, signed: u64, balance: u64, claimed: u64) -> Charge`; `enum Charge { To(u64), Mismatch, OverBalance, BelowClaimed }`
- `channels::{load, list, reserve, commit, clear, clear_all_at_start}`. A record's extra members are kept as they are. `reserve` gives `Busy` when a live reservation is there.
- `ask` operations for the first three.

- [ ] **Step 1: State the contract** in `Charge.antt`: `charge` gives `To n` only if `n = old + price`, `n = signed`, `signed <= balance` and `claimed < signed`.
- [ ] **Step 2: Write the failing tests:**
  - `100,000 random payments against the library`: valid ones, and each of: a wrong price, an old total, an amount one over or under, another payer, a `payerAuthorizer` that is not the door (also the zero address), another `payTo`, token, network, delay or claim address, a channel id of other settings, a total over the balance, a total at or under what is claimed.
  - `no record: the earlier total is the voucher's less the price, and the answer says to ask the facilitator`; the same voucher again is refused once it is charged. (Review Focus 1)
  - `records both ways`: the library reads what Rattle wrote and the reverse, field for field, unknown members kept.
  - `a lock held for 5 seconds gives an error and changes nothing`; `a lock older than 60 seconds goes in the next minute's sweep, a younger one stays`.
  - `at start every reservation is cleared and onchainSyncedAt removed, before the port opens`.
- [ ] **Step 3: Run, fail. Step 4: Implement and prove.** Broken versions that must be refused: `signed >= old + price`; no look at the balance; `To(signed + 1)`.
- [ ] **Step 5: Build, run, commit.**

### Task 5: The paid route, the facilitator, and the collector

**Files:** Create `facilitator.rt`, `src/rattle-host/{facilitator,paid-tick.test,shared-records.test}.ts`. Modify `routes.rt`, `src/host/main.ts`, `docs/env.md`.

**Interfaces:**
- `facilitator::verify(payment: &Payment, price: u64) -> Result<OnChain, PayBad>` and `settle` the same; `struct OnChain { balance: u64, claimed: u64, withdraw_requested_at: u64, refund_nonce: u64 }`. 90 seconds each. Bodies are those of the library's `HTTPFacilitatorClient`.
- `routes::paid(..., credit: impl FnOnce() -> Answer, take_back: impl FnOnce()) -> Answer`, the order of the spec's "A paid tick".
- `charter-host collect`: `startClaims` with `COLLECT_AT_LEAST_MS`, and the minute sweep of old locks. Stops at start if `CHARTER_CLAIM_ADDRESS` is not its key's.
- `charter-host claim-address`: prints that address.

- [ ] **Step 1: Write the failing tests,** with the door's own `doorPayer` as the payer and a stand-in facilitator that records each body:
  - `a deposit, then 20 vouchers`: the headers and bodies of both hosts decode to the same values, the facilitator is sent the same bodies, the records match.
  - `Rattle checks each signature`: a facilitator that says yes to all, and a bad signature. Expected 402, nothing credited, `/settle` never called.
  - `the facilitator is asked when the numbers are older than 5 minutes, and not before`.
  - `402 tells the door the host's total`, so that `doorPayer` pays rightly on its next try.
  - `the facilitator fails, is slow, sends half an answer, or takes a deposit and hangs up`: not 2xx, credit taken back, reservation cleared, `onchainSyncedAt` removed. (Review Focus 2)
  - `a handler that answers 409 or 500 charges nothing`.
  - `a refund on the tick route changes nothing and /settle is never called`.
  - `a claim address on record that is another stops the host at start`.
- [ ] **Step 2: Write the shared-records test:** the host and the real collector on one folder, 5,000 ticks on 4 channels, a collection every 50 ms, either killed at random 30 times. Expected: no total goes down, each accepted tick adds one price, no channel is stuck for over 70 seconds. It uses shorter lock ages, passed only by the test, and ends within two minutes.
- [ ] **Step 3: Run, fail. Step 4: Implement. Step 5: Build, run, commit.**

### Task 6: The lease rules and the records

**Files:** Create `lease.rt`, `sleep.rt`, `slots.rt`, `records.rt`, `specs/{Lease,Slots}.antt` with proofs, `src/rattle-host/{rules,records}.test.ts`.

**Interfaces:**
- `struct Lease` with the fields of `Lease` in `src/types.ts`. Members it does not know are kept when written.
- The functions of `src/lease.ts` and `src/sleep.ts` that the host uses, by the same names in snake case, `now: u64` in milliseconds. `on_tick` calls the copied `paid::decide`.
- `slots::may_open(live: u64, max: u64, homes: u64, max_homes: u64, is_home: bool) -> bool`
- `records::Records`: `with(|r| ..)` reads under the lock; `change(|r| ..) -> io::Result<T>` writes the file first and drops the change if that fails.

- [ ] **Step 1: State the contracts:** `next_only`: `on_tick` credits only when `index = paid_intervals`, and adds one. `gives_back`: `without_interval` after `on_tick` at the same rate gives the old count and time. `under_the_limits`: `may_open` implies `live < max`, and for a home `homes < max_homes`.
- [ ] **Step 2: Write the failing tests:** `300,000 random leases through each rule match TypeScript`, with times at each bound and one either side; `random chains of 50 steps match`; `both servers' kinds of record read and write back equal`; `a change whose write fails is not visible`; `over 16 MiB warns, once a day`.
- [ ] **Step 3: Run, fail. Step 4: Implement and prove.** Broken versions: `index <= paid_intervals`; `live <= max`; a take-back at rate 1 always.
- [ ] **Step 5: Build, run, commit.**

### Task 7: Boxes through Docker's socket

**Files:** Create `docker.rt`, `boxes.rt`, `src/rattle-host/{fake-docker,boxes.test,inspect.test}.ts`.

**Interfaces:**
- `docker::{create, start, wait, remove, running, ready, run_once, volume_make, volume_device, volume_remove, copy_out}`; `enum DockerBad { Unavailable, Refused(String), Missing }`. `running` gives `Missing` only for Docker's own 404.
- `boxes::spec(lease: &Lease, home: Option<&HomeRecord>, c: &Config) -> Result<Json, BoxBad>`; `BoxBad` has the codes of `RunnerErrorCode`.
- `boxes::output(lease_id: &str) -> Result<Vec<u8>, BoxBad>`: 8 MiB, no symlink, as `runner.ts`.

- [ ] **Step 1: Write the failing tests** on the stand-in: each check of `create` in `runner.ts` gives the same code (image, argument name, NUL, size, keys); Docker slow, gone, or answering 500 is `Unavailable` and never `Missing`; `ready` gives up after 30 seconds.
- [ ] **Step 2: Write `inspect.test.ts`,** which runs only with `CHARTER_REAL_DOCKER=1`: `dockerRunner` and Rattle each create the same job, and `docker inspect` matches but for ids, names, times and host paths. Kinds: fetch with a proxy and DNS, Python, Rattle, a home of layout 1, a root home, a home with a web port. Containers are named `charter-stage3-*`, never started, and removed.
- [ ] **Step 3: Run, fail. Step 4: Implement. Step 5: Run both** on the Rattle server. Expected: PASS. **Step 6: Commit.**

### Task 8: Homes and their disks

**Files:** Create `jobs/disk/Dockerfile`, `disks.rt`, `homes.rt`, `src/rattle-host/{homes,disks}.test.ts`. Modify `docs/ops.md`.

**Interfaces:**
- `disks::{make(home_id, gib, owner), attach(home_id) -> Device, detach(home_id), fit(free, pending, gib) -> u64}`. The disk is known by device and inode number (`losetup -n -O NAME,BACK-MAJ:MIN,BACK-INO`), never by a path.
- `homes::{ensure, remove, access, write_paid_through}`, as `runner.ts`; `ensure` and `remove` take turns.
- Image `charter-disk`: Debian trixie slim with `e2fsprogs` and `util-linux`, run with `--network none`. Only attach, find and detach get `--privileged` and `/dev`.

- [ ] **Step 1: Write the failing tests** on the stand-in: a home id that is not 16 hex digits reaches no container; a disk file that exists is never formatted; a failure at each step leaves no disk, volume, device or record; `no_disk` when the 3 GiB floor would be crossed; ports and `fit` match TypeScript.
- [ ] **Step 2: Write `disks.test.ts`** for real Docker, with 64 MiB disks in `/root/charter-stage3/`: make, attach, write a file, detach, take the loop number with another disk, attach again. Expected: the same file, on another device, and the volume points there. (Review Focus 4) A volume in use on the wrong device stops the open. Each of the two hosts opens a home the other made.
- [ ] **Step 3: Run, fail. Step 4: Implement. Step 5: Run both.** Expected: PASS, and `losetup -a` as it was before. **Step 6: Commit.**

### Task 9: The whole host

**Files:** Create `rounds.rt`, `link.rt`, `src/rattle-host/{whole.test,killed.test,soak}.ts`. Modify `routes.rt`, `main.rt`, `.github/workflows/ci.yml` (Caddy at the version of the server's image, so the egress tests run).

**Interfaces:**
- `rounds::{at_start, every_second, sweep_homes}`: `reconcile`, `windowTick`, `homeSweep` of `src/host/loop.ts`.
- `link::{door_address, register}`: `src/host/door-link.ts`, through the egress port.
- `GET /v1/leases/:id/output/:part` in parts of 48 KiB, base64.

- [ ] **Step 1: Write the failing tests:**
  - `one script to both hosts`: open, tick, repeat, tick out of order, status, output, web, sleep, wake, close, reopen, busy, home in use, every 400, 404 and 409 of `server.ts`. Answers, Docker calls and records match, or are listed. Interval 2 seconds.
  - `two opens at once for the last place: one gets it`; `two ticks at once with one index: one is credited`.
  - `a full disk`: on the tiny disk of stage 2's store tests, a tick answers 500, nothing is charged, the file is whole, and `/v1/health` still answers. (Review Focus 3)
  - `Docker stops answering`: no paid home is closed, and nothing is judged until it answers.
  - `killed at each step` of an open, a tick, a sleep, a wake and a close, started again as Rattle and as TypeScript: no paid home lost, no interval charged twice.
  - `the door's address changes, and registering is tried again after 60 seconds`.
- [ ] **Step 2: Run, fail. Step 3: Implement. Step 4: Build, run.** Expected: PASS.
- [ ] **Step 5: One hour under load** with `soak.ts` on the Rattle server, 2 CPUs and 1 GiB: signed ticks, status reads and hostile requests. Expected: 0 wrong, and memory at the end within 10% of what it was after 5 minutes. Measure an open against the TypeScript host: at most 2 seconds longer.
- [ ] **Step 6: Commit.** Run the whole-branch review. Task 10 can start beside Task 11.

### Task 10: Web names

**Files:** Create `rattle/base/src/http/relay.rt`, `web.rt`, `site.rt`, `src/rattle-host/{web,site}.test.ts`. Modify `config.rt` to take `CHARTER_HOME_WEB_DOMAIN`.

**Interfaces:**
- `relay::pass(client: &TcpStream, request: &Request, port: u16, still: impl Fn() -> bool) -> Relayed`; `enum Relayed { Done, Cut, NoAnswer }`. Pieces of 64 KiB. `still` is asked every 5 seconds.
- `site::read(tar: &[u8]) -> Result<Site, SiteBad>` and `site::answer(...)`, as `src/host/site.ts`.
- A listener of its own on `CHARTER_HOME_WEB_LISTEN_PORT`: at most 256 connections in all and 64 for one home.

- [ ] **Step 1: Write the failing tests:** every case of `src/host/web.test.ts` and `src/host/site.test.ts`, against both; `a 1 GiB answer and a 1 GiB upload pass through` with under 50 MiB more memory; `a stream that sends a line a minute stays open`; `a home taken down mid-download is cut within 5 seconds`; `/ask` answers Caddy as today; 20,000 damaged archives give what TypeScript gives or are refused.
- [ ] **Step 2: Write** `500 slow connections to a home's page, and a paid tick still answers within 2 seconds`. (Review Focus 5)
- [ ] **Step 3: Run, fail. Step 4: Implement. Step 5: Build, run, commit.**

### Task 11: Switching, and the Rattle server

**Files:** Create `deploy/host/{charter-host-rattle.service,charter-collector.service,charter-egress.service,switch-host.sh,switch-host.test.sh,charter-host-watch.sh,charter-host-watch.test.sh,charter-host-watch.service}`. Modify `charter-host.service`, `install-host.sh`, `docs/ops.md`, `docs/env.md`.

- [ ] **Step 1: Write the failing shell tests:** `switch-host.sh rattle` then `ts` on stand-ins for `systemctl` and `curl`: records are backed up first; it refuses to start with a tick due within 5 minutes or a reservation live; it goes back by itself when health, the offer or a running home does not match what it saw before. The watch alerts for: the host or the collector not running, a tick refused for a reason of our own, a lock removed, a voucher uncollected for 26 hours, the 16 MiB warning.
- [ ] **Step 2: Write the units.** The two hosts have `Conflicts=` with each other, the collector with `charter-host.service`; both hosts run under `flock`. **Step 3: Run the tests.** Expected: PASS. Commit.
- [ ] **Step 4: Ask Drew** to merge, and for the switch on the Rattle server with one full life of a home paid by us (state the cost first).
- [ ] **Step 5: Switch it** when no renter has a lease there. Check: listed at the door with the same offer; open, two ticks, close, reopen with the file still there; the payments on Base; one collection; `switch-host.sh ts` and back again. Expected: every check passes. Any that does not: go back, fix, repeat.

### Task 12: hel1, the public list, and handing over

- [ ] **Step 1: Ask Drew** for the switch on hel1, once Tasks 10 and 11 are done.
- [ ] **Step 2: Switch between ticks.** Check at once: all homes running and none restarted, SSH and a web name answer, the offer is the same and listed. Then watch the first tick of each home, one sleep and one wake, and one collection settled on Base.
- [ ] **Step 3: Update** `docs/rattle-checks.json` (rows for charging, counting and slots, each with what it does not say; the host as Rattle; collecting as TypeScript), and the sentences on what is still TypeScript in `web/home.html`, `web/rattle.html`, `web/llms.txt` and `README.md`. Drew's yes on the text before it is published.
- [ ] **Step 4: Write** `docs/rattle-stage-3-report.md`: what was measured, each listed difference, what stage 4 needs. Start stage 4's design.
