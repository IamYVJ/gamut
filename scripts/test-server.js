/* ============================================================
   scripts/test-server.js — headless harness for the authoritative server.

   Runs the ENTIRE game loop with zero network and zero dependencies: it drives
   rooms.js + session.js directly through stub "sockets" (in-memory inboxes) and
   a controllable fake clock, so the 60s auto-reveal and 20s rejoin grace can be
   exercised in microseconds. `ws` is never imported.

   It plays a full multi-client match AND asserts the Part-D security
   guarantees a hostile client must not be able to break:
     • the server RECOMPUTES scores (a spoofed score:100 is ignored);
     • names are clamped to 16 chars and stripped of control characters;
     • only the room owner can start / advance / end / close;
     • a submit from a non-participant (or wrong round) is ignored;
     • a mid-game seat + score can only be reclaimed with the same clientId;
     • per-connection flooding is rate-limited (excess frames dropped);
     • malformed / oversized / shapeless frames never throw.

   Run:  node scripts/test-server.js   (or, from server/,  npm test)
   Exit code is non-zero if any assertion fails, so CI can gate on it.
   ============================================================ */
'use strict';

var rooms = require('../server/rooms.js');
var session = require('../server/session.js');
var Engine = require('../engine.js');

/* ---------- tiny assert framework ---------- */
var passed = 0, failed = 0;
function ok(cond, label) {
  if (cond) { passed++; }
  else { failed++; console.log('  ✗ FAIL: ' + label); }
}
function eq(actual, expected, label) {
  ok(actual === expected, label + '  (got ' + fmt(actual) + ', want ' + fmt(expected) + ')');
}
function fmt(v) { try { return JSON.stringify(v); } catch (_) { return String(v); } }
function section(name) { console.log('\n' + name); }

/* ---------- controllable fake clock ---------- */
function makeClock() {
  var t = 0, timers = [], seq = 1;
  return {
    now: function () { return t; },
    setTimeout: function (fn, ms) { var h = { id: seq++, at: t + Math.max(0, ms), fn: fn }; timers.push(h); return h; },
    clearTimeout: function (h) { var i = timers.indexOf(h); if (i >= 0) timers.splice(i, 1); },
    // advance virtual time, firing any timers that come due (in order)
    advance: function (ms) {
      var target = t + ms;
      timers.sort(function (a, b) { return a.at - b.at; });
      while (timers.length && timers[0].at <= target) {
        var h = timers.shift(); t = h.at; try { h.fn(); } catch (_) {}
      }
      t = target;
    }
  };
}

/* ---------- test rig: manager + sessions wired to in-memory inboxes ---------- */
function makeRig(opts) {
  opts = opts || {};
  var clock = makeClock();
  var inboxes = new Map();     // pid -> array of received messages
  function send(pid, msg) { var box = inboxes.get(pid); if (box) box.push(msg); }
  var manager = new rooms.RoomManager({
    send: send, clock: clock,
    roundTimeoutMs: opts.roundTimeoutMs,
    rejoinGraceMs: opts.rejoinGraceMs,
    idleMs: opts.idleMs,
    maxSpectators: opts.maxSpectators
  });
  var seq = 0;
  function client(sessOpts) {
    var pid = 'p' + (++seq);
    inboxes.set(pid, []);
    var sess = new session.Session(pid, manager, send, Object.assign({ clock: clock }, sessOpts || {}));
    var box = inboxes.get(pid);
    return {
      pid: pid,
      inbox: box,
      send: function (obj) { sess.handle(JSON.stringify(obj)); },   // simulate a JSON wire frame
      raw: function (str) { sess.handle(str); },                     // raw (possibly malformed) frame
      close: function () { sess.close(); },
      all: function (t) { return box.filter(function (m) { return m.t === t; }); },
      last: function (t) { var f = box.filter(function (m) { return m.t === t; }); return f.length ? f[f.length - 1] : null; },
      count: function (t) { return box.filter(function (m) { return m.t === t; }).length; },
      clear: function () { box.length = 0; }
    };
  }
  return { clock: clock, manager: manager, client: client };
}

/* Pull the current round's params off a client's last `round` message. */
function roundParams(c) { var r = c.last('round'); return r ? r.params : null; }
/* Find a player's row in a results/players array by pid. */
function rowOf(arr, pid) { for (var i = 0; i < arr.length; i++) if (arr[i].id === pid) return arr[i]; return null; }

/* ============================================================
   1. Full happy-path match + server-recomputes-scores
   ============================================================ */
function testHappyPath() {
  section('1. Full match (create / join / round / reveal) + authoritative scoring');
  var rig = makeRig();
  var alice = rig.client();
  var bob = rig.client();

  alice.send({ t: 'create', name: 'Alice', clientId: 'ca' });
  var welcome = alice.last('welcome');
  ok(!!welcome, 'owner receives welcome');
  ok(welcome && welcome.isOwner === true, 'creator is flagged owner');
  var code = welcome && welcome.code;
  ok(/^[0-9]{4}$/.test(code || ''), 'room code is 4 digits');

  bob.send({ t: 'join', code: code, name: 'Bob', clientId: 'cb' });
  var bw = bob.last('welcome');
  ok(bw && bw.isOwner === false, 'joiner is not owner');
  eq(bw && bw.hostName, 'Alice', 'joiner sees owner name as hostName');
  var lobby = bob.last('lobby');
  ok(lobby && lobby.players.length === 2, 'lobby shows both players');
  eq(lobby && lobby.ownerId, alice.pid, 'lobby advertises the owner id');

  // Owner starts a Tempo round (numeric mode → deterministic scoring).
  alice.send({ t: 'start', gameKey: 'tempo' });
  var params = roundParams(alice);
  ok(params && params.bpm > 0, 'round params carry a bpm');
  var bpm = params.bpm;

  // Alice guesses exactly (perfect). Bob guesses off by 20 BUT claims score:100.
  alice.send({ t: 'submit', roundNo: 1, guessValue: bpm });
  bob.send({ t: 'submit', roundNo: 1, score: 100, guessValue: bpm + 20 });

  var reveal = alice.last('reveal');
  ok(!!reveal, 'reveal broadcast once all submit');
  var aRow = reveal && rowOf(reveal.results, alice.pid);
  var bRow = reveal && rowOf(reveal.results, bob.pid);
  eq(aRow && aRow.roundScore, 100, 'exact guess scores 100');

  var bExpected = Engine.clampScore(Engine.scoreTempo(bpm, bpm + 20).score);
  eq(bRow && bRow.roundScore, bExpected, 'off guess scores the recomputed value');
  ok(bRow && bRow.roundScore !== 100, 'spoofed score:100 was IGNORED (server recomputed)');
  eq(bRow && bRow.total, bExpected, 'total accumulates the recomputed score');
}

