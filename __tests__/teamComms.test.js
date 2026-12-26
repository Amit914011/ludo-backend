import assert from 'node:assert/strict';
import http from 'node:http';
import { afterEach, beforeEach, describe, test } from 'node:test';
import jwt from 'jsonwebtoken';
import { io as ioClient } from 'socket.io-client';
import { attachGameGateway } from '../realtime/gameGateway.js';

const SECRET = 'test-teamcomms-secret-123456';

const USERS = {
  u1: { userId: 'u1', username: 'alice', displayName: 'Alice', playerId: 'LA-1', avatar: 'default', role: 'player' },
  u2: { userId: 'u2', username: 'bob', displayName: 'Bob', playerId: 'LA-2', avatar: 'royal', role: 'player' },
  u3: { userId: 'u3', username: 'carol', displayName: 'Carol', playerId: 'LA-3', avatar: 'gold', role: 'player' },
  u4: { userId: 'u4', username: 'dave', displayName: 'Dave', playerId: 'LA-4', avatar: 'champion', role: 'player' },
  u5: { userId: 'u5', username: 'eve', displayName: 'Eve', playerId: 'LA-5', avatar: 'default', role: 'player' },
};

const sign = (sub) => jwt.sign({ sub }, SECRET, { algorithm: 'HS256' });

const emitAck = (socket, event, payload) =>
  new Promise((resolve) => {
    socket.emit(event, payload, (res) => resolve(res));
  });

const connectUser = (port, userId) =>
  new Promise((resolve, reject) => {
    const s = ioClient(`http://127.0.0.1:${port}/game`, {
      auth: { token: sign(userId) },
      transports: ['websocket'],
      forceNew: true,
    });
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
  });

