# Operations runbook

Everything you need to run `mirall-relay` in production and to fix it when it
misbehaves. Read §1 before the first deploy; the rest is reference.

---

## 1. Key ceremony (once per relay, forever)

The relay's identity is an ed25519 keypair derived from a 32-byte seed. Clients
configure the **public key**. The **seed** is the only secret and the only durable
state in the entire service.

```sh
mirall-relay keygen --out /var/lib/mirall-relay/seed
```

1. Store the seed in your secret manager **and** keep an offline backup.
2. Record the public key. This is what you publish and what users paste.
3. Verify the file is `0600` and owned by the service user.
4. Open the status page (`http://localhost:9200`) and check the **Identity seed**
   line. It names the file the running process read, and — the part that matters —
   says in red when the identity was *generated on this start* rather than found.
   A path inside a container with no volume mounted at it looks perfectly healthy
   right up to the moment the container is replaced; this is the one place that
   distinguishes the two before it costs you the key.

**Losing the seed is unrecoverable.** Every client configured with the derived
public key will silently fail to reach you, exactly like losing an OTA signing
key. There is no rotation grace period built into the protocol — see §7.

If you run in `invite` mode there is a **second** file of the same class beside
it, `members.json`. See §9 before you rely on a backup that only names the seed.

Never let the seed change by accident. The two ways that happens:

- running the container without a mounted `/data` volume
- an empty `MIRALL_RELAY_SEED_FILE` path on a fresh host

Both mint a new identity on boot and look completely healthy.

---

## 2. Host sizing

The relay is **bandwidth-bound, not CPU-bound**. It forwards packets in UDX's
native path; the JS process barely participates.

- A small VPS (1–2 vCPU, 1–2 GB RAM) is plenty of compute.
- **Egress is the entire cost.** Every relayed byte enters (usually free) and
  leaves (usually billed) once, so the monthly bill tracks ≈ 1× the relayed
  volume.
- Pick a host that bills egress generously. Providers that include tens of TB, or
  a dedicated line with unmetered traffic, are an order of magnitude cheaper than
  hyperscaler egress for this workload.
- Do not co-locate a relay with latency-sensitive or bandwidth-hungry services.
  A relayed transfer will happily saturate the NIC up to your configured caps.

Requirements that are not negotiable:

- a public IP
- inbound and outbound UDP unfiltered on `MIRALL_RELAY_PORT`
- a stable external port mapping (see §3)

---

## 3. Networking and reachability

HyperDHT hole-punches **to the relay itself**, so the relay must be directly
reachable. Verify after every deploy — the status page states the verdict and, when
it is bad, the steps:

```sh
open http://localhost:9200          # or, headless:
curl -s localhost:9200/readyz
# {"ready":true,"state":"reachable","firewalled":false,"directlyReachable":true,"probed":true,"publicKey":"…"}
```

`/readyz` answers 200 only for `"state": "reachable"`, and 503 for everything else:

- `firewalled` → clients cannot reach you. Check, in order: the host firewall, the
  cloud security group, and whether the UDP port is actually forwarded.
- `port-unstable` → the port is open, but something between the relay and the
  internet rewrites its outbound UDP port. See **Port unstable** below.
- `unknown` → the relay has not settled on its public address yet. See **Unknown
  after a network change** below.

Use `/readyz` for readiness (take the relay out of rotation), never for liveness:
restarting the container does not fix a port rewritten on the host, so a liveness
probe on it would restart-loop. The shipped Docker `HEALTHCHECK` uses `/healthz`.

The verdict can also simply be wrong for a while. HyperDHT probes reachability once
at startup — it needs 3 of 5 remote nodes to ping the port back — and on its own
never probes again while the public address is unchanged, so one lost round used to
leave a correctly forwarded relay firewalled until the next restart. The relay now
re-runs the probe itself while firewalled: after 10, 20 and 30 seconds, then 1, 2
and 5 minutes, then every 5 minutes. A relay that flips to reachable shortly after
a restart, with `reachability re-probe passed` in the log, was that case. It does not apply under
`MIRALL_RELAY_ASSUME_REACHABLE`, where nothing was probed to begin with.

**Assumed reachable.** `MIRALL_RELAY_ASSUME_REACHABLE` makes `firewalled` read
`false` whether or not anything was measured. The page says so in words; `/readyz`
reports it as `probed: false` and `/metrics` as `relay_reachability_probed 0`.
Anything consuming only `firewalled` — a platform health check, an uptime probe —
is reporting a fact nobody established.