/* ============================================================
   2. Owner-only enforcement
   ============================================================ */
function testOwnerOnly() {
  section('2. Only the owner can drive the match');
  var rig = makeRig();
  var alice = rig.client(); var bob = rig.client();
  alice.send({ t: 'create', name: 'Alice', clientId: 'ca' });
  var code = alice.last('welcome').code;
  bob.send({ t: 'join', code: code, name: 'Bob', clientId: 'cb' });

  bob.clear();
  bob.send({ t: 'start', gameKey: 'angle' });     // non-owner tries to start
  ok(bob.last('denied'), 'non-owner start is denied');
  eq(bob.count('round'), 0, 'no round is broadcast on a denied start');
  var room = rig.manager.rooms.get(code);
  eq(room.phase, 'lobby', 'room stays in lobby after a denied start');

  // Owner starts; non-owner tries to reveal / end / close — all denied.
  alice.send({ t: 'start', gameKey: 'angle' });
  bob.clear();
  bob.send({ t: 'reveal' });
  bob.send({ t: 'endMatch' });
  bob.send({ t: 'close' });
  eq(bob.count('denied'), 3, 'non-owner reveal/endMatch/close all denied');
  eq(room.phase, 'round', 'room still mid-round after denied owner intents');
  ok(rig.manager.rooms.has(code), 'room not closed by a non-owner');
}

/* ============================================================
   3. Submit guards: non-participant + wrong round ignored
   ============================================================ */
function testSubmitGuards() {
  section('3. Submits from non-participants / wrong round are ignored');
  var rig = makeRig();
  var alice = rig.client(); var bob = rig.client();
  alice.send({ t: 'create', name: 'Alice', clientId: 'ca' });
  var code = alice.last('welcome').code;
  bob.send({ t: 'join', code: code, name: 'Bob', clientId: 'cb' });

  alice.send({ t: 'start', gameKey: 'count' });    // participants: alice, bob
  var carol = rig.client();
  carol.send({ t: 'join', code: code, name: 'Carol', clientId: 'cc' });  // joins mid-round
  var room = rig.manager.rooms.get(code);
  ok(!room.roundParticipants.has(carol.pid), 'mid-round joiner is NOT a participant');

  carol.send({ t: 'submit', roundNo: 1, guessValue: 10 });
  var cPlayer = room.players.get(carol.pid);
  eq(cPlayer.submitted, false, 'non-participant submit does not register');

  // Wrong round number from a real participant is ignored.
  bob.send({ t: 'submit', roundNo: 999, guessValue: 10 });
  eq(room.players.get(bob.pid).submitted, false, 'submit with wrong roundNo ignored');

  // Correct submit registers.
  bob.send({ t: 'submit', roundNo: 1, guessValue: 10 });
  eq(room.players.get(bob.pid).submitted, true, 'correct submit registers');
  // Round is still open because Alice (a participant) hasn't submitted.
  eq(room.phase, 'round', 'reveal waits on the remaining participant');
}

/* ============================================================
   4. Input sanitization: name clamp + control-char strip
   ============================================================ */
function testSanitize() {
  section('4. Name is clamped to 16 chars and stripped of control characters');
  var rig = makeRig();
  var a = rig.client();
  a.send({ t: 'create', name: 'X'.repeat(50), clientId: 'ca' });
  var code = a.last('welcome').code;
  var room = rig.manager.rooms.get(code);
  var aName = room.players.get(a.pid).name;
  eq(aName.length, 16, 'over-long name clamped to 16');

  var b = rig.client();
  b.send({ t: 'join', code: code, name: 'Bo b', clientId: 'cb' });
  eq(room.players.get(b.pid).name, 'Bob', 'control characters stripped from name');

  // Empty-after-strip name falls back to a default, never blank.
  var c = rig.client();
  c.send({ t: 'join', code: code, name: ' ', clientId: 'cc' });
  ok(room.players.get(c.pid).name.length > 0, 'blank-after-strip name gets a fallback');
}

/* ============================================================
   5. Reconnect: seat + score reclaimed only with the same clientId
   ============================================================ */
