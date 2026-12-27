[← Back to the README](../README.md)

# Moving from Crafty

Crafty and this application cannot use the same ports at the same time. Try the application on other ports first, then switch in one go. Nothing here changes the folders of Crafty, so you can always go back.

**Try it first**

1. Use other [ports](running.md#ports), for example `25600-25622`.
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
