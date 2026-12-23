import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { detectFolder } from '../../src/server/detect.ts';
import { tempDir } from '../helpers.ts';
import { makeZip } from '../zip.ts';

let temp: ReturnType<typeof tempDir>;
beforeEach(() => (temp = tempDir()));
afterEach(() => temp.remove());

const write = (file: string, content: string | Buffer) => {
  mkdirSync(path.dirname(path.join(temp.dir, file)), { recursive: true });
  writeFileSync(path.join(temp.dir, file), content);
};
const manifest = (mainClass: string, more = '') => ({ name: 'META-INF/MANIFEST.MF', content: `Manifest-Version: 1.0\r\nMain-Class: ${mainClass}\r\n${more}` });
const version = (id: string, java: number) => ({ name: 'version.json', content: JSON.stringify({ id, java_version: java }) });

test('Fabric from the server launcher with a Crafty-like folder', async () => {
  const install = { name: 'install.properties', content: 'fabric-loader-version=0.19.5\ngame-version=26.4.1\n' };
  write('fabric-server.jar', makeZip([manifest('net.fabricmc.installer.ServerLauncher'), install]));
  write('server.properties', 'server-port=25500\n');
  write('eula.txt', '#comment\neula=true\n');
  write('start.sh', '#!/bin/sh\nexec java -Xms2G -Xmx6G -XX:+UseG1GC -jar fabric-server.jar nogui\n');
  expect(await detectFolder(temp.dir)).toMatchObject({
    software: 'fabric', mcVersion: '26.4.1', loaderVersion: '0.19.5', launch: { kind: 'jar', jar: 'fabric-server.jar' },
    java: 25, memoryMb: 6144, memorySource: 'file', jvmArgs: '-XX:+UseG1GC', port: 25500, eulaAccepted: true,
  });
});

test('vanilla, Paper and Purpur', async () => {
  write('server.jar', makeZip([manifest('net.minecraft.bundler.Main'), version('1.21.1', 21)]));
  expect(await detectFolder(temp.dir)).toMatchObject({ software: 'vanilla', mcVersion: '1.21.1', java: 21, memoryMb: 4096, memorySource: 'default', eulaAccepted: false });
  write('server.jar', makeZip([manifest('io.papermc.paperclip.Main'), version('1.21.11', 21)]));
  expect(await detectFolder(temp.dir)).toMatchObject({ software: 'paper', mcVersion: '1.21.11' });
  const versions = { name: 'META-INF/versions.list', content: 'abc\tpurpur-1.21.11.jar\tversions/1.21.11/purpur-1.21.11.jar' };
  write('server.jar', makeZip([manifest('io.papermc.paperclip.Main'), version('1.21.11', 21), versions]));
  expect(await detectFolder(temp.dir)).toMatchObject({ software: 'purpur', mcVersion: '1.21.11' });
});

test('NeoForge starts from its argument file and keeps memory in user_jvm_args.txt', async () => {
  const args = 'libraries/net/neoforged/neoforge/21.1.200/unix_args.txt';
  write(args, '-p libraries\n--launchTarget neoforgeserver\n--fml.neoForgeVersion 21.1.200\n--fml.mcVersion 1.21.1\n');
  write('libraries/net/neoforged/neoforge/21.1.90/unix_args.txt', '--fml.mcVersion 1.21.1\n');
  write('user_jvm_args.txt', '# comment\n-Xmx8G\n-XX:+UseZGC\n');
  write('run.sh', `java @user_jvm_args.txt @${args} "$@"\n`);
  expect(await detectFolder(temp.dir)).toMatchObject({
    software: 'neoforge', mcVersion: '1.21.1', loaderVersion: '21.1.200', launch: { kind: 'args', argsFile: args }, java: 21, memoryMb: 8192, jvmArgs: '-XX:+UseZGC',
  });
});

test('Forge 1.20.1 starts from its argument file', async () => {
  write('libraries/net/minecraftforge/forge/1.20.1-47.4.10/unix_args.txt', '--fml.mcVersion 1.20.1\n');
  expect(await detectFolder(temp.dir)).toMatchObject({ software: 'forge', mcVersion: '1.20.1', loaderVersion: '47.4.10', java: 17 });
});

test('an unknown jar is offered, broken files do not stop the import', async () => {
  write('strange.jar', 'this is not a zip');
  write('server.properties', '');
  const info = await detectFolder(temp.dir);
  expect(info).toMatchObject({ software: 'unknown', mcVersion: null, launch: null, jars: ['strange.jar'], port: null });
  expect(info.warnings.length).toBeGreaterThan(0);
});
