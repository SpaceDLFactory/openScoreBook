import { describe, expect, it } from 'vitest';
import { runsScored } from './notation';
import type { Game } from './naver/parse';

/** a game of bare PAs: only what runsScored reads */
const game = (pas: { events: string[]; result?: string; batter?: string }[]) =>
  ({ pas: pas.map((p, i) => ({ inn: 1, top: true, result: p.result ?? null, events: p.events, batter: p.batter ?? `b${i}` })), names: {} }) as unknown as Game;

describe('runsScored', () => {
  it("credits a pinch runner's run to the batter he ran for", () => {
    expect(runsScored(game([{ events: ['A1 : 대주자 P1 (으)로 교체'] }, { events: ['1루주자 P1 : 홈인'] }]))).toEqual({ '1t': ['A1'] });
  });
  it('ends when a pinch runner has the name of the player he replaced (it looped forever)', () => {
    expect(runsScored(game([{ events: ['김민수 : 대주자 김민수 (으)로 교체'] }, { events: ['1루주자 김민수 : 홈인'] }]))).toEqual({ '1t': ['김민수'] });
  });
  it('ends when a player comes back in for his own pinch runner', () => {
    const g = game([{ events: ['A : 대주자 B (으)로 교체'] }, { events: ['B : 대주자 A (으)로 교체'] }, { events: ['1루주자 A : 홈인'] }]);
    expect(runsScored(g)['1t']).toHaveLength(1);
  });
});
