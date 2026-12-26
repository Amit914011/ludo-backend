export const MAX_PAYLOAD_BYTES = 2048;

const isPlainObject = (v) =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

const isNonEmptyString = (v, max = 64) =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= max;

const VALID_COLORS = new Set(['red', 'green', 'yellow', 'blue']);
const isValidOptionalColor = (v) => v === undefined || VALID_COLORS.has(v);

const EVENT_SCHEMAS = {
  'presence:ping': {
    required: [],
    optional: [],
    validate: () => null,
  },
  'presence:list': {
    required: [],
    optional: [],
    validate: () => null,
  },
  'quickmatch:invite': {
    required: ['opponentIds', 'players', 'tier', 'rulesetId', 'actionId'],
    optional: ['preferredColor'],
    validate: (p) => {
      if (p.players !== 2 && p.players !== 3 && p.players !== 4) {
        return 'players must be 2, 3, or 4';
      }
      if (!Array.isArray(p.opponentIds)) return 'opponentIds must be an array';
      if (p.opponentIds.length !== p.players - 1) {
        return `opponentIds must contain exactly ${p.players - 1} opponent(s)`;
      }
      const seen = new Set();
      for (const id of p.opponentIds) {
        if (!isNonEmptyString(id, 64)) return 'invalid opponentId';
        if (seen.has(id)) return 'duplicate opponentIds are not allowed';
        seen.add(id);
      }
      if (!isNonEmptyString(p.tier, 32)) return 'invalid tier';
      if (!isNonEmptyString(p.rulesetId, 32)) return 'invalid rulesetId';
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      if (!isValidOptionalColor(p.preferredColor)) return 'invalid preferredColor';
      return null;
    },
  },
  'quickmatch:respond': {
    required: ['inviteId', 'accept', 'actionId'],
    optional: [],
    validate: (p) => {
      if (!isNonEmptyString(p.inviteId, 64)) return 'invalid inviteId';
      if (typeof p.accept !== 'boolean') return 'accept must be boolean';
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      return null;
    },
  },
  'quickmatch:cancelInvite': {
    required: ['inviteId', 'actionId'],
    optional: [],
    validate: (p) => {
      if (!isNonEmptyString(p.inviteId, 64)) return 'invalid inviteId';
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      return null;
    },
  },
  'quickmatch:pending': {
    required: [],
    optional: [],
    validate: () => null,
  },
  'queue:join': {
    required: ['players', 'tier', 'rulesetId', 'actionId'],
    optional: ['preferredColor'],
    validate: (p) => {
      if (p.players !== 2 && p.players !== 3 && p.players !== 4) {
        return 'players must be 2, 3, or 4';
      }
      if (!isNonEmptyString(p.tier, 32)) return 'invalid tier';
      if (!isNonEmptyString(p.rulesetId, 32)) return 'invalid rulesetId';
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      if (!isValidOptionalColor(p.preferredColor)) return 'invalid preferredColor';
      return null;
    },
  },
  'queue:cancel': {
    required: ['actionId'],
    optional: [],
    validate: (p) =>
      isNonEmptyString(p.actionId, 64) ? null : 'invalid actionId',
  },
  'room:create': {
    required: ['players', 'rulesetId', 'actionId'],
    optional: ['preferredColor'],
    validate: (p) => {
      if (p.players !== 2 && p.players !== 3 && p.players !== 4) {
        return 'players must be 2, 3, or 4';
      }
      if (!isNonEmptyString(p.rulesetId, 32)) return 'invalid rulesetId';
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      if (!isValidOptionalColor(p.preferredColor)) return 'invalid preferredColor';
      return null;
    },
  },
  'room:join': {
    required: ['code', 'actionId'],
    optional: ['preferredColor'],
    validate: (p) => {
      if (!isNonEmptyString(p.code, 16)) return 'invalid room code';
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      if (!isValidOptionalColor(p.preferredColor)) return 'invalid preferredColor';
      return null;
    },
  },
  'room:ready': {
    required: ['ready', 'actionId'],
    optional: ['code'],
    validate: (p) => {
      if (typeof p.ready !== 'boolean') return 'ready must be boolean';
      if (p.code !== undefined && !isNonEmptyString(p.code, 16)) {
        return 'invalid room code';
      }
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      return null;
    },
  },
  'room:leave': {
    required: ['code', 'actionId'],
    optional: [],
    validate: (p) => {
      if (!isNonEmptyString(p.code, 16)) return 'invalid room code';
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      return null;
    },
  },
  'room:kick': {
    required: ['code', 'userId', 'actionId'],
    optional: [],
    validate: (p) => {
      if (!isNonEmptyString(p.code, 16)) return 'invalid room code';
      if (!isNonEmptyString(p.userId, 64)) return 'invalid userId';
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      return null;
    },
  },
  'room:setPlayers': {
    required: ['code', 'players', 'actionId'],
    optional: [],
    validate: (p) => {
      if (!isNonEmptyString(p.code, 16)) return 'invalid room code';
      if (p.players !== 2 && p.players !== 3 && p.players !== 4) {
        return 'players must be 2, 3, or 4';
      }
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      return null;
    },
  },
  'room:start': {
    required: ['code', 'actionId'],
    optional: [],
    validate: (p) => {
      if (!isNonEmptyString(p.code, 16)) return 'invalid room code';
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      return null;
    },
  },
  'match:roll': {
    required: ['matchId', 'turnId', 'actionId'],
    optional: [],
    validate: (p) => {
      if (!isNonEmptyString(p.matchId, 64)) return 'invalid matchId';
      if (!isNonEmptyString(p.turnId, 64)) return 'invalid turnId';
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      return null;
    },
  },
  'match:move': {
    required: ['matchId', 'turnId', 'tokenIndex', 'actionId'],
    optional: [],
    validate: (p) => {
      if (!isNonEmptyString(p.matchId, 64)) return 'invalid matchId';
      if (!isNonEmptyString(p.turnId, 64)) return 'invalid turnId';
      if (
        !Number.isInteger(p.tokenIndex) ||
        p.tokenIndex < 0 ||
        p.tokenIndex > 3
      ) {
        return 'tokenIndex must be 0..3';
      }
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      return null;
    },
  },
  'match:resync': {
    required: ['matchId', 'lastSeq'],
    optional: [],
    validate: (p) => {
      if (!isNonEmptyString(p.matchId, 64)) return 'invalid matchId';
      if (!Number.isInteger(p.lastSeq) || p.lastSeq < 0) {
        return 'lastSeq must be >= 0';
      }
      return null;
    },
  },
  'match:leave': {
    required: ['matchId', 'actionId'],
    optional: [],
    validate: (p) => {
      if (!isNonEmptyString(p.matchId, 64)) return 'invalid matchId';
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      return null;
    },
  },
  'chat:quick': {
    required: ['matchId', 'messageId', 'actionId'],
    optional: [],
    validate: (p) => {
      if (!isNonEmptyString(p.matchId, 64)) return 'invalid matchId';
      if (!isNonEmptyString(p.messageId, 32)) return 'invalid messageId';
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      return null;
    },
  },
  'chat:emoji': {
    required: ['matchId', 'emojiId', 'actionId'],
    optional: [],
    validate: (p) => {
      if (!isNonEmptyString(p.matchId, 64)) return 'invalid matchId';
      if (!isNonEmptyString(p.emojiId, 32)) return 'invalid emojiId';
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      return null;
    },
  },
  'room:invite': {
    required: ['targetUserId', 'roomCode', 'actionId'],
    optional: [],
    validate: (p) => {
      if (!isNonEmptyString(p.targetUserId, 64)) return 'invalid targetUserId';
      if (!isNonEmptyString(p.roomCode, 12)) return 'invalid roomCode';
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      return null;
    },
  },
  'match:rematchInvite': {
    required: ['targetUserId', 'roomCode', 'actionId'],
    optional: [],
    validate: (p) => {
      if (!isNonEmptyString(p.targetUserId, 64)) return 'invalid targetUserId';
      if (!isNonEmptyString(p.roomCode, 12)) return 'invalid roomCode';
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      return null;
    },
  },
  'teamChat:join': {
    required: ['matchId', 'actionId'],
    optional: [],
    validate: (p) => {
      if (!isNonEmptyString(p.matchId, 64)) return 'invalid matchId';
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      return null;
    },
  },
  'teamChat:send': {
    required: ['matchId', 'text', 'actionId'],
    optional: ['replyToMessageId'],
    validate: (p) => {
      if (!isNonEmptyString(p.matchId, 64)) return 'invalid matchId';
      if (typeof p.text !== 'string') return 'text must be a string';
      if (
        p.replyToMessageId !== undefined &&
        !isNonEmptyString(p.replyToMessageId, 64)
      ) {
        return 'invalid replyToMessageId';
      }
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      return null;
    },
  },
  'teamChat:react': {
    required: ['matchId', 'messageId', 'emoji', 'actionId'],
    optional: [],
    validate: (p) => {
      if (!isNonEmptyString(p.matchId, 64)) return 'invalid matchId';
      if (!isNonEmptyString(p.messageId, 64)) return 'invalid messageId';
      if (!isNonEmptyString(p.emoji, 16)) return 'invalid emoji';
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      return null;
    },
  },
  'teamChat:typing': {
    required: ['matchId', 'isTyping', 'actionId'],
    optional: [],
    validate: (p) => {
      if (!isNonEmptyString(p.matchId, 64)) return 'invalid matchId';
      if (typeof p.isTyping !== 'boolean') return 'isTyping must be boolean';
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      return null;
    },
  },
  'teamChat:leave': {
    required: ['matchId', 'actionId'],
    optional: [],
    validate: (p) => {
      if (!isNonEmptyString(p.matchId, 64)) return 'invalid matchId';
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      return null;
    },
  },
  'teamVoice:join': {
    required: ['matchId', 'actionId'],
    optional: ['status'],
    validate: (p) => {
      if (!isNonEmptyString(p.matchId, 64)) return 'invalid matchId';
      if (
        p.status !== undefined &&
        p.status !== 'muted' &&
        p.status !== 'unmuted' &&
        p.status !== 'disconnected'
      ) {
        return 'invalid status';
      }
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      return null;
    },
  },
  'teamVoice:offer': {
    required: ['matchId', 'targetUserId', 'sdp', 'actionId'],
    optional: [],
    validate: (p) => {
      if (!isNonEmptyString(p.matchId, 64)) return 'invalid matchId';
      if (!isNonEmptyString(p.targetUserId, 64)) return 'invalid targetUserId';
      if (!isPlainObject(p.sdp) || typeof p.sdp.sdp !== 'string') {
        return 'invalid sdp';
      }
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      return null;
    },
  },
  'teamVoice:answer': {
    required: ['matchId', 'targetUserId', 'sdp', 'actionId'],
    optional: [],
    validate: (p) => {
      if (!isNonEmptyString(p.matchId, 64)) return 'invalid matchId';
      if (!isNonEmptyString(p.targetUserId, 64)) return 'invalid targetUserId';
      if (!isPlainObject(p.sdp) || typeof p.sdp.sdp !== 'string') {
        return 'invalid sdp';
      }
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      return null;
    },
  },
  'teamVoice:iceCandidate': {
    required: ['matchId', 'targetUserId', 'candidate', 'actionId'],
    optional: [],
    validate: (p) => {
      if (!isNonEmptyString(p.matchId, 64)) return 'invalid matchId';
      if (!isNonEmptyString(p.targetUserId, 64)) return 'invalid targetUserId';
      if (!isPlainObject(p.candidate) || typeof p.candidate.candidate !== 'string') {
        return 'invalid ice candidate';
      }
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      return null;
    },
  },
  'teamVoice:leave': {
    required: ['matchId', 'actionId'],
    optional: [],
    validate: (p) => {
      if (!isNonEmptyString(p.matchId, 64)) return 'invalid matchId';
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      return null;
    },
  },
  'teamVoice:status': {
    required: ['matchId', 'status', 'actionId'],
    optional: [],
    validate: (p) => {
      if (!isNonEmptyString(p.matchId, 64)) return 'invalid matchId';
      if (
        p.status !== 'unmuted' &&
        p.status !== 'muted' &&
        p.status !== 'disconnected'
      ) {
        return 'invalid status';
      }
      if (!isNonEmptyString(p.actionId, 64)) return 'invalid actionId';
      return null;
    },
  },
};

