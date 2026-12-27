[← Back to the README](../README.md)

# Settings, updates and ports

In TrueNAS, `docker compose` commands stand for the buttons of the app.

## Folders and settings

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

## Access from outside

The application speaks plain HTTP and is meant for the local network and a VPN such as Tailscale. Do not forward port `30253` on the router. Players only need the ports of the Minecraft servers.

If you want to open it to the internet, put a reverse proxy with HTTPS in front of it, for example Caddy, Nginx or Traefik. The proxy has to:

- pass on the original `Host` header and WebSocket connections,
- set `X-Forwarded-Proto` and `X-Forwarded-For`.

Then set `TRUST_PROXY` to the address of the proxy as the application sees it, for example `TRUST_PROXY=172.18.0.5`. Several addresses and ranges are separated by commas. Without it all visitors look like one, and a few wrong passwords from a stranger would lock the sign-in for everybody. Never list addresses that visitors can have themselves, because they could then pretend to be anybody.

## Updating

**Settings → Application** says when a new version is out. Download it when nobody plays, because all servers save their worlds, stop, and the ones that were running start again:

```sh
docker compose pull
docker compose up -d
```

In TrueNAS use **Update** or **Pull image** of the app.

To stay on one version, write it in the compose file instead of `latest`, for example `ghcr.io/lucieneth/unlucky-hosting:0.1.0`. The same way you can go back to the previous version. Make a copy of the `data` volume before a bigger jump.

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
