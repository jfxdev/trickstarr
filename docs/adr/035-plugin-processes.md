# ADR 035: one process per plugin, and a lifecycle without a restart

Status: accepted (requested by the maintainer, without an issue). [What it supersedes](#what-it-supersedes) is listed at the end.
Amended: [the image keeps variables and memory of the server from plugins](#what-the-image-adds).

## Context

ADR 022 lets new code run only after a restart of the server, and ADR 013 defers processes. Both had one reason: Node.js cannot unload
a module, so inside the server there is no clean way to replace a plugin. The price is that an operator who installs a plugin
has to restart a service that others are using, and that one plugin in an endless loop, out of memory or with an
unhandled rejection takes the whole server with it.

The maintainer asked for both to end: a plugin that is enabled goes into service at once, and update, rollback, disabling and
removal take effect without a restart.

## Child process or worker thread

Measured with Node.js 26 in a Linux container with the documented settings (read-only root, no capabilities, `no-new-privileges`, the
seccomp profile of the project, 1 to 2 GiB of memory), with a program that only starts:

|                                        | Child process                      | Worker thread                                                            |
| -------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------ |
| Start                                  | 18 to 38 ms                        | 11 to 14 ms                                                              |
| Memory for each, in the container      | about 13 MB                        | about 9 MB                                                               |
| Endless synchronous loop               | Can be killed                      | Can be terminated                                                        |
| Unhandled rejection, `process.exit()`  | Ends the child                     | Ends the worker                                                          |
| Buffers until the memory is used up    | Ends the child, the server goes on | **Ends the server**: `resourceLimits` covers only the heap of JavaScript |
| Heap until the memory is used up       | Ends the child                     | **Ended the server** in the container                                    |
| Crash in native code                   | Ends the child                     | Ends the server                                                          |
| Environment, open files, server memory | Not passed on                      | Shared: a worker reads the variables of the server from `/proc/self`     |

A worker is cheaper by a few megabytes and milliseconds, and fails at what this change is for: a plugin without memory must affect
only itself. **So each plugin gets a child process.**

## What is contained, and what is not

**This is no security sandbox.** A plugin remains trusted code that the operator approves by its digest. Its process has the same user as the server.

| Contained: it affects only this plugin                           | Not contained: a plugin still can                                                    |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Crash, `process.exit()`, unhandled rejection                     | Open sockets, and so go around hosts, limits and robots policies                     |
| Synchronous loop, or an event loop that is blocked               | Read and write whatever the user of the server can, such as `/data` and secret files |
| Memory, up to a limit after which it is ended                    | Outside the image: read variables and memory of the server, secrets included         |
| Changed globals and prototypes, timers, modules that stay loaded | Send signals to the server, or start processes and leave them behind                 |
| Wrong, large or many messages                                    | Use up processor time that others need                                               |

The server does not hand over its environment, its secrets, its open files or the configuration of others. That avoids
accidents. It does not stop a plugin that looks for them. Documentation and UI go on saying that plugins are not sandboxed.

### What the image adds

Processes of one user may look into each other: Linux shows them the variables, memory and open files in `/proc` and lets them attach as a debugger. So a plugin
could read every secret of the server, whether that came from a variable or from a file. The image takes this way away, without another user,
capability or change of the seccomp profile:

- **Node.js and `tini` belong to root and have the mode `711`:** everybody can run them, and only root can read them. The kernel marks a process whose program its user cannot
  read as not dumpable. Others of the same user then get neither its variables, memory and open files nor a debugger, and it leaves no core dump that they could read. `tini` needs this
  as well, because it is started with the same variables as the server.
- **Node.js runs with `--disable-sigusr1`,** in the server, the health check and the processes of plugins. Otherwise the signal `SIGUSR1`, which any process of the same user can send, opens
  the debugger of Node.js on a local port, and that reads everything in spite of the mode.
- `choom` sets the `oom_score_adj` of a plugin's process while it is started. The server cannot do that any more, because the files of such a process in `/proc` belong to root.

It also keeps plugins from the variables and memory of each other. The smoke test of the image checks all of this from inside a plugin.

**It makes one thing harder, and is still no sandbox:**

| Kept from plugins, in the image                      | Still open to a plugin                                                                                         |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Variables of the server, `tini` and the health check | **Secrets in files** (`_FILE`), the configuration file, and whatever else user 10001 can read                  |
| Memory and open files of these, and of other plugins | `/data`, to read and to write, with the files of all plugins                                                   |
| The debugger of Node.js in these processes           | The network, without the limits of the server                                                                  |
| Core dumps of these processes                        | Signals to all processes of the user, so it can end the server and other plugins                               |
|                                                      | Programs that are readable and get the variables: a shell of `docker exec`, or the init of `docker run --init` |

The host has a say: with `sysctl fs.suid_dumpable=1`, a setting for debugging the system, the kernel ignores the mode of a program, and all of this is void. The usual values are 0 and 2.
A flaw in the kernel or in the server can open the way again, too. Outside the image, such as in development, nothing of this applies. An operator who runs plugins should
therefore [pass secrets as variables](../container.md#secrets-and-plugins).

## Decision

### The seam

- **The SDK contract does not change.** A plugin that was built for the current SDK runs unmodified.
- `ProviderCandidate.load()` starts the process and returns a **stand-in**: an object with the interface `Provider` whose methods send
  a message. Registry, executor, admission, output checks, refusals, scraper and caches treat it like any provider.
  Whatever comes out of a process is checked like the output of a provider before (ADR 013).
- Scraper, browser, dialer, declared hosts, rate limits, budgets, cooldowns and cache stay in the server. For each call the server builds the
  `ProviderContext` as before and carries out what the process asks of it.
- One file still imports plugin code, and only the child process runs it.

### The process

- `node` with the entry file of the child, `--max-old-space-size=128` and one V8 worker. It gets **one** descriptor besides the standard ones,
  a socket to the server. Input and output are closed: what a plugin prints is dropped, because it would go around the redaction of the log.
- **The environment is empty** except for `TZ`, if set. The working directory is `/`.
- The plugin receives the verified bytes through the socket and imports them from memory (ADR 010), so what runs is what was verified. No path is passed on.
- On Linux, `setpriv --pdeathsig KILL` starts it. The kernel then ends it together with the server, even after a `SIGKILL` and even
  while it is in an endless loop. `setpriv` belongs to util-linux, like the `flock` that the store needs (ADR 016). Where it is missing,
  the child ends as soon as the socket closes, which a blocked event loop would prevent; the server logs a warning.
- It is the first that the kernel ends if memory gets short (`oom_score_adj`, set by `choom` of util-linux), before the server. Where that is missing, the kernel chooses by size.
- It has a process group of its own. The server ends the group, so that programs a plugin has started go as well unless they left it.

### The protocol

Frames with a length prefix on the socket: JSON, and optionally one block of bytes for a response body, a torrent or the plugin
itself. Not Node's own IPC: it has no limit for the size of a message, and its other format is one that Node.js advises not to use for untrusted data.

| From the server                                            | From the plugin's process                                                   |
| ---------------------------------------------------------- | --------------------------------------------------------------------------- |
| `init`: the plugin                                         | `ready` with the manifest, or `failed`                                      |
| `call`: operation, arguments, own configuration, time left | `result`, `error`, or `invalid` if it is no plain data                      |
| `cancel`: timeout or cancellation                          | `request`: `scraper.fetch`, `scraper.render`, `scraper.interact`, `cache.*` |
| `reply` to a request                                       | `log`                                                                       |
| `ping`                                                     | `pong`                                                                      |
|                                                            | `crash`: an exception that nobody caught, by its class                      |

- **Every message of the plugin is untrusted.** It is parsed as JSON, checked against a strict schema, and refers only to calls that the server has
  open. It names no plugin, host list, limit or identity: those come from the connection it arrives on.
- **Limits:** 8 MiB for a frame, 256 open requests, 1000 log lines for each call, 2000 messages a second with bursts of 10,000, 16 MiB a second
  with bursts of 64 MiB, and 64 MiB that wait to be read by the plugin. A frame that is too long, malformed or unknown, or a flood, ends the process as `PROTOCOL_VIOLATION`. Too many
  open requests are refused with `UNAVAILABLE`, and further log lines are dropped.
- A request of a call that has ended is ignored. Requests run in the context of their call, so signal, deadline, request ID of the log and budgets hold as before.
- The deadline travels as time left, and an abort as a message with its reason. The executor in the server keeps the time, whatever the process does.
- Errors travel as code and retry hint, others as the name of the class. A provider's message stays out of public answers, as before.
- Operations of the scraper and the cache are one table in the server. A call names those that its context has, and the process builds the context
  from these names. So a further operation needs one more line in that table.
- `scraper.interact` ([ADR 034](034-interactive-browser-sessions.md)) is one of them. The plugin sends the steps as plain data and gets the last document. Schema, declared transport,
  hosts, budgets, deadline, cooldown and the browser itself stay in the server, and a call that ends takes its session with it.

### When a process fails

- Calls that are running end with `INTERNAL`. Calls that come before the plugin is back get `UNAVAILABLE`.
- **It is started again** after 1, 2, 4, 8 and 16 seconds, from files that are verified again. The sixth failure within ten minutes ends that:
  the plugin is out of service as `failed`, with the reason, until the operator enables it again, chooses another version or restarts the
  server. No other version is started in its place.
- The status names one of these reasons, and nothing that comes from the plugin: `FILES_INVALID`, `CONFIG_INVALID`, `PROCESS_FAILED`,
  `IMPORT_FAILED` (it threw or ended while it was loaded), `START_TIMEOUT`, `PLUGIN_INVALID`, `CRASHED`, `OUT_OF_MEMORY`, `UNRESPONSIVE`,
  `PROTOCOL_VIOLATION`.
- A process counts as **unresponsive** if it leaves five pings in a row, two seconds apart, without an answer, so after about ten seconds. The calls that hang in it end at their own deadline or at that point, whichever is first.
- It is also replaced if four calls that were given up have not returned for ten seconds. They would block the plugin for good (ADR 013).
- More than 384 MiB of resident memory ends it as `OUT_OF_MEMORY`. This is checked every two seconds, so the limit of the container is the last resort.

### The lifecycle

The store keeps what is desired, and what runs is derived, as in ADR 022. **A command commits first and activates then:**

1. Verify the files, the SDK range, and the configuration that the server has read. If one of them is wrong, nothing changes.
2. Commit to the store.
3. Start the process, import the plugin and compare its manifest, within ten seconds.
4. Put it into service in one step, and take the version before out of service.

**If step 3 fails after step 2, the desired state stays stored.** It is what the operator asked for, and taking it back would be a second change that can
fail as well. The command answers with the status: `failed` and a reason, or `version-pending` and a reason while the version before goes
on serving. Nothing is rolled back unasked. `enable` again tries again, `rollback` and `disable` lead out.
The next start of the server tries it, too ([below](#start-and-shutdown)).

Commands stay serialised in the store. A later command makes the start of an earlier one obsolete, and the last committed state wins. Repeating a command is safe.

| Command                     | Effect                                                                                                                       |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `enable`                    | In service when the command answers                                                                                          |
| `selectVersion`, `rollback` | The new version starts next to the old one. New searches use it; searches that run finish with the old one, for five seconds |
| `disable`, `remove`         | No new calls. Running ones get five seconds, then the process ends. The command does not wait for that                       |
| `enable` after `disable`    | A new process, also while the old one is still draining                                                                      |

At most one old version of a plugin drains at a time. A further change ends it early.

| State                | Meaning                                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------------ |
| `disabled`           | Off, and nothing runs                                                                                        |
| `activation-pending` | Being started, or started again after a crash. In safe mode: will run after a normal start                   |
| `active`             | The desired version serves                                                                                   |
| `version-pending`    | Another version still serves: the desired one is being started, or could not be, and then `failure` says why |
| `draining`           | Off, and finishing its calls                                                                                 |
| `failed`             | On, but out of service. `failure` says why                                                                   |

`stopped` is gone, because no code stays loaded. `restartRequired` remains, and is true only where a restart is the only way: in safe mode, and in
declarative mode after a plugin has failed for good.

### Searches, cursors, references and caches

The providers and their versions are replaced in one step, and a search reads them once when it begins.

| What                                                  | After a change                                                                                                                                                                                                                               |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Running search                                        | Keeps its providers and versions. After an update its calls go to the old version until the five seconds end, then `PROVIDER_STOPPED` and `partial`. After disabling or removal they are refused at once                                     |
| New search                                            | Uses the new set. A disabled plugin is no longer part of it, so the search is not `partial`. Nor is one that was enabled and has never run. One that has failed in service stays part of it, with `PROVIDER_STOPPED`, and makes it `partial` |
| Cursor                                                | Bound to providers, versions, digests and configuration: `CURSOR_MISMATCH` if one changed, valid again if the same set returns                                                                                                               |
| Release reference                                     | Bound to ID, version and digests. `VERSION_MISMATCH` after an update, `UNKNOWN_PROVIDER` while disabled, valid again after the same content returns                                                                                          |
| Cached pages, health results, calls that others share | Not used after a change. Every activation has a number that is part of the key. A process that was started again after a crash keeps it                                                                                                      |
| `context.cache`                                       | Below ID, version and digests. Kept for the same content                                                                                                                                                                                     |
| Cooldown and rate limits                              | Belong to the source and stay. **A change of the plugin does not get around a refusal**                                                                                                                                                      |

### Start and shutdown

- Wrong digests, manifests and configurations stop the start in every mode, as before. Nothing has run by then. One exception: in managed mode the
  configuration of a plugin for another SDK is not checked, because it never runs, and its settings may be those of the version that is to replace it.
- **In managed mode the server starts without an enabled plugin that is for another SDK or whose code fails to start.** The owner decided this. It holds for a module that
  throws, one that is no provider or another one than its manifest says, one that is not ready in time, and a process that ends before it is ready. The plugin is `failed`
  with a reason, searches are `partial`, and everything else works, also if it was the only plugin. The operator repairs it in the web UI, without safe mode or a restart.
- The code of a plugin for another SDK is never run. No other version takes the place of one that fails, and nothing is disabled, removed or written: selection and lockfile stay as
  they are, and the next start tries again.
- If a manifest for another SDK cannot be read by this server at all, its plugin is `failed` as well, but searches are not `partial`: nobody can tell which ones it would take part in.
- **In manual and declarative mode both stop the start, as before.** There nobody can act in the running server, and a deployment should notice. The processes that have started
  already are ended first, and in declarative mode the store is not changed (ADR 024).
- **This replaces an earlier decision,** which let such a plugin stop the start in managed mode, too, so that the three modes agree and a missing plugin is noticed at once. In
  practice an upgrade to a server with another SDK then ended in a loop of restarts, and took along the web UI in which the plugin could have been disabled.
- Check next startup and the checks before a restore and a migration agree with the start: they do not refuse a managed plugin for another SDK. The first names it.
- Up to four plugins start at once.
- Safe mode starts no process.
- Shutdown gives calls the same five seconds, then ends every process. If the server is killed, the kernel does it.

### Manual and declarative mode

Plugins run in processes, too, and are started again after a crash. Files are read only at the start of the server; nothing is watched. **A restart
is still needed** for changes of the YAML file (configuration and priority of a plugin included), of the declaration, of the allowlist and files in manual mode, of
variables and secrets, to leave safe mode, and for a new version of the server.

## Alternatives

- **Worker threads.** See above.
- **Enabling new plugins in the server process, and the rest later.** Would have to be thrown away, and would leave the case that matters most, a bad update, to a restart.
- **One process for all plugins.** Less memory, but a crash or an update of one interrupts all.
- **A process for each call.** The cleanest state, but every search would pay for the start and import of each plugin.
- **The permission model of Node.js** (`--permission`). Would keep honest code away from files, but not from sockets in every supported version, and Node.js itself does
  not call it a sandbox. Plugins that use built-in modules would break. Possible later as an opt-in.
- **Another user, a namespace or a container for each plugin.** Real isolation. Needs privileges that the container does not have and must not get.
- **For [the secrets](#what-the-image-adds): only the mode of Node.js.** Leaves the variables of `tini` and the debugger, and each of them is enough to read all secrets.
- **For the secrets: `prctl(PR_SET_DUMPABLE)` in the server.** Has the same effect outside the image, too, but Node.js does not offer it. It would need a native module.
- **For the secrets: deleting the variables after reading them.** `/proc` goes on showing what a process was started with, and they stay in memory.
- **For the secrets: `NODE_OPTIONS` for the debugger.** One place instead of three, but an operator who sets this variable for something else would turn it off unnoticed.
- **`child_process.fork` with its IPC.** See [the protocol](#the-protocol).
- **Taking back the stored state if a start fails.** See [the lifecycle](#the-lifecycle).

## Consequences

- Each plugin takes memory of its own, and time for messages. [Benchmarks](../benchmarks.md#plugin-processes) has the figures. The memory of the container has to fit the number of enabled plugins.
- `process.memoryUsage()` and the metrics of the server do not include the plugins. They have metrics of their own (ADR 028).
- What a plugin returns has to be JSON, as the SDK always demanded, and bytes only where the contract has them. Anything else is `INVALID_OUTPUT`.
- State in the memory of a plugin is lost when its process is started again. The SDK never promised it.
- In the image, `SIGUSR1` no longer opens a debugger, and a tool of the same user cannot trace the server. Root on the host still can.
- Plugins that print to the console are no longer seen. `context.logger` is the way.
- On systems other than Linux, which are for development only, an endless loop can outlive a server that was killed.

## What it supersedes

| ADR | Point                                                                                                                                                                        |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 010 | "Plugins run in the server process", and the import in it. Format, verification and `data:` URL stay                                                                         |
| 013 | That synchronous loops, detached work and memory of a plugin affect the server, that processes are deferred, and that a stopped slot is final                                |
| 016 | That files of a running version have to stay until the next start: the code is in memory. A process that is started again reads the installed files, and verifies them again |
| 022 | That new code runs only after a restart, that a disabled plugin cannot return, and the states                                                                                |
| 023 | The texts on restarts, `stopped`, and what `restartRequired` means                                                                                                           |
| 024 | That code could remain loaded after a failed declaration. The order, register and then commit, stays                                                                         |
| 026 | That a managed plugin which is for another SDK or fails needs safe mode. That stays for wrong files, manifests and configurations                                            |
| 034 | That a server with an enabled managed plugin for the SDK before does not start                                                                                               |
