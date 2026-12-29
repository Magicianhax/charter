# Stage 3 of Built on Rattle: the host runs on Rattle

For Drew, 2026-12-25. This one is live.

**In short.** Both of Charter's servers now run homes with a host written in Rattle: the Rattle server since 24 December, hel1 since 01:23 UTC on 25 December.
hel1's six running homes were not restarted by the switch. Payments and collection work.
One item of the stage's "done when" list is still open: no home has slept and woken on hel1 since the switch, because no renter has asked for it.

## What runs now

| Part | Language | What it does |
|---|---|---|
| The host | Rattle | Leases, homes and their disks, sleep, web names, and the check of each payment. It holds no key |
| The collector | TypeScript | Collects what the host earned. It alone holds the key for that, until stage 6 |
| Caddy | Not ours | Web traffic in and out |

The host is about 13,300 lines of Rattle, on about 4,000 lines of shared code from stage 2. The helper outside Rattle that stage 2 thought we might need
was not needed: the disk tools run in a small container.

## What we saw live

| | Result |
|---|---|
| The switch of hel1 | Six homes kept their boxes, paid times, disks and web pages. One failed web request of 75 |
| Going back | Practised on the Rattle server with a paid test home open: to TypeScript and back again. An open SSH session held both ways, and one web request of 62 failed each way |
| Paid hours | 124 through the door from hel1's switch to 22:08 UTC on 25 December. The door answered none of its paid ticks with an error of the host |
| Collection | Settled on Base for both servers |
| Restarts of the host since each switch | None that we did not do ourselves |
| Memory of the host on hel1 after 21 hours | 5 MiB, and 13 MiB at its highest |

## What we tested before that

- About 780 tests of the Rattle code on its last full run, with none failed and none skipped. Many send the same requests to both hosts and compare the answers, the files and the calls to Docker.
- 100,000 signatures, a third of them damaged, against the library we used before, and 100,000 payments, half of them wrong in one of 26 ways, against the x402 library.
- The host stopped dead at each step of an open, a tick, a sleep, a wake and a close, then started again as either host.
- The host and the collector on the same files: 5,000 ticks, with 30 kills of one or the other.
- One hour under load with hostile requests: 7,190 ticks, 0 wrong answers, 10 MiB of memory at most.
- The switch script over 2,472 combinations of starting state and command.

**The memory test failed twice, and we changed its rule once.** The plan compared memory at two moments and allowed 10% more. The first build missed that by a wide margin (34%).
Memory swings enough that two moments measure luck, so we replaced the rule: the highest of the last third may be at most 10% above the highest of the middle third, with a fixed ceiling
of 32 MiB and a small allowance for published files. That first build would have passed the new rule. A later build missed the new rule too (12.5%), and there we changed the code and not the rule: each change had copied every record.
The hour then passed at -0.2%. Memory still grows with the number of leases on record, and faster than we planned for. hel1 is full, and since 23 December it has refused about 145 opens a day, each of which leaves a small record.
At that pace it has about 6,000 records in some 5 to 6 weeks, where a start would briefly use about the 32 MiB that the test allows. That is the test's limit: nothing stops the host there. The alert for a large file (2 MiB) would come in about 7 weeks,
and new leases would be refused (8 MiB) in about 7 months. Refused opens should stop leaving records, or old ones should be cleared, before then.

## What Rattle checked

Four rules, for the numbers the program is given:

- A charge is exactly one price more than before, is the number that was signed, and is within the channel's balance.
- A payment counts as the next hour or changes nothing, so a repeat adds no time.
- The paid time grows by exactly one interval at the lease's rate.
- A new lease is allowed only below the server's limits.

These do not say that the numbers are true. That signatures are judged rightly, and everything about files, disks, Docker and the network, is tested and not checked by Rattle.
The public list at charterhome.dev/rattle says so for each rule.

## What is different from the TypeScript host

`rattle/README.md` lists the differences we know of. These are the ones an operator or a renter could notice:

- **A paid home whose disk is missing is refused.** The TypeScript host would give it a new, empty disk and go on charging.
- **No new hour is sold while a home is down.** The payment is refused before any money moves. The paid time that is left runs on.
- **It does not fetch images.** An operator who uses images from a registry has to pull them first.
- **A lease that was refused or never paid is kept without its job,** and no new lease is opened once the records pass 8 MiB. Homes that run can still pay and close.
- **Ids are cut to 8 characters in the log,** since a lease's id is the only key to it.
- It needs an x86-64 Linux machine with AVX2, so the TypeScript host stays in the repo for other operators.

## What nobody has seen yet

- A home sleeping and waking on hel1 on this host. It works in tests, and on the Rattle server sleep is off.
- A restart of a whole server, a full disk, or an alert from the new watch reaching Telegram, outside tests.
- A day of heavy load. The longest test was one hour.
- Two failures that came once each in tests and did not come back: a connection reset in the web tests, and a host that did not answer 20 seconds after its start.

## What came out of it

- **The door trusted an empty yes.** If a host answered a payment with success and no numbers, the door took the hour as counted. Since 22:02 UTC on 25 December the door
  treats that as a failed payment, and the renter is not charged.
- **hel1 was collecting too rarely.** It waited for 40 quiet minutes, which a busy server never has. It now also collects once a day.

## What stage 4 needs

Stage 4 is the door, about 11,700 lines of TypeScript today. It has no design yet. What this stage taught us about it:

- The door calls hosts at addresses it learns while it runs. The way out through Caddy that the host uses has fixed addresses, so the door needs its own answer.
- The door signs with its key, and signing is stage 6. As with the collector, that part has to stay in a small program of its own until then.
- Sending the same request to the old and the new program, and comparing, let us check the new one against behaviour that already worked. The door should be built the same way.
- Its records need to stay readable by both programs. That is what made going back take one command.
- The first plan is to move one route at a time, those that only read first and the paid ones last.
