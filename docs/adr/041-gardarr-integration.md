# ADR 041: sending magnet links to Gardarr

Status: accepted (requested by the maintainer, without an issue, as an exception to the feature freeze of the MVP). Opens a
second narrow exception in [ADR 006](006-network-security.md), and adds state to `/data` ([ADR 007](007-configuration-and-persistence.md)).

## Context

The operator finds a release here, copies its magnet link, and pastes it into Gardarr, which distributes torrents over
several qBittorrent. There they choose the same node, category, tags and directory again and again.

Trickstarr does not transfer payloads, and this does not change: it hands one magnet link to a service of the operator, who
asks for it each time. What changes is that the server gets a credential with consequences outside itself, connects to a
private address, and keeps something that the operator has entered. Each of these needs limits.

What Gardarr 1.5.0 does matters for the design:

- It has no token that can only add. One of the scope `write` may also change and delete torrents, with their files.
- It takes any text as `magnet_uri`, and qBittorrent also takes addresses and paths.
- `503` when adding proves nothing: the node may be offline, or the torrent was added and its tags failed.
- A torrent that the node has is answered with `was_created: false`, and category and tags of the request are ignored.
- It does not check the category, and qBittorrent creates one that it does not know.
- Five wrong tokens lock an address out for 15 minutes.
- It has no version for its API and promises no compatibility.

## Decision

**One Gardarr, named in the configuration file.** Without the section `gardarr`, there is no client, no route, no page, no
lock and no file, and the server is what it was before.

```yaml
gardarr:
  url: https://gardarr.lan.example/
  privateAddresses: [192.168.1.30]
```

The token is in `TRICKSTARR_GARDARR_TOKEN` or a file that `TRICKSTARR_GARDARR_TOKEN_FILE` names, under the rules of ADR 007.
Without it the server does not start. Gardarr itself is not contacted at the start, and neither readiness nor searches depend on it.

### It belongs to the core

**No plugin takes part.** The SDK, the provider context, the protocol between the processes and the manifest know nothing of
Gardarr. A plugin cannot name a node, category, tag or directory, and cannot cause a request. What it returns from `resolve` is
untrusted data, as it always was.

Client, token and destination are in `infrastructure/gardarr`, the rules in `application/gardarr`. Lint names the few files that may
import them, and a test shows that the rule works. Other tests start a real plugin and look at its environment, open files and context, and
show that the scraper refuses the address of Gardarr.

**There are fixed operations and no others:** list nodes, categories and tags, look for one torrent on one node, and add one.
Each has its method and path in the code. The client has no function for an arbitrary request, and none that sends `PUT` or `DELETE`.

### Only a valid magnet link

The function that sends checks the link itself, right before the request, so no caller can leave the check out:

- It is one text that the [validator for artifacts](015-artifact-resolution.md) reads as a BitTorrent magnet link. An address, a
  path, torrent metadata, an empty text, several links or a link without a valid hash are refused.
- **What is sent is written anew by the server** from what it has read, not what the provider returned.
- It has the v1 info hash that the operator saw. If the source delivers another one, the answer is `ARTIFACT_CHANGED`.
- A link with only a v2 hash is refused as `MAGNET_UNSUPPORTED`, because Gardarr could not be asked about it afterwards.

**The browser never sends a magnet link.** It names the release and the hash, and the server resolves the release again. This costs
a second request to the source, under the same limits as every resolution. The alternatives were a route that takes any link, or keeping links
on the server, which ADR 015 excludes.

A `.torrent` file cannot be sent. Gardarr takes only links, and making one from a file would leave out what a private tracker needs.

### Presets

The operator registers presets beforehand, on a page of their own, and picks one when sending: a name, an optional kind of release, a node, a
category, tags and a directory. Choosing one fills the form, and everything can still be changed for this one torrent.

- **The preset decides about the node,** also if the category in Gardarr prefers another. Suggestions of a category only fill what is
  empty while a preset is written.
- A preset keeps the IDs of node and category, and their names for display. If Gardarr no longer has one of them, the page says so, and nothing can be sent
  with it until the operator chooses again. Nothing takes its place silently.
- The names that are sent come from Gardarr at that moment, because it creates a category for every other spelling.

**They are kept in `gardarr-presets.json`** in the data directory, in every plugin mode, beside the plugin store and apart from it. It has a
`schemaVersion`, at most 50 presets and 256 kB, and no secret.

- **One lock for the directory.** The server takes that of ADR 016 before the plugin store does, and shares it. In manual and in safe mode it also starts
  without the lock, as on macOS or if another server holds it: the presets can then be used and not changed. In managed and declarative mode the plugin
  store needs the lock, and the server ends as before, with `STORE_BUSY` or `STORE_UNSUPPORTED`.
- A change is written beside the file and takes its place in one step. The state before stays as `gardarr-presets.previous.json`.
- Each change names the revision that it is based on. A page that is out of date gets `PRESETS_CHANGED` and overwrites nothing.
- **A file that cannot be read is never replaced by itself.** The page offers the earlier copy or an empty list, and the damaged file is
  put aside. One of a newer version is left alone.
- The backup of ADR 026 is about plugins and does not have them. The page exports and imports them as a file.

### Sending once

**A request to add is never repeated.** Before it, the server asks the chosen node, and then all others:

| Finding                                                                              | Result                                                                                 |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| The chosen node has it                                                               | `already-there`. Nothing is sent or changed                                            |
| Another node has it, could not be asked, or may still get it from an earlier attempt | `needs-confirmation`, with the names of the nodes. The operator may want a second copy |
| Gardarr confirms                                                                     | `sent`, and what it did not apply: missing tags, another category                      |
| A timeout, a lost connection, a `503`, a `200` that makes no sense                   | Asked three times within a few seconds. If it is there, `sent`, otherwise `uncertain`  |
| A refusal: another `4xx`                                                             | An error, and nothing was added                                                        |

- **`uncertain` is a state of its own,** and never shown as a failure, because sending again could be the wrong reaction. For a minute, as long as Gardarr may still be
  at work, another attempt for this torrent and node is refused as `GARDARR_SEND_PENDING`. The page offers to check again instead.
- One torrent is sent at a time, and four may wait. Equal requests at the same time share one result.
- A page that is closed does not interrupt what has begun. **A restart forgets what was uncertain.** The first
  look at the node finds what has arrived by then, and cannot rule out that Gardarr is still adding it.
- **After a refused token the client pauses** for five minutes, and after a `429` for at least 15, so that Trickstarr does not lock its own address out.

### Network and access

- The connection goes through the dialer, TLS and HTTP code of ADR 006, with a policy of its own: the configured host and port, HTTPS with a
  verified certificate, public addresses or those listed in `privateAddresses`. The rules for these are [those of a private registry](032-private-registries.md#private-addresses).
  Loopback, link-local and metadata addresses cannot be opened. Nothing is redirected.
- **The scraper gets none of this.** Its policy is still a constant that accepts public addresses only.
- The routes are in `/ui/api/gardarr`, behind the session and the CSRF token. Neither the API key, nor `/api`, `/admin` or Torznab lead to them.
- Tokens, magnet links, hashes and answers of Gardarr are not logged and not part of errors.

## What the token can do, and who can read it

**The token can also delete torrents and their files, and change settings of Gardarr.** There is no narrower one. Trickstarr has no code
for that, but whoever gets the token does not need Trickstarr.

**A plugin that you install can read it.** Plugins are not sandboxed ([ADR 035](035-plugin-processes.md)). Their processes run as the same user as the server.

| The host prevents                                                                                        | The host does not prevent                                                                          |
| -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| That a plugin gets the token through SDK, context, protocol or environment of its process                | That its code reads the environment or memory of the server's process, or the file with the secret |
| That a plugin causes or influences a request by Trickstarr, other than by the magnet link it returns     | That its code opens a connection to Gardarr by itself, with a token that it has read               |
| That a page, a redirect or an honest provider reaches the private address of Gardarr through the scraper | That its code reads or changes `gardarr-presets.json`                                              |
| That anything but a valid magnet link with the expected hash is sent by Trickstarr                       | That the link of a harmful provider names a harmful torrent under a harmless title                 |

**The maintainer knows this risk and has accepted it,** because the alternative is not to have the integration. Install only plugins that you would trust with your
torrents. To take the token out of reach of all plugins, remove the section, or start in safe mode, and revoke it in Gardarr.

## Alternatives

- **A plugin that sends.** Fits no operation of the SDK, and would give the credential to the least trusted part.
- **The browser talks to Gardarr.** It would need the token in the browser, CORS in Gardarr, and a hole in the content security policy.
- **A link `magnet:` and a program on the computer of the operator.** It works today, and does not choose a node.
- **Prowlarr, Sonarr or Radarr in between.** Serves those who have them. It does not choose a node either.
- **A read token, and adding in the interface of Gardarr.** Saves only the choice, and not the way.
- **A proxy that lets only the five operations through.** This would limit a stolen token. It is up to the operator, who can put one in front of Gardarr without any change here.
- **Presets in the YAML file.** No new state, but a restart for each change, and IDs that nobody can look up while typing.
- **Presets in the browser.** Lost with its profile, different on the phone, and `localStorage` holds preferences only.
- **A database.** One small file does not need it.
- **Sending again after a timeout.** Safe for one node, where Gardarr recognizes the torrent. But it would hide that nobody knows what happened.

## Consequences

- With the section, the server holds the lock of the data directory in manual mode, too. A second server with the same volume runs there with read-only
  presets. In managed and declarative mode it does not start, as before.
- In declarative mode, plugins come from the file and presets from the page. They have different owners, and neither changes the other.
- Safe mode shows and changes presets. It cannot send, because no plugin can resolve a release.
- A certificate has to be one that Node.js trusts. `caFile` can be added if somebody needs it.
- Gardarr can change its API at any time. The client reads what it needs, ignores the rest, and says `GARDARR_ANSWER_INVALID` if something is missing.
- `was_created: false` is taken at its word. A torrent that appears between the look and the request is reported as there before.
- A torrent with both hashes is looked for under both names, as far as they are known. If a source names only the v1 hash, the other one is known only
  from an earlier link, until a restart. A copy on another node can then be missed, and the operator gets a second one without being asked.
  How qBittorrent names it was not checked against a real one.
- A version from before this ADR refuses the section `gardarr` as an unknown key and does not start. Going back to one means taking it out first. The presets stay.
- Trickstarr does not show progress, and does not pause or remove anything. That is what Gardarr is for.