function testReclaim() {
  section('5. Seat + score reclaimed by clientId (and only by clientId)');
  var rig = makeRig();
  var alice = rig.client(); var bob = rig.client();
  alice.send({ t: 'create', name: 'Alice', clientId: 'ca' });
  var code = alice.last('welcome').code;
  bob.send({ t: 'join', code: code, name: 'Bob', clientId: 'cb' });

  // Play one round so Bob banks a score.
  alice.send({ t: 'start', gameKey: 'tempo' });
  var bpm = roundParams(alice).bpm;
  alice.send({ t: 'submit', roundNo: 1, guessValue: bpm });
  bob.send({ t: 'submit', roundNo: 1, guessValue: bpm });     // Bob also perfect → 100
  var room = rig.manager.rooms.get(code);
  var bobTotal = room.players.get(bob.pid).total;
  ok(bobTotal === 100, 'Bob banked 100');

  // Bob drops, then returns with the SAME clientId → reclaims seat + total.
  bob.close();
  var bob2 = rig.client();
  bob2.send({ t: 'join', code: code, name: 'Bob', clientId: 'cb' });
  var reclaimedTotal = room.players.get(bob2.pid).total;
  eq(reclaimedTotal, 100, 'same clientId reclaims the banked total');
  eq(room.players.size, 2, 'reclaim did not leave a ghost seat');

  // A DIFFERENT clientId gets a fresh seat with zero total.
  var mallory = rig.client();
  mallory.send({ t: 'join', code: code, name: 'Mallory', clientId: 'zz' });
  eq(room.players.get(mallory.pid).total, 0, 'different clientId cannot inherit a score');
  eq(room.players.size, 3, 'new clientId adds a new seat');
}

/* ============================================================
   6. Mid-round reclaim within the grace window
   ============================================================ */
function testMidRoundReclaim() {
  section('6. Dropping mid-round and returning within grace resumes the round');
  var rig = makeRig({ roundTimeoutMs: 60000, rejoinGraceMs: 20000 });
  var alice = rig.client(); var bob = rig.client(); var carol = rig.client();
  alice.send({ t: 'create', name: 'Alice', clientId: 'ca' });
  var code = alice.last('welcome').code;
  bob.send({ t: 'join', code: code, name: 'Bob', clientId: 'cb' });
  carol.send({ t: 'join', code: code, name: 'Carol', clientId: 'cc' });

  alice.send({ t: 'start', gameKey: 'tempo' });   // 3 participants, none submitted yet
  var bpm = roundParams(alice).bpm;
  var room = rig.manager.rooms.get(code);

  bob.close();                                     // Bob drops before anyone submits
  eq(room.phase, 'round', 'round stays open — connected players still owe a guess');

  rig.clock.advance(5000);                         // still inside the 20s grace
  var bob2 = rig.client();
  bob2.send({ t: 'join', code: code, name: 'Bob', clientId: 'cb' });
  ok(bob2.last('round'), 'returning player gets the round resent within grace');

  alice.send({ t: 'submit', roundNo: 1, guessValue: bpm });
  carol.send({ t: 'submit', roundNo: 1, guessValue: bpm });
  bob2.send({ t: 'submit', roundNo: 1, guessValue: bpm });
  var reveal = alice.last('reveal');
  ok(reveal && rowOf(reveal.results, bob2.pid), 'resumed player appears in the reveal');
}

/* ============================================================
   7. Auto-reveal on timeout (AFK player can't stall the table)
   ============================================================ */
function testTimeout() {
  section('7. Round auto-reveals on timeout; a no-show scores 0');
  var rig = makeRig({ roundTimeoutMs: 1000 });
  var alice = rig.client(); var bob = rig.client();
  alice.send({ t: 'create', name: 'Alice', clientId: 'ca' });
  var code = alice.last('welcome').code;
  bob.send({ t: 'join', code: code, name: 'Bob', clientId: 'cb' });

  alice.send({ t: 'start', gameKey: 'tempo' });
  var bpm = roundParams(alice).bpm;
  alice.send({ t: 'submit', roundNo: 1, guessValue: bpm });   // Bob never submits
  var room = rig.manager.rooms.get(code);
  eq(room.phase, 'round', 'round open while the timer runs');

  rig.clock.advance(1000);                          // fire the auto-reveal timer
  var reveal = alice.last('reveal');
  ok(reveal && reveal.timedOut === true, 'reveal flagged as timed out');
  var bRow = rowOf(reveal.results, bob.pid);
  eq(bRow && bRow.roundScore, 0, 'no-show scores 0');
  eq(bRow && bRow.submitted, false, 'no-show marked not-submitted');
}

/* ============================================================
   8. Per-connection rate limiting
   ============================================================ */
function testRateLimit() {
  section('8. Flooding a connection is rate-limited');
  // Tiny bucket, no refill (clock is frozen) → exactly `bucketCap` frames pass.
  var rig = makeRig();
  var flooder = rig.client({ bucketCap: 3, refillPerSec: 1 });
  for (var i = 0; i < 12; i++) flooder.send({ t: 'join', code: 'zz', name: 'x', clientId: 'cf' });
  // A short bad code yields a 'rejected' per PROCESSED frame; drops produce nothing.
  eq(flooder.count('rejected'), 3, 'only bucketCap frames were processed, the rest dropped');
}

/* ============================================================
   9. Malformed / oversized / shapeless frames never throw
   ============================================================ */
function testRobustness() {
  section('9. Hostile/garbage frames are absorbed without throwing');
  var rig = makeRig();
  var c = rig.client({ maxMsgChars: 100 });
  var threw = false;
  try {
    c.raw('not-json{{{');
    c.raw('null');
    c.raw('[1,2,3]');
    c.raw(JSON.stringify({ noType: true }));
    c.raw(JSON.stringify({ t: 12345 }));
    c.raw(JSON.stringify({ t: 'x'.repeat(500) }));     // oversized (> maxMsgChars)
    c.raw(JSON.stringify({ t: 'submit', roundNo: NaN, guessValue: {} }));  // not in a room
  } catch (_) { threw = true; }
  ok(!threw, 'no frame threw');
  eq(rig.manager.rooms.size, 0, 'no garbage frame created a room');
}

