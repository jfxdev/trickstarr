# Runbook

What to do when something happens. The commands stand for the ones you start Trickstarr with; with more Compose
files or another project name, use those.

```sh
alias dc='docker compose -f docker/compose.yaml'
```

Look first: `dc ps`, `dc logs --since 10m trickstarr`, and the page _Diagnostics_. [What to look at](observability.md#what-to-look-at)
translates metrics into causes. Every JSON error has a `requestId`, which is in the log lines that belong to it.

## It does not start

The last line of the log has the reason in `code` and `issues`.

| Code or sign                           | What to do                                                                         |
| -------------------------------------- | ---------------------------------------------------------------------------------- |
| `CONFIG_INVALID`                       | `issues` names each setting. Nothing is ignored, so correct the file or variable   |
| `PLUGINS_INVALID`, `PROVIDERS_INVALID` | [Start in safe mode](#a-plugin-keeps-it-from-starting)                             |
| `PROVIDERS_INVALID`, `requires SDK`    | A manual or declared plugin is for another SDK: [update it](#when-the-sdk-changes) |
| `STORE_BUSY`                           | Another container uses the volume. Stop that one                                   |
| `STORE_UNSUPPORTED`                    | `/data` must be on a local Linux file system                                       |
| `the browser could not be started`     | It runs, but without Chromium: [Sandbox](container.md#sandbox)                     |

## A plugin does not run

Sign: the state `failed` under _Plugins_, or `trickstarr_plugin_process_up` is 0. Searches are `partial`, and other plugins go on.
[The reason](plugin-management.md#when-a-plugin-does-not-run) is next to it. Try again, install another version, go back to the former one or disable it. No restart is needed.

In managed mode, Trickstarr also starts without a plugin that is for another SDK or whose code fails. The log names it with `plugin could not be started`.

## A plugin keeps it from starting

Wrong files, manifests or settings do that. In manual and declarative mode it is also a plugin for another SDK, or whose code fails. `issues` in the log names the plugin.

1. Set `TRICKSTARR_SAFE_MODE=true` and run `dc up -d --wait`. No plugin is loaded.
2. In the web UI under _Plugins_, disable the plugin or go back to its former version. In declarative mode, correct the declaration
   instead.
3. _Check next startup_ must say that it passed. It checks files and manifests, but does not run plugins.
4. Remove the variable, and run `dc up -d --wait` again.

[Safe mode](plugin-management.md#safe-mode) has the details.

## A source has changed

Sign: `PARSE_FAILED` or `INVALID_OUTPUT` for one provider, while others work. The cache may answer for a while.

1. Under _Diagnostics_, probe the health and run a test search. `TIMEOUT` or `UNAVAILABLE` mean that the source is not reachable. That is
   something else, and mostly passes.
2. Look for a new version of the plugin, and [update](plugin-management.md). Otherwise disable it and tell its maintainer. Do not
   attach pages of the source that contain anything private.

## A source refuses

Sign: health `rate-limited` or `blocked`. **Do not restart:** the cooldown would be forgotten, and the source asked again too early.

- `rate-limited`: wait. If it returns, lower `scraper.requestsPerSecond`, or search less.
- `blocked`: the source asks for a challenge or denies access. Open it yourself, and find out whether you may still use it this
  way. Trickstarr does not get around it. _Reset circuit_ does not either.

## Too much load, memory or time

- `503 OVERLOADED` and growing `trickstarr_queue_refused_total`: too many searches at once. Clients should come back
  after `Retry-After`.
- The container is at its memory limit: usually a page in Chromium. It is ended, and the next search starts a new browser. If it
  happens often, set `scraper.browserContexts: 1`, or disable the provider.
- Always slow: compare with the [benchmarks](benchmarks.md). A slow source or its rate limit is more likely than the CPU.

## Redis has failed

Nothing to do for searches. `trickstarr_shared_cache_unavailable_total` grows, and it connects again by itself. If Redis hangs, searches
take half a second longer: restart it, or take it out as [described](container.md#redis).

## A secret has leaked

1. If a plugin may be the cause, take it out **before** you write new secrets: it would read those as well. Plugins have the rights of the
   server, so assume that it knew both. In managed mode, start in safe mode and disable or remove it. Otherwise take it out of the declaration
   or the allowlist.
2. Write new secrets, both if you are not sure which. With `docker/.env`, run `dc up -d --wait`: **`restart` alone keeps the old
   ones.** With [files](container.md#secrets-in-files), run `dc restart trickstarr`: there it is `up` that changes nothing.
3. Sign in with the new password. Sessions have ended, and links and release IDs are invalid.
4. Give the new API key to every application. Because GUIDs depend on it, they see all releases as new.

## Upgrade

1. Read the notes of the release and the [compatibility matrix](adr/008-compatibility.md#compatibility-matrix).
2. Keep the image that is running, under a name of its own:

   ```sh
   docker tag "$(docker inspect --format '{{.Image}}' "$(dc ps -q trickstarr)")" trickstarr:before-upgrade
   ```

3. Start the present version in safe mode, [download a backup](plugin-management.md#back-up-and-restore) and note the versions of your plugins. Keep a
   copy of `docker/.env` and the configuration as well: the backup has neither. With Gardarr, also export the [presets](gardarr.md#register-presets).
4. Start the new version in safe mode. _Check next startup_ says whether your plugins fit. If it asks for a migration of the
   lockfile, do it there. The old one is kept.
5. Leave safe mode, and run a test search.

### When the SDK changes

The notes of a release name its SDK. If the [matrix](adr/008-compatibility.md#compatibility-matrix) has another row for it, as for 0.3
after 0.2, **get a new version of every plugin before you upgrade the server.** Nothing is adapted, and a plugin for another SDK never runs:

- **In managed mode** the server starts without it. It is `failed` with `SDK_INCOMPATIBLE`, and searches are `partial`, unless this server cannot
  read its manifest at all. The status of the plugin and _Check next startup_ name it in any case.
- **In declarative and manual mode** the server does not start. It ends with `PROVIDERS_INVALID`, and `issues` names each such plugin and the
  SDK that it requires. No plugin has run then, and nothing was changed.

The former server refuses a plugin that is only for the new SDK, just as the new server refuses the old one. So:

- **Managed mode:** after the upgrade, install the new version of each plugin under _Plugins_, select it with _Update_, and disable what has
  none. If no search should be `partial` meanwhile, do it in step 4, in safe mode: _Check next startup_ names what is left. Only a plugin
  whose range has both SDKs can be updated before.
- **Declarative mode:** put the new pins into the declaration and start the new image with it, in one step and without safe mode. _Check next
  startup_ cannot say anything about archives that are not installed yet. Take out a plugin without a new version:
  `enabled: false` is not enough to have the declaration accepted.
- **Manual mode:** keep the former plugin files, because no backup has them and you need them to go back. Then replace files and allowlist
  entries together with the image. Every plugin in the allowlist is checked, also a disabled one.

If you have upgraded already and the server does not start, correct the declaration or the files, or go back.

**The configuration** has `version: 1`. If a later server wants another one, it refuses to start and says so, before it has changed
anything.

## Go back to the former version

1. Put back the configuration and `docker/.env` from before the upgrade. In declarative mode this has to come first, because a backup is only
   accepted if it fits the declaration. In manual mode, put back the former plugin files as well.
2. If you migrated the lockfile since, the former version may refuse it. So restore the backup from before the upgrade, with
   the newer version in safe mode.
3. Start the former image, `TRICKSTARR_IMAGE=trickstarr:before-upgrade`, in safe mode. If you updated plugins for another SDK, roll
   them back here or restore the backup here: the newer version refuses the old ones. _Check next startup_ must pass and name no plugin.
4. Leave safe mode, and run a test search. IDs, links and cursors of the newer version may be answered with an error. Search again.

**A plugin alone:** in managed mode, _Roll back_, without a restart. In declarative mode, put its former version back into the declaration, and in
manual mode its former files and allowlist entry, and restart.

## Restore on a new machine

You need two things, because **the backup from the web UI contains only plugins:** that file, and your own copy of the configuration,
`docker/.env` or the files with the secrets, and in declarative or manual mode the bundles or plugin files.

1. Put the configuration and the secrets in place, with the same mode for plugins.
2. In manual mode, put the plugin files in place, start, and go on with step 5. Steps 3 and 4 are for the other two modes.
3. Start the same version with an empty volume and `TRICKSTARR_SAFE_MODE=true`.
4. Restore the backup under _Plugins_, check the next startup, and leave safe mode.
5. In every mode, if you use Gardarr: import the [presets](gardarr.md#register-presets) that you have exported.

With the same API key, applications recognize their releases. Cache and sessions are not kept.
