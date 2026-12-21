import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyMatchMove,
  applyMatchRoll,
  createMatchState,
  getRanking,
  rollFairDice,
} from '../game/ludoRules.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturesPath = path.resolve(
  __dirname,
  '../../mobile/__tests__/fixtures/classicGoldenVectors.json',
);
const fixtures = JSON.parse(fs.readFileSync(fixturesPath, 'utf8'));

test('rollFairDice produces integers in 1..6', () => {
  for (let i = 0; i < 50; i += 1) {
    const val = rollFairDice();
    assert.equal(Number.isInteger(val), true);
    assert.equal(val >= 1 && val <= 6, true);
  }
});

for (const vector of fixtures.vectors) {
  test(`golden vector parity: ${vector.id} — ${vector.description}`, () => {
    let state = {
      ...createMatchState(vector.players, vector.humanColor),
      tokens: {
        red: [...vector.initialTokens.red],
        green: [...vector.initialTokens.green],
        yellow: [...vector.initialTokens.yellow],
        blue: [...vector.initialTokens.blue],
      },
      turnIdx: vector.initialTurnIdx,
    };

    for (const step of vector.steps) {
      if (step.action === 'roll') {
        state = applyMatchRoll(state, step.dice);
      } else if (step.action === 'move' || step.action === 'invalidMove') {
        const before = state;
        state = applyMatchMove(state, step.tokenIndex);
        if (step.action === 'invalidMove') {
          assert.deepEqual(state, before);
        }
      }

      if (step.expectedPhase !== undefined) {
        assert.equal(state.phase, step.expectedPhase);
      }
      if (step.expectedTurnColor !== undefined) {
        assert.equal(
          state.activeColors[state.turnIdx],
          step.expectedTurnColor,
        );
      }
      if (step.expectedSixes !== undefined) {
        assert.equal(state.sixes, step.expectedSixes);
      }
      if (step.expectedValidMoves !== undefined) {
        assert.deepEqual(state.validMoves, step.expectedValidMoves);
      }
      if (step.expectedTokens) {
        for (const [color, expectedArr] of Object.entries(
          step.expectedTokens,
        )) {
          assert.deepEqual(state.tokens[color], expectedArr);
        }
      }
      if (step.expectedWinners !== undefined) {
        assert.deepEqual(state.winners, step.expectedWinners);
      }
      if (step.expectedRanking !== undefined) {
        assert.deepEqual(
          getRanking(state.winners, state.activeColors),
          step.expectedRanking,
        );
      }
    }
  });
}
