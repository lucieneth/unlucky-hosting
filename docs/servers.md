[← Back to the README](../README.md)

# Sleeping servers, mods, files and addresses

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

## Addresses in Cloudflare

When your domain is in Cloudflare, the application can keep the DNS records of the servers. Open **Settings → Addresses** and follow the steps there. The API token needs the permissions **Zone, DNS, Edit** and **Zone, Zone, Read** for that one domain.

- Every server uses the public, private or Tailscale IP address of this machine. The public one is checked every 5 minutes. You type the other two, because the container cannot see them.
- New servers get an address by themselves. For a server you already have, turn it on in its **Settings → Network**.
- Players do not need to type the port. An `SRV` record tells Minecraft which one to use.
- A record that you made yourself is never changed. If it has the name a server should get, delete it in Cloudflare or choose another name.
- With the public address, the port still has to be forwarded in your router.
