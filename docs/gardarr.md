# Send to Gardarr

With [Gardarr](https://github.com/jfxdev/gardarr) in the configuration, the web UI can hand the magnet link of a release to one of its
nodes. Without it, nothing of this page exists in your installation. [ADR 041](adr/041-gardarr-integration.md) has the reasons for how it works.

Trickstarr still downloads nothing. It sends one magnet link when you ask for it, and never on its own.

## Before you start

**The token that this needs can also delete torrents and their files in Gardarr.** Gardarr has no token that can only add.

**Every plugin that you have installed can read this token.** Plugins are trusted code and not sandboxed. Trickstarr does not hand the token to them, but
it cannot stop code that runs as the same user from looking for it. Use this only if you would trust all your plugins with your torrents.

You also need HTTPS for Gardarr, with a certificate that is publicly trusted and a host name with a dot. It was built and tested against what Gardarr 1.5.0 answers.

## Set it up

1. **Create a token** in Gardarr with the scope `write`, only for Trickstarr, so that you can revoke it by itself.
2. **Name Gardarr** in the [configuration file](configuration.md#the-file):

   ```yaml
   version: 1
   gardarr:
     url: https://gardarr.lan.example/
     # Only if the name leads to a private address:
     privateAddresses: [192.168.1.30]
   ```

   | Key                | Meaning                                                                                                                 |
   | ------------------ | ----------------------------------------------------------------------------------------------------------------------- |
   | `url`              | HTTPS, with a host name that has a dot. No path, IP address, user or query. Another port than 443 is allowed            |
   | `privateAddresses` | Up to 8 private addresses, or networks no wider than `/24` (IPv6: `/64`). **List as little as possible.** For this only |

3. **Pass on the token** as the variable `TRICKSTARR_GARDARR_TOKEN`. With Compose, add `TRICKSTARR_GARDARR_TOKEN=…` to `docker/.env`, which only you
   can read (`chmod 600`), and use this as `docker/compose.gardarr.yaml`:

   ```yaml
   services:
     trickstarr:
       environment:
         TRICKSTARR_CONFIG_FILE: /etc/trickstarr/trickstarr.yaml
         TRICKSTARR_GARDARR_TOKEN: ${TRICKSTARR_GARDARR_TOKEN?set it in docker/.env}
       volumes:
         - ./trickstarr.yaml:/etc/trickstarr/trickstarr.yaml:ro
   ```

   This mounts `docker/trickstarr.yaml`. Save the configuration of step 2 there, or name your own file in its place.

   `TRICKSTARR_GARDARR_TOKEN_FILE` names a file instead, [readable for user 10001](container.md#secrets-in-files). Plugins can read such a file as easily
   as the server.

4. **Start it anew with this file,** from the root of the repository. If you use other files, such as `docker/compose.secrets.yaml`, name them here as well:

   ```sh
   docker compose -f docker/compose.yaml -f docker/compose.gardarr.yaml up -d --wait
   ```

   The navigation now has **Presets**.

**To rotate the token,** create a new one, change `docker/.env`, run the command of step 4 again, and revoke the old one. `docker compose restart` would keep the old one. **To turn it off,** remove the section and the token, start anew, and
revoke the token. The presets stay in `/data` until you delete `gardarr-presets*.json`. **Before you go back to a version of Trickstarr
without this feature,** remove the section as well: that version does not know it and would not start.

## Register presets

A preset is what you would otherwise choose each time: node, category, tags and directory. Under **Presets → New preset**:

- **For** decides for which kind of release the preset is offered first.
- Choosing a category fills in its default tags and its preferred node, each only if you have not chosen any. **What you save counts,** also if the category prefers another node.
- Without a directory, Gardarr uses the first one of the category. An own one has to be an absolute path as the node sees it.
- If a node or category disappears from Gardarr, the preset says so and cannot be used until you choose another one.

Presets are in `/data/gardarr-presets.json`. **The [backup of the plugins](plugin-management.md#back-up-and-restore) does not have them:** use **Export**, or copy the
file. **Import** replaces all presets. The file has names, IDs, tags and directories, and no token.

If the page says that presets are read-only, another server uses the same directory, or it is not on a local file system of a Linux machine.
The presets still work, but cannot be changed here.

## Send

1. Open a release under **Discover** and choose **Get the artifact**.
2. Choose **Send to Gardarr**, and a preset. Change what you want for this torrent; the preset stays as it is.
3. **Send.** Trickstarr gets the magnet link from the source once more, checks that it is still the same torrent, and hands it over.

| What you see                                            | Meaning                                                                                                                                                                                   |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **attic has the torrent**                               | It was handed over. **Not everything was applied** means that tags are missing or the category is another one. Correct that in Gardarr; sending again does not                            |
| **attic has this torrent already**                      | Nothing was sent, and its category, tags and directory stay as they are                                                                                                                   |
| **Already on cellar,** or **It may be on another node** | Nothing was sent yet. The other node has it, does not answer, or may still get it from an attempt a moment ago. Decide whether you want a second copy                                     |
| **Nobody knows yet whether it arrived**                 | Gardarr has not confirmed it, but may have it or still add it. **Check again** asks, and sends nothing                                                                                    |
| **It has probably not arrived**                         | The node does not show it, and Trickstarr knows of no attempt in the last minute. After a restart it has forgotten those, and Gardarr may still add it: wait a minute, then send it again |

For a `.torrent` file or a torrent with only a v2 hash there is an explanation in place of the button, because Gardarr could not take it or be asked about it.

## If it does not work

| Code                                            | What to do                                                                                                                      |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `GARDARR_UNAVAILABLE`                           | Gardarr does not answer, its certificate is not trusted, or its name leads to an address that is not in `privateAddresses`      |
| `GARDARR_TOKEN_REFUSED`                         | The token is wrong or was revoked. Trickstarr asks again after five minutes, or after a restart                                 |
| `GARDARR_RATE_LIMITED`                          | Gardarr accepts nothing from this address for 15 minutes, usually after wrong tokens                                            |
| `GARDARR_ANSWER_INVALID`                        | Gardarr answers in a way that this version does not know. Has it been updated?                                                  |
| `GARDARR_NODE_INACTIVE`, `GARDARR_NODE_UNKNOWN` | Look at the node in Gardarr, or choose another one                                                                              |
| `GARDARR_CATEGORY_UNKNOWN`                      | The category was removed or created anew. Choose it again in the preset                                                         |
| `GARDARR_REJECTED`                              | Gardarr has refused the torrent, and nothing was added. Its log says why                                                        |
| `GARDARR_SEND_PENDING`                          | An earlier attempt may still take effect. Check it, or wait for a minute                                                        |
| `ARTIFACT_CHANGED`                              | The source now leads to another torrent than the one you have seen. Resolve the release again                                   |
| `ARTIFACT_NOT_MAGNET`, `MAGNET_UNSUPPORTED`     | The source delivers no magnet link that can be sent                                                                             |
| `PRESETS_CHANGED`                               | Somebody else, or another window, has changed the presets. Close the form: the page loads them again. Then open the preset anew |
| `PRESETS_UNREADABLE`                            | The file is damaged. The page offers the state before the last change, or to start over. The damaged file is kept beside it     |
| `PRESETS_READ_ONLY`                             | See [Register presets](#register-presets), or the disk is full                                                                  |
