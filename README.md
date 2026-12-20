# MCAddon Studio

Convert, merge, extract, edit and release Minecraft Bedrock resource packs (RP) and behavior packs (BP) as `.mcaddon` files. The app is one static `index.html`. It runs in the browser, needs no build step, and uploads nothing.

| File | What it does |
| --- | --- |
| `index.html` | The whole app. Loads `JSZip 3.10.1` and `qrcodejs 1.0.0` from cdnjs. |
| `.github/workflows/release-mcaddon.yml` | On a `v*` tag: strips junk, validates manifests, builds the `.mcaddon`, publishes a GitHub Release, pings Discord. |
| `worker.js` | Optional Cloudflare Worker that keeps your Discord webhook URL secret. |

## 1. Publish the app on GitHub Pages

1. Put `index.html` in the root of a repository (or a `docs/` folder).
2. Open **Settings → Pages**. Under **Build and deployment**, choose **Deploy from a branch**, pick your branch and the `/ (root)` (or `/docs`) folder, then save.
3. After a minute the app is live at `https://<user>.github.io/<repo>/`.

You can also open `index.html` straight from disk. Fonts and the two libraries need an internet connection.

First launch asks for a display name (email is optional). This creates a local profile with a random ID in `localStorage`. There is no account and no password. Presets and build history belong to that profile ID.

Right after the first sign-in the **Setup wizard** opens: Step 1 Discord, Step 2 GitHub, Step 3 your first preset. It has **Back**, **Next**, **Skip** and a progress bar. Skip a step to leave its settings alone. You can run it again any time from **Setup → Setup wizard**. On later visits a quick-launch dialog offers **Resume last used**, **Pick a saved preset** or **Start fresh**, with a switch to always load the last preset automatically.

## 2. Releases with GitHub Actions

### Repository layout

```
index.html
worker.js
README.md
.github/workflows/release-mcaddon.yml
resource_pack/   manifest.json, pack_icon.png, textures/ ...
behavior_pack/   manifest.json, pack_icon.png, entities/ ...
```

Any folder that holds a `manifest.json` is treated as a pack, so the folder names are up to you. To be explicit, set `PACK_ROOTS` at the top of the workflow, for example `resource_pack, behavior_pack`.

### Cut a release

```
git tag v1.2.0
git push origin v1.2.0
```

(The **Release** tab in the app prints these commands for your tag template.)

The workflow then:

1. Strips junk: `.DS_Store`, `Thumbs.db`, `.git*`, `__MACOSX`, `*.psd`, `*.aseprite`, `*.bak`, `*.tmp`, `desktop.ini`, plus anything in `EXTRA_EXCLUDE`.
2. Validates every `manifest.json` (`format_version`, header, modules, UUID format, UUIDs unique across the whole add-on). Problems show as annotations on the run and stop the release. Comments and trailing commas only warn.
3. Builds the file named by `FILE_TEMPLATE` (default `{name}-v{version}.mcaddon`, for example `my-addon-v1.2.0.mcaddon`) with one folder per pack.
4. Creates the release (or updates it if the tag already has one) and attaches the file. Tags containing `-`, like `v1.2.0-beta.1`, become pre-releases.
5. Posts to Discord when a webhook secret exists.

Set `STRICT_VERSION_MATCH: 'true'` in the workflow to fail when a pack's `header.version` differs from the tag.

### Make the app's links match the workflow

The app builds download links as `https://github.com/<owner>/<repo>/releases/download/<tag>/<file>`. For them to point at the real asset:

