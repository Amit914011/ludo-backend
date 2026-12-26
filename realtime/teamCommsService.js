import crypto from 'node:crypto';

const DEFAULT_MAX_MSG_LEN = 500;
const MAX_HISTORY_PER_TEAM = 50;
const ALLOWED_REACTIONS = new Set(['👍', '❤️', '😂', '😮', '😢', '🔥']);
const CONVERSATION_CHANNELS = ['team_a', 'team_b', 'match_all'];

export function getPlayerTeam(match, userId) {
  if (
    !match ||
    match.status !== 'active' ||
    match.settled ||
    match.state?.phase === 'over'
  ) {
    return null;
  }
  const players = Array.isArray(match.players) ? match.players : [];
  if (players.length < 2 || players.length > 4) {
    return null;
  }
  const me = players.find((p) => p.userId === userId && !p.left);
  if (!me) {
    return null;
  }
  // 4-player (2v2) matches isolate communication per team; 2P/3P use match-wide channel.
  if (players.length === 4) {
    return me.seat % 2 === 0 ? 'team_a' : 'team_b';
  }
  return 'match_all';
}

export function buildIceServers(userId, env = process.env) {
  if (String(env.VOICE_CHAT_ENABLED || 'true').toLowerCase() === 'false') {
    return { enabled: false, iceServers: [] };
  }
  const stunUrls = String(
    env.WEBRTC_STUN_URLS ||
      'stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302',
  )
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^stuns?:[^\s]+/i.test(s));

  const iceServers = stunUrls.length > 0 ? [{ urls: stunUrls }] : [];

  const turnUrls = String(env.WEBRTC_TURN_URLS || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^turns?:[^\s]+/i.test(s));
  const turnSecret = String(env.WEBRTC_TURN_SECRET || '').trim();
  const turnUsername = String(env.WEBRTC_TURN_USERNAME || '').trim();
  const turnCredential = String(env.WEBRTC_TURN_CREDENTIAL || '').trim();
  const ttl = Math.max(60, Number(env.WEBRTC_TURN_TTL_SECONDS || 3600) || 3600);

  if (turnUrls.length > 0 && turnSecret) {
    const expiry = Math.floor(Date.now() / 1000) + ttl;
    const username = `${expiry}:${userId}`;
    const credential = crypto
      .createHmac('sha1', turnSecret)
      .update(username)
      .digest('base64');
    iceServers.push({
      urls: turnUrls,
      username,
      credential,
    });
  } else if (turnUrls.length > 0 && turnUsername && turnCredential) {
    iceServers.push({
      urls: turnUrls,
      username: turnUsername,
      credential: turnCredential,
    });
  }

  return { enabled: true, iceServers };
}

