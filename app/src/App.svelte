<script lang="ts">
  import { isOver, pickSource, type GameSource } from './lib/source';
  import type { Game, ResClass } from './lib/naver/parse';
  import type { NaverGameMeta } from './lib/naver/types';
  import { caughtByResult, legacyLandings } from './lib/landings';
  import { eventsFromLegacy, foldLandings, landingsIn, newId, type GameEvent, type LandingEvent } from './lib/events';
  import * as store from './lib/store';
  import { backupName, backupText, planRestore, readBackup } from './lib/backup';
  import { isManualId, isSharedId, isView, type View } from './lib/views';
  import { engineEvents, manualGame, resolve, undoOf, type ManualEvent, type Now, type Setup as GameSetup } from './lib/manual';
  import { deriveSteps } from './lib/engine';
  import { savedParks, type Park } from './lib/stadiums';
  import Tabs from './components/Tabs.svelte';
  import GameSelect from './components/GameSelect.svelte';
  import Chart from './views/Chart.svelte';
  import Sheet from './views/Sheet.svelte';
  import Log from './views/Log.svelte';
  import Box from './views/Box.svelte';
  import Pitcher from './views/Pitcher.svelte';
  import WinProb from './views/WinProb.svelte';
  import Score from './views/Score.svelte';
  import Setup from './views/Setup.svelte';
  import Games from './views/Games.svelte';
  import Compare from './views/Compare.svelte';
  import Merge from './views/Merge.svelte';
  import { checkMerged, consensus, type Consensus } from './lib/consensus';
  import { summaryOf } from './lib/card';
  import { rosters, type Roster } from './lib/rosters';
  import { fetchShare } from './lib/shareApi';
  import { compareGames, type Comparison } from './lib/compare';

  let source: GameSource;
  const LAST_GAME = 'scorebook:game';
  const SAMPLE_SEEN = 'scorebook:sample'; // the sample comes once: deleting every game doesn't bring it back

  let games = $state<NaverGameMeta[]>([]);
  let game = $state<Game | null>(null);
  let events = $state<GameEvent[]>([]);
  const landings = $derived(landingsIn(foldLandings(events), game?.pas.length ?? 0));
  let saveError = $state<string | null>(null);
  let notice = $state<string | null>(null);
  let now = $state<Now | null>(null); // manual games: the situation for the input screen
  let loaded = $state(false);
  const manual = $derived(!!game && isManualId(game.gameId));
  /** a game shared with this browser: seen as it was shared; a copy can be edited */
  const readonly = $derived(!!game && isSharedId(game.gameId));
  let idx = $state(0);
  let view = $state<View>('chart');
  let error = $state<string | null>(null);

  const WIDE = matchMedia('(min-width: 1024px)');
  let wide = $state(WIDE.matches);
  WIDE.addEventListener('change', () => (wide = WIDE.matches));
  $effect(() => { document.body.classList.toggle('wide', wide); });

  const fin = $derived(game ? (game.pas.at(-1)?.after ?? { awayScore: now?.awayScore ?? 0, homeScore: now?.homeScore ?? 0 }) : null);

  // #pa-12 (chart at a PA) or #log, #box, ... (other views)
  function readHash(g: Game) {
    const m = location.hash.match(/^#pa-(\d+)$/);
    if (m) { view = 'chart'; idx = Math.min(+m[1], g.pas.length - 1); return; }
    const v = location.hash.slice(1);
    if (isView(v) && v !== 'chart' && !(v === 'score' && isSharedId(g.gameId))) view = v;
  }
  $effect(() => {
    if (!game) return;
    const h = view === 'chart' ? `#pa-${idx}` : `#${view}`;
    if (location.hash !== h) history.replaceState(null, '', h);
  });

  /** Fold a manual game's edits through the engine into the Game the views read. */
  async function manualFrom(id: string, evs: GameEvent[]) {
    const edits = evs.filter((e) => e.kind.startsWith('m.')) as unknown as ManualEvent[];
    const ee = engineEvents(resolve(edits));
    return manualGame(id, edits, await deriveSteps(ee.config, ee.events));
  }

  let opening = 0; // a later open (or a delete) makes an open still loading drop its result
  async function openGame(id: string, first = false) {
    const t = ++opening;
    const g = isManualId(id) ? null : await source.loadGame(id);
    let evs = await store.gameEvents(id);
    if (!g) {
      const m = await manualFrom(id, evs);
      if (t !== opening) return;
      try { localStorage.setItem(LAST_GAME, id); } catch { /* private mode */ }
      events = evs; idx = Math.max(0, m.game.pas.length - 1); now = m.now; game = m.game; view = isSharedId(id) ? 'box' : 'score';
      if (first) readHash(m.game);
      return;
    }
    now = null;
    if (!evs.length) {
      // first open since the event log: carry over what the prototype stored in localStorage (left in place)
      const legacy = eventsFromLegacy(id, legacyLandings(id));
      if (legacy.length) { await store.append(legacy); evs = await store.gameEvents(id); }
    }
    if (t !== opening) return;
    try { localStorage.setItem(LAST_GAME, id); } catch { /* private mode */ }
    events = evs;
    idx = 0;
    game = g;
    if (g.meta && !games.some((x) => x.gameId === id)) games = [g.meta, ...games];
    if (first) readHash(g);
  }

  const listed = async () => [...(await store.manualSetups()).map(manualMeta), ...(await source.listGames())];
  (async () => {
    await store.flushPending();
    source = await pickSource();
    games = await listed();
    let seen = games.some((g) => g.gameId === 'm-sample');
    try { seen ||= !!localStorage.getItem(SAMPLE_SEEN); localStorage.setItem(SAMPLE_SEEN, '1'); } catch { /* private mode */ }
    if (!games.length && !seen) { await addSample().catch(() => {}); games = await listed(); } // a fresh install starts with a made-up game
    // ?game= opens that game even when the list doesn't have it (e.g. an older game through the relay server)
    let pick = new URLSearchParams(location.search).get('game');
    // a share link (#share=id) brings that game in and opens it
    const shared = location.hash.match(/^#share=([A-Za-z0-9]{12})$/)?.[1];
    if (shared) {
      history.replaceState(null, '', '#');
      try { pick = await importShared(shared); } catch (e) { notice = `공유 기록 열기 실패: ${(e as Error).message}`; }
    }
    if (!pick) {
      try { pick = localStorage.getItem(LAST_GAME); } catch { /* private mode */ }
      if (!games.some((g) => g.gameId === pick)) pick = games[0]?.gameId ?? null;
    }
    if (!pick) return; // no games at all (a fresh install): the empty screen offers a manual one
    // the last game may not be loadable (offline and never cached): fall back to the others
    let firstErr: unknown = null;
    for (const id of [pick, ...games.map((g) => g.gameId).filter((id) => id !== pick)]) {
      try { await openGame(id, true); if (firstErr) notice = (firstErr as Error).message; return; } catch (e) { firstErr ??= e; }
    }
    throw firstErr;
  })().catch((e) => (error = e.message)).finally(() => (loaded = true));

  // A game in progress is reloaded every 15 s. Someone looking at the latest PA follows the new ones.
  const POLL_MS = 15_000;
  const live = $derived(!!game && !manual && !isOver(game.meta?.statusCode));
  $effect(() => {
    if (!live || !game) return;
    const id = game.gameId;
    const t = setInterval(async () => {
      try {
        const g = await source.loadGame(id);
        if (game?.gameId !== id) return;
        const follow = idx === game.pas.length - 1;
        game = g;
        if (follow) idx = g.pas.length - 1;
      } catch { /* offline or relay hiccup: try again next tick */ }
    }, POLL_MS);
    return () => clearInterval(t);
  });

  function switchGame(id: string) {
    scrollTo(0, 0);
    notice = null;
    // keep the current game on screen when the other one can't be loaded (e.g. offline and never opened)
    openGame(id).catch((e) => (notice = e.message));
  }
  // ---- manual scoring
  function manualMeta(e: GameEvent): NaverGameMeta {
    const s = (e as unknown as { setup: GameSetup }).setup;
    return { gameId: e.gameId, gameDate: s.date, stadium: s.stadium, awayTeamName: s.awayName, homeTeamName: s.homeName, statusCode: 'MANUAL' };
  }
  async function addSample() {
    const { default: sample } = await import('./lib/sample-game.json');
    const at = Date.now();
    await store.append(sample.map((e) => ({ ...e, id: newId(), gameId: 'm-sample', at })) as unknown as GameEvent[]);
  }
  // earlier games are the list of parks the user has made
  let parks = $state<Park[]>([]);
  // and the teams and players they used
  let teamRosters = $state<Record<string, Roster>>({});
  $effect(() => {
    void games;
    store.allEvents().then((all) => (teamRosters = rosters(all)), () => {});
  });
  $effect(() => {
    void games; // re-read when a game is added, deleted or restored
    store.manualSetups().then((l) => (parks = savedParks(l.map((e) => (e as unknown as { setup: GameSetup }).setup))));
  });
  async function createGame(setup: GameSetup) {
    const id = `m-${Date.now().toString(36)}`;
    const ev = { kind: 'm.setup', setup: $state.snapshot(setup), id: newId(), gameId: id, at: Date.now() } as GameEvent;
    await store.record(ev).catch((err) => (saveError = `기록 저장 실패: ${err?.message ?? err}`));
    games = [manualMeta(ev), ...games];
    await openGame(id);
  }
  async function recordManual(list: ManualEvent[]) {
    if (!game || readonly) return;
    const id = game.gameId;
    for (const e of list) {
      // plain copy: values bound in the input screen are Svelte proxies, which IndexedDB can't clone
      const ev = { ...$state.snapshot(e), id: newId(), gameId: id, at: Date.now() } as GameEvent;
      events.push(ev);
      store.record(ev).then(() => (saveError = null), (err) => (saveError = `기록 저장 실패: ${err?.message ?? err}`));
    }
    const m = await manualFrom(id, $state.snapshot(events) as GameEvent[]);
    if (game?.gameId !== id) return;
    now = m.now; game = m.game; idx = Math.max(0, m.game.pas.length - 1);
  }
  function undoManual() {
    const u = undoOf(events.filter((e) => e.kind.startsWith('m.')) as unknown as ManualEvent[]);
    if (!u || !game) return;
    const n = game.pas.length; // the PA the latest result finished (the next one opens with its first pitch)
    recordManual(u.undo);
    if (u.result && landings[n]) record({ kind: 'landing.clear', pa: n });
  }

  function go(i: number) { if (game) idx = Math.max(0, Math.min(game.pas.length - 1, i)); }
  function pick(i: number) { go(i); view = 'chart'; scrollTo(0, 0); }
  function select(v: View) { view = v; scrollTo(0, 0); }

  // ---- landing edits (current PA): append to the log; the view folds it
  const pa = $derived(game?.pas[idx]);
  function record(e: LandingEvent) {
    if (!game || readonly) return;
    const ev: GameEvent = { ...e, id: newId(), gameId: game.gameId, at: Date.now() };
    events.push(ev);
    // a failed write stays queued and is retried with the next edit; the banner clears once one lands
    store.record(ev).then(() => (saveError = null), (err) => (saveError = `기록 저장 실패: ${err?.message ?? err}`));
  }
  function tap([x, y]: [number, number]) {
    if (!pa) return;
    if (landings[pa.no]) record({ kind: 'landing.path', pa: pa.no, x, y });
    else record({ kind: 'landing.set', pa: pa.no, x, y, res: pa.res, inn: pa.inn, batter: pa.batter, result: pa.result });
  }
  function undo() { if (pa && landings[pa.no]) record({ kind: 'landing.undo', pa: pa.no }); }
  function clear() { if (pa && landings[pa.no]) record({ kind: 'landing.clear', pa: pa.no }); }
  function setRes(r: ResClass) { if (pa && landings[pa.no]) record({ kind: 'landing.res', pa: pa.no, res: r, manual: r !== pa.res }); }
  function setTraj(t: string) { if (pa && landings[pa.no]) record({ kind: 'landing.traj', pa: pa.no, traj: t }); }
  function setHang(sec: number | null) { if (pa && landings[pa.no]) record({ kind: 'landing.hang', pa: pa.no, sec }); }
  /** the same as the result implies is stored as "automatic", so only real corrections read as corrections */
  function setCaught(v: boolean) { if (pa && landings[pa.no]) record({ kind: 'landing.caught', pa: pa.no, caught: v === caughtByResult(pa.result) ? null : v }); }
  function exportJSON() {
    const data = { gameId: game?.gameId, landings, events: $state.snapshot(events) };
    return navigator.clipboard.writeText(JSON.stringify(data, null, 2)).then(() => true, () => false);
  }

  // ---- game list
  let back: View = 'chart';
  function showGames() { if (view !== 'games') back = view; view = 'games'; scrollTo(0, 0); }
  function openFromList(id: string) {
    notice = null;
    if (id === game?.gameId) { view = back; return; }
    openGame(id).then(() => { if (view === 'games') view = 'chart'; scrollTo(0, 0); }, (e) => (notice = e.message));
  }
  async function removeGame(id: string) {
    info = null; notice = null;
    opening++; // an open still loading (maybe this game) is dropped
    // close it first, so nothing can be scored into it while it is being deleted
    if (game?.gameId === id) { game = null; events = []; now = null; view = 'games'; }
    try { if (localStorage.getItem(LAST_GAME) === id) localStorage.removeItem(LAST_GAME); } catch { /* private mode */ }
    try { await store.deleteGame(id); } catch (err) { notice = `삭제 실패: ${(err as Error).message}`; }
    games = await listed();
  }

  // ---- comparing two records of one game
  let comparison = $state<{ c: Comparison; labelA: string; labelB: string } | null>(null);
  let comparing = 0; // a newer compare, or leaving the list, drops one still loading
  async function compare(a: string, b: string) {
    notice = null;
    const t = ++comparing;
    const load = async (id: string) => {
      const evs = await store.gameEvents(id);
      return { game: (await manualFrom(id, evs)).game, landings: foldLandings(evs) };
    };
    const label = (id: string) => {
      const g = games.find((x) => x.gameId === id);
      return g ? [g.gameDate, `${g.awayTeamName} : ${g.homeTeamName}`, g.stadium].filter(Boolean).join(' · ') : id;
    };
    try {
      const [x, y] = await Promise.all([load(a), load(b)]);
      if (t !== comparing || view !== 'games') return;
      comparison = { c: compareGames(x.game, x.landings, y.game, y.landings), labelA: label(a), labelB: label(b) };
      view = 'compare'; scrollTo(0, 0);
    } catch (err) { if (t === comparing) notice = `비교 실패: ${(err as Error).message}`; }
  }

  // ---- merging several records of one game by vote
  let merging = $state<{ c: Consensus; labels: { label: string; text: string }[]; check: { pas: number; issues: string[]; score: string }; from: string } | null>(null);
  let mergeTok = 0;
  const gameLabel = (id: string) => {
    const g = games.find((x) => x.gameId === id);
    return g ? [g.gameDate, `${g.awayTeamName} : ${g.homeTeamName}`, g.stadium].filter(Boolean).join(' · ') : id;
  };
  async function merge(ids: string[]) {
    notice = null;
    const t = ++mergeTok;
    try {
      const sources = await Promise.all(ids.map(async (id, i) => {
        const evs = await store.gameEvents(id);
        const edits = resolve(evs.filter((e) => e.kind.startsWith('m.')) as unknown as ManualEvent[]);
        const ee = engineEvents(edits), steps = await deriveSteps(ee.config, ee.events);
        return { label: 'ABCDEFGH'[i], edits, steps, game: manualGame(id, edits, steps).game, landings: foldLandings(evs) };
      }));
      const c = consensus(sources);
      // replay the merged record as the app will when it is opened
      const ee = engineEvents(c.edits), m = manualGame('m-merge', c.edits, await deriveSteps(ee.config, ee.events));
      if (t !== mergeTok || view !== 'games') return;
      const check = { pas: m.game.pas.length, issues: checkMerged(c, m.game, m.now.issues), score: `${m.game.awayName} ${m.now.awayScore} : ${m.now.homeScore} ${m.game.homeName}` };
      merging = { c, labels: ids.map((id, i) => ({ label: 'ABCDEFGH'[i], text: gameLabel(id) })), check, from: ids[0] };
      view = 'merge'; scrollTo(0, 0);
    } catch (err) { if (t === mergeTok) notice = `합의 실패: ${(err as Error).message}`; }
  }
  async function saveMerge() {
    if (!merging) return;
    const id = `m-merge-${Date.now().toString(36)}`, at = Date.now();
    // plain copies (IndexedDB can't clone the state proxies), without the log position they had in their own record
    const evs = $state.snapshot([...merging.c.edits, ...merging.c.landings])
      .map((e) => { const { seq: _, ...rest } = e as Partial<GameEvent>; return { ...rest, id: newId(), gameId: id, at } as GameEvent; });
    try { await store.importEvents(evs); } catch (err) { notice = `저장 실패: ${(err as Error).message}`; return; }
    // stored: whatever happens next, this merge is done
    merging = null; view = 'games';
    try {
      games = await listed();
      await openGame(id);
      info = '합의 기록을 새 경기로 저장했어요.';
    } catch (err) { notice = `합의 기록은 저장했지만 열지 못했어요: ${(err as Error).message}`; }
  }

  // ---- a game shared by link: kept as its own game (m-share-<id>), opened again if already here
  async function importShared(id: string): Promise<string> {
    const gameId = `m-share-${id}`;
    if (!games.some((g) => g.gameId === gameId)) {
      const { events: evs } = await fetchShare(id);
      await store.importEvents(evs.map((e, i) => ({ ...e, id: `share-${id}-${i}`, gameId })));
      games = await listed();
      info = '공유받은 기록을 가져왔어요. 목록에서 지울 수 있어요.';
    }
    return gameId;
  }

  /** a shared game as a game of this browser's own, to edit */
  async function copyShared() {
    if (!game || !readonly) return;
    const id = `m-${Date.now().toString(36)}`, at = Date.now();
    const evs = ($state.snapshot(events) as GameEvent[]).map(({ seq: _, ...e }) => ({ ...e, id: newId(), gameId: id, at }) as GameEvent);
    try {
      await store.importEvents(evs);
      games = await listed();
      await openGame(id);
      info = '복사했어요. 이 기록은 고칠 수 있어요.';
    } catch (err) { notice = `복사 실패: ${(err as Error).message}`; }
  }

  // ---- backup: a file with every game of this browser; restoring adds what this browser doesn't have
  let info = $state<string | null>(null);
  // a newer version of the app took over in the background (main.ts); its screens show after a reload
  let updated = $state(false);
  $effect(() => {
    const on = () => (updated = true);
    addEventListener('app-updated', on);
    return () => removeEventListener('app-updated', on);
  });
  async function saveBackup() {
    info = null; notice = null;
    // edits still waiting for IndexedDB go in too; a backup that would miss some is not made
    try { await store.flushPending(); } catch (err) { notice = `백업 실패: 저장 안 된 기록이 있어요. ${(err as Error).message}`; return; }
    const url = URL.createObjectURL(new Blob([backupText(await store.allEvents())], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url; a.download = backupName(); a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  async function restoreBackup(e: Event) {
    const input = e.currentTarget as HTMLInputElement, file = input.files?.[0];
    input.value = '';
    if (!file) return;
    info = null; notice = null;
    try {
      const events = readBackup(await file.text());
      await store.flushPending();
      const local = new Map<string, GameEvent[]>();
      for (const id of new Set(events.map((x) => x.gameId))) local.set(id, await store.gameEvents(id));
      const { add, copies } = planRestore(events, local);
      // replay every game that would change, as it would be, before storing anything
      for (const id of new Set(add.filter((x) => isManualId(x.gameId)).map((x) => x.gameId))) {
        const all = [...(local.get(id) ?? []), ...add.filter((x) => x.gameId === id)];
        try { await manualFrom(id, all); } catch { throw new Error('백업 파일의 경기 기록이 손상됐어요.'); }
      }
      const added = await store.importEvents(add);
      games = await listed();
      // show what came in: the newest restored game, or the game that got new edits
      const id = (added.findLast((x) => x.kind === 'm.setup') ?? added.at(-1))?.gameId;
      if (id) await openGame(id);
      info = added.length ? `기록 ${added.length}개를 가져왔어요.` + (copies.length ? ` 이 브라우저와 다르게 이어진 경기 ${copies.length}개는 합치지 않고 복원본으로 따로 저장했어요.` : '')
        : '새로 가져올 기록이 없어요.';
    } catch (err) { notice = `복원 실패: ${(err as Error).message}`; }
    scrollTo(0, 0);
  }

  function onkey(e: KeyboardEvent) {
    if (!game || view !== 'chart' || (e.target as HTMLElement).closest?.('input,textarea,select')) return;
    const nextInPlay = () => { const j = game!.pas.findIndex((p, i) => i > idx && p.inPlay); return j < 0 ? game!.pas.length - 1 : j; };
    const to = e.key === 'ArrowLeft' ? idx - 1 : e.key === 'ArrowRight' ? idx + 1 : e.key === 'n' || e.key === 'N' ? nextInPlay() : null;
    if (to == null) return;
    e.preventDefault();
    go(to);
  }
</script>

<svelte:window onkeydown={onkey} />

{#if saveError}<div class="err">{saveError}</div>{/if}
{#if notice}<div class="err" id="notice">{notice}</div>{/if}
{#if info}<div class="err info" id="info">{info}</div>{/if}
{#if updated}<div class="err info update" id="updated">새 버전이 준비됐어요. <button onclick={() => location.reload()}>새로고침</button></div>{/if}
{#if view === 'games'}
  <main class={wide ? 'dmain' : ''}><Games {games} current={game?.gameId ?? null} onopen={openFromList} ondelete={removeGame} oncompare={compare} onmerge={merge} oncancel={() => { comparing++; mergeTok++; }} onnew={() => (view = 'setup')} onclose={game ? () => (view = back) : null} /></main>
{:else if view === 'compare' && comparison}
  <main class={wide ? 'dmain' : ''}><Compare {...comparison} onclose={() => (view = 'games')} /></main>
{:else if view === 'merge' && merging}
  <main class={wide ? 'dmain' : ''}><Merge c={merging.c} labels={merging.labels} check={merging.check} onsave={saveMerge} onclose={() => (view = 'games')} /></main>
{:else if view === 'setup'}
  <main class={wide ? 'dmain' : ''}><Setup {parks} rosters={teamRosters} oncreate={createGame} oncancel={() => (view = game ? (manual ? 'score' : 'chart') : 'chart')} /></main>
{:else if error}
  <div class="err">{error}</div>
{:else if game && fin}
  {#if wide}
    <header class="dhead">
      <div class="dtitle"><b>{game.awayName} {fin.awayScore} : {fin.homeScore} {game.homeName}{#if live} <span class="live">LIVE</span>{/if}</b><span>{[game.meta?.gameDate, game.stadium, manual ? '직접 기록' : ''].filter(Boolean).join(' · ')}</span></div>
      <GameSelect {games} current={game.gameId} onchange={switchGame} />
      <button class="glistbtn" id="games" onclick={showGames}>목록</button>
      <button class="newgame" id="newgame" onclick={() => (view = 'setup')}>＋ 새 기록</button>
      <Tabs {view} {manual} {readonly} onselect={select} />
    </header>
  {:else}
    <div class="gbar">{#if live}<span class="live">LIVE</span>{/if}<GameSelect {games} current={game.gameId} onchange={switchGame} /><button class="glistbtn" id="games" onclick={showGames}>목록</button><button class="newgame" id="newgame" onclick={() => (view = 'setup')}>＋ 새 기록</button></div>
  {/if}

  {#if readonly}<div class="err info ro" id="readonly">공유받은 기록 · 읽기 전용 <button id="copyShared" onclick={copyShared}>복사해서 고치기</button></div>{/if}
  {#if view === 'score' && manual && !readonly && now}
    <main class={wide ? 'dmain' : ''}>{#key game.gameId}<Score {game} {now} onrecord={recordManual} onundo={undoManual} />{/key}</main>
  {:else if !game.pas.length}
    <div class="empty">아직 기록한 타석이 없어요.{#if manual} <b>기록</b> 탭에서 시작해요.{/if}</div>
  {:else if view === 'chart'}
    <Chart {game} {idx} {landings} {wide} {readonly} ongo={go} ontap={tap} onundo={undo} onclear={clear} onres={setRes} ontraj={setTraj} onhang={setHang} oncaught={setCaught} onexport={exportJSON} />
  {:else}
    <main class={wide ? `dmain v-${view}` : ''}>
      {#if view === 'sheet'}<Sheet {game} onpick={pick} />
      {:else if view === 'log'}<Log {game} onpick={pick} />
      {:else if view === 'box'}<Box {game} card={manual && now ? summaryOf(game, now) : undefined} events={() => $state.snapshot(events) as GameEvent[]} linkable={!readonly} />
      {:else if view === 'pitcher'}<Pitcher {game} {landings} onpick={pick} />
      {:else if view === 'wp' && !manual}<WinProb {game} onpick={pick} />{/if}
    </main>
  {/if}

  {#if !wide}<Tabs {view} {manual} {readonly} onselect={select} />{/if}
{:else if loaded}
  <div class="empty">경기가 없어요. <button class="newgame" id="newgame" onclick={() => (view = 'setup')}>＋ 새 기록</button></div>
{/if}

<!-- AGPL-3.0 section 13: whoever uses the app can get its source; a modified copy should point at its own -->
<footer class="source">
  <div class="backup"><button id="backup" onclick={saveBackup}>기록 백업</button><label>백업 복원<input id="restore" type="file" accept=".json,application/json" onchange={restoreBackup} hidden /></label></div>
  <a id="source" href="https://github.com/SpaceDLFactory/openScoreBook" target="_blank" rel="noopener">소스 코드 · AGPL-3.0</a>
</footer>
