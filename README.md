# Unlucky Hosting

A simple manager for Minecraft Java servers on a home server. Every server is a card with one main button. Friends get an account that can control only their own server.

It runs in one container on TrueNAS, without a custom image, without the Docker socket and without special rights.

- [Install on TrueNAS](#install-on-truenas)
- [Moving from Crafty](#moving-from-crafty)
- [Updating](#updating)
- [Sleeping servers](#sleeping-servers)
- [Mods and plugins](#mods-and-plugins)
- [Backups](#backups)
- [Ports](#ports)
- [When something goes wrong](#when-something-goes-wrong)
- [Development](#development)

## Install on TrueNAS

Run the commands in **System → Shell**. They expect the pools `SSDs` and `HDDs`. When yours have other names, change them here and in the compose file.

### 1. Create the folders

```sh
sudo mkdir -p /mnt/SSDs/apps/unlucky-hosting/app
sudo mkdir -p /mnt/SSDs/apps/unlucky-hosting/data
sudo mkdir -p /mnt/SSDs/apps/unlucky-hosting/servers
sudo mkdir -p /mnt/SSDs/apps/unlucky-hosting/deploy-key
sudo mkdir -p /mnt/HDDs/apps/unlucky-hosting-backups
```

| Folder | What is in it |
| --- | --- |
| `app` | The source code from GitHub |
| `data` | Database, Java, built versions of the application, caches and temporary files |
| `servers` | One folder for every Minecraft server |
| `deploy-key` | The key that may read this private repository |
| `unlucky-hosting-backups` | Backups. The only folder on the hard drives, so that they can sleep |

### 2. Create the deploy key

```sh
cd /mnt/SSDs/apps/unlucky-hosting/deploy-key
sudo ssh-keygen -t ed25519 -N '' -C unlucky-hosting -f id_ed25519
ssh-keyscan -t ed25519 github.com | sudo tee known_hosts
ssh-keygen -lf known_hosts
```

The last command has to print `SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU`. It is [the fingerprint GitHub publishes](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints). If it differs, stop here.

Print the public half of the key:

```sh
sudo cat id_ed25519.pub
```

Add it on GitHub in the repository under **Settings → Deploy keys → Add deploy key**. Leave **Allow write access** off.

### 3. Set the owner

The container runs as user `1000:1000`, so everything has to belong to it. SSH refuses a key that others can read.

```sh
sudo chown -R 1000:1000 /mnt/SSDs/apps/unlucky-hosting /mnt/HDDs/apps/unlucky-hosting-backups
sudo chmod 700 /mnt/SSDs/apps/unlucky-hosting/deploy-key
sudo chmod 600 /mnt/SSDs/apps/unlucky-hosting/deploy-key/id_ed25519
```

### 4. Start the application

1. Open **Apps → Discover Apps → Custom App → Install via YAML**.
2. Name it `unlucky-hosting` and paste [deploy/truenas-compose.yaml](deploy/truenas-compose.yaml).
3. If Crafty still runs, use other ports for now, see [Moving from Crafty](#moving-from-crafty).
4. Save. The first start downloads and builds the application, which takes a few minutes.

Open the log of the container in **Apps → unlucky-hosting → Workloads → Logs**. When it is ready, it shows a one-time code:

```text
[web] No account exists yet. Open the application and create the first admin with this one-time code:
```

Open `http://<address of the NAS>:30253`, enter the code and create your account. A restart prints a new code until the first account exists.

The application speaks plain HTTP and is meant for the local network and Tailscale. Do not forward port `30253` on the router.

## Moving from Crafty

Crafty and this application cannot use the same ports at the same time. Try the application on other ports first, then switch in one go. Nothing here changes the folders of Crafty, so you can always go back.

**Try it first**

1. In the compose file use a different range in all three places, for example `25600-25622`: twice in `ports` and once in `MC_PORT_RANGE`.
2. Stop one server in Crafty and copy its folder, see the command below. Start it in Crafty again.
3. In the application choose **New server → Import existing folder**. It recognizes the software, version, Java and port. Check the memory, because Crafty often keeps it only in its own database.
4. Start it, stop it, make a backup and restore it.

**Switch**

1. Write down for every server in Crafty its memory, port and planned restarts.
2. Stop all servers in Crafty and wait until they are really stopped. Then stop the Crafty app.
3. Delete the trial copy in the application. Copy every server folder again, so that you have the latest worlds:

   ```sh
   sudo cp -a "/path/to/crafty/servers/<id of the server>" /mnt/SSDs/apps/unlucky-hosting/servers/SMP
   sudo chown -R 1000:1000 /mnt/SSDs/apps/unlucky-hosting/servers/SMP
   ```

   The name of the folder stays with the server and is part of its address in the application. Use letters, digits, dots, dashes and underscores.
4. Change the ports in the compose file back to `25565-25587` in all three places and save.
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

**Settings → Application** shows the current version, the new one and what changed. **Update** builds the new version next to the current one, tries it out and only then switches. Minecraft servers keep running. If the new version does not build or start, the current one stays.

A restart of the container starts the last confirmed version. It never updates by itself.

Sometimes the page says that the rest of the update waits for a restart of the container. That happens when the part that watches over the servers changed. Restart the app in TrueNAS when nobody plays. Servers save their worlds, stop, and the ones that were running start again.

**Going back to the previous version.** The file `current-release` has the current version on the first line and the previous one on the second. Swap them and restart the app:

```sh
cd /mnt/SSDs/apps/unlucky-hosting/data
sudo sh -c '(sed -n 2p current-release; sed -n 1p current-release) > current-release.new'
sudo chown 1000:1000 current-release.new
sudo mv current-release.new current-release
```

**A newer Node.js.** After changing `image` in the compose file to another major version, delete the built versions, because they contain parts made for the old one. The next start builds the current version again:

```sh
sudo rm -r /mnt/SSDs/apps/unlucky-hosting/data/releases
```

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

Backups are made with [restic](https://restic.readthedocs.io/) into one repository in `/mnt/HDDs/apps/unlucky-hosting-backups`. It has no password, so losing the database of the application never means losing the backups. Anyone who can read that folder can read the worlds and the database of the application, which has names, permissions, history and hashed passwords in it.

By default every server is backed up at 4:00 and the last 7 daily and 4 weekly backups are kept. All of it happens in one window so that the hard drives can sleep for the rest of the day.

Every server can have its own times and limit in its **Backups** tab. The limit is either the 7 daily and 4 weekly backups, or a number of the newest ones. With several backups a day choose a number, because the daily rule keeps only the last one of each day. The limit counts automatic backups only. Extra ones are removed after the next automatic backup.

The application backs up its own database in the same window: accounts, permissions, schedules, ports, settings of servers and addresses. It happens after the automatic backups whenever a server or a setting has changed, and the last 7 daily and 4 weekly copies are kept. At least one server has to have automatic backups turned on. The Cloudflare token, signed in devices and invite links are left out, because the backups have no password.

### Restoring without the application

This works even when the application is gone. Run it on the NAS, or on any computer with restic and a copy of the backup folder.

List the backups. The column **Tags** shows the server and the reason:

```sh
sudo docker run --rm --user 1000:1000 \
  -v /mnt/HDDs/apps/unlucky-hosting-backups:/backups:ro \
  restic/restic:0.20.0 --insecure-no-password --no-lock --no-cache -r /backups snapshots
```

Restore one into a new empty folder. Replace `SNAPSHOT` with the ID from the list, or with `latest --tag server:SMP` for the newest backup of the server `SMP`:

```sh
sudo mkdir -p /mnt/SSDs/apps/unlucky-hosting/servers/SMP-restored
sudo chown 1000:1000 /mnt/SSDs/apps/unlucky-hosting/servers/SMP-restored
sudo docker run --rm --user 1000:1000 \
  -v /mnt/HDDs/apps/unlucky-hosting-backups:/backups:ro \
  -v /mnt/SSDs/apps/unlucky-hosting/servers/SMP-restored:/restored \
  restic/restic:0.20.0 --insecure-no-password --no-lock --no-cache -r /backups restore SNAPSHOT --target /restored
```

The folder is complete, with the server software and its libraries. Import it with **New server → Import existing folder**, or start it with Java directly.

### Restoring the application itself

This brings back accounts, permissions, schedules, ports and settings, for example after the SSD was replaced.

1. When the application is gone, install it again by [the steps above](#install-on-truenas) up to its first start. An account is not needed.
2. Restore the folders of the servers as described above, each under its old name.
3. **Stop** the app in TrueNAS and wait until it is stopped.
4. Restore the newest copy of the database and put it in place of the current one. The current one stays in the folder `old-database`:

```sh
cd /mnt/SSDs/apps/unlucky-hosting/data
sudo mkdir restored-database old-database
sudo chown 1000:1000 restored-database
sudo docker run --rm --user 1000:1000 \
  -v /mnt/HDDs/apps/unlucky-hosting-backups:/backups:ro \
  -v /mnt/SSDs/apps/unlucky-hosting/data/restored-database:/restored \
  restic/restic:0.20.0 --insecure-no-password --no-lock --no-cache -r /backups restore latest --tag app:database --target /restored
sudo test -s restored-database/db.sqlite \
  && sudo find . -maxdepth 1 -name 'db.sqlite*' -exec mv {} old-database/ \; \
  && sudo mv restored-database/db.sqlite db.sqlite
```

5. Start the app and sign in with your old password. Everybody has to sign in again.
6. If you use Cloudflare, enter the token again in **Settings → Addresses → Replace token**.

When everything works, delete `old-database` and `restored-database`.

### Removing old manual backups

Manual backups and the final backups of deleted servers are never removed automatically. Remove one with its ID from the list. Do it outside the backup window:

```sh
sudo docker run --rm --user 1000:1000 \
  -v /mnt/HDDs/apps/unlucky-hosting-backups:/backups \
  restic/restic:0.20.0 --insecure-no-password --no-cache -r /backups forget SNAPSHOT --prune
```

### Starting again with an empty backup folder

When the backup folder is suddenly empty, the application refuses to use it. Most of the time it means that the disk is not connected. If you really want to start again, for example after replacing the disk, open **Apps → unlucky-hosting → Workloads → Shell** and run:

```sh
cd /data/releases/$(head -n 1 /data/current-release)
node -e "require('better-sqlite3')('/data/db.sqlite').prepare('DELETE FROM kv WHERE key = ?').run('backupRepository')"
```

The next backup creates a new repository.

## Ports

Only ports listed in the compose file can be reached from outside. To change the range, edit the app in TrueNAS and set the same range in all three places: `ports` for TCP, `ports` for UDP and `MC_PORT_RANGE`. Both sides of the mapping have to be equal, for example `'25565-25587:25565-25587/tcp'`.

**Settings → Ports** shows which ports are taken and by whom. A port used by another application on the NAS can be blocked there, so that no server gets it.

## When something goes wrong

- **The application does not open.** Look at the log in **Apps → unlucky-hosting → Workloads → Logs**.
- **`Permission denied (publickey)` in the log.** The deploy key is not added on GitHub, or it does not belong to `1000:1000` with mode `600`.
- **You forgot the password of an admin.** Another admin can create a new invite link in **Settings → Users**.
- **A backup failed.** The card of the server says so. The reason is in the **Backups** tab.

When the app stops, every server gets up to 180 seconds to save its world. Keep `stop_grace_period` in the compose file. Shutting down the whole NAS can allow less time, so stop the app first when you plan to turn the NAS off.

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
deploy/         Compose file and start script for TrueNAS
tests/
  fake-server/  The stand-in for a Minecraft server
```

Two processes run in the container. The supervisor owns the Minecraft servers and starts the web process. When the web process crashes or gets updated, the servers do not notice.

Two rules keep updates safe:

- Raise `PROTOCOL_VERSION` whenever the supervisor and the web process would no longer understand each other.
- Only add tables and columns to the database. After a failed update the previous version runs with the newer database.
