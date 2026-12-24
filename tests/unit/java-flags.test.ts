import { expect, test } from 'vitest';
import { recommendedArgs, withCompactHeaders } from '../../src/shared/java-flags.ts';

const AIKAR =
  '-XX:+UseG1GC -XX:+ParallelRefProcEnabled -XX:MaxGCPauseMillis=200 -XX:+UnlockExperimentalVMOptions -XX:+DisableExplicitGC -XX:+AlwaysPreTouch -XX:G1NewSizePercent=30 -XX:G1HeapRegionSize=8M -XX:G1MixedGCLiveThresholdPercent=90 -XX:InitiatingHeapOccupancyPercent=15 -XX:SurvivorRatio=32 -XX:+PerfDisableSharedMem -XX:MaxTenuringThreshold=1 -Dusing.aikars.flags=https://mcflags.emc.gs -Daikars.new.flags=true';

test('recommended arguments replace the memory tuning and keep everything else', () => {
  expect(recommendedArgs(AIKAR, 21)).toBe('-XX:+UseG1GC -XX:G1PeriodicGCInterval=300000');
  expect(recommendedArgs(`-Dname="My server"\n-XX:+UseZGC\n${withCompactHeaders('', true)}`, 25)).toBe(
    '-XX:+UseG1GC\n-XX:G1PeriodicGCInterval=300000\n-Dname="My server"\n-XX:+UseCompactObjectHeaders',
  );
  // Java does not start with an argument it does not know, or with an experimental one that is locked.
  expect(recommendedArgs('', 8)).toBe('-XX:+UseG1GC');
  expect(recommendedArgs('-XX:+UnlockExperimentalVMOptions -XX:+UseJVMCICompiler', 21)).toContain('-XX:+UnlockExperimentalVMOptions');
});
