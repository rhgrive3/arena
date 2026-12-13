import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createLabCourse } from '@forge-arena/tracks';
import { handleP3Run, PROTOCOL_VERSION } from '@forge-arena/web-worker';
import { createLiveP3Context } from '../../apps/web-worker/src/p2p3-live-adapter';
import { parseAndVerifyReplay } from '@forge-arena/replay';

const machine = fs.readFileSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../fixtures/machines/reference-rover.json'), 'utf8');
const lab = createLabCourse('lab-flat');
const request = { type: 'p3_run' as const, protocolVersion: PROTOCOL_VERSION, workerEpoch: 1, runId: 'live-p3', course: lab.course, courseHash: lab.courseHash, machineJsonBytes: machine };

describe('P3 real P2 Rapier adapter', () => {
  it('exposes adjacent accepted physical substeps and actual machine state', () => {
    const live = createLiveP3Context(request);
    try {
      const initial = live.adapter.getInitialBodies();
      const [a,b] = live.adapter.stepOuterTick(0,1);
      expect(a.bodiesStart).toEqual(initial);
      expect(a.bodiesEnd).toEqual(b.bodiesStart);
      expect(b.bodiesEnd).not.toEqual(initial);
      expect(b.powerEnd.batteryRemainingJ).toBeGreaterThan(0);
      expect(live.adapter.isRealPhysics).toBe(true);
    } finally { live.adapter.dispose(); }
  });
  it('rejects fixture mixing and forged machine hashes', () => {
    expect(handleP3Run({...request, fixtureScenario:'clean-finish'}, {createLiveContext:createLiveP3Context}).status).toBe('INVALID_INPUT');
    expect(handleP3Run({...request, hashes:{physicsHash:'0'.repeat(64)}}, {createLiveContext:createLiveP3Context}).status).toBe('INVALID_INPUT');
    expect(handleP3Run(request).status).toBe('INVALID_INPUT');
  });
  it('runs real deterministic P3 rules, never fixture success, and emits a verifiable replay', () => {
    const run = () => handleP3Run({...request,recordReplay:true}, {
      createLiveContext:createLiveP3Context,
      shouldAbort: (phase,tick) => phase===1 && tick>24,
    });
    const first=run(); const second=run();
    expect(first.error).toBeNull();
    expect(first.physicsIntegrationStatus).toEqual({p2Connected:true,mode:'LIVE_P2_RAPIER'});
    expect(first.result?.officialPhysicsConnected).toBe(true);
    expect(first.result?.verified).toBe(false);
    expect(first.result?.reason).toBe('HOST_ABORT');
    expect(first.result?.ticks).toBe(24);
    expect(first.result?.stateDigest).toEqual(second.result?.stateDigest);
    expect(first.replayHash).toEqual(second.replayHash);
    expect(first.replayBytes).not.toBeNull();
    expect(parseAndVerifyReplay(first.replayBytes!).ok).toBe(true);
  });
});