describe('Team-Only Text Chat & WebRTC Voice Signaling (Socket.IO)', () => {
  let server;
  let gateway;
  let port;
  const openSockets = [];

  beforeEach(async () => {
    server = http.createServer();
    gateway = attachGameGateway(server, {
      jwtSecret: SECRET,
      allowAllModes: true,
      chatRateMaxEvents: 3,
      chatRateWindowMs: 5000,
      findActiveUser: async (uid) => USERS[uid] || null,
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
  });

  afterEach(async () => {
    while (openSockets.length > 0) {
      openSockets.pop().disconnect();
    }
    await gateway.close();
    await new Promise((r) => server.close(r));
  });

  const connect = async (uid) => {
    const s = await connectUser(port, uid);
    openSockets.push(s);
    return s;
  };

  const start4pMatch = async () => {
    const s1 = await connect('u1');
    const s2 = await connect('u2');
    const s3 = await connect('u3');
    const s4 = await connect('u4');
    const inv = await emitAck(s1, 'quickmatch:invite', {
      opponentIds: ['u2', 'u3', 'u4'],
      players: 4,
      tier: 'free',
      rulesetId: 'classic@1',
      actionId: 'init-4p',
    });
    assert.equal(inv.ok, true);
    await emitAck(s2, 'quickmatch:respond', { inviteId: inv.invite.inviteId, accept: true, actionId: 'a2' });
    await emitAck(s3, 'quickmatch:respond', { inviteId: inv.invite.inviteId, accept: true, actionId: 'a3' });
    const res4 = await emitAck(s4, 'quickmatch:respond', { inviteId: inv.invite.inviteId, accept: true, actionId: 'a4' });
    assert.equal(res4.ok, true);
    return { matchId: res4.matchId, s1, s2, s3, s4 };
  };

  test('teammates exchange teamChat messages while opponents are strictly isolated; validates & rate-limits', async () => {
    const { matchId, s1, s2, s3 } = await start4pMatch();
    const s5 = await connect('u5'); // outsider

    const j1 = await emitAck(s1, 'teamChat:join', { matchId, actionId: 'jc1' });
    const j3 = await emitAck(s3, 'teamChat:join', { matchId, actionId: 'jc3' });
    assert.equal(j1.ok, true);
    assert.equal(j3.ok, true);
    assert.equal(j1.team, j3.team); // seat 0 & seat 2 share team_a

    // Outsider cannot join
    const j5 = await emitAck(s5, 'teamChat:join', { matchId, actionId: 'jc5' });
    assert.equal(j5.ok, false);
    assert.equal(j5.code, 'NOT_IN_MATCH');

    // Arbitrary teamId field rejected
    const imp = await emitAck(s1, 'teamChat:send', { matchId, text: 'hi', teamId: 'team_b', actionId: 'imp' });
    assert.equal(imp.ok, false);
    assert.equal(imp.code, 'INVALID_PAYLOAD');

    // Empty & oversized rejected
    const empty = await emitAck(s1, 'teamChat:send', { matchId, text: '   ', actionId: 'emp' });
    assert.equal(empty.ok, false);
    assert.equal(empty.code, 'INVALID_MESSAGE');
    const big = await emitAck(s1, 'teamChat:send', { matchId, text: 'a'.repeat(501), actionId: 'big' });
    assert.equal(big.ok, false);
    assert.equal(big.code, 'MESSAGE_TOO_LONG');

    // Opponent s2 must NOT receive team_a messages
    let oppReceived = false;
    s2.on('teamChat:message', () => {
      oppReceived = true;
    });
    const teammateMsgP = new Promise((resolve) => s3.once('teamChat:message', resolve));

    const send1 = await emitAck(s1, 'teamChat:send', { matchId, text: 'Attack yellow!', actionId: 'm1' });
    assert.equal(send1.ok, true);
    const recv = await teammateMsgP;
    assert.equal(recv.text, 'Attack yellow!');
    assert.equal(oppReceived, false);

    // Rate limit (max 3 per window)
    await emitAck(s1, 'teamChat:send', { matchId, text: '2', actionId: 'm2' });
    await emitAck(s1, 'teamChat:send', { matchId, text: '3', actionId: 'm3' });
    const rl = await emitAck(s1, 'teamChat:send', { matchId, text: '4', actionId: 'm4' });
    assert.equal(rl.ok, false);
    assert.equal(rl.code, 'CHAT_RATE_LIMITED');

    // Leaving match revokes teamChat authorization
    await emitAck(s1, 'match:leave', { matchId, actionId: 'lv1' });
    const afterLeave = await emitAck(s1, 'teamChat:join', { matchId, actionId: 'jc-after' });
    assert.equal(afterLeave.ok, false);
  });

  test('teamVoice signaling is restricted to teammates, rejects opponents/outsiders/malformed payloads, and cleans up on leave', async () => {
    const { matchId, s1, s2, s3 } = await start4pMatch();
    const s5 = await connect('u5');

    const v1 = await emitAck(s1, 'teamVoice:join', { matchId, actionId: 'vj1' });
    const v1Dup = await emitAck(s1, 'teamVoice:join', { matchId, actionId: 'vj1b' });
    const v3 = await emitAck(s3, 'teamVoice:join', { matchId, actionId: 'vj3' });
    assert.equal(v1.ok, true);
    assert.equal(v1Dup.ok, true);
    assert.equal(v3.ok, true);
    assert.ok(Array.isArray(v3.iceServers));

    // Opponent signaling rejected
    const oppSig = await emitAck(s1, 'teamVoice:offer', {
      matchId,
      targetUserId: 'u2',
      sdp: { type: 'offer', sdp: 'v=0...' },
      actionId: 'sig-opp',
    });
    assert.equal(oppSig.ok, false);
    assert.equal(oppSig.code, 'OPPONENT_FORBIDDEN');

    // Outsider signaling rejected
    const outSig = await emitAck(s5, 'teamVoice:offer', {
      matchId,
      targetUserId: 'u1',
      sdp: { type: 'offer', sdp: 'v=0...' },
      actionId: 'sig-out',
    });
    assert.equal(outSig.ok, false);
    assert.equal(outSig.code, 'NOT_IN_MATCH');

    // Malformed offer rejected
    const badSig = await emitAck(s1, 'teamVoice:offer', {
      matchId,
      targetUserId: 'u3',
      sdp: 'bad-string',
      actionId: 'sig-bad',
    });
    assert.equal(badSig.ok, false);
    assert.equal(badSig.code, 'INVALID_PAYLOAD');

    // Valid teammate offer -> answer -> iceCandidate
    const offerP = new Promise((resolve) => s3.once('teamVoice:offer', resolve));
    const okOffer = await emitAck(s1, 'teamVoice:offer', {
      matchId,
      targetUserId: 'u3',
      sdp: { type: 'offer', sdp: 'v=0-offer' },
      actionId: 'sig-ok-1',
    });
    assert.equal(okOffer.ok, true);
    const gotOffer = await offerP;
    assert.equal(gotOffer.fromUserId, 'u1');

    // Leaving voice notifies teammate and blocks further signaling
    const leftP = new Promise((resolve) => s3.once('teamVoice:peerLeft', resolve));
    await emitAck(s1, 'teamVoice:leave', { matchId, actionId: 'vl1' });
    const leftEvt = await leftP;
    assert.equal(leftEvt.userId, 'u1');

    const staleSig = await emitAck(s1, 'teamVoice:iceCandidate', {
      matchId,
      targetUserId: 'u3',
      candidate: { candidate: 'candidate:1 1 udp 1 127.0.0.1 9 typ host' },
      actionId: 'sig-stale',
    });
    assert.equal(staleSig.ok, false);
    assert.equal(staleSig.code, 'PEER_NOT_IN_VOICE');
    assert.equal(s2.connected, true);
  });

  test('2-player and 3-player matches support participant chat and voice while blocking outsiders', async () => {
    for (const count of [2, 3]) {
      const ids = count === 2 ? ['u1', 'u2'] : ['u1', 'u2', 'u3'];
      const sockets = await Promise.all(ids.map((id) => connect(id)));
      const outsider = await connect('u5');
      const startP = new Promise((resolve) => sockets[0].once('match:start', resolve));

      for (let i = 0; i < sockets.length; i += 1) {
        const res = await emitAck(sockets[i], 'queue:join', {
          players: count,
          tier: 'free',
          rulesetId: 'classic@1',
          actionId: `q-${count}-${i}`,
        });
        assert.equal(res.ok, true);
      }

      const started = await startP;
      const { matchId } = started;

      // All participants can join chat; outsider is rejected
      for (let i = 0; i < sockets.length; i += 1) {
        const j = await emitAck(sockets[i], 'teamChat:join', {
          matchId,
          actionId: `jc-${count}-${i}`,
        });
        assert.equal(j.ok, true);
        assert.equal(j.team, 'match_all');
      }
      const outJoin = await emitAck(outsider, 'teamChat:join', {
        matchId,
        actionId: `jc-${count}-out`,
      });
      assert.equal(outJoin.ok, false);
      assert.equal(outJoin.code, 'NOT_IN_MATCH');

      // Message sent by p1 reaches p2 (and p3 in 3P)
      const msgPromises = sockets
        .slice(1)
        .map((s) => new Promise((resolve) => s.once('teamChat:message', resolve)));
      const sendRes = await emitAck(sockets[0], 'teamChat:send', {
        matchId,
        text: `Hello ${count}P`,
        actionId: `msg-${count}`,
      });
      assert.equal(sendRes.ok, true);
      const msgs = await Promise.all(msgPromises);
      for (const m of msgs) {
        assert.equal(m.text, `Hello ${count}P`);
      }

      // Voice join & signaling works between match participants
      for (let i = 0; i < sockets.length; i += 1) {
        const vj = await emitAck(sockets[i], 'teamVoice:join', {
          matchId,
          actionId: `vj-${count}-${i}`,
        });
        assert.equal(vj.ok, true);
      }
      const offerP = new Promise((resolve) => sockets[1].once('teamVoice:offer', resolve));
      const sigRes = await emitAck(sockets[0], 'teamVoice:offer', {
        matchId,
        targetUserId: 'u2',
        sdp: { type: 'offer', sdp: 'v=0-offer' },
        actionId: `sig-${count}`,
      });
      assert.equal(sigRes.ok, true);
      const got = await offerP;
      assert.equal(got.fromUserId, 'u1');
      for (const s of sockets) {
        await emitAck(s, 'match:leave', { matchId, actionId: `lv-${count}` });
      }
      for (const s of [...sockets, outsider]) {
        s.disconnect();
      }
    }
  });

  test('teamChat reactions (single-per-user, change, remove, multi-user, persist) and replyToMessageId with privacy isolation', async () => {
    const { matchId, s1, s2, s3 } = await start4pMatch();
    await emitAck(s1, 'teamChat:join', { matchId, actionId: 'rj1' });
    await emitAck(s2, 'teamChat:join', { matchId, actionId: 'rj2' });
    await emitAck(s3, 'teamChat:join', { matchId, actionId: 'rj3' });

    const sent = await emitAck(s1, 'teamChat:send', {
      matchId,
      text: 'Hold green!',
      actionId: 'rm1',
    });
    assert.equal(sent.ok, true);
    const msgId = sent.message.id;

    // 1. Add reaction 👍 from u1, then change to 🔥 (no duplicate userId across emojis)
    const r1 = await emitAck(s1, 'teamChat:react', {
      matchId,
      messageId: msgId,
      emoji: '👍',
      actionId: 'rr1',
    });
    assert.equal(r1.ok, true);
    assert.deepEqual(r1.reactions, { '👍': ['u1'] });

    const r1Change = await emitAck(s1, 'teamChat:react', {
      matchId,
      messageId: msgId,
      emoji: '🔥',
      actionId: 'rr2',
    });
    assert.equal(r1Change.ok, true);
    assert.deepEqual(r1Change.reactions, { '🔥': ['u1'] });

    // 2. Teammate u3 also reacts 🔥; opponent u2 is rejected
    const r3 = await emitAck(s3, 'teamChat:react', {
      matchId,
      messageId: msgId,
      emoji: '🔥',
      actionId: 'rr3',
    });
    assert.equal(r3.ok, true);
    assert.deepEqual(r3.reactions, { '🔥': ['u1', 'u3'] });

    const rOpp = await emitAck(s2, 'teamChat:react', {
      matchId,
      messageId: msgId,
      emoji: '🔥',
      actionId: 'rr-opp',
    });
    assert.equal(rOpp.ok, false);
    assert.equal(rOpp.code, 'MESSAGE_NOT_FOUND');

    // 3. Toggle off u1's reaction
    const r1Remove = await emitAck(s1, 'teamChat:react', {
      matchId,
      messageId: msgId,
      emoji: '🔥',
      actionId: 'rr4',
    });
    assert.equal(r1Remove.ok, true);
    assert.deepEqual(r1Remove.reactions, { '🔥': ['u3'] });

    // 4. Reply to msgId from teammate u3; opponent u2 cannot reply to team_a message
    const repOk = await emitAck(s3, 'teamChat:send', {
      matchId,
      text: 'On it!',
      replyToMessageId: msgId,
      actionId: 'rep1',
    });
    assert.equal(repOk.ok, true);
    assert.equal(repOk.message.replyTo.messageId, msgId);
    assert.equal(repOk.message.replyTo.text, 'Hold green!');

    const repOpp = await emitAck(s2, 'teamChat:send', {
      matchId,
      text: 'Spy reply',
      replyToMessageId: msgId,
      actionId: 'rep-opp',
    });
    assert.equal(repOpp.ok, false);
    assert.equal(repOpp.code, 'REPLY_TARGET_NOT_FOUND');

    // 5. Rejoining chat restores persisted reactions and replyTo reference
    const rejoin = await emitAck(s1, 'teamChat:join', {
      matchId,
      actionId: 'rejoin-1',
    });
    assert.equal(rejoin.ok, true);
    assert.deepEqual(rejoin.history[0].reactions, { '🔥': ['u3'] });
    assert.equal(rejoin.history[1].replyTo.messageId, msgId);
  });

  test('teamChat:typing broadcasts only to authorized teammates/participants and blocks outsiders', async () => {
    const { matchId, s1, s2, s3 } = await start4pMatch();
    const s5 = await connect('u5');
    await emitAck(s1, 'teamChat:join', { matchId, actionId: 'tj1' });
    await emitAck(s3, 'teamChat:join', { matchId, actionId: 'tj3' });

    let oppSawTyping = false;
    s2.on('teamChat:typing', () => {
      oppSawTyping = true;
    });
    const mateTypingP = new Promise((resolve) =>
      s3.once('teamChat:typing', resolve),
    );

    const tOk = await emitAck(s1, 'teamChat:typing', {
      matchId,
      isTyping: true,
      actionId: 'typ1',
    });
    assert.equal(tOk.ok, true);
    const evt = await mateTypingP;
    assert.equal(evt.userId, 'u1');
    assert.equal(evt.isTyping, true);
    assert.equal(oppSawTyping, false);

    const outRes = await emitAck(s5, 'teamChat:typing', {
      matchId,
      isTyping: true,
      actionId: 'typ-out',
    });
    assert.equal(outRes.ok, false);
    assert.equal(outRes.code, 'NOT_IN_MATCH');
  });

  test('cleanupMatch clears team_a, team_b, and match_all history idempotently on match end', async () => {
    const { createTeamCommsService } = await import(
      '../realtime/teamCommsService.js'
    );

    const matches = new Map([
      [
        'm4',
        {
          matchId: 'm4',
          status: 'active',
          settled: false,
          state: { phase: 'roll' },
          players: [
            { userId: 'u1', displayName: 'A', seat: 0, left: false },
            { userId: 'u2', displayName: 'B', seat: 1, left: false },
            { userId: 'u3', displayName: 'C', seat: 2, left: false },
            { userId: 'u4', displayName: 'D', seat: 3, left: false },
          ],
        },
      ],
      [
        'm2',
        {
          matchId: 'm2',
          status: 'active',
          settled: false,
          state: { phase: 'roll' },
          players: [
            { userId: 'u1', displayName: 'A', seat: 0, left: false },
            { userId: 'u2', displayName: 'B', seat: 1, left: false },
          ],
        },
      ],
    ]);

    const svc = createTeamCommsService({
      getMatch: (id) => matches.get(id) || null,
    });

    svc.sendChat({ userId: 'u1' }, { matchId: 'm4', text: 'team a msg' });
    svc.sendChat({ userId: 'u2' }, { matchId: 'm4', text: 'team b msg' });
    svc.sendChat({ userId: 'u1' }, { matchId: 'm2', text: '2p match msg' });

    assert.equal(svc.joinChat({ userId: 'u1' }, { matchId: 'm4' }).history.length, 1);
    assert.equal(svc.joinChat({ userId: 'u2' }, { matchId: 'm4' }).history.length, 1);
    assert.equal(svc.joinChat({ userId: 'u1' }, { matchId: 'm2' }).history.length, 1);

    // Cleanup is idempotent and clears team_a, team_b, and match_all
    svc.cleanupMatch('m4');
    svc.cleanupMatch('m4');
    svc.cleanupMatch('m2');
    svc.cleanupMatch('m2');

    assert.equal(svc.joinChat({ userId: 'u1' }, { matchId: 'm4' }).history.length, 0);
    assert.equal(svc.joinChat({ userId: 'u2' }, { matchId: 'm4' }).history.length, 0);
    assert.equal(svc.joinChat({ userId: 'u1' }, { matchId: 'm2' }).history.length, 0);

    // Ended match denies access completely
    matches.get('m2').status = 'finished';
    matches.get('m2').state.phase = 'over';
    const afterEnd = svc.joinChat({ userId: 'u1' }, { matchId: 'm2' });
    assert.equal(afterEnd.ok, false);
    assert.equal(afterEnd.code, 'MATCH_ENDED');
  });

  test('buildIceServers parses Metered STUN/TURN URLs, preserves ?transport=tcp, and handles static/HMAC/invalid configs', async () => {
    const { buildIceServers } = await import('../realtime/teamCommsService.js');

    // Disabled voice
    const off = buildIceServers('u1', { VOICE_CHAT_ENABLED: 'false' });
    assert.equal(off.enabled, false);
    assert.deepEqual(off.iceServers, []);

    // Static Metered credentials with ?transport=tcp & whitespace & malformed URL filtered
    const metered = buildIceServers('u1', {
      VOICE_CHAT_ENABLED: 'true',
      WEBRTC_STUN_URLS: ' stun:stun.relay.metered.ca:80 , invalid-url ',
      WEBRTC_TURN_URLS:
        'turn:in.relay.metered.ca:80, turn:in.relay.metered.ca:80?transport=tcp, turns:in.relay.metered.ca:443?transport=tcp, bad://entry',
      WEBRTC_TURN_SECRET: '',
      WEBRTC_TURN_USERNAME: 'test-static-user',
      WEBRTC_TURN_CREDENTIAL: 'test-static-cred',
    });
    assert.equal(metered.enabled, true);
    assert.equal(metered.iceServers.length, 2);
    assert.deepEqual(metered.iceServers[0].urls, ['stun:stun.relay.metered.ca:80']);
    assert.deepEqual(metered.iceServers[1].urls, [
      'turn:in.relay.metered.ca:80',
      'turn:in.relay.metered.ca:80?transport=tcp',
      'turns:in.relay.metered.ca:443?transport=tcp',
    ]);
    assert.equal(metered.iceServers[1].username, 'test-static-user');
    assert.equal(metered.iceServers[1].credential, 'test-static-cred');

    // HMAC ephemeral credentials when WEBRTC_TURN_SECRET is set
    const hmac = buildIceServers('u1', {
      WEBRTC_TURN_URLS: 'turn:example.org:3478?transport=tcp',
      WEBRTC_TURN_SECRET: 'hmac-test-secret',
      WEBRTC_TURN_TTL_SECONDS: '120',
    });
    assert.equal(hmac.iceServers.length, 2);
    assert.match(hmac.iceServers[1].username, /^\d+:u1$/);
    assert.ok(hmac.iceServers[1].credential.length > 0);

    // Missing credentials omits TURN entry safely instead of throwing
    const missingCreds = buildIceServers('u1', {
      WEBRTC_TURN_URLS: 'turn:example.org:3478',
      WEBRTC_TURN_USERNAME: '',
      WEBRTC_TURN_CREDENTIAL: '',
    });
    assert.equal(missingCreds.iceServers.length, 1);
  });

  test('teamVoice:status broadcasts muted/unmuted/disconnected to authorized teammates only and rejects outsiders', async () => {
    const { matchId, s1, s2, s3 } = await start4pMatch();
    const s5 = await connect('u5');

    // Cannot set non-disconnected status before joining voice
    const notInVoice = await emitAck(s1, 'teamVoice:status', {
      matchId,
      status: 'muted',
      actionId: 'vs-not-in',
    });
    assert.equal(notInVoice.ok, false);
    assert.equal(notInVoice.code, 'NOT_IN_VOICE');

    // Join voice on Team A (u1 and u3)
    await emitAck(s1, 'teamVoice:join', {
      matchId,
      status: 'muted',
      actionId: 'vj-1',
    });
    const j3 = await emitAck(s3, 'teamVoice:join', {
      matchId,
      status: 'muted',
      actionId: 'vj-3',
    });
    assert.equal(j3.ok, true);
    assert.equal(j3.peerStatuses.u1, 'muted');

    let oppSawStatus = false;
    s2.on('teamVoice:status', () => {
      oppSawStatus = true;
    });

    const mateUnmuteP = new Promise((resolve) =>
      s3.once('teamVoice:status', resolve),
    );
    const stOk = await emitAck(s1, 'teamVoice:status', {
      matchId,
      status: 'unmuted',
      actionId: 'vs-1',
    });
    assert.equal(stOk.ok, true);
    const evt = await mateUnmuteP;
    assert.equal(evt.matchId, matchId);
    assert.equal(evt.team, 'team_a');
    assert.equal(evt.userId, 'u1');
    assert.equal(evt.status, 'unmuted');
    assert.equal(oppSawStatus, false);

    // Outsider rejected
    const outRes = await emitAck(s5, 'teamVoice:status', {
      matchId,
      status: 'unmuted',
      actionId: 'vs-out',
    });
    assert.equal(outRes.ok, false);
    assert.equal(outRes.code, 'NOT_IN_MATCH');

    // Leaving voice broadcasts disconnected to remaining teammate
    const mateDiscP = new Promise((resolve) =>
      s3.once('teamVoice:status', resolve),
    );
    await emitAck(s1, 'teamVoice:leave', { matchId, actionId: 'vl-1' });
    const discEvt = await mateDiscP;
    assert.equal(discEvt.userId, 'u1');
    assert.equal(discEvt.status, 'disconnected');
  });
});
