# How rekcod runs Docker on a Mac

December 6, 2026

rekcod is an open source Docker engine for Apple Silicon Macs. This post covers what it fixes,
what we bet on, what we measured and how to run it today.

The latest release is v0.2.1 (Apache-2.0). Everything marked "on main" ships in 0.3.0, which
is unreleased and moves rekcod's own code to the MIT license. Numbers are from an M5 Pro on
macOS 27.

Containers need a Linux kernel, and a Mac doesn't have one. Every way of running Docker on a
Mac (Docker Desktop, OrbStack, Colima, Podman Desktop) boots a small Linux VM and runs the
Docker engine inside it. What separates them is how fast and how correctly they move things
across the edge of that VM: your project's files, the ports your browser connects to, DNS
and memory.

rekcod is our take on that edge. It runs upstream `dockerd`, unmodified, in a
Virtualization.framework VM and puts all of its own code at the boundary. Your `docker` CLI,
`docker compose` and compose files stay as they are:

```sh
rekcod start                    # about 1 s; selects the `rekcod` context
rekcod import --from orbstack   # or --from desktop-linux: images and named volumes
docker compose up -d            # unchanged
rekcod stop                     # powers off, restores your previous context
```

Warm work on a bind-mounted project runs 3 to 9× faster than OrbStack's bind mounts did in
our October runs, and faster than the same work run natively on macOS. The first read of a
tree after boot is about 2× slower than OrbStack. The rest of the post explains why both are
true.

## What Docker on a Mac does

When you run `docker compose up` on a Mac, three kinds of traffic cross into the VM.

![The Docker API, file requests and TCP to a published port cross between macOS and the Linux VM. File requests are the slow crossing.](how-rekcod-runs-docker-on-a-mac/crossings.svg)

*Every Mac Docker tool has these three crossings. The engine runs at native speed inside the
VM; what's slow or broken on a Mac is on the arrows.*

- **The Docker API.** The CLI talks HTTP over a unix socket. On Linux that socket belongs to
  `dockerd`. On a Mac it has to be carried into the VM.
- **Files.** A bind mount like `-v .:/app` points at a directory on APFS. The VM's kernel
  can't read APFS, so every lookup, stat, open and read goes to a file server on the Mac
  side, usually over virtio-fs.
- **Ports.** `-p 3000:3000` should answer on the Mac's `localhost:3000`, so something on the
  Mac has to listen and pass each connection in.

A container that only touches its own image and volumes is about as fast on a Mac as on a
Linux box. A container that reads your project through a bind mount is not.

## The problem

Bind mounts are where developers feel it. A Node project with a big `node_modules` reads very
little file content during `require`, `tsc` or a test runner's startup. It does tens of
thousands of lookups: stat this path, check whether `index.js` exists, then `index.ts`, list
a directory. Module resolution probes lots of paths that don't exist, so missing-file lookups
are a big share of the traffic. Each one is a round trip from the guest kernel to the Mac.

We measured that before writing any code. [`bench/headroom.py`](../../bench/headroom.py)
builds a 20.5k-file tree shaped like `node_modules` and times a walk with stat, a run of
missing-file lookups, opening and reading every file, and creating and deleting files. On
OrbStack, the fastest tool we had, warm work on a bind mount was 4.2× slower than the same
work on a VM-local volume, and missing-file lookups were 4.5× slower. Virtualization.framework's
stock virtio-fs, which is what rekcod had before any of this work, was another 2.8 to 6.3×
slower than OrbStack.

The other problems are smaller, and they're why people change tools:

- Switching has a cost. Images and volumes live inside each tool's VM, so trying a new one
  means pulling again and seeding databases again.
- A VM keeps the memory it has used. After a 6 GB build the Mac is 6 GB short until the VM
  stops.
- `linux/amd64` images need translation. Rosetta is several times faster at it than QEMU
  emulation, but it only works inside a Virtualization.framework VM.
- The fast option is closed source. Colima, Lima, Podman Desktop and Rancher Desktop are open
  source and free; OrbStack has the speed. We wanted an open source engine at OrbStack's
  speed.

## What we bet on

Two hypotheses drove the design.

### Speed lives at the VM boundary, not in the engine

An early idea was to write our own Docker engine in Rust. It gains no speed, because the
engine already runs natively in the VM, and it costs parity. Compose alone calls about 45
distinct engine methods, including `ContainerRename` on every recreate and `CopyToContainer`
for secrets and `develop.watch`. Behind the endpoints sit embedded DNS for aliases, the
healthcheck runner, the restart supervisor, log framing, event ordering and registry auth.