/* ============================================================
   10. endMatch standings + close teardown
   ============================================================ */
function testEndAndClose() {
  section('10. endMatch produces sorted standings; close tears the room down');
  var rig = makeRig();
  var alice = rig.client(); var bob = rig.client();
  alice.send({ t: 'create', name: 'Alice', clientId: 'ca' });
  var code = alice.last('welcome').code;
  bob.send({ t: 'join', code: code, name: 'Bob', clientId: 'cb' });

  // One round where Bob wins.
  alice.send({ t: 'start', gameKey: 'tempo' });
  var bpm = roundParams(alice).bpm;
  alice.send({ t: 'submit', roundNo: 1, guessValue: bpm + 40 });   // worse
  bob.send({ t: 'submit', roundNo: 1, guessValue: bpm });          // perfect
  alice.send({ t: 'next' });

  alice.send({ t: 'endMatch' });
  var over = alice.last('matchover');
  ok(!!over, 'matchover broadcast');
  ok(over && over.results[0].id === bob.pid, 'standings sorted by total (winner first)');

  alice.send({ t: 'close' });
  ok(bob.last('ended'), 'everyone is told the room ended');
  eq(rig.manager.rooms.size, 0, 'closing destroys the room');
}

/* ============================================================
   11. Owner migration when the owner drops
   ============================================================ */
function testOwnerMigration() {
  section('11. Ownership migrates if the owner drops, and returns to them by clientId');
  var rig = makeRig();
  var alice = rig.client(); var bob = rig.client();
  alice.send({ t: 'create', name: 'Alice', clientId: 'ca' });
  var code = alice.last('welcome').code;
  bob.send({ t: 'join', code: code, name: 'Bob', clientId: 'cb' });
  var room = rig.manager.rooms.get(code);

  alice.close();                                   // owner drops
  eq(room.ownerId, bob.pid, 'ownership migrates to the remaining player');
  bob.clear();
  bob.send({ t: 'start', gameKey: 'tempo' });      // new owner can now drive
  ok(bob.last('round'), 'migrated owner can start a round');

  // Original owner returns with same clientId; Bob keeps ownership (already live).
  var alice2 = rig.client();
  alice2.send({ t: 'join', code: code, name: 'Alice', clientId: 'ca' });
  eq(room.ownerId, bob.pid, 'a live migrated owner is not displaced by the returnee');
}

/* ============================================================
   12. TV spectator: watches everything, scores nothing, drives nothing
   ============================================================ */
function testSpectator() {
  section('12. Spectator sees the match but is never seated, scored, or in control');
  var rig = makeRig();
  var alice = rig.client(); var bob = rig.client();
  alice.send({ t: 'create', name: 'Alice', clientId: 'ca' });
  var code = alice.last('welcome').code;
  bob.send({ t: 'join', code: code, name: 'Bob', clientId: 'cb' });
  var room = rig.manager.rooms.get(code);

  // A TV attaches while the room is in the lobby.
  var tv = rig.client();
  tv.send({ t: 'spectate', code: code, name: 'Living Room', clientId: 'tv1' });
  var w = tv.last('welcome');
  ok(w && w.spectator === true, 'spectator welcome carries spectator:true');
  ok(w && w.isOwner === false, 'spectator is never owner');
  ok(!room.players.has(tv.pid), 'spectator is NOT seated as a player');
  ok(room.spectators.has(tv.pid), 'spectator is tracked in the spectator map');
  var lob = tv.last('lobby');
  ok(lob && lob.players.length === 2, 'spectator sees the 2-player roster');
  eq(lob && lob.spectators, 1, 'lobby advertises the watcher count');
  var aliceLob = alice.last('lobby');
  eq(aliceLob && aliceLob.spectators, 1, 'players also see the watcher count');

  // Owner starts a round — the spectator receives the stimulus broadcast…
  alice.send({ t: 'start', gameKey: 'tempo' });
  var tvRound = tv.last('round');
  ok(!!tvRound, 'spectator receives the round (the challenge) broadcast');
  ok(!room.roundParticipants.has(tv.pid), 'spectator is NOT a round participant');

  // …but a spectator submit is ignored, and the reveal does NOT wait on the TV.
  var bpm = roundParams(alice).bpm;
  tv.send({ t: 'submit', roundNo: 1, guessValue: bpm });   // should be a no-op
  ok(!room.players.has(tv.pid), 'a spectator submit does not create a seat');
  eq(room.phase, 'round', 'spectator submit does not itself trigger a reveal');

  alice.send({ t: 'submit', roundNo: 1, guessValue: bpm });
  bob.send({ t: 'submit', roundNo: 1, guessValue: bpm });
  var reveal = tv.last('reveal');
  ok(!!reveal, 'spectator receives the reveal broadcast');
  ok(!rowOf(reveal.results, tv.pid), 'spectator is absent from the scored results');
  eq(reveal.results.length, 2, 'only the 2 real players are scored');

  // A spectator cannot drive the match.
  tv.clear();
  tv.send({ t: 'start', gameKey: 'angle' });
  tv.send({ t: 'endMatch' });
  tv.send({ t: 'close' });
  eq(tv.count('round'), 0, 'spectator start is refused (no new round)');
  ok(rig.manager.rooms.has(code), 'spectator close does not tear down the room');
}

/* ============================================================
   13. Spectator: mid-match catch-up, cap, reclaim, disconnect cleanup
   ============================================================ */
