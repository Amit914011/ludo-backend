import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createMatchmakingService } from '../realtime/matchmakingService.js';

describe('Private Room Token Color Selection & Conflict Handling (Backend)', () => {
  const u1 = { userId: 'u1', username: 'alice', displayName: 'Alice', playerId: 'LA-1' };
  const u2 = { userId: 'u2', username: 'bob', displayName: 'Bob', playerId: 'LA-2' };
  const u3 = { userId: 'u3', username: 'carol', displayName: 'Carol', playerId: 'LA-3' };

  test('reserves creator preferredColor (even blue/green in 2P), rejects invalid colors, and rejects COLOR_TAKEN on join', () => {
    const mm = createMatchmakingService();

    const invalid = mm.createPrivateRoom(u1, {
      players: 2,
      rulesetId: 'classic@1',
      preferredColor: 'purple',
    });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.code, 'INVALID_COLOR');

    const created = mm.createPrivateRoom(u1, {
      players: 2,
      rulesetId: 'classic@1',
      preferredColor: 'blue',
    });
    assert.equal(created.ok, true);
    assert.equal(created.room.players[0].color, 'blue');

    // Joiner trying to take 'blue' gets COLOR_TAKEN with availableColors
    const conflict = mm.joinPrivateRoom(u2, {
      code: created.room.code,
      preferredColor: 'blue',
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.code, 'COLOR_TAKEN');
    assert.equal(conflict.availableColors.includes('blue'), false);
    assert.equal(conflict.availableColors.includes('green'), true);

    // Joiner picking an available color succeeds
    const joined = mm.joinPrivateRoom(u2, {
      code: created.room.code,
      preferredColor: 'green',
    });
    assert.equal(joined.ok, true);
    assert.equal(joined.room.players[1].color, 'green');

    // Reconnect preserves assigned color
    mm.handleDisconnect('u1');
    const reconnected = mm.handleReconnect('u1');
    assert.equal(reconnected.players.find((p) => p.userId === 'u1').color, 'blue');
    mm.dispose();
  });

  test('concurrent join requests cannot reserve the same color', () => {
    const mm = createMatchmakingService();
    const created = mm.createPrivateRoom(u1, {
      players: 4,
      rulesetId: 'classic@1',
      preferredColor: 'red',
    });
    assert.equal(created.ok, true);

    const r2 = mm.joinPrivateRoom(u2, { code: created.room.code, preferredColor: 'gold' });
    assert.equal(r2.ok, false);

    const j2 = mm.joinPrivateRoom(u2, { code: created.room.code, preferredColor: 'green' });
    const j3 = mm.joinPrivateRoom(u3, { code: created.room.code, preferredColor: 'green' });
    assert.equal(j2.ok, true);
    assert.equal(j3.ok, false);
    assert.equal(j3.code, 'COLOR_TAKEN');
    mm.dispose();
  });
});