export function validateSocketPayload(eventName, payload) {
  const schema = EVENT_SCHEMAS[eventName];
  if (!schema) {
    return { ok: false, code: 'INVALID_PAYLOAD', message: 'Unknown event' };
  }

  if (!isPlainObject(payload)) {
    return {
      ok: false,
      code: 'INVALID_PAYLOAD',
      message: 'Payload must be an object',
    };
  }

  try {
    const size = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    if (size > MAX_PAYLOAD_BYTES) {
      return {
        ok: false,
        code: 'INVALID_PAYLOAD',
        message: 'Payload exceeds maximum allowed size',
      };
    }
  } catch {
    return {
      ok: false,
      code: 'INVALID_PAYLOAD',
      message: 'Unserializable payload',
    };
  }

  const allowedKeys = new Set([...schema.required, ...schema.optional]);
  const keys = Object.keys(payload);

  for (const key of keys) {
    if (!allowedKeys.has(key)) {
      return {
        ok: false,
        code: 'INVALID_PAYLOAD',
        message: `Unknown field: ${key}`,
      };
    }
  }

  for (const reqKey of schema.required) {
    if (!(reqKey in payload)) {
      return {
        ok: false,
        code: 'INVALID_PAYLOAD',
        message: `Missing required field: ${reqKey}`,
      };
    }
  }

  const customErr = schema.validate(payload);
  if (customErr) {
    return { ok: false, code: 'INVALID_PAYLOAD', message: customErr };
  }

  return { ok: true };
}

export const REGISTERED_CLIENT_EVENTS = Object.keys(EVENT_SCHEMAS);
