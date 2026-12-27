<div align="center">

<img src=".github/assets/logo-wordmark.png" alt="Unlucky Hosting" width="560">

**A simple manager for Minecraft Java servers on your own machine.**

Every server is a card with one main button. Friends get an account for just their server.<br>
One Docker container on Linux, Windows, macOS or TrueNAS.

[![Release](https://img.shields.io/github/v/release/lucieneth/unlucky-hosting?style=for-the-badge&label=release&color=ec4899)](https://github.com/lucieneth/unlucky-hosting/releases/latest)
![Status](https://img.shields.io/badge/status-early%20version-8b5cf6?style=for-the-badge)
![Docker](https://img.shields.io/badge/docker-amd64%20%7C%20arm64-38bdf8?style=for-the-badge&logo=docker&logoColor=white)
![TypeScript](https://img.shields.io/badge/typescript-node%2024-f97316?style=for-the-badge&logo=typescript&logoColor=white)
[![License](https://img.shields.io/badge/license-AGPL--3.0-22c55e?style=for-the-badge)](LICENSE)

<img src=".github/assets/home.jpg" alt="The list of servers: two are running, one is sleeping and one is stopped" width="100%">

</div>

---

## What is this?

Unlucky Hosting runs your Minecraft servers at home and gives them a clean web page. Pick Vanilla, Paper, Fabric or another kind of server, press one button, and the application downloads the server and the right Java for it.

It is made for a group of friends, not for a hosting company. It needs neither the Docker socket nor special rights, and your worlds stay in ordinary folders that you can take anywhere.

## Install

You need Docker and at least 4 GB of memory. The image works on 64-bit Intel, AMD and ARM processors.

> [!WARNING]
> This is an early version. Keep a copy of worlds you care about somewhere else too. If something breaks, please [open an issue](https://github.com/lucieneth/unlucky-hosting/issues).

### Docker on Linux

```sh
mkdir unlucky-hosting && cd unlucky-hosting
curl -fO https://raw.githubusercontent.com/lucieneth/unlucky-hosting/main/compose.yaml
docker compose up -d
docker compose logs
```

The log shows a one-time code. Open `http://<address of the machine>:30253`, enter the code and create your account. A restart prints a new code until the first account exists.

### Windows and macOS

1. Install [Docker Desktop](https://docs.docker.com/desktop/) and start it.
2. Download [compose.yaml](compose.yaml) into an empty folder and open a terminal there.
3. Run `docker compose up -d`, then `docker compose logs` for the one-time code.
4. Open http://localhost:30253.

Servers run only while Docker Desktop runs and the computer is awake.

### TrueNAS

1. Open **Apps → Discover Apps → Custom App → Install via YAML**.
2. Name it `unlucky-hosting` and paste [deploy/truenas-compose.yaml](deploy/truenas-compose.yaml). Replace `POOL` with the name of your pool.
3. Save. The one-time code is in **Apps → unlucky-hosting → Workloads → Logs**.

> [!IMPORTANT]
> The application speaks plain HTTP and is meant for your local network or a VPN. Do not forward port `30253` on the router, players only need the ports of the Minecraft servers. To open it to the internet, read [Access from outside](docs/running.md#access-from-outside) first.

## Screenshots

<table>
  <tr>
    <td width="50%"><img src=".github/assets/console.jpg" alt="Live console of a server"></td>
    <td width="50%"><img src=".github/assets/mods.jpg" alt="List of installed mods with one update"></td>
  </tr>
  <tr>
    <td align="center"><b>Console</b>: live log, search and commands</td>
    <td align="center"><b>Mods</b>: updates from Modrinth and Hangar</td>
  </tr>
  <tr>
    <td width="50%"><img src=".github/assets/backups.jpg" alt="Automatic backups and their times"></td>
    <td width="50%"><img src=".github/assets/players.jpg" alt="Online players, whitelist and operators"></td>
  </tr>
  <tr>
    <td align="center"><b>Backups</b>: planned, manual and easy to restore</td>
    <td align="center"><b>Players</b>: whitelist, operators and bans</td>
  </tr>
  <tr>
    <td width="50%"><img src=".github/assets/schedules.jpg" alt="Planned restarts, backups and commands"></td>
    <td width="50%"><img src=".github/assets/phone.jpg" alt="The application on a phone"></td>
  </tr>
  <tr>
    <td align="center"><b>Schedules</b>: restarts, backups and commands</td>
    <td align="center"><b>Phone</b>: the same application on a small screen</td>
  </tr>
</table>

## Highlights

- **Servers sleep when nobody plays.** An empty server turns off and frees its memory. It stays in the server list of Minecraft, and joining wakes it up.
- **Friends manage only what you give them.** Invite them with a link and choose which servers they may control.
- **Backups you can open without the application.** They are ordinary [restic](https://restic.readthedocs.io/) backups, and the database of the application is backed up too.
- **Bring the servers you already have.** Copy a folder in, and the import recognizes its software, version, Java and port.
- **The web can fail, the game goes on.** Minecraft servers run in a process of their own, so a crash of the web page does not touch them.

## Features

<details open>
<summary><b>🎮 Servers</b></summary>

| Feature | What it does |
| --- | --- |
| New server | Downloads the server software and the right Java |
| Import | Takes over an existing folder, for example [from Crafty](docs/crafty.md) |
| Sleeping | Turns an empty server off and wakes it when somebody joins |
| Console | Live log, older logs, search and commands |
| Resources | Processor, memory, disk space and uptime |

</details>

<details>
<summary><b>🧩 Mods, plugins and files</b></summary>

| Feature | What it does |
| --- | --- |
| Catalogue | Finds mods and plugins on Modrinth, plugins also on Hangar, that fit your server |
| Updates | Shows what is new. **Undo update** brings the old files back |
| Files | Edit, upload, move, zip and unpack files of the server |

</details>

<details>
<summary><b>💾 Backups and schedules</b></summary>

| Feature | What it does |
| --- | --- |
| Automatic backups | Own times and limit for every server |
| Restore | Only the world, or the whole server |
| Schedules | Restarts with a warning for players, backups and commands |

</details>

<details>
<summary><b>👥 People and network</b></summary>

| Feature | What it does |
| --- | --- |
| Accounts | Invite links and permissions for each server |
| History | Who did what and when |
| Ports | Shows which ports are taken and by whom |
| Addresses | Keeps the DNS records of your servers in Cloudflare |

</details>

## Updating

**Settings → Application** says when a new version is out. Download it when nobody plays, because all servers save their worlds, stop, and the ones that were running start again:

```sh
docker compose pull
docker compose up -d
```

In TrueNAS use **Update** or **Pull image** of the app. How to stay on one version or go back is in [the guide](docs/running.md#updating).

## Guides

| Guide | What is in it |
| --- | --- |
| [Settings, updates and ports](docs/running.md) | Folders and settings, [reverse proxy](docs/running.md#access-from-outside), [changing the ports](docs/running.md#ports), [when something goes wrong](docs/running.md#when-something-goes-wrong) |
| [Sleeping servers, mods, files and addresses](docs/servers.md) | How the features behave in detail, [Cloudflare](docs/servers.md#addresses-in-cloudflare) |
| [Backups](docs/backups.md) | [Restoring without the application](docs/backups.md#restoring-without-the-application), [starting again with an empty backup folder](docs/backups.md#starting-again-with-an-empty-backup-folder) |
| [Moving from Crafty](docs/crafty.md) | Try it next to Crafty, then switch |
| [TrueNAS from git](docs/truenas-git.md) | For changing the code yourself, with updates by a button |

## Building from source

You need Node.js 24 and git.

```sh
git clone https://github.com/lucieneth/unlucky-hosting.git
cd unlucky-hosting
npm ci
npm run dev -- --fake
```

Open http://localhost:5173. With `--fake`, small stand-ins run instead of real Minecraft servers. Tests, the structure of the code and releasing are in [docs/development.md](docs/development.md).

## Credits

- **[Lucien](https://github.com/lucieneth)**: author and maintainer
- **[Claude](https://claude.com/claude-code)**: pair programmer

## Feedback

Found a bug or have an idea? [Open an issue](https://github.com/lucieneth/unlucky-hosting/issues). Report security problems privately, see [SECURITY.md](SECURITY.md).

---

<div align="center">
<sub>

Licensed under [AGPL-3.0](LICENSE). Whoever lets others use a changed version, even only over the network, has to offer them its source code: point `SOURCE_URL` in `src/shared/source.ts` to it.

Not an official Minecraft product. Not approved by or associated with Mojang or Microsoft.<br>
By starting a Minecraft server you agree to the [Minecraft EULA](https://www.minecraft.net/eula).

</sub>
</div>