**Port unstable.** Not firewalled is not enough. HyperDHT offers clients a direct
connection only when the public port other nodes observe is the port the relay is
bound to. When something rewrites the relay's *outbound* port, nodes the relay
contacts see a different port from nodes that contact it, and HyperDHT stops
advertising a public address: every client then has to hole-punch to the relay,
which fails for exactly the peers that need one. It shows in one of two shapes,
both reported as `port-unstable`:

- a different external port per destination (`portRandomized: true` in
  `status.json`, as behind a symmetric NAT);
- one consistent but wrong port (`publicPort` in `status.json` differs from the
  bound port), which is what a NAT rewriting only relay-initiated flows produces.

`/readyz`, `status.json` `state`, the page (**Port unstable**, with the steps), the
log (`outbound UDP port is being rewritten`, at `warn`) and
`relay_reachability_state{state="port-unstable"}` all raise it. The causes, in the
order to check them: a NAT or tunnel between the host and the internet rewrites
outbound ports (cloud NAT gateway, CGNAT, a VPN or WireGuard tunnel); stale
conntrack state on the host after a network or container change; Docker's NAT, when
the container publishes the port (`-p …/udp`) instead of using host networking.
Fixes are in [The relay is up but nothing connects](#the-relay-is-up-but-nothing-connects).

**It can come and go.** Only flows the relay *starts* are rewritten; replies on
flows other nodes started keep the real port. Once enough nodes have contacted a
running relay, HyperDHT can settle on the real port again, advertise it, and direct
connections then genuinely work, so `/readyz` reads `reachable` and is right to. It
breaks again after a restart, and can when the relay re-samples its address (a
known node is re-sampled every 30 minutes). The same slow re-sampling means a
rewrite that begins on a relay that is already running can take about 30 minutes to
show. To check for one, restart the relay and read `/readyz` in the first minute.

**Unknown after a network change.** When the host's public IP changes, the relay
spends a few minutes re-learning it, and HyperDHT advertises no public address
until it settles, so `/readyz` is 503 with `"state": "unknown"` meanwhile. That is
expected on a line with a dynamic IP and logged at `info`; a `warn` follows only if
it has not settled after 10 minutes. Alert on it only when it lasts (the example
rule in `deploy/prometheus-scrape.example.yml` waits 10 minutes).

**Docker networking.** `network_mode: host` is the reliable choice. Publishing
UDP with `-p 49737:49737/udp` also worked when measured (2026-09-21, a cloud VM with
its public IP on the interface: `reachable` for 30 minutes and probes bridged), but
it puts Docker's NAT and its conntrack state in the outbound path, where a clash can
rewrite the port and read as **Port unstable**. If you must publish rather than
share the host network, also verify with `scripts/probe.js` from a *different*
machine.

**`MIRALL_RELAY_ASSUME_REACHABLE`** skips hyperdht's own probing. Set it only when
you know the host is public — setting it while actually firewalled produces a
relay that confidently advertises itself and then fails every connection.

---

## 4. Verifying a deployment

```sh
# from any machine
node scripts/probe.js --relay <public-key>
```

| Exit | Meaning |
|---|---|
| `0` | The relay bridged real traffic. Output includes bytes and measured throughput. |
| `1` | It did not. The `error` field says which step failed — connect, pair, or carry. |

Run it from a *different* machine as well as from the host. A relay can look
perfect on `/readyz` and still be unreachable from the outside if the UDP port is
filtered upstream.

Then confirm the counters moved:

```sh
curl -s localhost:9200/metrics | grep -E 'relay_(sessions|pairings|bytes|links)'
```

---

## 5. Monitoring

Scrape `/metrics` (see `deploy/prometheus-scrape.example.yml`). The alerts that
actually matter:

| Signal | Why it matters |
|---|---|
| `relay_dht_firewalled == 1` | You are advertising a key nobody can reach. |
| `relay_reachability_state{state="reachable"} == 0` for 10 minutes | Peers cannot connect directly: firewalled, **Port unstable**, or the public address has not settled. The wait tolerates the few minutes an IP change takes. |
| `relay_reachability_probed == 0` | Reachability was asserted, not measured — so the row above is forced to 0 and can never fire. |
| `relay_ready == 0` | Not listening or not bootstrapped. |
| `relay_links_active` near `maxActiveLinks` | About to start refusing connections. |
| `rate(relay_bytes_relayed_total[1h])` | Your bill. Project it monthly against your egress budget. |
| `relay_sessions_rejected_total{reason=...}` | `banned` / `not-allowlisted` is normal; a spike in `pending-pairings` or `session-rate` is abuse or misconfiguration. `pending-pairings` means the `MAX_PENDING` ceiling was hit and the connection holding the most half-open pairings was dropped to make room. `pairing-timeout` is a connection whose partner did not arrive within 30 seconds. `relay-through` is a client asking the relay to dial a key for it, which Mirall never does. |
| `relay_members_total{state="active"} == 0` | Only meaningful with `MIRALL_RELAY_ACCESS=invite`, where it means the relay is refusing every connection. |
| `relay_sessions_rejected_total{reason="not-allowlisted"}` on an invite relay | Expect a small non-zero rate and do **not** alert on it — see §6. Alert on a step change, not on the value. |
| `relay_links_torn_by_cap_total{cap="rate"}` | Caps are biting legitimate transfers — either abuse, or your caps are too tight. |

Logs are JSON on stdout (journald/Docker friendly). Remote **public keys** and
member **labels** are logged, because they are the only handle you have on an
abusive peer or a revoked member. Seeds, tickets and payloads never are.

The one exception is deliberate: the admin token is logged **once**, on the boot
that generates it, because an operator on a platform with no shell has no other
way to read it. Rotate it by deleting the token file and restarting.

**Keep the admin port off the public internet** — the status page, `/metrics` and
the token-gated `/admin/*` surface all live on it. The token protects the writes;
it does not make the port safe to publish.

---

## 6. Incident response

### Managing members

The roster gates the relay only with `MIRALL_RELAY_ACCESS=invite`, but it can be
filled at any time. **Going private** works in either order: invites connect on a
public relay too, so minting and sending them first means the switch disconnects
nobody; switching first leaves a relay that refuses everyone until the first
member exists, and the status page says so. With `ACCESS=open` plus an
`ALLOWLIST`, roster members are refused until the mode is `invite`.

The roster file is the source of
truth and the CLI writes it directly, so this works whether or not the relay is
running — a running one notices within about five seconds.

```sh
mirall-relay invite create ben     # mint; prints the ticket to hand over
mirall-relay invite list           # labels, keys, created, revoked
mirall-relay invite show ben       # reprint a ticket he lost
mirall-relay invite revoke ben     # revoke, and drop his live sessions
```

In a container, through the node entrypoint (there is no shell):

```sh
docker exec mirall-relay /nodejs/bin/node bin/mirall-relay.js invite create ben
```

Or in a browser at **`http://localhost:9200/admin/`** — paste the admin token
once and add or revoke members from there. This is the path for StartOS, Umbrel
and anything else with no shell.

Or over HTTP directly:

```sh
TOKEN=$(cat /var/lib/mirall-relay/admin-token)
curl -sX POST localhost:9200/admin/invites \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"label":"ben"}'
curl -s localhost:9200/admin/invites -H "authorization: Bearer $TOKEN"
curl -sX DELETE localhost:9200/admin/invites/ben -H "authorization: Bearer $TOKEN"
```

**A ticket is a bearer credential.** Anyone Ben forwards it to becomes Ben. One
per person, never one per device; `MAX_SESSIONS_PER_KEY` bounds the damage and
revocation is the fix.

**Revocation is immediate**, including live sessions and their bridged links —
which is what it has to mean when the reason is a stolen laptop.

### A member cannot connect

The client cannot tell a refusal from an offline relay: both are a handshake that
fails. So diagnose from this side.

1. Status page → **Who may connect**. In `invite` mode with no members it says
   *"No members yet — this relay is refusing everyone"* in those words.
2. The **connection attempts refused, last hour** counter on the same card, or
   `relay_sessions_rejected_total{reason="not-allowlisted"}`. Refusals climbing
   while a member complains is the whole diagnosis.

   **A non-zero count is not an intrusion signal and needs no response.** It means
   someone presented a key that is not on the roster. Usually that is a member
   whose invite you have not sent yet — or a peer that picked this relay's key up
   from a member's own Mirall, which in `auto` mode offers it to everyone it talks
   to. Those peers were never given an invite and are refused correctly. A small,
   steady number is what a healthy invite relay looks like.
3. `mirall-relay invite list` — is their row `active`, or `revoked`?
4. **Both** peers must be members. A private relay only helps its members reach
   *each other*; if the other end is not enrolled, the relay is inert for that
   pair however healthy it looks.

### A peer is abusing the relay

1. Find the key in the logs — cap teardowns log `key`.
2. Add it to `MIRALL_RELAY_BANLIST` and restart, or ban it live over the admin
   surface, which also tears down its existing links:
   ```sh
   curl -sX POST localhost:9200/admin/bans -H "authorization: Bearer $TOKEN" \
     -H 'content-type: application/json' -d '{"key":"<public-key>"}'
   ```
   For a members-only relay, `MIRALL_RELAY_ACCESS=invite` closes it entirely.
3. The meter also bans automatically after repeated byte/rate violations from the
   same key (duration teardowns never ban — a slow honest transfer is not abuse),
   and drops that peer's live links with it.

The blast radius is bounded by design: token-pairing means a client can only ever
burn **its own** relayed bandwidth. It cannot make the relay dial a third party,
which is precisely why this relay does not implement forwarding.

### Egress is running away

Lower `MIRALL_RELAY_MAX_LINK_RATE` and `MIRALL_RELAY_MAX_ACTIVE_LINKS` and
restart. Both take effect for new links immediately.

### The relay is up but nothing connects

In order: the status page's reachability verdict (or `/readyz` → `state`); UDP
reachability from outside; whether the published public key matches the one on the
page (a lost seed is the usual cause — check the **Identity seed** line);
`scripts/probe.js` from another machine.

For `"state": "port-unstable"` (see [Port unstable](#3-networking-and-reachability)):

1. **A NAT or tunnel in front of the host.** It must keep the relay's UDP source
   port unchanged. If it cannot, run the relay where it has a public IP, or forward
   on a NAT that preserves ports.
2. **Stale conntrack state** after a network or container change. Restart the
   relay; if it is still `port-unstable` after a few minutes, clear the relay's
   entries on the host:
   - host networking or bare metal: `conntrack -D -p udp --orig-port-src <MIRALL_RELAY_PORT>`;
   - any container platform (StartOS, Umbrel): `conntrack -D -p udp -s <container IP>`,
     and see that platform's package docs.
3. **Docker port publishing.** Switch to `network_mode: host`. Until then, clearing
   the container's stale mappings can help:
   `conntrack -D -p udp -s $(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' <container>)`.

It recovers on its own once the rewrite stops: the log says `outbound UDP port is
stable again` and `/readyz` returns 200.

### Restart

Shutdown is graceful on SIGTERM: the meter stops, blind-relay sessions close, the
DHT server closes, the node is destroyed. In-flight relayed connections drop —
clients re-establish, falling back to a direct path if one exists. Restarting a
relay is disruptive but not damaging.

### It exits with `cannot listen on UDP port`

Another process holds the port: a second copy of the relay, or another Holepunch
app, since 49737 is HyperDHT's default. The relay does not move to a free port,
because that is not the one you opened. Stop the other process, or set
`MIRALL_RELAY_PORT` to a free port and open that one.

---

## 7. Rotating the identity

There is no protocol-level rotation. Do it by overlap:

1. Stand up a **second** relay with a new identity.
2. Publish both keys; clients accept a list and pick one per connection.
3. Wait until you are confident clients have the new key.
4. Retire the old one.

Never hard-cut: the moment the old key stops answering, every client that only has
the old key loses its relay.

---

## 8. Upgrades and version lockstep

The relay must stay wire-compatible with the HyperDHT version Mirall ships.
`hyperdht` is pinned to an exact version in `package.json` for this reason — a
caret range would float it into a version the clients cannot talk to, and the
symptom is "connections mysteriously stopped working", not a build failure.

`dht-rpc` and `udx-native`, the two packages below it, are pinned for the same
reason: `hyperdht` asks for them by range, so its own pin does not hold them.

When Mirall bumps any of the three, bump it here in the same change and re-run the
integration suite.

`dht-rpc` 6.31.1 drops replies that arrive from a different address than the one
asked. Once the pin moves there, a relay behind a tunnel that masquerades inbound
traffic reads `firewalled` with its port open, and needs
`MIRALL_RELAY_ASSUME_REACHABLE=true`.

---

## 9. Backup

Back up the whole key directory. On an open relay that is one file; on an invite
relay it is three, and the second one matters as much as the first.

```sh
# the whole of your durable state
cp /var/lib/mirall-relay/seed         <offline-backup>   # the identity
cp /var/lib/mirall-relay/members.json <offline-backup>   # the memberships
cp /var/lib/mirall-relay/admin-token  <offline-backup>   # the admin bearer token
```

- **`seed`** — losing it strands every client configured with the derived public
  key. See §1.
- **`members.json`** — **as sensitive as the seed**, because it holds every
  member's seed. *Losing it locks out every member; leaking it hands over every
  membership.* Same `0600` mode, same offline backup, same care. `mirall-relay
  invite list` is a usable paper record of labels and keys, but **not** of seeds,
  so it will not restore anybody's access.
- **`admin-token`** — recoverable: delete it and restart, and a new one is minted
  and logged once.

Everything else — sessions, links, meter samples, metrics — is in-memory and
disposable by design.