- Tag template in the app: `v{version}` (the default). Pushing `v1.2.0` then matches.
- Filename template in the app: `{name}-v{version}.mcaddon` (the default). Set `FILE_TEMPLATE` in the workflow to the same text. `.mcaddon` is added if you leave it off, and never doubled.
- Add-on name: set `ADDON_NAME` in the workflow to the same text as the app's add-on name. Empty means the repository name. Spaces become underscores in both places.
- The app's `{version}` is the behavior pack's version (or the resource pack's if there is no behavior pack). The workflow uses the same rule for the file name and the Discord message. Tokens for `FILE_TEMPLATE`: `{name}`, `{version}`, `{tag}`, `{date}`.

A link only works once the workflow has finished for that tag.

### Secrets and variables

Open **Settings → Secrets and variables → Actions**.

| Kind | Name | Needed | Purpose |
| --- | --- | --- | --- |
| Secret | `DISCORD_WEBHOOK_URL` | for Discord | Success messages |
| Secret | `DISCORD_FAILURE_WEBHOOK_URL` | no | Failure messages. Falls back to the success webhook |
| Secret | `DISCORD_ROLE_ID` | no | Role to ping (numeric ID) |
| Variable | `DISCORD_BOT_NAME` | no | Display name, default `MCAddon Studio` |
| Variable | `DISCORD_BOT_AVATAR` | no | `https://` image URL |
| Variable | `DISCORD_PING_ROUTING` | no | `both` (default), `success`, `failed`, `none` |

With no webhook secret the Discord step is skipped. If Discord rejects the message the step warns and the release still stands. The `.mcaddon` is attached to the message when it is 10 MB or smaller. A larger file is left out and the message carries the release link and a size note.

If your organization forces read-only workflow tokens, allow write access under **Settings → Actions → General → Workflow permissions**.

## 3. Cloudflare Worker proxy (optional)

A webhook URL typed into the app sits in the browser's `localStorage` where anyone using that browser can read it. The Worker keeps the URL on the server side. The app sends the message to the Worker, and the Worker forwards it to Discord.

### Deploy from the dashboard

1. In Cloudflare, open **Workers & Pages → Create → Create Worker**, then **Edit code**.
2. Replace the code with the contents of `worker.js` and **Deploy**.
3. Open the Worker's **Settings → Variables and Secrets** and add:
   - `DISCORD_WEBHOOK_URL` as a **Secret**
   - `DISCORD_FAILURE_WEBHOOK_URL` as a **Secret** (optional)
   - `ALLOWED_ORIGIN` as a **Text** variable. Use your Pages origin, such as `https://<user>.github.io`, with no path. Several origins can be comma separated. `*` allows any site.
   - `MAX_FILE_BYTES` as a **Text** variable (optional, default `10485760`)
4. Copy the Worker URL (`https://<name>.<account>.workers.dev`).

### Or deploy with Wrangler

```toml
# wrangler.toml
name = "mcaddon-discord"
main = "worker.js"
compatibility_date = "2024-11-01"

[vars]
ALLOWED_ORIGIN = "https://<user>.github.io"
```

```
npx wrangler secret put DISCORD_WEBHOOK_URL
npx wrangler secret put DISCORD_FAILURE_WEBHOOK_URL
npx wrangler deploy
```

### Use it in the app

On the **Discord** tab, paste the Worker URL into **Proxy URL**. When it is set, the webhook fields are ignored. Use **Send test message** to check it. A `GET` on the Worker URL returns a small health response.

What the Worker accepts: `POST multipart/form-data` with `payload_json`, `files[0]` (`pack_icon.png`, PNG up to 2 MB), `files[1]` (`.mcaddon` up to 10 MB) and `target` (`primary` or `failure`). It rebuilds the message from an allow-list: only one or a few numeric role pings are kept, and `@everyone`, `@here` and user pings are never sent. `ALLOWED_ORIGIN` limits browsers, but it is not a login. Anyone who learns the Worker URL can post through it from a script. If that matters, add a Cloudflare rate-limiting rule for the Worker.

## 4. Using the app

| Tab | What you do there |
| --- | --- |
| **Build** | Drop RP and BP `.zip`, `.mcpack`, `.mcaddon` files or folders. A `.mcaddon` is split into its packs and each lands in the right column by its manifest. The smart excluder shows every file it leaves out and the bytes saved. **Quality checks** report stripped wrapper folders (`MyPack/MyPack/manifest.json` becomes `MyPack/manifest.json`), duplicate or case-conflicting names (`Sword.png` vs `sword.png`), `pack_icon.png` size (with a one-click or build-time resize to 256×256), and a compressed vs uncompressed size estimate. Build, then download, open the QR card, post to Discord, or split the result into `.mcpack` files. **Rebuild last** (or `Ctrl+Enter` anywhere) runs the build again with the current packs and settings. Each build records filename, version, size, duration, time, excluded files and savings, and status. |
| **Create** | Scaffold a blank resource pack, behavior pack or a linked pair with valid manifests (`format_version` 2, fresh v4 UUIDs for every header and module, editable name, description, version and `min_engine_version`). The behavior pack's `dependencies` point at the resource pack automatically. Optional starter `pack_icon.png` (256×256 pixel art), optional Script API module with a stub `scripts/main.js` and an `@minecraft/server` dependency. Pick folders with checkboxes or the **Select all**, **Minimal**, **Entity starter** buttons. Empty folders get a `.gitkeep`. Output: load straight into the Converter, download `.mcpack` or `.zip` per pack, or download one combined `.mcaddon`. |
| **Extract** | Split any `.mcaddon` (including one made of nested `.mcpack` files), or the last build, into one `.mcpack` per pack. |
| **Manifest** | Edit `manifest.json` with a live check (syntax, `format_version`, header, modules, `min_engine_version`, `subpacks`, duplicate UUIDs across all loaded packs). **Auto-Fix & Generate UUIDs** removes comments and trailing commas, replaces missing, invalid and duplicate UUIDs with v4 ones, and fills in required fields. **Link BP → RP** adds the resource pack to the behavior pack's `dependencies` with its `header.uuid` and `version`. You can also rename, replace `pack_icon.png` and bump `+Major`, `+Minor`, `+Patch`. Every change gets a line diff in the log. |
| **Discord** | Webhooks, proxy, bot name and avatar, accent color (or automatic green and red), role mention, ping routing, and a live preview that follows every field. |
| **Release** | Repo, tag template and filename template with a live asset URL, release page link, QR card, and the `git tag` commands. |
| **History** | Builds for the current profile, newest first. Search by file name, version, pack or error, and filter by **Success** or **Failed**. Delete single entries, reopen the QR card, and diff any two successful builds: size change, files added, removed and changed, and pack version and UUID changes. |
| **Setup** | Profile, consent for showing your name in Discord embeds, startup behavior, the setup wizard, presets (save, load, update, rename, delete, **export and import as `.json`**), and the switched-off OAuth and Drive hooks. |

Template tokens: `{name}`, `{version}`, `{tag}` (file template only), `{date}` (`YYYYMMDD`), `{build}`. Default tag template `v{version}`, default filename template `{name}-v{version}.mcaddon`.

### Presets and startup

A preset stores the Discord and proxy settings, bot look, role and routing, repo, templates, add-on name and excluder rules. **Export** writes presets to `mcaddon-presets-YYYYMMDD.json` as a backup. Webhook URLs are left out unless you tick the box in the export dialog, so treat a file that includes them like a password. **Import** accepts those files, renames duplicates (`Name (imported)`), and removes any value that fails the same checks as the forms (bad webhook, proxy, avatar, role ID, repo, accent color). After sign-in, a quick-launch dialog offers **Resume last used**, **Pick a saved preset** and **Start fresh**. The switch **Always load last used automatically** (header and Setup, stored as `autoLoadLastPreset`) skips the dialog. The header shows a **modified** badge when the screen differs from the loaded preset, with **Revert** and **Update preset**.

### Where data lives

Everything is in this browser's `localStorage`, under keys starting with `mcas.`: the profile, presets, last-used preset, auto-load flag, wizard-seen flag and build history, all per profile ID. Presets contain whatever webhook URLs you typed, unencrypted. Use the Worker for anything shared. Setup has **Clear build history** and **Delete profile and all local data**.

History keeps the latest 60 builds. File lists for the diff are kept for the latest six. Built files are not stored, so **Download locally** is available for the most recent build of the current session only.

## Notes and limits

- **Pack sizes:** files are read into memory, so very large packs (hundreds of MB) depend on the browser. JSZip cannot write archives over 4 GB.
- **Folder drops:** dropping or choosing a folder works in Chromium, Firefox and Safari on desktop. Mobile browsers usually only support archives.
- **Discord from the browser:** direct posting needs Discord to accept the browser's request. If you see a network error, use the Worker proxy. The app shows a reminder whenever a raw webhook URL is set without a proxy.
- **Rebuild last:** pack files are not kept between visits, so after a reload add the packs again before rebuilding.
- **Size estimate:** the compressed figure is a guess from file types. The real size is shown after the build.
- **Pinned CDN files:** versions are pinned in `index.html`. For extra safety add `integrity` hashes from cdnjs to the two `<script>` tags.
- **Reserved hooks:** the OAuth and Drive fields in Setup are disabled placeholders. Nothing reads or sends them.