function testSpectatorLifecycle() {
  section('13. Spectator catch-up / cap / clientId reclaim / disconnect cleanup');

  // -- mid-round catch-up: a TV that attaches during a round gets stimulus+board
  var rig = makeRig();
  var alice = rig.client(); var bob = rig.client();
  alice.send({ t: 'create', name: 'Alice', clientId: 'ca' });
  var code = alice.last('welcome').code;
  bob.send({ t: 'join', code: code, name: 'Bob', clientId: 'cb' });
  alice.send({ t: 'start', gameKey: 'tempo' });
  var bpm = roundParams(alice).bpm;
  alice.send({ t: 'submit', roundNo: 1, guessValue: bpm });   // 1 of 2 locked in

  var tv = rig.client();
  tv.send({ t: 'spectate', code: code, name: 'TV', clientId: 'tv1' });
  ok(tv.last('round'), 'mid-round spectator is caught up with the current challenge');
  var wb = tv.last('waiting');
  ok(wb && wb.players.length === 2, 'mid-round spectator gets the current waiting board');
  var room = rig.manager.rooms.get(code);
  eq(room.phase, 'round', 'attaching a spectator mid-round does not disturb the phase');

  // -- reveal-phase catch-up: a TV that attaches after the reveal sees results
  bob.send({ t: 'submit', roundNo: 1, guessValue: bpm });     // triggers reveal
  eq(room.phase, 'reveal', 'round revealed once both players submit');
  var tv2 = rig.client();
  tv2.send({ t: 'spectate', code: code, name: 'TV2', clientId: 'tv2' });
  var late = tv2.last('reveal');
  ok(late && late.results.length === 2, 'reveal-phase spectator catches up on the last reveal');

  // -- clientId reclaim: same TV re-spectating does not double-count
  eq(room.spectators.size, 2, 'two distinct spectators are counted');
  tv2.send({ t: 'spectate', code: code, name: 'TV2', clientId: 'tv2' });  // same clientId
  // (second spectate from the same live socket is refused as already-in-room;
  //  the reclaim path is exercised by a NEW socket bearing the same clientId)
  tv2.close();
  var tv2b = rig.client();
  tv2b.send({ t: 'spectate', code: code, name: 'TV2', clientId: 'tv2' });
  eq(room.spectators.size, 2, 'same clientId reclaims its watcher slot (no phantom)');

  // -- disconnect cleanup: a TV leaving frees its slot and the pid binding
  tv.close();
  ok(!room.spectators.has(tv.pid), 'disconnecting spectator is removed from the map');
  ok(!rig.manager.pidRoom.has(tv.pid), 'disconnecting spectator frees its pid binding');

  // -- cap: with a max of 2 watchers, a 3rd is refused (and stays unbound)
  var rig2 = makeRig({ maxSpectators: 2 });
  var host = rig2.client();
  host.send({ t: 'create', name: 'Host', clientId: 'ch' });
  var code2 = host.last('welcome').code;
  var s1 = rig2.client(); s1.send({ t: 'spectate', code: code2, name: 'A', clientId: 's1' });
  var s2 = rig2.client(); s2.send({ t: 'spectate', code: code2, name: 'B', clientId: 's2' });
  var s3 = rig2.client(); s3.send({ t: 'spectate', code: code2, name: 'C', clientId: 's3' });
  var room2 = rig2.manager.rooms.get(code2);
  eq(room2.spectators.size, 2, 'spectator cap is enforced');
  ok(s3.last('rejected'), 'the over-cap spectator is told the room is full');
  ok(!rig2.manager.pidRoom.has(s3.pid), 'a refused spectator is left unbound (free to retry)');
}

/* ============================================================
   14. A watched room survives idle-GC until the last viewer leaves
   ============================================================ */
function testSpectatorKeepsRoomAlive() {
  section('14. A watched room is not idle-GC\'d until the last viewer leaves');
  var rig = makeRig({ idleMs: 1000 });
  var alice = rig.client();
  alice.send({ t: 'create', name: 'Alice', clientId: 'ca' });
  var code = alice.last('welcome').code;
  var room = rig.manager.rooms.get(code);

  // A TV attaches, then the only player leaves — the room is now watcher-only.
  var tv = rig.client();
  tv.send({ t: 'spectate', code: code, name: 'TV', clientId: 'tv1' });
  alice.close();
  ok(room.hasConnected(), 'a room with a live viewer still reports as connected');

  // Idle well past idleMs — but a viewer is watching, so it must NOT be reaped.
  rig.clock.advance(2000);
  var reaped1 = rig.manager.sweep();
  ok(rig.manager.rooms.has(code), 'a watched room survives idle GC');
  eq(reaped1.indexOf(code), -1, 'sweep does not reap a room that is being watched');

  // The last viewer leaves → nothing connected → the room is now idle.
  tv.close();
  ok(!room.hasConnected(), 'with no players or viewers left, the room is idle');
  rig.clock.advance(2000);
  var reaped2 = rig.manager.sweep();
  ok(!rig.manager.rooms.has(code), 'once the last viewer leaves, the room is GC\'d');
  ok(reaped2.indexOf(code) !== -1, 'sweep reports the reaped room');
}

/* ============================================================
   15. The spatial modes play end-to-end and are re-scored server-side
   ============================================================ */