export function createTeamCommsService(options = {}) {
  const getMatch = options.getMatch;
  const emitToUser = options.emitToUser || (() => {});
  const emitToTeamRoom = options.emitToTeamRoom || (() => {});
  const joinTeamRoom = options.joinTeamRoom || (() => {});
  const leaveTeamRoom = options.leaveTeamRoom || (() => {});
  const maxMsgLen =
    Number(options.maxMsgLen || process.env.TEAM_CHAT_MAX_LENGTH || DEFAULT_MAX_MSG_LEN) ||
    DEFAULT_MAX_MSG_LEN;

  // `${matchId}:${team}` -> Array<Message>
  const chatHistory = new Map();
  // `${matchId}:${team}` -> Set<userId>
  const voicePeers = new Map();
  // `${matchId}:${team}` -> Map<userId, 'unmuted' | 'muted' | 'disconnected'>
  const voiceStatusByKey = new Map();
  // userId -> Set<`${matchId}:${team}`>
  const userVoiceSessions = new Map();

  const teamKey = (matchId, team) => `${matchId}:${team}`;
  const roomName = (matchId, team) => `teamchat:${matchId}:${team}`;

  const authorizeTeamMember = (matchId, userId) => {
    const match = getMatch?.(matchId);
    if (!match) {
      return {
        ok: false,
        code: 'NOT_IN_MATCH',
        message: 'Active match not found.',
      };
    }
    if (match.status !== 'active' || match.settled || match.state?.phase === 'over') {
      return {
        ok: false,
        code: 'MATCH_ENDED',
        message: 'Match has already ended.',
      };
    }
    const me = (match.players || []).find((p) => p.userId === userId && !p.left);
    if (!me) {
      return {
        ok: false,
        code: 'NOT_IN_MATCH',
        message: 'You are not an active participant in this match.',
      };
    }
    const count = (match.players || []).length;
    if (count < 2 || count > 4) {
      return {
        ok: false,
        code: 'NO_TEAMMATES',
        message: 'Chat and voice require at least 2 players in the match.',
      };
    }
    const team = getPlayerTeam(match, userId);
    if (!team) {
      return {
        ok: false,
        code: 'UNAUTHORIZED',
        message: 'Unable to determine team membership.',
      };
    }
    return { ok: true, match, me, team };
  };

  const joinChat = (user, { matchId }) => {
    const auth = authorizeTeamMember(matchId, user.userId);
    if (!auth.ok) return auth;

    const rName = roomName(matchId, auth.team);
    joinTeamRoom(user.userId, rName);
    const history = [...(chatHistory.get(teamKey(matchId, auth.team)) || [])];
    return { ok: true, matchId, team: auth.team, history };
  };

  const sendChat = (user, { matchId, text, replyToMessageId }) => {
    const auth = authorizeTeamMember(matchId, user.userId);
    if (!auth.ok) return auth;

    const clean = typeof text === 'string' ? text.trim() : '';
    if (!clean) {
      return {
        ok: false,
        code: 'INVALID_MESSAGE',
        message: 'Message cannot be empty.',
      };
    }
    if (clean.length > maxMsgLen) {
      return {
        ok: false,
        code: 'MESSAGE_TOO_LONG',
        message: `Message cannot exceed ${maxMsgLen} characters.`,
      };
    }

    const key = teamKey(matchId, auth.team);
    const list = chatHistory.get(key) || [];

    let replyTo = null;
    if (replyToMessageId) {
      const orig = list.find((m) => m.id === replyToMessageId);
      if (!orig) {
        return {
          ok: false,
          code: 'REPLY_TARGET_NOT_FOUND',
          message: 'Original message not found in this chat.',
        };
      }
      replyTo = {
        messageId: orig.id,
        userId: orig.userId,
        displayName: orig.displayName,
        text: orig.text.slice(0, 120),
      };
    }

    const rName = roomName(matchId, auth.team);
    joinTeamRoom(user.userId, rName);

    const msg = {
      id: `tc_${crypto.randomBytes(6).toString('hex')}`,
      matchId,
      team: auth.team,
      userId: user.userId,
      displayName: auth.me.displayName || user.displayName || user.username,
      avatar: auth.me.avatar || user.avatar || 'default',
      text: clean,
      ts: Date.now(),
      reactions: {},
      ...(replyTo ? { replyTo } : {}),
    };

    list.push(msg);
    if (list.length > MAX_HISTORY_PER_TEAM) {
      list.shift();
    }
    chatHistory.set(key, list);

    emitToTeamRoom(rName, 'teamChat:message', msg);
    emitToTeamRoom(rName, 'teamChat:typing', {
      matchId,
      team: auth.team,
      userId: user.userId,
      displayName: msg.displayName,
      isTyping: false,
    });
    return { ok: true, message: msg };
  };

  const setTyping = (user, { matchId, isTyping }) => {
    const auth = authorizeTeamMember(matchId, user.userId);
    if (!auth.ok) return auth;

    const rName = roomName(matchId, auth.team);
    joinTeamRoom(user.userId, rName);
    emitToTeamRoom(rName, 'teamChat:typing', {
      matchId,
      team: auth.team,
      userId: user.userId,
      displayName: auth.me.displayName || user.displayName || user.username,
      isTyping: Boolean(isTyping),
    });
    return { ok: true };
  };

  const reactToMessage = (user, { matchId, messageId, emoji }) => {
    const auth = authorizeTeamMember(matchId, user.userId);
    if (!auth.ok) return auth;

    if (!ALLOWED_REACTIONS.has(emoji)) {
      return {
        ok: false,
        code: 'INVALID_REACTION',
        message: 'Unsupported reaction emoji.',
      };
    }

    const key = teamKey(matchId, auth.team);
    const list = chatHistory.get(key) || [];
    const targetMsg = list.find((m) => m.id === messageId);
    if (!targetMsg) {
      return {
        ok: false,
        code: 'MESSAGE_NOT_FOUND',
        message: 'Message not found in this chat.',
      };
    }

    const nextReactions = { ...(targetMsg.reactions || {}) };
    const hadSameEmoji =
      Array.isArray(nextReactions[emoji]) &&
      nextReactions[emoji].includes(user.userId);

    for (const em of Object.keys(nextReactions)) {
      const filtered = (nextReactions[em] || []).filter(
        (uid) => uid !== user.userId,
      );
      if (filtered.length > 0) {
        nextReactions[em] = filtered;
      } else {
        delete nextReactions[em];
      }
    }

    if (!hadSameEmoji) {
      nextReactions[emoji] = [...(nextReactions[emoji] || []), user.userId];
    }

    targetMsg.reactions = nextReactions;
    const rName = roomName(matchId, auth.team);
    joinTeamRoom(user.userId, rName);
    emitToTeamRoom(rName, 'teamChat:reactionUpdated', {
      matchId,
      team: auth.team,
      messageId,
      reactions: nextReactions,
    });
    return { ok: true, messageId, reactions: nextReactions };
  };

  const leaveChat = (user, { matchId }) => {
    const match = getMatch?.(matchId);
    const team = getPlayerTeam(match, user.userId);
    if (team) {
      leaveTeamRoom(user.userId, roomName(matchId, team));
    } else {
      for (const ch of CONVERSATION_CHANNELS) {
        leaveTeamRoom(user.userId, roomName(matchId, ch));
      }
    }
    return { ok: true, matchId };
  };

  const joinVoice = (user, { matchId, status }) => {
    const auth = authorizeTeamMember(matchId, user.userId);
    if (!auth.ok) return auth;

    const ice = buildIceServers(user.userId, options.env);
    if (!ice.enabled) {
      return {
        ok: false,
        code: 'VOICE_DISABLED',
        message: 'Team voice chat is currently disabled on the server.',
      };
    }

    const key = teamKey(matchId, auth.team);
    let peers = voicePeers.get(key);
    if (!peers) {
      peers = new Set();
      voicePeers.set(key, peers);
    }

    const alreadyJoined = peers.has(user.userId);
    peers.add(user.userId);

    let statusMap = voiceStatusByKey.get(key);
    if (!statusMap) {
      statusMap = new Map();
      voiceStatusByKey.set(key, statusMap);
    }
    if (status === 'muted' || status === 'unmuted') {
      statusMap.set(user.userId, status);
    }

    let sessions = userVoiceSessions.get(user.userId);
    if (!sessions) {
      sessions = new Set();
      userVoiceSessions.set(user.userId, sessions);
    }
    sessions.add(key);

    const otherPeerIds = [...peers].filter((id) => id !== user.userId);
    const peerStatuses = {};
    for (const peerId of otherPeerIds) {
      peerStatuses[peerId] = statusMap.get(peerId) || 'disconnected';
    }
    if (!alreadyJoined) {
      for (const peerId of otherPeerIds) {
        emitToUser(peerId, 'teamVoice:peerJoined', {
          matchId,
          team: auth.team,
          userId: user.userId,
          displayName: auth.me.displayName || user.displayName || user.username,
        });
      }
    }

    return {
      ok: true,
      matchId,
      team: auth.team,
      iceServers: ice.iceServers,
      peers: otherPeerIds,
      peerStatuses,
    };
  };

  const setVoiceStatus = (user, { matchId, status }) => {
    const auth = authorizeTeamMember(matchId, user.userId);
    if (!auth.ok) return auth;

    if (status !== 'unmuted' && status !== 'muted' && status !== 'disconnected') {
      return {
        ok: false,
        code: 'INVALID_STATUS',
        message: 'Invalid voice status.',
      };
    }

    const key = teamKey(matchId, auth.team);
    const peers = voicePeers.get(key);
    if (status !== 'disconnected' && (!peers || !peers.has(user.userId))) {
      return {
        ok: false,
        code: 'NOT_IN_VOICE',
        message: 'Join voice session before updating microphone status.',
      };
    }

    let statusMap = voiceStatusByKey.get(key);
    if (!statusMap) {
      statusMap = new Map();
      voiceStatusByKey.set(key, statusMap);
    }
    if (status === 'disconnected') {
      statusMap.delete(user.userId);
    } else {
      statusMap.set(user.userId, status);
    }

    if (peers) {
      for (const peerId of peers) {
        if (peerId === user.userId) continue;
        emitToUser(peerId, 'teamVoice:status', {
          matchId,
          team: auth.team,
          userId: user.userId,
          status,
        });
      }
    }

    return { ok: true, matchId, team: auth.team, status };
  };

  const relaySignal = (user, eventName, payload) => {
    const { matchId, targetUserId } = payload;
    const auth = authorizeTeamMember(matchId, user.userId);
    if (!auth.ok) return auth;

    if (targetUserId === user.userId) {
      return {
        ok: false,
        code: 'INVALID_TARGET',
        message: 'Cannot signal yourself.',
      };
    }

    const targetTeam = getPlayerTeam(auth.match, targetUserId);
    if (!targetTeam) {
      return {
        ok: false,
        code: 'NOT_IN_MATCH',
        message: 'Target player is not an active participant in this match.',
      };
    }
    if (targetTeam !== auth.team) {
      return {
        ok: false,
        code: 'OPPONENT_FORBIDDEN',
        message: 'Voice signaling is restricted to teammates only.',
      };
    }

    const key = teamKey(matchId, auth.team);
    const peers = voicePeers.get(key);
    if (!peers || !peers.has(user.userId) || !peers.has(targetUserId)) {
      return {
        ok: false,
        code: 'PEER_NOT_IN_VOICE',
        message: 'Both teammates must join team voice before signaling.',
      };
    }

    emitToUser(targetUserId, eventName, {
      matchId,
      team: auth.team,
      fromUserId: user.userId,
      ...(payload.sdp !== undefined ? { sdp: payload.sdp } : {}),
      ...(payload.candidate !== undefined ? { candidate: payload.candidate } : {}),
    });
    return { ok: true };
  };

  const leaveVoiceKey = (userId, key) => {
    const statusMap = voiceStatusByKey.get(key);
    if (statusMap) {
      statusMap.delete(userId);
      if (statusMap.size === 0) {
        voiceStatusByKey.delete(key);
      }
    }
    const peers = voicePeers.get(key);
    if (peers && peers.has(userId)) {
      peers.delete(userId);
      const [matchId, team] = key.split(':');
      for (const peerId of peers) {
        emitToUser(peerId, 'teamVoice:peerLeft', { matchId, team, userId });
        emitToUser(peerId, 'teamVoice:status', {
          matchId,
          team,
          userId,
          status: 'disconnected',
        });
      }
      if (peers.size === 0) {
        voicePeers.delete(key);
      }
    }
    const sessions = userVoiceSessions.get(userId);
    if (sessions) {
      sessions.delete(key);
      if (sessions.size === 0) {
        userVoiceSessions.delete(userId);
      }
    }
  };

  const leaveVoice = (user, { matchId }) => {
    for (const ch of CONVERSATION_CHANNELS) {
      leaveVoiceKey(user.userId, teamKey(matchId, ch));
    }
    return { ok: true, matchId };
  };

  const removeUserFromMatch = (userId, matchId) => {
    leaveChat({ userId }, { matchId });
    leaveVoice({ userId }, { matchId });
  };

  const handleDisconnect = (userId) => {
    const sessions = userVoiceSessions.get(userId);
    if (sessions) {
      for (const key of [...sessions]) {
        leaveVoiceKey(userId, key);
      }
    }
  };

  const cleanupMatch = (matchId) => {
    if (!matchId) return;
    for (const team of CONVERSATION_CHANNELS) {
      const key = teamKey(matchId, team);
      chatHistory.delete(key);
      voiceStatusByKey.delete(key);
      const peers = voicePeers.get(key);
      if (peers) {
        for (const uid of [...peers]) {
          leaveVoiceKey(uid, key);
        }
      }
    }
  };

  return {
    joinChat,
    sendChat,
    reactToMessage,
    setTyping,
    leaveChat,
    joinVoice,
    setVoiceStatus,
    relaySignal,
    leaveVoice,
    removeUserFromMatch,
    handleDisconnect,
    cleanupMatch,
  };
}
