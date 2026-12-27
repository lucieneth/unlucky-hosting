# Unlucky Hosting

A simple manager for Minecraft Java servers on a home server. Every server is a card with one main button. Friends get an account that can control only their own server.

It runs in one Docker container on Linux, Windows, macOS or TrueNAS, without the Docker socket and without special rights.

- [Install](#install): [Linux](#docker-on-linux), [Windows and macOS](#windows-and-macos), [TrueNAS](#truenas)
- [Access from outside](#access-from-outside)
- [Moving from Crafty](#moving-from-crafty)
- [Updating](#updating)
- [Sleeping servers](#sleeping-servers)
- [Mods and plugins](#mods-and-plugins)
- [Backups](#backups)
- [Ports](#ports)
- [When something goes wrong](#when-something-goes-wrong)
- [Development](#development)

## Install

You need Docker and at least 4 GB of memory. The image works on 64-bit Intel, AMD and ARM processors. Java and the server software are downloaded by the application when they are needed.

### Docker on Linux

```sh
mkdir unlucky-hosting && cd unlucky-hosting
curl -fO https://raw.githubusercontent.com/lucieneth/unlucky-hosting/main/compose.yaml
docker compose up -d
docker compose logs
```

The log shows a one-time code:

```text
[web] No account exists yet. Open the application and create the first admin with this one-time code:
```

Open `http://<address of the machine>:30253`, enter the code and create your account. A restart prints a new code until the first account exists.

| Where | What is in it |
| --- | --- |
| `servers` | One folder for every Minecraft server |
| `backups` | Backups. Best on another disk, change the path in the compose file |
| volume `data` | Database, Java, caches and temporary files. Keep it a volume, not a folder of Windows or macOS |

Settings go into a file named `.env` next to `compose.yaml`. All of them are optional:

```sh
TZ=Europe/Prague
MC_PORTS=25565-25587
# The user that owns the folders, see the command `id`
PUID=1000
PGID=1000
```

### Windows and macOS

Install [Docker Desktop](https://docs.docker.com/desktop/) and start it. Download [compose.yaml](compose.yaml) into an empty folder, open a terminal in that folder and run `docker compose up -d`, then `docker compose logs` for the one-time code. The application is at http://localhost:30253. Servers run only while Docker Desktop runs and the computer is awake.

### TrueNAS

1. Open **Apps → Discover Apps → Custom App → Install via YAML**.
2. Name it `unlucky-hosting` and paste [deploy/truenas-compose.yaml](deploy/truenas-compose.yaml). Replace `POOL` with the name of your pool.
3. Save. The one-time code is in **Apps → unlucky-hosting → Workloads → Logs**.

In the rest of this page, `docker compose` commands stand for the buttons of the app in TrueNAS.

### Access from outside

The application speaks plain HTTP and is meant for the local network and a VPN such as Tailscale. Do not forward port `30253` on the router. Players only need the ports of the Minecraft servers.

If you want to open it to the internet, put a reverse proxy with HTTPS in front of it, for example Caddy, Nginx or Traefik. The proxy has to:

- pass on the original `Host` header and WebSocket connections,
- set `X-Forwarded-Proto` and `X-Forwarded-For`.

Then set `TRUST_PROXY` to the address of the proxy as the application sees it, for example `TRUST_PROXY=172.18.0.5`. Several addresses and ranges are separated by commas. Without it all visitors look like one, and a few wrong passwords from a stranger would lock the sign-in for everybody. Never list addresses that visitors can have themselves, because they could then pretend to be anybody.

## Moving from Crafty

Crafty and this application cannot use the same ports at the same time. Try the application on other ports first, then switch in one go. Nothing here changes the folders of Crafty, so you can always go back.

**Try it first**

1. Use other [ports](#ports), for example `25600-25622`.
2. Stop one server in Crafty and copy its folder, see the command below. Start it in Crafty again.
3. In the application choose **New server → Import existing folder**. It recognizes the software, version, Java and port. Check the memory, because Crafty often keeps it only in its own database.
4. Start it, stop it, make a backup and restore it.

**Switch**

1. Write down for every server in Crafty its memory, port and planned restarts.
2. Stop all servers in Crafty and wait until they are really stopped. Then stop the Crafty app.
3. Delete the trial copy in the application. Copy every server folder again, so that you have the latest worlds:

   ```sh
   sudo cp -a "/path/to/crafty/servers/<id of the server>" servers/SMP
   sudo chown -R 1000:1000 servers/SMP
   ```

   The name of the folder stays with the server and is part of its address in the application. Use letters, digits, dots, dashes and underscores.
4. Change the ports back to `25565-25587`.
5. Import the folders one by one. Start with the servers whose port has to stay the same because of DNS. When a port is already taken, the import offers a free one.
6. Add the planned restarts in the **Schedules** tab of each server. Players are warned 5 minutes and 1 minute before.
7. Create accounts for your friends in **Settings → Users**.

Keep the Crafty app stopped and its folders in place until you are sure that everything works. If Crafty starts with the system, turn that off, otherwise both would fight for the ports.

## Addresses in Cloudflare

When your domain is in Cloudflare, the application can keep the DNS records of the servers. Open **Settings → Addresses** and follow the steps there. The API token needs the permissions **Zone, DNS, Edit** and **Zone, Zone, Read** for that one domain.

- Every server uses the public, private or Tailscale IP address of this machine. The public one is checked every 5 minutes. You type the other two, because the container cannot see them.
- New servers get an address by themselves. For a server you already have, turn it on in its **Settings → Network**.
- Players do not need to type the port. An `SRV` record tells Minecraft which one to use.
- A record that you made yourself is never changed. If it has the name a server should get, delete it in Cloudflare or choose another name.
- With the public address, the port still has to be forwarded in your router.

## Updating

**Settings → Application** says when a new version is out. Download it when nobody plays, because all servers save their worlds, stop, and the ones that were running start again:

```sh
docker compose pull
docker compose up -d
```

In TrueNAS use **Update** or **Pull image** of the app.

To stay on one version, write it in the compose file instead of `latest`, for example `ghcr.io/lucieneth/unlucky-hosting:0.1.0`. The same way you can go back to the previous version. Make a copy of the `data` volume before a bigger jump.

## Sleeping servers

A server where nobody has played for 10 minutes turns off and frees its memory. It still shows up in the server list of Minecraft, and joining it turns it on again. Refreshing the list does not. The time and who can wake it up are in **Settings → Performance** of the server.

- **Minecraft 1.20.5 and newer:** players click **Join** once, wait, and are let in when the server is ready. For that the application sets `accepts-transfers=true` in `server.properties`.
- **Older Minecraft:** players get a message with the expected time and join again.
- By default only players on the whitelist can wake it up, or without a whitelist those who have played there before. Banned players never can.
- A sleeping server stays asleep when the container restarts, and a planned restart does not wake it up.

## Mods and plugins

The **Mods** or **Plugins** tab recognizes files from Modrinth, for Paper and Purpur also from Hangar. The rest is marked **Manual** and is not updated.

New servers look for updates every day at 5:00 and only say how many there are. Nothing is installed by itself. **Update all** keeps the old files, and **Undo update** brings them back.

## Files

Managers and admins see the **Files** tab on every server. It creates, edits, uploads, renames, moves, copies and deletes files in the folder of that server.

- **Archives:** pack anything into a ZIP, or unpack a `.zip`, `.tar.gz` or `.tgz`. Unpacking never replaces existing files unless you tick it. A folder downloads as a ZIP.
- **Editor:** opens text files up to 2 MB and shows mistakes in JSON. It warns you when the file changed on the disk in the meantime.
- **Whole folders:** pack them into a ZIP first, upload it and unpack it here.

Deleted files do not go to a trash. Only a backup can bring them back.

## Backups

Backups are made with [restic](https://restic.readthedocs.io/) into one repository in the folder `backups`. It has no password, so losing the database of the application never means losing the backups. Anyone who can read that folder can read the worlds and the database of the application, which has names, permissions, history and hashed passwords in it.

By default every server is backed up at 4:00 and the last 7 daily and 4 weekly backups are kept. All of it happens in one window so that the hard drives can sleep for the rest of the day.

Every server can have its own times and limit in its **Backups** tab. The limit is either the 7 daily and 4 weekly backups, or a number of the newest ones. With several backups a day choose a number, because the daily rule keeps only the last one of each day. The limit counts automatic backups only. Extra ones are removed after the next automatic backup.

The application backs up its own database in the same window: accounts, permissions, schedules, ports, settings of servers and addresses. It happens after the automatic backups whenever a server or a setting has changed, and the last 7 daily and 4 weekly copies are kept. At least one server has to have automatic backups turned on. The Cloudflare token, signed in devices and invite links are left out, because the backups have no password.

### Restoring without the application

This works even when the application is gone. Run it in the folder with `compose.yaml`, or on any computer with a copy of the backup folder. In TrueNAS go to the folder of the app first and add `sudo`.

List the backups. The column **Tags** shows the server and the reason:

```sh
docker run --rm --user 1000:1000 \
  -v "$PWD/backups:/backups:ro" \
  restic/restic:0.20.0 --insecure-no-password --no-lock --no-cache -r /backups snapshots
```

Restore one into a new empty folder. Replace `SNAPSHOT` with the ID from the list, or with `latest --tag server:SMP` for the newest backup of the server `SMP`:

```sh
docker run --rm --user 1000:1000 \
  -v "$PWD/backups:/backups:ro" -v "$PWD/servers:/servers" \
  restic/restic:0.20.0 --insecure-no-password --no-lock --no-cache -r /backups restore SNAPSHOT --target /servers/SMP-restored
```

The folder is complete, with the server software and its libraries. Import it with **New server → Import existing folder**, or start it with Java directly.

### Restoring the application itself

This brings back accounts, permissions, schedules, ports and settings, for example after a disk was replaced.

1. When the application is gone, install it again by [the steps above](#install) up to its first start. An account is not needed.
2. Restore the folders of the servers as described above, each under its old name.
3. Stop the application with `docker compose stop` and wait until it is stopped.
4. Restore the newest copy of the database and put it in place of the current one. The current one stays in the folder `old-database`. In TrueNAS write the path of the folder `data` instead of `unlucky-hosting_data`:

```sh
docker run --rm --user 1000:1000 \
  -v "$PWD/backups:/backups:ro" -v unlucky-hosting_data:/data \
  restic/restic:0.20.0 --insecure-no-password --no-lock --no-cache -r /backups restore latest --tag app:database --target /data/restored-database
docker run --rm --user 1000:1000 -v unlucky-hosting_data:/data -w /data --entrypoint sh restic/restic:0.20.0 -c \
  'test -s restored-database/db.sqlite && mkdir old-database && find . -maxdepth 1 -name "db.sqlite*" -exec mv {} old-database/ \; && mv restored-database/db.sqlite db.sqlite'
```

5. Run `docker compose start` and sign in with your old password. Everybody has to sign in again.
6. If you use Cloudflare, enter the token again in **Settings → Addresses → Replace token**.

When everything works, the folders `old-database` and `restored-database` in `data` can be deleted.

### Removing old manual backups

Manual backups and the final backups of deleted servers are never removed automatically. Remove one with its ID from the list. Do it outside the backup window:

```sh
docker run --rm --user 1000:1000 \
  -v "$PWD/backups:/backups" \
  restic/restic:0.20.0 --insecure-no-password --no-cache -r /backups forget SNAPSHOT --prune
```

### Starting again with an empty backup folder

When the backup folder is suddenly empty, the application refuses to use it. Most of the time it means that the disk is not connected. If you really want to start again, for example after replacing the disk, run this. In TrueNAS open **Workloads → Shell** and run only the part from `node`:

```sh
docker compose exec --user 1000:1000 unlucky-hosting \
  node -e "require('better-sqlite3')('/data/db.sqlite').prepare('DELETE FROM kv WHERE key = ?').run('backupRepository')"
```

The next backup creates a new repository.

## Ports

Only ports listed in the compose file can be reached from outside. To change the range, write for example `MC_PORTS=25600-25622` into the file `.env` and run `docker compose up -d`.

In TrueNAS edit the app and set the same range in all three places: `ports` for TCP, `ports` for UDP and `MC_PORT_RANGE`. Both sides of the mapping have to be equal, for example `'25565-25587:25565-25587/tcp'`.

**Settings → Ports** shows which ports are taken and by whom. A port used by another application on the machine can be blocked there, so that no server gets it.

## When something goes wrong

- **The application does not open.** Look at the log with `docker compose logs`, in TrueNAS in **Workloads → Logs**.
- **The log says that a folder cannot be written to.** Give it to the user from the message with `sudo chown -R 1000:1000 servers backups`, or set `PUID` and `PGID` to its owner.
- **You forgot the password of an admin.** Another admin can create a new invite link in **Settings → Users**.
- **A backup failed.** The card of the server says so. The reason is in the **Backups** tab.

When the app stops, every server gets up to 180 seconds to save its world. Keep `stop_grace_period` in the compose file. Shutting down the whole machine can allow less time, so stop the application first when you plan to turn it off.

## Development

You need Node.js 24 and git. It works on Windows and Linux. Never point it at real servers.

```sh
npm ci
npm run dev -- --fake
```

Open http://localhost:5173. The one-time code for the first account is in the terminal. With `--fake`, servers run as a small Node program that behaves like a Minecraft server, so neither Java nor the internet is needed. Everything is stored in `.dev`.

| Command | What it does |
| --- | --- |
| `npm run typecheck` | Checks types |
| `npm run test:unit` | Unit tests |
| `npm run test:integration` | The whole server side with the fake Minecraft server |
| `npm run test:e2e` | Main paths in a browser, on a desktop and on a phone |
| `npm run build` | Production build into `dist` |
| `npm run openapi` | Writes the description of the API |

```text
src/
  supervisor/   Runs the Minecraft servers. Does not depend on the web in any way
  server/       API, permissions, schedules, backups, downloads
  web/          The React application
  shared/       Types and zod schemas
deploy/         Start script of the image and files for TrueNAS
tests/
  fake-server/  The stand-in for a Minecraft server
```

Two processes run in the container. The supervisor owns the Minecraft servers and starts the web process. When the web process crashes or gets updated, the servers do not notice.

Two rules keep updates safe:

- Raise `PROTOCOL_VERSION` whenever the supervisor and the web process would no longer understand each other.
- Only add tables and columns to the database. After a failed update the previous version runs with the newer database.

**Releasing a version.** Raise `version` in `package.json`, merge it into `main` and push a tag with the same number, for example `v0.2.0`. GitHub then runs the tests, publishes the image for both processors and creates the release that the application tells people about.

Running from git with updates by a button is described in [docs/truenas-git.md](docs/truenas-git.md).

## License

[AGPL-3.0](LICENSE). You may use, change and share it. Whoever lets others use a changed version, even only over the network, has to offer them its source code: point `SOURCE_URL` in `src/shared/source.ts` to it.

---

Not an official Minecraft product. Not approved by or associated with Mojang or Microsoft. By starting a Minecraft server you agree to the [Minecraft EULA](https://www.minecraft.net/eula).