function testSpatialModes() {
  section('15. Spatial + judgement modes round-trip (server re-scores every one)');
  // Volume's guess is a fill HEIGHT but it's scored on VOLUME, so its exact
  // answer has to be found by inverting the vessel curve.
  function heightForVolume(shape, targetPct) {
    var lo = 0, hi = 100;
    for (var k = 0; k < 60; k++) {
      var mid = (lo + hi) / 2;
      if (Engine.vesselVolumePct(shape, mid) < targetPct) lo = mid; else hi = mid;
    }
    return (lo + hi) / 2;
  }
  // The target lives under a different key per mode; everything else is shared.
  // exact() is a guess that must score 100; off() one that must not.
  var twice = function (v) { return v * 2; };
  var modes = [
    { key: 'length',     target: 'pct' },
    { key: 'area',       target: 'areaPct' },
    { key: 'proportion', target: 'pct' },
    { key: 'speed',      target: 'speedPct' },
    { key: 'trajectory', target: 'landPct',   off: function (v) { return v > 50 ? v - 20 : v + 20; } },
    { key: 'fraction',   target: 'pct',       off: function (v) { return v > 50 ? v - 15 : v + 15; } },
    { key: 'volume',     target: 'targetPct',
      exact: function (p) { return heightForVolume(p.shape, p.targetPct); },
      off: function () { return 100; } },
    { key: 'curve',      target: 'lengthPct' },
    { key: 'stopwatch',  target: 'targetSec' }
  ];

  for (var i = 0; i < modes.length; i++) {
    var key = modes[i].key, targetKey = modes[i].target;
    var offFn = modes[i].off || twice;
    ok(Engine.GAME_KEYS.indexOf(key) !== -1, key + ': is an accepted game key');

    var rig = makeRig();
    var host = rig.client(), guest = rig.client();
    host.send({ t: 'create', name: 'Host', clientId: 'h-' + key });
    var code = host.last('welcome').code;
    guest.send({ t: 'join', code: code, name: 'Guest', clientId: 'g-' + key });

    host.send({ t: 'start', gameKey: key });
    var p = roundParams(host);
    ok(p && p[targetKey] > 0, key + ': server-generated params carry a positive ' + targetKey);
    // Same stimulus for everyone, or the leaderboard compares nothing.
    eq(JSON.stringify(roundParams(guest)), JSON.stringify(p),
       key + ': host and guest are sent identical params');

    var actual = modes[i].exact ? modes[i].exact(p) : p[targetKey];
    var offGuess = offFn(p[targetKey]);
    // Host nails it but under-claims; guest is way off but claims a perfect 100.
    host.send({ t: 'submit', roundNo: 1, guessValue: actual, score: 3 });
    guest.send({ t: 'submit', roundNo: 1, guessValue: offGuess, score: 100 });

    var reveal = host.last('reveal');
    ok(!!reveal, key + ': reveal broadcast once all submit');
    var hRow = reveal && rowOf(reveal.results, host.pid);
    var gRow = reveal && rowOf(reveal.results, guest.pid);
    eq(hRow && hRow.roundScore, 100, key + ': an exact guess scores 100 despite claiming 3');
    ok(gRow && gRow.roundScore !== 100, key + ': spoofed score:100 was IGNORED');
    eq(gRow && gRow.roundScore, Engine.clampScore(Engine.scoreGuess(key, p, offGuess).score),
       key + ': the off guess got the engine-recomputed value');
  }

  /* Speed's two params are drawn together on purpose: if distance were fixed,
     how long the traverse lasted would be a perfect proxy for speed and the mode
     would collapse into Time. Assert the traverse stays inside its window across
     the whole speed range, so that decoupling can't silently regress. */
  var minMs = Infinity, maxMs = -Infinity, minSpeed = Infinity, maxSpeed = -Infinity;
  var badDir = 0, badDist = 0;
  for (var n = 0; n < 4000; n++) {
    var sp = Engine.generateParams('speed');
    var ms = (sp.distancePct / sp.speedPct) * 1000;
    if (ms < minMs) minMs = ms;
    if (ms > maxMs) maxMs = ms;
    if (sp.speedPct < minSpeed) minSpeed = sp.speedPct;
    if (sp.speedPct > maxSpeed) maxSpeed = sp.speedPct;
    if (sp.dir !== 1 && sp.dir !== -1) badDir++;
    if (sp.distancePct < Engine.SPEED_MIN_DIST_PCT || sp.distancePct > Engine.SPEED_MAX_DIST_PCT) badDist++;
  }
  eq(badDir, 0, 'speed: dir is always +1 or -1');
  eq(badDist, 0, 'speed: distancePct never escapes its band');
  // Rounding distancePct to 1dp can push the traverse a hair past the window, so
  // allow a 1% tolerance rather than asserting the raw bounds.
  ok(minMs >= Engine.SPEED_MIN_TRAVEL_MS * 0.99 && maxMs <= Engine.SPEED_MAX_TRAVEL_MS * 1.01,
     'speed: traverse duration stays inside [' + Engine.SPEED_MIN_TRAVEL_MS + ', ' +
     Engine.SPEED_MAX_TRAVEL_MS + ']ms (got ' + Math.round(minMs) + '-' + Math.round(maxMs) + ')');
  ok(minSpeed >= Engine.SPEED_MIN_PCT && maxSpeed <= Engine.SPEED_MAX_PCT,
     'speed: speedPct never escapes its band');
  // The whole point of drawing distance AFTER speed: if travel time were a proxy
  // for speed, the mode would collapse into Time. Both must vary independently.
  ok(maxSpeed - minSpeed > (Engine.SPEED_MAX_PCT - Engine.SPEED_MIN_PCT) * 0.9,
     'speed: the full speed range is reachable, not just the middle');
  ok(maxMs - minMs > (Engine.SPEED_MAX_TRAVEL_MS - Engine.SPEED_MIN_TRAVEL_MS) * 0.9,
     'speed: travel time also varies widely, so it is not a proxy for speed');

  /* Judgement-mode generators: every target must be on screen and answerable
     with the guess control, or a round is unwinnable. */
  var badLand = 0, badApex = 0, badFrac = 0, badVol = 0, badCurve = 0, badKnot = 0, badWatch = 0;
  for (var g = 0; g < 4000; g++) {
    var tr = Engine.generateParams('trajectory');
    if (tr.landPct < 2 || tr.landPct > 98 || Math.abs(tr.landPct - tr.launchPct) < 39) badLand++;
    if (Engine.TRAJ_GROUND_PCT - tr.apexPct < 5) badApex++;
    var fr = Engine.generateParams('fraction');
    if (!(fr.pct > 0 && fr.pct < 100) || (fr.from !== 'left' && fr.from !== 'right')) badFrac++;
    var vo = Engine.generateParams('volume');
    if (Engine.VESSEL_SHAPES.indexOf(vo.shape) === -1 || !(vo.targetPct > 0 && vo.targetPct < 100)) badVol++;
    var cu = Engine.generateParams('curve');
    if (cu.lengthPct < Engine.CURVE_MIN_PCT - 0.5 || cu.lengthPct > Engine.CURVE_MAX_PCT + 0.5) badCurve++;
    for (var q = 0; q < cu.points.length; q++) {
      var kp = cu.points[q];
      if (kp.x < 0 || kp.x > 100 || kp.y < 0 || kp.y > Engine.CURVE_BOX_H) badKnot++;
    }
    var sw = Engine.generateParams('stopwatch');
    if (sw.targetSec < Engine.STOPWATCH_MIN_SEC || sw.targetSec > Engine.STOPWATCH_MAX_SEC ||
        !(sw.fadeSec > 0 && sw.fadeSec < sw.targetSec)) badWatch++;
  }
  eq(badLand, 0, 'trajectory: landing is on screen and a real throw away');
  eq(badApex, 0, 'trajectory: apex stays below the top of the field');
  eq(badFrac, 0, 'fraction: answer lies strictly inside the line');
  eq(badVol, 0, 'volume: known vessel and a target strictly between empty and full');
  eq(badCurve, 0, 'curve: unrolled length stays inside the guess bar range');
  eq(badKnot, 0, 'curve: every knot is inside the drawing box');
  eq(badWatch, 0, 'stopwatch: target in range and the clock fades before it');

  // Volume vs height must actually differ, or the mode is a height-matching test.
  var shapes = Engine.VESSEL_SHAPES, gaps = 0;
  for (var v = 0; v < shapes.length; v++) {
    eq(Math.round(Engine.vesselVolumePct(shapes[v], 100)), 100, shapes[v] + ': a full vessel is 100% volume');
    eq(Engine.vesselVolumePct(shapes[v], 0), 0, shapes[v] + ': an empty vessel is 0% volume');
    if (Math.abs(Engine.vesselVolumePct(shapes[v], 50) - 50) > 5) gaps++;
  }
  eq(gaps, shapes.length, 'volume: no vessel holds ~half its volume at half its height');
}