Running upstream `dockerd` gets all of that, BuildKit included, so `docker build`, compose
`build:` and `buildx bake` behave as they do on a Linux server. Every line of rekcod's own
code goes to the boundary.

### Bind mounts are slow because of metadata round trips

If the guest kernel could keep file metadata (names, attributes, and the fact that a name
doesn't exist) until the Mac says a file changed, warm work would run at VM-local volume
speed. The first measurements said that ceiling is high: Linux in the VM ran this workload 3
to 6× faster than APFS does natively. A bind mount served from the guest's cache would beat
running the same tool on the Mac.

Upstream Linux virtio-fs has no way for the host to tell the guest that a file changed. A
notification queue was proposed in 2019 and again in 2021 and never merged. So this needed
our own guest kernel patch plus a side channel fed by FSEvents. It also changes the
guarantee. FSEvents is asynchronous, so the guest sees a Mac-side change a few milliseconds
late. We designed for bounded staleness and document it as that.

## What we had to prove

Each phase had a gate: a number, written down before the work, that decides whether the next
phase happens. These runs are from October 2026, macOS 27.0.1 and OrbStack 2.2.3.

| Gate | Threshold | Measured | Result |
| --- | --- | --- | --- |
| Headroom: OrbStack's bind mount ÷ volume on warm metadata, before any code | ≥ 3× builds the cache; ≤ 1.5× drops it | 4.2× walk, 4.5× lookups | built it |
| rekcod's bind mount ÷ volume on warm metadata | ≤ 1.5× | 0.9 to 1.1× | met |
| Faster than OrbStack's bind mounts on warm work | every warm phase | 3 to 9× faster | met |
| docker/compose's own e2e suite, 163 tests | the incumbent's pass rate (OrbStack; Docker Desktop wouldn't start on the test Mac) | 153 pass; OrbStack 155 | close |
| A warm `rekcod x node -v` over native node | ≤ 300 ms | about 65 ms | met |

Of the 10 compose tests rekcod failed, 8 fail on OrbStack too. One expects the classic image
store to reject multi-platform builds, and dockerd 29 defaults to the containerd store, which
supports them. The other passed on a rerun.

We also wrote down the ideas we checked and dropped, with the reason:

| Idea | What we found |
| --- | --- |
| Reimplement the Engine API | The daemon behind the endpoints is the hard part, and it adds no speed. |
| 16K-page guest kernel | Prebuilt arm64 images with jemalloc built for 4K pages abort with `Unsupported system page size`. The guest keeps 4K pages. |
| Restore a warm stack from a VM memory snapshot | Virtualization.framework's save and restore doesn't work with a virtio-fs share. The slow part of a ready stack is migrate and seed, so snapshots copy volumes instead. |
| Lazy image pulls | Need eStargz, SOCI or nydus images. Docker Hub images are plain gzip layers. |
| Freeze idle containers | Idle containers already use about 0 CPU. Freezing breaks healthchecks and keepalives and frees no memory. |
| Our own file server instead of Apple's virtio-fs | 63 µs per cold `lstat` over vsock against 46 µs through virtio-fs. Not built. |
| libkrun instead of Virtualization.framework | Gets free page reporting, loses Rosetta. We stayed on Virtualization.framework. |

## How rekcod works

One `rekcod` binary is the CLI, the menu bar and the daemon on the Mac (`rekcod daemon`,
rekcodd in the drawings), which owns the VM through Virtualization.framework.
`rekcod-agent` is a static musl binary inside the guest. They talk over vsock, a socket type
that connects a VM to its host without a network.

![rekcodd on the Mac talks to rekcod-agent in the guest over five vsock ports. The agent fronts upstream dockerd. APFS is shared into the guest kernel over virtio-fs, and FSEvents feeds rekcodd.](how-rekcod-runs-docker-on-a-mac/architecture.svg)

*Blue boxes are rekcod's code. dockerd, containerd and BuildKit are upstream and unmodified.
Arrows point the way requests go.*

### The guest

On main, the guest is an Alpine 3.24 ext4 root with the static Docker 29.9.3 binaries and
busybox init, booting a Linux 7.3 kernel we build from kernel.org sources. The guest tracks
the newest stable kernel series, and a weekly job moves the pins. The config is Alpine's
`linux-virt` plus a fragment that builds in virtio, ext4, fuse, overlay and Docker's
netfilter, and turns off hardware the VM doesn't have. With no modules to load and no
initramfs, the agent is up 0.39 s after VM start, against 0.55 s on Alpine's stock kernel.
v0.2.1 runs dockerd 29.9.0 on Alpine's stock kernel.

`rekcod start` on a stopped VM to a ready `dockerd` took 1.0 s in the README's benchmark
run, and an idle VM used about 160 MiB when we measured it in October.

The kernel keeps 4K pages and its hardening options (`INIT_ON_ALLOC_DEFAULT_ON`,
`HARDENED_USERCOPY` and others). Together they cost about 3%. The guest kernel is the only
thing between containers running untrusted images and a VM that mounts all of `/Users`, so
they stay on.

### Everything over vsock

rekcod's own traffic never uses the VM's network. The Docker API is vsock port 2375,
published ports 2376, control (pings, the clock, file events and warming) 2377, DNS 2378,
and 2379 carries `host.docker.internal` connections back to the Mac. This keeps working when
a corporate VPN rewrites the Mac's routes, and no TCP Docker API is exposed anywhere.

Container DNS goes from the guest's dnsmasq to the agent, over vsock to the daemon, and out
through the Mac's own resolvers. On main that includes the per-domain ones from
`scutil --dns`, so VPN split DNS and Tailscale MagicDNS names resolve in containers the way
they do on the Mac. We went this way because the VM's NAT gateway refused DNS on the test
Mac, and the Mac's resolver was a link-local IPv6 address the VM can't reach.

vsock has one trap we learned the hard way. Virtualization.framework writes guest data to the
host end with a blocking `writev` on the device's queue, and vCPUs wait on that queue. If the
daemon stops reading one connection (`docker logs -f` piped into something slow, say), the
whole VM freezes. docker/compose's e2e suite found it 3 to 20 minutes into a run. The daemon
now reads every vsock connection as soon as data arrives: up to 64 MiB in memory, then into
unlinked temp files. A reader that falls another 16 GiB behind gets an error instead of
holding up the VM.

### Bind mounts: cached until FSEvents says otherwise

One virtio-fs share carries `/Users`, `/Volumes` and `/private`, mounted at the same paths
in the guest, so a bind path needs no rewriting. The patch lives in the guest kernel's `fuse`
and `virtiofs` code and only applies to mounts with the `rekcod` option, so FUSE inside
containers is untouched.

![Stock virtio-fs sends every lookup to Apple's file server, 25 to 60 µs per miss. rekcod answers from the guest's cache in 0.7 µs. A change on the Mac reaches the container's file watcher through FSEvents, rekcodd and the guest kernel.](how-rekcod-runs-docker-on-a-mac/bind-mounts.svg)

*The patch turns most lookups into guest-local cache hits. The cost moves to the bottom row: a
change on the Mac has to reach the guest before anything reads a stale entry.*

What the patch changes:

- Replies to LOOKUP, GETATTR, STATX, CREATE, MKDIR and READDIRPLUS are cached for a day
  instead of the server's short timeouts.
- A lookup that returns ENOENT becomes a cached negative entry, so module resolution's misses
  stop crossing too.
- Read-only opens are lazy. A cached `open`, `read`, `close` never contacts the Mac.
  `isatty()` is answered in the guest, because Python's `open()` sends a `TCGETS` ioctl
  that would force a round trip (115 µs down to 3.7 µs).
- Replies that land within 50 ms of an invalidation keep the server's short timeout, so a
  lookup already in flight can't cache old state for a day.

The other half is invalidation. The daemon watches the shared roots with FSEvents (skipping
`~/Library` and `~/.rekcod`) and sends each changed path with its size, mtime and ctime to
the agent, which writes the batch to `/sys/module/fuse/parameters/rekcod_notify`. The kernel
compares those attributes with what it cached. A match is an echo of a guest write, or a file
the guest just read, and is skipped. Inode numbers can't be compared, because Apple's server
remaps them. Otherwise the kernel drops the entry and raises the matching inotify event
(`IN_CREATE`, `IN_MODIFY`, `IN_DELETE`). File watchers and hot reload work without
polling, and rekcod never writes to your files to signal the guest.

APFS is case-insensitive and Linux isn't. When `Foo` is created, a cached negative entry for
`foo` would be wrong, so the kernel drops every case variant of a name on each change. When
FSEvents drops events (`MustScanSubDirs`), the daemon invalidates the whole subtree. A
forced-drop test made 172 subtree invalidations and left 0 of 201 cached entries stale.

A change on the Mac reaches a container and comes back in 14.4 ms p50 (the README's
benchmark run, an upper bound on the one-way delay); OrbStack measured 12.4 ms in October.
Writes from inside the guest are coherent, because FUSE updates its own cache.

The cold cost is handled by doing the round trips early. From the moment a container is
created, the daemon has the agent walk its bind sources with 8 low-priority threads, up to
200k entries, and the 8 most recently used sources are walked again right after boot. A
19.5k-file walk 3 s after `rekcod start` takes 34 ms warmed, against 286 ms not.

### Ports

The daemon follows `docker events` and opens a listener on the Mac for every published TCP
and UDP port. A connection goes over vsock to the agent. On main the agent dials the
container's address directly instead of going through `docker-proxy`. That cut a 64-byte
round trip from 125 to 177 µs down to 85 to 90 µs, and read-only Postgres from the Mac from
27k to 36k TPS. The README's current run measures 92.1 µs p50 and about 38k requests a second
over 8 connections. If a Mac port is already taken, rekcod reports it in `rekcod status` and
leaves the other process alone.

Forwarding over vmnet instead of vsock measured 46 to 53 µs. It would also tie ports to the
VM's network routing, which is the part VPNs break, so it isn't the default.

### Memory: elastic memory

Virtualization.framework never takes memory back from a running VM. Once the guest touches a
page, the VM's process holds it until the VM stops. We tried the usual fixes first:

| Attempt | Result |
| --- | --- |
| Virtualization.framework's memory balloon | The guest gave up 6.4 GB; the VM process kept 8 GB. |
| The balloon under macOS memory pressure | Resident memory fell by compression; footprint unchanged. |
| `init_on_free=1` in the guest | Worse. Zeroing touches all 8 GiB at boot. |
| `madvise` on guest RAM through a custom virtio device | Returned success and freed nothing. |
| Hot-adding shared memory as guest RAM | The VM stops as soon as code runs from it. |

The last experiment pointed at the answer. macOS 27 added custom virtio devices with shared
memory regions. That memory belongs to rekcod's process, so unmapping it frees it: with 1 GiB
written by the guest, the Mac's used memory fell 1,125 MB with the VM still running. The
guest can load, store and DMA into the region but can't execute code from it. Swap only ever
copies pages in and out, so we made the region a swap device.

![With --memory 8 and --base-memory 2: 2 GiB of base RAM stays with the VM, and 6 GiB of elastic memory is a swap device mapped in 4 MiB chunks. Chunks the guest stops using go back to macOS.](how-rekcod-runs-docker-on-a-mac/elastic-memory.svg)

*Base RAM behaves as before. The elastic part comes back to macOS 5 to 15 s after the guest
stops using it, while the VM keeps running.*

On main, `--memory` is split into base RAM and elastic memory; `--memory 8` gives 4 GiB of
each by default. The guest sees base RAM as `MemTotal` and the elastic part as
`/dev/rswap`, a block device backed by the shared region. rekcod maps the region in 4 MiB
chunks, and macOS only backs pages the guest writes. Every 5 s the guest driver collects
chunks that hold no data and haven't been written for a whole interval, and reports them.
rekcod unmaps each one, maps fresh pages at the same address, and macOS frees the old ones.

With 2 GiB base and 6 GiB elastic, a container that touched 5 GB held the VM at 8.6 GB
resident during the burst and 2.8 GB 15 s after it exited, leaving the Mac 6.8 GB better
off. The cost is speed past base RAM: a 3.5 GB working set took 1.3 s to write and 1.7 s to
read through elastic memory, against 0.8 s and 0.3 s in RAM. Give `--base-memory` the
working set you run all day and let bursts go elastic.

### Disks

Docker's data lives on a 256 GiB sparse ext4 image, `~/.rekcod/vm/data.img`. It grows in
place with `--disk`, and an hourly trim hands deleted space back to macOS. Guest `fsync` maps
to macOS `fsync` instead of Virtualization.framework's default full media flush, which took
pgbench from 979 to 15.2k TPS (v0.2.1). That's the durability of any Mac app: a VM or app
crash loses nothing, and a power cut or kernel panic can lose the last writes.
`REKCOD_DISK_SYNC=full` brings back full flushes.

### amd64 images

`--platform linux/amd64` runs through Rosetta for Linux, attached as a virtio-fs share and
registered with `binfmt_misc`. Rosetta for Linux guests exists only under
Virtualization.framework; libkrun, Docker's own VMM and QEMU run amd64 under emulation.
That's the main reason rekcod is Apple Silicon only and stays on Virtualization.framework.
Apple calls macOS 27 the last release with general-purpose Rosetta for Mac apps and hasn't
said what happens to Rosetta in Linux VMs.

## What we found

Warm work beats OrbStack's bind mounts by 3 to 4× on walks, 6 to 7× on missing-file lookups
and 8 to 9× on reads, and beats native macOS on all three. Cold work is where we lose.

![Bar chart of four file operations over 20.5k files on rekcod's bind mount, OrbStack's bind mount and native macOS. rekcod is fastest on the three warm operations and slowest on the first read after boot.](how-rekcod-runs-docker-on-a-mac/file-benchmark.svg)

*[`bench/headroom.py`](../../bench/headroom.py), 20.5k files, M5 Pro, macOS 27.0.1, OrbStack
2.2.3, October 2026. Warm rows are the second pass over the same tree. rekcod bars are drawn to
the top of their measured range. Lower is faster.*

| Operation | rekcod bind | OrbStack bind | native macOS |
| --- | --- | --- | --- |
| List and stat, warm | 34 to 47 ms | 142 ms | 110 ms |
| Missing-file lookups, warm | 89 to 112 ms | 668 ms | 232 ms |
| Open and read, warm | 104 to 108 ms | 909 ms | 510 ms |
| First read after boot | ~1.7 s | 841 ms | 447 ms |

A cached `stat` costs 0.7 µs, the same as ext4. The first request for each file still has to
cross. Apple's virtio-fs server costs about 25 to 60 µs per request, and OrbStack's file
server about 5 µs. We prototyped our own file server over vsock to see if we could beat
Apple's: 63 µs per cold `lstat` against 46 µs through virtio-fs, before even paying for the
guest-side hop. The vsock round trip alone costs as much as Apple's server, so we didn't
build it. Walking trees early and in parallel is the fix we kept.

Writes can't be cached away; they have to reach the Mac. Creating and deleting files on a
bind mount is 2 to 2.5× slower than on OrbStack. That's why `npm install` and
`rm -rf node_modules` do better inside the VM ([VM-local directories](#vm-local-directories),
below).

Other measurements:

| Measurement | rekcod | Compared with |
| --- | --- | --- |
| `rekcod start` to a ready `dockerd` | 1.0 s | |
| Idle VM | ~160 MiB | |
| Mac edit to container inotify and back, p50 | 14.4 ms | OrbStack 12.4 ms |
| docker/compose e2e suite, of 163 | 153 pass | OrbStack 155 |
| pgbench read-write, matched 4 vCPU VMs | 19,981 TPS | Docker Desktop 19,082 |
| pgbench, PGDATA on a bind mount | 5,697 TPS | OrbStack 6,766 |
| 64-byte TCP round trip, published port, p50 | 92.1 µs | 125 to 177 µs via docker-proxy |

The start, inotify and TCP rows are the README's benchmark run (rekcod 0.3.0 from main,
macOS 27.2.1, a VM of 6 CPUs and 8 GiB). The rest are from October.

One finding we haven't solved: on chatty workloads, more vCPUs make the VM slower. Read-only
pgbench ran 160k TPS at 4 vCPUs, 130k at 6 and 113k at 8. Cross-vCPU wakeups go through the
hypervisor, and guest scheduler knobs (`idle=poll`, `NO_TTWU_QUEUE`, `migration_cost_ns`)
didn't help. The default is the Mac's performance-core count, at least 4.

One experiment that didn't ship: a Rosetta translation cache. It cut an amd64 `node` start
from 179 to 208 ms down to 42 to 66 ms, but only with the cache's socket bind-mounted into each
container, and the first start of each binary took 2.4 s. Shipping it would mean wrapping
the OCI runtime for every container.

## Beyond Docker Desktop

Once the boundary is ours, a few features fall out that work on stock `dockerd` through the
Docker API. They're all on main.

### Volume snapshots

```sh
rekcod snap save seeded      # pauses the project's containers, copies its volumes
rekcod snap restore seeded   # stops them, copies back, starts them again
rekcod snap save             # no name: the current git branch
```

A 361 MB Postgres data dir saves or restores in about 0.5 s. Save pauses the containers for a
crash-consistent copy, and Postgres recovers through its WAL after a restore. A restore first
saves the current volumes as `pre-restore`, so `rekcod snap restore pre-restore` undoes it.
Named after the branch, each branch keeps its own database state.

### VM-local directories

```yaml
services:
  web:
    build: .
    volumes: [.:/app]
    working_dir: /app
    labels:
      dev.rekcod.local: "node_modules,.next"   # relative to working_dir, or absolute
```

rekcod's socket proxy rewrites `containers/create` to put those paths on named volumes inside
the VM, so installs and deletes never cross to the Mac, and the contents survive
`compose up --force-recreate`. The Mac sees an empty directory there, which breaks editor
tooling that reads `node_modules`, so it's opt-in. Compose forwards labels and drops `x-`
extensions, which is why it's a label.

### Run a command without a Dockerfile

```sh
rekcod x bun install && rekcod x bun run dev   # a bun image of your version
rekcod x uv run pytest                        # uv image with your Python
rekcod x cargo test                           # target/ stays in the VM
```

`rekcod x` picks the image from the command and the project's version files (`.bun-version`,
`.nvmrc`, `.python-version`, `rust-toolchain.toml` and others), mounts the current
directory at the same path, and keeps `node_modules`, `.venv` and `target` on VM volumes, so
Mac and Linux builds of native modules never mix. Ports the command listens on show up on
the Mac's `localhost`, even when the server binds `127.0.0.1`.

## Sandboxes for coding agents

The second hypothesis came out of the first. If a VM boots in about a second and idles at a
few hundred MB, the Mac a developer already has can run dozens of throwaway VMs for coding
agents. The repo is already local, so there's no upload; there's no per-hour bill; and
running on your own Mac avoids the macOS licence terms that rule out hosted, time-shared use.

```sh
rekcod sandbox golden build                    # once: common images, cloned per sandbox
id=$(rekcod sandbox create)                    # this directory; ~1.3 s to a first exec
rekcod sandbox exec "$id" -- npm test          # exits with the command's code
rekcod sandbox diff "$id"                      # against your project; prints a review ID
rekcod sandbox apply "$id" --reviewed REVIEW   # writes what diff showed
rekcod sandbox rm "$id"
```

![The main VM sees the live project and all of /Users and reaches Mac services. An agent sandbox sees an APFS clone of one project, is refused Mac and LAN addresses, and reaches the internet only through rekcodd's allowlist.](how-rekcod-runs-docker-on-a-mac/sandbox.svg)

*The main VM is built for speed and mounts all of `/Users`. A sandbox VM gets a copy of one
project, and its network card is a socket the daemon on the Mac reads, so the checks on the
right run outside the guest.*

Each sandbox is a full `dockerd` in its own VM, so `docker compose up` works inside it. Its
data disk is an APFS clone of a golden disk with common images already pulled, and its
workspace is a `clonefile` copy of the project, so creating one copies no data. The agent
works on the copy. `diff` freezes what it showed under a review ID, and
`apply --reviewed` writes exactly that version back.

A sandbox VM's network card is one end of a socketpair. The daemon on the Mac runs a
userspace TCP/IP stack (smoltcp) on the other end and decides every connection. Mac and LAN
addresses are refused. Only addresses that an allowed name resolved to get through, and
traffic on them must be TLS with an allowed SNI or HTTP with an allowed `Host`
(an allowlist entry with a port, and SSH on port 22, get the address check only). Package
registries, Docker Hub, GitHub and distro mirrors are allowed by default. Root inside the
sandbox can flush its own iptables and nothing changes.

Measured with [`bench/sandbox.sh`](../../bench/sandbox.sh): create to first exec 1.3 s p50,
fork 1.2 s, `rm` 0.12 s, 16 created at once all ready in 3.2 s, about 300 MB idle each. On a
48 GB M5 Pro, 32 VMs ran at once at about 280 MB idle each.

Agents reach the same operations through `rekcod mcp`, an MCP server on stdio, or
`rekcod sandbox serve`, an HTTP API on a unix socket. Callers can only create and reach
sandboxes for the directory the server started in, and can't open the network, mount the
live directory, pass secrets or apply changes unless the server was started with the
matching flag (`--allow-host`, `--allow-mount`, `--secret`, `--allow-apply`).

The sandbox hasn't had an external security review yet. Treat it as defence in depth, not a
security boundary. A Virtualization.framework escape would land in the rekcod process with
your user's permissions. [Sandbox limitations](../../README.md#sandbox-limitations) and
[SECURITY.md](../../SECURITY.md) list what it doesn't cover.

## A fleet of Macs

The same sandbox is the unit for running things on a team's own Macs. A controller places
sandboxes and app instances on nodes, and an edge routes `<app>.<domain>` to them.

![A developer deploys to the controller, which keeps state in SQLite and places instances on Mac mini nodes over TLS. Visitors reach the edge, which takes routes from the controller and forwards requests to instances.](how-rekcod-runs-docker-on-a-mac/fleet.svg)

*Every instance is a sandbox VM that's never torn down and has a route. The controller is a
single process; nodes and edges can be several.*

```sh
rekcod host add mini me@mac-mini --server --domain apps.example.com
rekcod app deploy --remote mini    # this repo's pushed HEAD and its committed rekcod.toml
rekcod app status blog --remote mini
```

`host add --server` sets up another Mac over SSH: it installs rekcod there if it's missing,
sets up the controller, node, edge, RustFS and the docker VM as LaunchDaemons that start at
boot with nobody logged in (LaunchAgents if it can't sudo), and changes its power settings
so it stays awake. On main the controller serves TLS from its own CA, and new nodes wait for
`rekcod node approve` unless the controller runs with `--auto-approve`, which `server setup`
passes. A deploy starts new instances, waits for the health check, switches
the route, then drains and stops the old ones. A failed health check leaves the old release
serving. Apps can sleep after `idle_stop`; the next request through the edge is held while
the VM boots, and sleeping hands the VM's memory back to macOS.

Read Apple's macOS licence before running this for anyone but your own team. §2I rules out
"service bureau, time-sharing" use, and it may reach Linux guests on a Mac too.

## Using rekcod today

You need an Apple Silicon Mac. The numbers in this post are from macOS 27, and elastic
memory needs it.

### Install the release

```sh
curl -fsSL https://raw.githubusercontent.com/TimMikeladze/rekcod/main/scripts/install.sh | bash
rekcod start      # the first run downloads and verifies the guest image
```

The script installs the latest release, v0.2.1, into `/usr/local/bin`, and installs nothing
unless the tarball matches the release's `SHA256SUMS`. Releases from 0.3.0 on also carry a
build provenance attestation, which the script checks when `gh` is installed. Releases are
ad-hoc signed and not notarized yet.

v0.2.1 is the core engine: upstream `dockerd`, cached bind mounts, ports, DNS through the
Mac, Rosetta, `rekcod import`, docker commands through `rekcod` and the fsync change.
Snapshots, `rekcod x`, sandboxes, the menu bar, the dashboard, elastic memory, the fleet,
the custom kernel, direct-dial ports and `rekcod doctor` are on main and ship in 0.3.0.

### Switch over, and back

```sh
rekcod import --from orbstack    # or --from desktop-linux
cd ~/code/myapp
docker compose up -d             # your compose file, unchanged
rekcod status                    # VM size, forwarded ports, any port that was taken
rekcod stop                      # switches back to the context you had
```

`rekcod start` creates and selects a `rekcod` docker context and remembers the one you had.
Images and named volumes come across with `import`, so compose reuses your existing
database volumes. Leave the source engine running with its project containers stopped;
volumes still in use are skipped.

Tools that ignore contexts (SDKs, IDE plugins) dial `/var/run/docker.sock`. On v0.2.1,
point them at rekcod with `export DOCKER_HOST=unix://$HOME/.rekcod/run/docker.sock`. On
main, the first `rekcod start` in a terminal routes the socket to rekcod with one password
prompt, and `rekcod stop` hands it back to whatever had it.

No docker CLI installed? `rekcod ps`, `rekcod run` and `rekcod compose` work as one and
download a sha256-pinned Docker CLI, Compose and Buildx on first use.

### Build main

```sh
git clone https://github.com/TimMikeladze/rekcod && cd rekcod
rekcod start                  # the release VM; the guest image builds inside it
scripts/build.sh              # signed host binary, guest agent, out/guest
rekcod stop
scripts/link.sh               # ~/.local/bin/rekcod -> target/release/rekcod
rekcod start                  # boots the guest you just built
```

Building needs Rust through rustup (`rust-toolchain.toml` pins the version and the musl
target for the guest agent) and the Xcode command-line tools, and no Docker engine:
`guest/build.sh` builds the guest image in chroots inside the running rekcod VM. The first
build compiles the guest kernel; later builds reuse it until the kernel config or the fuse
patch changes. Put `~/.local/bin` before `/usr/local/bin` on your `PATH` so the linked
build wins. [CONTRIBUTING.md](../../CONTRIBUTING.md) has the rest.

### When something's wrong

```sh
rekcod doctor            # main: checks the VM, versions, disk, sockets, context and VM internet
rekcod doctor --bundle   # the same, plus a tarball of the logs to attach to an issue
```

`rekcod doctor` prints a fix for each check that fails; it's on main. On either version,
logs are in `~/.rekcod/logs/`, and `rekcod shell` opens a root shell in the VM. Inside it,
`cat /sys/module/virtiofs/parameters/rekcod_stats` shows how many requests went to the Mac,
by FUSE opcode.

## Limitations

- First access to a tree rekcod hasn't seen since boot is slower than OrbStack when a
  container reads it before warming finishes, about 1 s per 20k files.
- Base RAM isn't returned while the VM runs; only elastic memory is. Memory past base RAM is
  swap, so a working set bigger than base RAM runs slower.
- The guest's `MemTotal` is base RAM only, so tools that size themselves from it (DuckDB's
  default `memory_limit`) use less and spill to their own temp files.
- File sharing is bounded staleness, about 14 ms behind the Mac. There's no per-mount strict
  mode.
- Containers on the main VM reach every service on the Mac's loopback through
  `host.docker.internal`, and a plain `-p` publishes on every interface.
- Sandboxes haven't had an external security review, and their network rules trust the
  client's SNI and `Host`. A fork copies the disk, not memory, so processes restart in the
  child.
- The VM's disks are excluded from Time Machine. Back up volumes with
  `rekcod snap save --push` or your own dumps.
- Releases aren't notarized, and the Homebrew formula isn't published yet.

## Further reading

The README covers the current behavior. The design docs that kept the reasoning and the raw
numbers behind this post were folded into it on main; the links below point at them as they
were.

- [How it works](../../README.md#how-it-works) and [Limitations](../../README.md#limitations)
  in the README.
- [plan.md](https://github.com/TimMikeladze/rekcod/blob/bdfa761c4633f78010adfbc49cf676e69e658dee/docs/plan.md): the original strategy, the audit of the first idea, phases and gates.
- [phase2.md](https://github.com/TimMikeladze/rekcod/blob/bdfa761c4633f78010adfbc49cf676e69e658dee/docs/phase2.md) and [phase2b-4.md](https://github.com/TimMikeladze/rekcod/blob/bdfa761c4633f78010adfbc49cf676e69e658dee/docs/phase2b-4.md): the bind-mount cache,
  its correctness tests, the VM freeze and the compose suite.
- [research.md](https://github.com/TimMikeladze/rekcod/blob/bdfa761c4633f78010adfbc49cf676e69e658dee/docs/research.md): the file-server prototype and the libkrun comparison.
- [perf-plan.md](https://github.com/TimMikeladze/rekcod/blob/bdfa761c4633f78010adfbc49cf676e69e658dee/docs/perf-plan.md): Postgres, vCPU scaling and direct-dial ports.
- [memory-return.md](https://github.com/TimMikeladze/rekcod/blob/bdfa761c4633f78010adfbc49cf676e69e658dee/docs/memory-return.md) and [elastic-memory.md](https://github.com/TimMikeladze/rekcod/blob/bdfa761c4633f78010adfbc49cf676e69e658dee/docs/elastic-memory.md):
  what was tried for memory, and what shipped.
- [agent-sandboxes.md](https://github.com/TimMikeladze/rekcod/blob/bdfa761c4633f78010adfbc49cf676e69e658dee/docs/agent-sandboxes.md) and [sandbox-network.md](https://github.com/TimMikeladze/rekcod/blob/bdfa761c4633f78010adfbc49cf676e69e658dee/docs/sandbox-network.md):
  sandboxes and their network.

rekcod is MIT licensed on main. Issues and pull requests:
[github.com/TimMikeladze/rekcod](https://github.com/TimMikeladze/rekcod).
