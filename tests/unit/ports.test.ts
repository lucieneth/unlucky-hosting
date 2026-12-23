import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { addOnPorts, parseNetstat, parseProcNet } from '../../src/server/ports.ts';
import { tempDir } from '../helpers.ts';

test('/proc/net tables', () => {
  const header = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n';
  const rows = [
    '   0: 00000000:63DD 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 111 1 0 100 0 0 10 0',
    '   1: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 222 1 0 100 0 0 10 0',
    '   2: 0100007F:63DD 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 333 1 0 100 0 0 10 0',
  ];
  expect(parseProcNet(header + rows.join('\n'), 'tcp')).toEqual([
    { port: 25565, protocol: 'tcp', loopback: false, owner: 111 },
    { port: 8080, protocol: 'tcp', loopback: true, owner: 222 },
  ]);
  const udp6 = '  40: 00000000000000000000000000000000:5EFA 00000000000000000000000000000000:0000 07 00000000:00000000 00:00000000 00000000  1000        0 444 2 0 0';
  expect(parseProcNet(header + udp6, 'udp')).toEqual([{ port: 24314, protocol: 'udp', loopback: false, owner: 444 }]);
  const mapped = '   3: 0000000000000000FFFF00000100007F:63DE 00000000000000000000000000000000:0000 0A 0:0 0:0 0 1000 0 555 1';
  expect(parseProcNet(header + mapped, 'tcp')[0]).toMatchObject({ port: 25566, loopback: true });
});

test('netstat output, also translated', () => {
  const output = [
    '  Proto  Místní adresa          Cizí adresa            Stav            PID',
    '  TCP    0.0.0.0:25565          0.0.0.0:0              NASLOUCHÁNÍ     4242',
    '  TCP    127.0.0.1:8080         0.0.0.0:0              LISTENING       17',
    '  TCP    192.168.1.5:50000      1.2.3.4:443            ESTABLISHED     17',
    '  UDP    [::]:24454             *:*                                    4242',
  ].join('\r\n');
  expect(parseNetstat(output)).toEqual([
    { port: 25565, protocol: 'tcp', loopback: false, owner: 4242 },
    { port: 8080, protocol: 'tcp', loopback: true, owner: 17 },
    { port: 24454, protocol: 'udp', loopback: false, owner: 4242 },
  ]);
});

test('ports written in add-on settings', async () => {
  const temp = tempDir();
  const write = (file: string, content: string) => {
    mkdirSync(path.dirname(path.join(temp.dir, file)), { recursive: true });
    writeFileSync(path.join(temp.dir, file), content);
  };
  write('server.properties', 'server-port=25565\nenable-rcon=true\nrcon.port=25575\n');
  write('config/voicechat/voicechat-server.properties', '# Simple Voice Chat\nport=24454\nbind_address=\n');
  write('config/bluemap/webserver.conf', '# BlueMap\nenabled: true\nport: 8100\n');
  const found = await addOnPorts(temp.dir);
  expect(found.map(({ port, purpose }) => [port, purpose])).toEqual(expect.arrayContaining([[25575, 'other'], [24454, 'voice'], [8100, 'map']]));
  temp.remove();
});
