import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { extname } from 'node:path';
import { test } from 'node:test';
import { readSource } from './source.mjs';

registerHooks({
    resolve(specifier, context, nextResolve) {
        return nextResolve(specifier.startsWith('.') && !extname(specifier) ? `${specifier}.ts` : specifier, context);
    }
});

const source = file => readSource(new URL(`../src/${file}`, import.meta.url), 'utf8');

test('an ended event on a live stream reopens the tuner instead of reporting completion', async () => {
    const { playbackEndedAction } = await import('../src/player-model.ts');
    assert.equal(playbackEndedAction(false, false), 'stop');
    assert.equal(playbackEndedAction(true, false), 'reopen-live');
    assert.equal(playbackEndedAction(true, true), 'fail');
});

test('the player ended handler routes live streams through the reopen path', () => {
    const player = source('player.tsx');
    const handler = player.slice(player.indexOf('const onEnded = '), player.indexOf('const onMediaError = '));
    assert.match(handler, /playbackEndedAction\(/, 'ended must consult the live-aware decision');
    assert.match(handler, /if \(action === 'stop'\) \{\s*reporter\.stop\(false\);/, 'VOD still reports a clean stop');
    assert.match(handler, /void reopenLiveStreamRef\.current\(\);/, 'live ended must reopen the stream');
    assert.match(handler, /if \(action === 'fail'\) \{/, 'a second live end is reported as a failure');
});

test('page hide retains a restorable live stream but still stops on unload', async () => {
    const { pageHideStopDecision } = await import('../src/player-model.ts');
    assert.equal(pageHideStopDecision(true, true), 'retain');
    assert.equal(pageHideStopDecision(true, false), 'stop');
    assert.equal(pageHideStopDecision(false, true), 'stop');
    assert.equal(pageHideStopDecision(false, false), 'stop');
});

test('the player keeps a cached live stream on pagehide and resumes on pageshow', () => {
    const player = source('player.tsx');
    const handlers = player.slice(player.indexOf('const onHide = '), player.indexOf("video.addEventListener('play'"));
    assert.match(handlers, /pageHideStopDecision\(/, 'hide must use the live-aware decision');
    assert.match(handlers, /if \(liveRetainedOnHide\) \{\s*liveRetainedOnHide = false;\s*reporter\.pulse\(\);/, 'show resumes the retained stream without renegotiating');
    assert.match(handlers, /reporter\.stop\(false, true\);/, 'unload still reports a clean stop');
});