/* ============================================================
   16. engine.js and script.js still agree on every numeric formula

   engine.js's header documents the deliberate duplication: the browser keeps its
   own copies of these pure functions so the static site works with no build step
   and no module loader. That is a standing drift risk — a multiplier tweaked in
   one file and not the other would mean the server silently re-scores a player
   differently from what their own screen showed them. This section fuzzes both
   copies against each other so CI catches that the moment it happens.
   ============================================================ */
function extractFn(src, name) {
  var head = src.indexOf('function ' + name + '(');
  if (head < 0) return null;
  var depth = 0, i = src.indexOf('{', head);
  if (i < 0) return null;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(head, i + 1);
  }
  return null;
}

function testFormulaParity() {
  section('16. engine.js <-> script.js numeric formula parity');
  var fs = require('fs'), path = require('path');
  var scriptSrc = fs.readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8');

  // Every self-contained numeric scorer (Math.* only). Colour is excluded: its
  // deltaE path pulls in helpers and is covered through scoreGuess elsewhere.
  var names = ['scoreTime', 'scoreCount', 'scoreAngle', 'scorePitch', 'scoreTempo',
               'scoreLength', 'scoreArea', 'scoreProportion', 'scoreSpeed'];

  // A fixed LCG, so a failure reproduces exactly instead of appearing one run in ten.
  var seed = 20260913;
  function rnd() { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; }

  for (var n = 0; n < names.length; n++) {
    var name = names[n];
    var src = extractFn(scriptSrc, name);
    ok(!!src, name + ': found in script.js');
    if (!src) continue;

    var browserFn;
    try { browserFn = new Function('return (' + src + ');')(); }
    catch (e) { ok(false, name + ': script.js copy parses standalone'); continue; }

    var engineFn = Engine[name];
    ok(typeof engineFn === 'function', name + ': exported from engine.js');
    if (typeof engineFn !== 'function') continue;

    var mismatch = null;
    // Edge cases first (equal inputs, tiny target, wildly-off guess), then fuzz.
    var cases = [[1, 1], [0.5, 400], [400, 0.5], [12, 92], [92, 12], [60, 15]];
    for (var f = 0; f < 400; f++) cases.push([0.5 + rnd() * 400, 0.5 + rnd() * 400]);

    for (var c = 0; c < cases.length && !mismatch; c++) {
      var a = cases[c][0], b = cases[c][1];
      var ea = engineFn(a, b), ba = browserFn(a, b);
      var keys = Object.keys(ea);
      if (keys.join(',') !== Object.keys(ba).join(',')) {
        mismatch = 'shape ' + fmt(Object.keys(ba)) + ' vs ' + fmt(keys);
        break;
      }
      for (var k = 0; k < keys.length; k++) {
        if (ea[keys[k]] !== ba[keys[k]]) {
          mismatch = '(' + a + ', ' + b + ') → ' + keys[k] + ' ' +
                     fmt(ba[keys[k]]) + ' (script) vs ' + fmt(ea[keys[k]]) + ' (engine)';
          break;
        }
      }
    }
    ok(!mismatch, name + ': identical in both files' + (mismatch ? ' — DRIFT: ' + mismatch : ''));
  }

  /* The P2P host is the other authority: it must re-score from the round params
     exactly like the server, never trusting a peer's claimed score. Run the real
     hostRecordSubmit from script.js against a stub `mp` and the real Engine. */
  var hrsSrc = extractFn(scriptSrc, 'hostRecordSubmit');
  ok(!!hrsSrc, 'hostRecordSubmit: found in script.js');
  if (hrsSrc) {
    var stubMp = { gameKey: null, params: null, players: new Map() };
    var hostRecordSubmit = new Function('mp', 'Engine', 'return (' + hrsSrc + ');')(stubMp, Engine);
    eq(hostRecordSubmit.length, 2, 'hostRecordSubmit(id, guessValue): takes no score argument');
    var seat = function (id) {
      stubMp.players.set(id, { id: id, submitted: false, roundScore: null, guessValue: null });
      return stubMp.players.get(id);
    };
    var hrsModes = ['time', 'count', 'angle', 'pitch', 'tempo', 'length', 'area', 'proportion',
                    'speed', 'trajectory', 'fraction', 'volume', 'curve', 'stopwatch', 'colour'];
    var hrsBad = [];
    for (var hm = 0; hm < hrsModes.length; hm++) {
      var hk = hrsModes[hm];
      stubMp.gameKey = hk;
      stubMp.params = Engine.generateParams(hk, 'rgb');
      var offG = hk === 'colour' ? { r: 0, g: 0, b: 0 } : 1e6;
      var cheat = seat(hk + '-cheat');
      hostRecordSubmit(cheat.id, offG, 100);                 // a stray 3rd "score" arg is ignored
      var want = Engine.clampScore((Engine.scoreGuess(hk, stubMp.params, Engine.cleanGuess(hk, offG)) || { score: 0 }).score);
      if (cheat.roundScore !== want || !cheat.submitted) hrsBad.push(hk + ' got ' + cheat.roundScore + ' want ' + want);
      var junk = seat(hk + '-junk');
      hostRecordSubmit(junk.id, hk === 'colour' ? 'nope' : 'NaN');
      if (junk.roundScore !== 0 || junk.guessValue !== null) hrsBad.push(hk + ' junk → ' + fmt(junk));
    }
    eq(hrsBad.join('; '), '', 'P2P host re-scores every mode from params (claimed score and junk ignored)');
    // An exact guess must still score 100 — honest players lose nothing.
    stubMp.gameKey = 'time'; stubMp.params = { showMs: 4200, hue: 10 };
    var honest = seat('honest');
    hostRecordSubmit('honest', 4.2);
    eq(honest.roundScore, 100, 'P2P host: an exact Time guess scores 100 against the planned showMs');
  }

  /* The five judgement modes have NO copies in script.js: the browser calls
     Engine.* directly. That only holds if index.html actually loads engine.js,
     and before script.js — and if script.js hasn't grown a private copy that
     could drift. */
  var html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  var engAt = html.indexOf('src="engine.js"'), scrAt = html.indexOf('src="script.js"');
  ok(engAt !== -1 && scrAt !== -1 && engAt < scrAt, 'index.html loads engine.js before script.js');
  var privateCopies = ['scoreTrajectory', 'scoreFraction', 'scoreVolume', 'scoreCurve', 'scoreStopwatch',
                       'vesselRadius', 'vesselVolumePct', 'curveLengthPct'].filter(function (fnName) {
    return extractFn(scriptSrc, fnName) !== null;
  });
  eq(privateCopies.join(','), '', 'judgement-mode math lives only in engine.js (no script.js copies)');

  /* The other half of the drift risk: a mode the engine knows about but the home
     screen never offers (or vice versa). GAMES drives both the mode grid and the
     multiplayer picker, so its keys must be exactly GAME_KEYS. */
  var reg = scriptSrc.slice(scriptSrc.search(/const GAMES\s*=/));
  var regKeys = [];
  for (var m = 0; m < Engine.GAME_KEYS.length; m++) {
    // Top-level registry entries are indented exactly two spaces.
    if (new RegExp('\\n  ' + Engine.GAME_KEYS[m] + ': \\{').test(reg)) regKeys.push(Engine.GAME_KEYS[m]);
  }
  eq(regKeys.length, Engine.GAME_KEYS.length,
     'every Engine.GAME_KEYS mode has a GAMES entry in script.js');
  eq(Engine.GAME_KEYS.length, 15, 'GAME_KEYS covers all fifteen modes');
}

/* ---------- run all ---------- */
function run() {
  console.log('gamut server — headless authoritative-logic tests');
  testHappyPath();
  testOwnerOnly();
  testSubmitGuards();
  testSanitize();
  testReclaim();
  testMidRoundReclaim();
  testTimeout();
  testRateLimit();
  testRobustness();
  testEndAndClose();
  testOwnerMigration();
  testSpectator();
  testSpectatorLifecycle();
  testSpectatorKeepsRoomAlive();
  testSpatialModes();
  testFormulaParity();

  console.log('\n----------------------------------------');
  console.log(passed + ' passed, ' + failed + ' failed');
  if (failed > 0) { console.log('RESULT: FAIL'); process.exit(1); }
  console.log('RESULT: PASS');
}

run();
