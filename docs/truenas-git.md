# Running from git on TrueNAS

This way the application downloads its source code, builds it on the NAS and updates itself with a button, without stopping Minecraft servers. It is more work to set up, and it offers every change on the `main` branch, not only released versions. Most people want [the Docker image](../README.md#truenas) instead.

Run the commands in **System → Shell**. They expect the pools `SSDs` and `HDDs`. When yours have other names, change them here and in the compose file.

## 1. Create the folders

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

## 2. Create the deploy key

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

## 3. Set the owner

The container runs as user `1000:1000`, so everything has to belong to it. SSH refuses a key that others can read.

```sh
sudo chown -R 1000:1000 /mnt/SSDs/apps/unlucky-hosting /mnt/HDDs/apps/unlucky-hosting-backups
sudo chmod 700 /mnt/SSDs/apps/unlucky-hosting/deploy-key
sudo chmod 600 /mnt/SSDs/apps/unlucky-hosting/deploy-key/id_ed25519
```

## 4. Start the application

1. Open **Apps → Discover Apps → Custom App → Install via YAML**.
2. Name it `unlucky-hosting` and paste [deploy/truenas-git-compose.yaml](../deploy/truenas-git-compose.yaml).
3. If Crafty still runs, use other ports for now, see [Moving from Crafty](../README.md#moving-from-crafty).
4. Save. The first start downloads and builds the application, which takes a few minutes.

Open the log of the container in **Apps → unlucky-hosting → Workloads → Logs**. When it is ready, it shows a one-time code:

```text
[web] No account exists yet. Open the application and create the first admin with this one-time code:
```

Open `http://<address of the NAS>:30253`, enter the code and create your account. A restart prints a new code until the first account exists.

The application speaks plain HTTP and is meant for the local network and Tailscale. Do not forward port `30253` on the router.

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

## Moving to the Docker image

The image uses the same three folders. Stop the app when nobody plays, make a copy of `data`, and replace the compose file with [deploy/truenas-compose.yaml](../deploy/truenas-compose.yaml) with your own paths, ports and time zone. The folders `app` and `deploy-key` are then no longer needed, and neither is `data/releases`.

## When something goes wrong

- **`Permission denied (publickey)` in the log.** The deploy key is not added on GitHub, or it does not belong to `1000:1000` with mode `600`.
- **Starting again with an empty backup folder.** Run `cd /data/releases/$(head -n 1 /data/current-release)` first, then the `node` command from [the README](../README.md#starting-again-with-an-empty-backup-folder).
