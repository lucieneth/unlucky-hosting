[← Back to the README](../README.md)

# Backups

Backups are made with [restic](https://restic.readthedocs.io/) into one repository in the folder `backups`. It has no password, so losing the database of the application never means losing the backups. Anyone who can read that folder can read the worlds and the database of the application, which has names, permissions, history and hashed passwords in it.

By default every server is backed up at 4:00 and the last 7 daily and 4 weekly backups are kept. All of it happens in one window so that the hard drives can sleep for the rest of the day.

Every server can have its own times and limit in its **Backups** tab. The limit is either the 7 daily and 4 weekly backups, or a number of the newest ones. With several backups a day choose a number, because the daily rule keeps only the last one of each day. The limit counts automatic backups only. Extra ones are removed after the next automatic backup.

The application backs up its own database in the same window: accounts, permissions, schedules, ports, settings of servers and addresses. It happens after the automatic backups whenever a server or a setting has changed, and the last 7 daily and 4 weekly copies are kept. At least one server has to have automatic backups turned on. The Cloudflare token, signed in devices and invite links are left out, because the backups have no password.

## Restoring without the application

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

## Restoring the application itself

This brings back accounts, permissions, schedules, ports and settings, for example after a disk was replaced.

1. When the application is gone, install it again by [the steps above](../README.md#install) up to its first start. An account is not needed.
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

## Removing old manual backups

Manual backups and the final backups of deleted servers are never removed automatically. Remove one with its ID from the list. Do it outside the backup window:

```sh
docker run --rm --user 1000:1000 \
  -v "$PWD/backups:/backups" \
  restic/restic:0.20.0 --insecure-no-password --no-cache -r /backups forget SNAPSHOT --prune
```

## Starting again with an empty backup folder

When the backup folder is suddenly empty, the application refuses to use it. Most of the time it means that the disk is not connected. If you really want to start again, for example after replacing the disk, run this. In TrueNAS open **Workloads → Shell** and run only the part from `node`:

```sh
docker compose exec --user 1000:1000 unlucky-hosting \
  node -e "require('better-sqlite3')('/data/db.sqlite').prepare('DELETE FROM kv WHERE key = ?').run('backupRepository')"
```

The next backup creates a new repository.
