/* ============================================================
   engine.js — Gamut's PURE game logic, shared by every transport.

   This module is deliberately DOM-free and side-effect-free so the exact
   same stimulus generation and scoring can run in three places:
     • the browser (single-player + P2P host)   — loaded as a classic
       <script>, it attaches to `window.Engine`;
     • the authoritative Node server (server/*)  — loaded via `require`,
       it exports the same API on `module.exports`;
     • the headless test harness.

   DUAL-TARGET: no ES-module `export` (so it stays a valid classic browser
   script) and no `require`/DOM/`window` access at load time. The UMD-lite
   footer wires it up for whichever host loaded it.

   ── Migration note ─────────────────────────────────────────────────────
   index.html now loads this file before script.js, as `window.Engine`.
   The five judgement modes (trajectory / fraction / volume / curve /
   stopwatch) were written against it and have NO copies in script.js — the
   browser calls Engine.* for their params and scoring. The original ten modes
   still carry their own copies in script.js; a follow-up can move them over
   too and delete the duplicates. Until then, KEEP THOSE TEN FORMULAS HERE
   IDENTICAL TO script.js (scripts/test-server.js section 16 fuzzes them).
   ============================================================ */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;   // Node
  else root.Engine = api;                                                    // browser global
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* ---------- color utilities ---------- */

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  function hslToRgb(h, s, l) {
    h = ((h % 360) + 360) % 360;
    s /= 100; l /= 100;
    var c = (1 - Math.abs(2 * l - 1)) * s;
    var x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    var m = l - c / 2;
    var r1, g1, b1;
    if      (h < 60)  { r1 = c; g1 = x; b1 = 0; }
    else if (h < 120) { r1 = x; g1 = c; b1 = 0; }
    else if (h < 180) { r1 = 0; g1 = c; b1 = x; }
    else if (h < 240) { r1 = 0; g1 = x; b1 = c; }
    else if (h < 300) { r1 = x; g1 = 0; b1 = c; }
    else              { r1 = c; g1 = 0; b1 = x; }
    return { r: (r1 + m) * 255, g: (g1 + m) * 255, b: (b1 + m) * 255 };
  }

  function cmykToRgb(c, m, y, k) {
    c /= 100; m /= 100; y /= 100; k /= 100;
    return {
      r: 255 * (1 - c) * (1 - k),
      g: 255 * (1 - m) * (1 - k),
      b: 255 * (1 - y) * (1 - k)
    };
  }

  // sRGB → linear → XYZ (D65) → Lab
  function rgbToLab(rgb) {
    var toLin = function (c) {
      c /= 255;
      return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    };
    var R = toLin(rgb.r), G = toLin(rgb.g), B = toLin(rgb.b);
    var x = (R * 0.4124564 + G * 0.3575761 + B * 0.1804375) / 0.95047;
    var y = (R * 0.2126729 + G * 0.7151522 + B * 0.0721750) / 1.00000;
    var z = (R * 0.0193339 + G * 0.1191920 + B * 0.9503041) / 1.08883;
    var f = function (t) { return t > 0.008856 ? Math.cbrt(t) : (7.787 * t + 16 / 116); };
    var fx = f(x), fy = f(y), fz = f(z);
    return { L: 116 * fy - 16, a: 500 * (fx - fy), b: 200 * (fy - fz) };
  }

  function deltaE76(rgb1, rgb2) {
    var l1 = rgbToLab(rgb1), l2 = rgbToLab(rgb2);
    var dL = l1.L - l2.L, da = l1.a - l2.a, db = l1.b - l2.b;
    return Math.sqrt(dL * dL + da * da + db * db);
  }

  /* ---------- pure scorers (0–100, no DOM) ---------- */

  function scoreTime(actualSec, guessSec) {
    var delta = Math.abs(actualSec - guessSec);
    return { score: Math.max(0, Math.round(100 - 150 * (delta / actualSec))), delta: delta };
  }
  function scoreCount(actual, guess) {
    var delta = Math.abs(actual - guess);
    return { score: Math.max(0, Math.round(100 - 140 * (delta / actual))), delta: delta };
  }
  function scoreAngle(actual, guess) {
    var diff = Math.abs(actual - guess) % 360;
    if (diff > 180) diff = 360 - diff;
    return { score: Math.max(0, Math.round(100 - diff * (100 / 90))), diff: diff };
  }
  function scoreColour(target, pick) {
    var dE = deltaE76(target, pick);
    return { score: Math.max(0, Math.round(100 - dE * 1.5)), dE: dE };
  }
  function scorePitch(target, guess) {
    var off = Math.abs(1200 * Math.log2(guess / target));   // cents
    return { score: Math.max(0, Math.round(100 - off / 6)), off: off };
  }
  function scoreTempo(actual, guess) {
    var delta = Math.abs(actual - guess);
    return { score: Math.max(0, Math.round(100 - 140 * (delta / actual))), delta: delta };
  }

  /* The four spatial modes all score on RELATIVE error, like Time/Count/Tempo
     above — only the multiplier differs, and each one is tuned to how precise
     human judgement actually is for that quantity:

       length     200  Reproducing a remembered line with a slider is the most
                       precise of the four, so it demands the most precision:
                       a 10% miss (visibly wrong) lands at 80, not 86.
       area       120  Area judgement is famously compressive — people
                       systematically UNDERestimate large areas by 20–30% — so
                       the curve is deliberately the most forgiving here.
       proportion 150  Part-of-whole ratio judgement sits in between.
       speed      150  Matched against a live preview, so mid-range precision.

     Note the asymmetry inherent in relative error: a fixed miss costs more
     against a small target than a large one. That is intentional and matches
     the existing modes (Count treats "off by 2" the same way). */
  function scoreLength(actualPct, guessPct) {
    var delta = Math.abs(actualPct - guessPct);
    return { score: Math.max(0, Math.round(100 - 200 * (delta / actualPct))), delta: delta };
  }
  function scoreArea(actualPct, guessPct) {
    var delta = Math.abs(actualPct - guessPct);
    return { score: Math.max(0, Math.round(100 - 120 * (delta / actualPct))), delta: delta };
  }
  function scoreProportion(actualPct, guessPct) {
    var delta = Math.abs(actualPct - guessPct);
    return { score: Math.max(0, Math.round(100 - 150 * (delta / actualPct))), delta: delta };
  }
  function scoreSpeed(actualPct, guessPct) {
    var delta = Math.abs(actualPct - guessPct);
    return { score: Math.max(0, Math.round(100 - 150 * (delta / actualPct))), delta: delta };
  }

  /* The five judgement modes. Trajectory, Fraction and Volume are POSITIONAL:
     the answer is a place, not a magnitude, so they score on ABSOLUTE error in
     percentage points (a relative formula would explode for a target near 0).
     Curve and Stopwatch are magnitudes and use relative error like the rest.

       trajectory   4   per % of the field you miss the landing by (25% off → 0)
       fraction     5   per % of the line (20% off → 0) — nothing to remember,
                        so it is the strictest
       volume       4   per percentage point of VOLUME, not height — the whole
                        mode is that the two differ in a shaped vessel
       curve      150   relative, as Proportion; unrolling a squiggle is harder
                        than recalling a straight line (Length uses 200)
       stopwatch  300   relative; at 5s, 0.5s late lands at 70 */
  function scoreTrajectory(actualPct, guessPct) {
    var delta = Math.abs(actualPct - guessPct);
    return { score: Math.max(0, Math.round(100 - 4 * delta)), delta: delta };
  }
  function scoreFraction(actualPct, guessPct) {
    var delta = Math.abs(actualPct - guessPct);
    return { score: Math.max(0, Math.round(100 - 5 * delta)), delta: delta };
  }
  function scoreVolume(targetPct, guessVolPct) {
    var delta = Math.abs(targetPct - guessVolPct);
    return { score: Math.max(0, Math.round(100 - 4 * delta)), delta: delta };
  }
  function scoreCurve(actualPct, guessPct) {
    var delta = Math.abs(actualPct - guessPct);
    return { score: Math.max(0, Math.round(100 - 150 * (delta / actualPct))), delta: delta };
  }
  function scoreStopwatch(actualSec, guessSec) {
    var delta = Math.abs(actualSec - guessSec);
    return { score: Math.max(0, Math.round(100 - 300 * (delta / actualSec))), delta: delta };
  }

  /* Each vessel is a solid of revolution. vesselRadius gives its radius (0–1)
     at height u = 0 (base) … 1 (rim); the browser draws the silhouette from this
     same function, so the vessel you see is exactly the one that is scored. */
  function vesselRadius(shape, u) {
    switch (shape) {
      case 'cone':      return 0.1 + 0.9 * u;                          // narrow base, wide rim
      case 'flask':     return 1 - 0.7 * u;                            // wide base, narrow neck
      case 'bowl':      return 0.15 + 0.85 * Math.sqrt(u * (2 - u));   // rounded bottom
      // Pinched waist set LOW (40%), so the two bulbs differ — a centred waist
      // would make "half the height" exactly half the volume.
      case 'hourglass': { var d = (u - 0.4) / (u < 0.4 ? 0.4 : 0.6); return 0.3 + 0.7 * d * d; }
      default:          return 1;                                      // cylinder
    }
  }

  /* Share of a vessel's VOLUME (0–100) that liquid fills when it stands at
     `heightPct` of the vessel's height. Midpoint rule, 400 slices — smooth to
     well under 0.1 points. */
  function vesselVolumePct(shape, heightPct) {
    function r(u) { return vesselRadius(shape, u); }
    var h = Number(heightPct) / 100;
    if (!(h > 0)) return 0;
    if (h > 1) h = 1;
    var N = 400, part = 0, total = 0, i, u, w;
    for (i = 0; i < N; i++) { u = (i + 0.5) / N; w = r(u); total += w * w; }
    for (i = 0; i < N; i++) { u = h * (i + 0.5) / N; w = r(u); part += w * w * h; }
    return 100 * part / total;
  }

  /* Arc length of a curve through `points`, in the same %-of-field-width units
     the points use. The curve is a uniform Catmull-Rom spline drawn as cubic
     Béziers (control points p1 + (p2 - p0) / 6 and p2 - (p3 - p1) / 6), which
     is exactly what the browser renders as an SVG path, so the length scored
     here is the length on screen. 64 chords per segment. */
  function curveLengthPct(points) {
    var pts = points || [];
    if (pts.length < 2) return 0;
    var len = 0;
    for (var i = 0; i < pts.length - 1; i++) {
      var p0 = pts[i - 1] || pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] || pts[i + 1];
      var c1x = p1.x + (p2.x - p0.x) / 6, c1y = p1.y + (p2.y - p0.y) / 6;
      var c2x = p2.x - (p3.x - p1.x) / 6, c2y = p2.y - (p3.y - p1.y) / 6;
      var px = p1.x, py = p1.y;
      for (var s = 1; s <= 64; s++) {
        var t = s / 64, m = 1 - t;
        var x = m * m * m * p1.x + 3 * m * m * t * c1x + 3 * m * t * t * c2x + t * t * t * p2.x;
        var y = m * m * m * p1.y + 3 * m * m * t * c1y + 3 * m * t * t * c2y + t * t * t * p2.y;
        len += Math.sqrt((x - px) * (x - px) + (y - py) * (y - py));
        px = x; py = y;
      }
    }
    return len;
  }

  /* ---------- mode constants ---------- */

  var PITCH_MIN = 220;    // A3
  var PITCH_MAX = 880;    // A5
  var TEMPO_MIN = 60;
  var TEMPO_MAX = 160;

  /* Spatial modes. Every length/size below is a PERCENTAGE of the shared square
     stimulus field (CSS `--stim-field`), never a pixel count — so the same
     params render to the same *proportions* on a phone and a TV, and a score is
     comparable across the table in multiplayer. */
  var LENGTH_MIN_PCT = 12;    // shortest line, as % of the field's width
  var LENGTH_MAX_PCT = 92;
  var AREA_MIN_PCT = 3;       // smallest shape, as % of the field's AREA
  var AREA_MAX_PCT = 45;      // 45% still fits all three shapes inside the field
  var AREA_SHAPES = ['circle', 'square', 'triangle'];
  var PROP_MIN_PCT = 15;      // part as % of whole
  var PROP_MAX_PCT = 85;
  var PROP_WHOLE_MIN = 55;    // the "whole" bar's own width, as % of the field…
  var PROP_WHOLE_MAX = 95;    // …varied so absolute width can't be used as a cue
  var SPEED_MIN_PCT = 15;     // % of the field travelled per second
  var SPEED_MAX_PCT = 60;
  var SPEED_MIN_TRAVEL_MS = 1300;   // keep the traverse watchable but not tedious
  var SPEED_MAX_TRAVEL_MS = 3600;
  var SPEED_MIN_DIST_PCT = 45;      // …while the distance stays clearly sub/supra-field
  var SPEED_MAX_DIST_PCT = 95;

  /* Judgement modes. Same %-of-the-field convention as the spatial modes. */
  var TRAJ_GROUND_PCT = 88;         // ground line, % down the field
  var TRAJ_EDGE_MIN = 6;            // launch point's distance from its side wall
  var TRAJ_EDGE_MAX = 18;
  var TRAJ_SPAN_MIN = 40;           // horizontal launch→landing distance
  var TRAJ_SPAN_MAX = 76;           // edge + span ≤ 94, so the landing stays on screen
  var TRAJ_APEX_MIN = 30;           // apex height above the ground
  var TRAJ_APEX_MAX = 68;           // ground 88 − 68 = 20, so the apex stays on screen
  var TRAJ_FLIGHT_MIN_MS = 1800;    // full launch→landing flight time
  var TRAJ_FLIGHT_MAX_MS = 2600;
  var TRAJ_VANISH_MIN = 0.3;        // share of the flight seen before the ball vanishes
  var TRAJ_VANISH_MAX = 0.6;
  var FRAC_DEN_MIN = 3;
  var FRAC_DEN_MAX = 12;
  var FRAC_PERCENT_CHANCE = 0.3;    // otherwise a reduced fraction k/n
  var FRAC_LINE_MIN = 60;           // the line's own width, % of the field…
  var FRAC_LINE_MAX = 100;          // …varied so screen landmarks can't stand in for it
  var VESSEL_SHAPES = ['cone', 'flask', 'bowl', 'hourglass'];
  var VOLUME_FRACTIONS = [[1, 4], [1, 3], [1, 2], [2, 3], [3, 4]];
  var CURVE_MIN_PCT = 35;           // unrolled length, % of the field width
  var CURVE_MAX_PCT = 95;           // ≤ the guess bar's max, which is the field width
  var CURVE_BOX_H = 60;             // the curve is drawn in a 100 × 60 box
  var STOPWATCH_MIN_SEC = 3;
  var STOPWATCH_MAX_SEC = 8;
  var STOPWATCH_FADE_MIN_SEC = 0.8; // the clock is visible until this, then hidden
  var STOPWATCH_FADE_MAX_SEC = 1.8;

  /* ---------- per-palette random target generators ----------
     Each returns an sRGB {r,g,b} inside that palette's gamut. These MUST match
     the SPACES[*].random() bodies in script.js so a server-generated target is
     identical to a locally-generated one. */
  var SPACE_RANDOM = {
    rgb:    function () { return { r: Math.random() * 255, g: Math.random() * 255, b: Math.random() * 255 }; },
    cmyk:   function () { return cmykToRgb(Math.random() * 100, Math.random() * 100, Math.random() * 100, Math.random() * 60); },
    hsl:    function () { return hslToRgb(Math.random() * 360, 55 + Math.random() * 35, 40 + Math.random() * 30); },
    gray:   function () { var x = Math.random() * 230 + 12; return { r: x, g: x, b: x }; },
    pastel: function () { return hslToRgb(Math.random() * 360, 35 + Math.random() * 20, 78 + Math.random() * 10); },
    neon:   function () { return hslToRgb(Math.random() * 360, 85 + Math.random() * 15, 45 + Math.random() * 20); },
    jewel:  function () { return hslToRgb(Math.random() * 360, 60 + Math.random() * 30, 22 + Math.random() * 20); },
    earth:  function () { return hslToRgb(15 + Math.random() * 75, 20 + Math.random() * 35, 28 + Math.random() * 32); },
    cool:   function () { return hslToRgb(150 + Math.random() * 130, 40 + Math.random() * 45, 35 + Math.random() * 30); },
    sepia:  function () { return hslToRgb(25 + Math.random() * 15, 15 + Math.random() * 35, 20 + Math.random() * 65); }
  };

  var SPACE_KEYS = Object.keys(SPACE_RANDOM);

  function randomDotPositions(n) {
    var positions = [];
    for (var i = 0; i < n; i++) positions.push({ x: 5 + Math.random() * 90, y: 5 + Math.random() * 90 });
    return positions;
  }

  function round1(v) { return Math.round(v * 10) / 10; }

  /* Speed's two params are coupled, so they get a helper rather than an inline
     expression. Distance is drawn AFTER speed, from whatever window keeps the
     traverse inside [SPEED_MIN_TRAVEL_MS, SPEED_MAX_TRAVEL_MS] *and* inside the
     legal distance band. That decoupling is the whole point of the mode: if
     distance were fixed, travel time would be a perfect proxy for speed and the
     player could just count seconds (i.e. it would collapse into Time mode). */
  function randomSpeedParams() {
    var speedPct = SPEED_MIN_PCT + Math.random() * (SPEED_MAX_PCT - SPEED_MIN_PCT);
    var minD = Math.max(SPEED_MIN_DIST_PCT, speedPct * (SPEED_MIN_TRAVEL_MS / 1000));
    var maxD = Math.max(minD, Math.min(SPEED_MAX_DIST_PCT, speedPct * (SPEED_MAX_TRAVEL_MS / 1000)));
    return {
      speedPct: round1(speedPct),
      distancePct: round1(minD + Math.random() * (maxD - minD)),
      dir: Math.random() < 0.5 ? 1 : -1,          // travels left→right or right→left
      lanePct: Math.round(25 + Math.random() * 50) // vertical lane, so it isn't always centred
    };
  }

  function round2(v) { return Math.round(v * 100) / 100; }
  function gcd(a, b) { while (b) { var t = b; b = a % b; a = t; } return a; }

  /* A symmetric arc from launchPct to landPct along the ground. The landing is
     stored, not derived at score time, so every peer is judged against the same
     number; the renderer draws the parabola through these same three values. */
  function randomTrajectoryParams() {
    var dir = Math.random() < 0.5 ? 1 : -1;
    var edge = TRAJ_EDGE_MIN + Math.random() * (TRAJ_EDGE_MAX - TRAJ_EDGE_MIN);
    var span = TRAJ_SPAN_MIN + Math.random() * (TRAJ_SPAN_MAX - TRAJ_SPAN_MIN);
    var launch = round1(dir === 1 ? edge : 100 - edge);
    return {
      launchPct: launch,
      landPct: round1(launch + dir * span),
      apexPct: round1(TRAJ_APEX_MIN + Math.random() * (TRAJ_APEX_MAX - TRAJ_APEX_MIN)),
      flightMs: Math.round(TRAJ_FLIGHT_MIN_MS + Math.random() * (TRAJ_FLIGHT_MAX_MS - TRAJ_FLIGHT_MIN_MS)),
      vanish: round2(TRAJ_VANISH_MIN + Math.random() * (TRAJ_VANISH_MAX - TRAJ_VANISH_MIN))
    };
  }

  /* "Mark k/n of the line from the left/right end". Sometimes a percentage
     instead (den = 100), never a multiple of 5 so it can't be eyeballed off a
     tidy quarter. pct is the answer measured from the LEFT end, which is what
     the guess is in regardless of which end the prompt names. */
  function randomFractionParams() {
    var num, den;
    if (Math.random() < FRAC_PERCENT_CHANCE) {
      den = 100;
      num = 6 + Math.floor(Math.random() * 89);         // 6–94
      if (num % 5 === 0) num += 2;
    } else {
      do {
        den = FRAC_DEN_MIN + Math.floor(Math.random() * (FRAC_DEN_MAX - FRAC_DEN_MIN + 1));
        num = 1 + Math.floor(Math.random() * (den - 1));
      } while (gcd(num, den) !== 1);
    }
    var from = Math.random() < 0.5 ? 'left' : 'right';
    var f = 100 * num / den;
    return {
      num: num, den: den, from: from,
      pct: round2(from === 'left' ? f : 100 - f),
      linePct: round1(FRAC_LINE_MIN + Math.random() * (FRAC_LINE_MAX - FRAC_LINE_MIN))
    };
  }

  function randomVolumeParams() {
    var fr = VOLUME_FRACTIONS[Math.floor(Math.random() * VOLUME_FRACTIONS.length)];
    return {
      shape: VESSEL_SHAPES[Math.floor(Math.random() * VESSEL_SHAPES.length)],
      num: fr[0], den: fr[1],
      targetPct: round1(100 * fr[0] / fr[1])
    };
  }

  /* 4–7 random knots across the 100 × 60 box, then the whole curve is scaled about
     its centre to the drawn target length and re-centred. Scaling a curve scales
     its length exactly, so the shape is random but the length is controlled.
     lengthPct is measured AFTER rounding the knots, i.e. on the curve actually
     sent and drawn. */
  function randomCurveParams() {
    var target = CURVE_MIN_PCT + Math.random() * (CURVE_MAX_PCT - CURVE_MIN_PCT);
    for (var attempt = 0; attempt < 60; attempt++) {
      var n = 4 + Math.floor(Math.random() * 4);
      // Knots march left→right (random x, then sorted) so the curve meanders
      // rather than knotting itself into a tiny tangle at a given length.
      var pts = [];
      for (var i = 0; i < n; i++) pts.push({ x: 10 + Math.random() * 80, y: 8 + Math.random() * 44 });
      pts.sort(function (a, b) { return a.x - b.x; });
      var L0 = curveLengthPct(pts);
      if (!(L0 > 10)) continue;
      var s = target / L0;
      var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (i = 0; i < n; i++) {
        minX = Math.min(minX, pts[i].x); maxX = Math.max(maxX, pts[i].x);
        minY = Math.min(minY, pts[i].y); maxY = Math.max(maxY, pts[i].y);
      }
      var cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
      // Knots inside [4,96] × [4,56]; the spline can bulge a little past its knots.
      if ((maxX - minX) * s > 92 || (maxY - minY) * s > 52) continue;
      var out = [];
      for (i = 0; i < n; i++) {
        out.push({ x: round2(50 + (pts[i].x - cx) * s), y: round2(CURVE_BOX_H / 2 + (pts[i].y - cy) * s) });
      }
      return { points: out, lengthPct: round1(curveLengthPct(out)) };
    }
    // Practically unreachable; a fixed gentle wave keeps the round playable.
    var wave = [{ x: 20, y: 30 }, { x: 35, y: 18 }, { x: 50, y: 40 }, { x: 65, y: 20 }, { x: 80, y: 30 }];
    return { points: wave, lengthPct: round1(curveLengthPct(wave)) };
  }

  function randomStopwatchParams() {
    return {
      targetSec: round1(STOPWATCH_MIN_SEC + Math.random() * (STOPWATCH_MAX_SEC - STOPWATCH_MIN_SEC)),
      fadeSec: round1(STOPWATCH_FADE_MIN_SEC + Math.random() * (STOPWATCH_FADE_MAX_SEC - STOPWATCH_FADE_MIN_SEC))
    };
  }

  var GAME_KEYS = [
    'colour', 'time', 'count', 'angle', 'pitch', 'tempo',
    'length', 'area', 'proportion', 'speed',
    'trajectory', 'fraction', 'volume', 'curve', 'stopwatch'
  ];

  /* ---------- shared per-round stimulus generator (authoritative) ----------
     Mirrors mpGenerateParams() in script.js. The server calls this once per
     round and ships the params to every peer, so everyone gets the same
     stimulus. */
  function generateParams(gameKey, spaceKey) {
    switch (gameKey) {
      case 'colour': {
        var key = SPACE_RANDOM[spaceKey] ? spaceKey : 'rgb';
        return { target: SPACE_RANDOM[key](), spaceKey: key };
      }
      case 'time':
        return { showMs: Math.round(1600 + Math.random() * 6800), hue: Math.floor(Math.random() * 360) };
      case 'count': {
        var n = 8 + Math.floor(Math.random() * 48);
        return { n: n, positions: randomDotPositions(n) };
      }
      case 'angle':
        return { angle: Math.floor(Math.random() * 360) };
      case 'pitch':
        return { freq: PITCH_MIN * Math.pow(PITCH_MAX / PITCH_MIN, Math.random()) };
      case 'tempo':
        return { bpm: TEMPO_MIN + Math.floor(Math.random() * (TEMPO_MAX - TEMPO_MIN + 1)) };
      case 'length':
        return { pct: round1(LENGTH_MIN_PCT + Math.random() * (LENGTH_MAX_PCT - LENGTH_MIN_PCT)) };
      case 'area':
        return {
          areaPct: round1(AREA_MIN_PCT + Math.random() * (AREA_MAX_PCT - AREA_MIN_PCT)),
          shape: AREA_SHAPES[Math.floor(Math.random() * AREA_SHAPES.length)]
        };
      case 'proportion':
        return {
          pct: round1(PROP_MIN_PCT + Math.random() * (PROP_MAX_PCT - PROP_MIN_PCT)),
          wholePct: round1(PROP_WHOLE_MIN + Math.random() * (PROP_WHOLE_MAX - PROP_WHOLE_MIN))
        };
      case 'speed':
        return randomSpeedParams();
      case 'trajectory':
        return randomTrajectoryParams();
      case 'fraction':
        return randomFractionParams();
      case 'volume':
        return randomVolumeParams();
      case 'curve':
        return randomCurveParams();
      case 'stopwatch':
        return randomStopwatchParams();
      default:
        return {};
    }
  }

  /* Coerce a peer-supplied guess into the shape each mode expects, or null if
     malformed — so a hostile peer can't inject NaN into scoring/leaderboard.
     Used by both authorities: the server (rooms.js) and the P2P host
     (hostRecordSubmit in script.js). */
  function cleanGuess(gameKey, guessValue) {
    if (gameKey === 'colour') {
      if (!guessValue || typeof guessValue !== 'object') return null;
      var chan = function (v) {
        var n = Math.round(Number(v));
        return Number.isFinite(n) ? Math.max(0, Math.min(255, n)) : null;
      };
      var r = chan(guessValue.r), g = chan(guessValue.g), b = chan(guessValue.b);
      if (r === null || g === null || b === null) return null;
      return { r: r, g: g, b: b };
    }
    var num = Number(guessValue);
    return Number.isFinite(num) ? num : null;
  }

  function clampScore(s) {
    var n = Math.round(Number(s));
    return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0;
  }

  /* ---------- authoritative scoring ----------
     Given the round's params and a *cleaned* guess, recompute the score from
     scratch. This is the whole point of server mode: the score is derived from
     the server's own params, never trusted from the client. Returns the scorer
     result ({score, ...error}) or null if the guess/params are unusable. */
  function scoreGuess(gameKey, params, guess) {
    if (guess == null || !params) return null;
    switch (gameKey) {
      case 'colour':
        if (!params.target) return null;
        return scoreColour(params.target, guess);
      case 'time':
        if (!(params.showMs > 0)) return null;
        return scoreTime(params.showMs / 1000, Number(guess));
      case 'count':
        if (!(params.n > 0)) return null;
        return scoreCount(params.n, Number(guess));
      case 'angle':
        return scoreAngle(Number(params.angle), Number(guess));
      case 'pitch':
        if (!(params.freq > 0) || !(Number(guess) > 0)) return null;
        return scorePitch(params.freq, Number(guess));
      case 'tempo':
        if (!(params.bpm > 0)) return null;
        return scoreTempo(params.bpm, Number(guess));
      case 'length':
        if (!(params.pct > 0)) return null;
        return scoreLength(params.pct, Number(guess));
      case 'area':
        if (!(params.areaPct > 0)) return null;
        return scoreArea(params.areaPct, Number(guess));
      case 'proportion':
        if (!(params.pct > 0)) return null;
        return scoreProportion(params.pct, Number(guess));
      case 'speed':
        if (!(params.speedPct > 0)) return null;
        return scoreSpeed(params.speedPct, Number(guess));
      case 'trajectory':
        if (!Number.isFinite(Number(params.landPct))) return null;
        return scoreTrajectory(Number(params.landPct), Number(guess));
      case 'fraction':
        if (!Number.isFinite(Number(params.pct))) return null;
        return scoreFraction(Number(params.pct), Number(guess));
      case 'volume':
        // The guess is a fill HEIGHT; it is scored on the VOLUME that height holds.
        if (!(params.targetPct > 0) || VESSEL_SHAPES.indexOf(params.shape) === -1) return null;
        return scoreVolume(params.targetPct, vesselVolumePct(params.shape, Number(guess)));
      case 'curve':
        if (!(params.lengthPct > 0)) return null;
        return scoreCurve(params.lengthPct, Number(guess));
      case 'stopwatch':
        if (!(params.targetSec > 0)) return null;
        return scoreStopwatch(params.targetSec, Number(guess));
      default:
        return null;
    }
  }

  return {
    clamp: clamp,
    hslToRgb: hslToRgb,
    cmykToRgb: cmykToRgb,
    rgbToLab: rgbToLab,
    deltaE76: deltaE76,
    scoreTime: scoreTime,
    scoreCount: scoreCount,
    scoreAngle: scoreAngle,
    scoreColour: scoreColour,
    scorePitch: scorePitch,
    scoreTempo: scoreTempo,
    scoreLength: scoreLength,
    scoreArea: scoreArea,
    scoreProportion: scoreProportion,
    scoreSpeed: scoreSpeed,
    scoreTrajectory: scoreTrajectory,
    scoreFraction: scoreFraction,
    scoreVolume: scoreVolume,
    scoreCurve: scoreCurve,
    scoreStopwatch: scoreStopwatch,
    vesselRadius: vesselRadius,
    vesselVolumePct: vesselVolumePct,
    curveLengthPct: curveLengthPct,
    VESSEL_SHAPES: VESSEL_SHAPES,
    VOLUME_FRACTIONS: VOLUME_FRACTIONS,
    TRAJ_GROUND_PCT: TRAJ_GROUND_PCT,
    CURVE_MIN_PCT: CURVE_MIN_PCT,
    CURVE_MAX_PCT: CURVE_MAX_PCT,
    CURVE_BOX_H: CURVE_BOX_H,
    STOPWATCH_MIN_SEC: STOPWATCH_MIN_SEC,
    STOPWATCH_MAX_SEC: STOPWATCH_MAX_SEC,
    randomTrajectoryParams: randomTrajectoryParams,
    randomFractionParams: randomFractionParams,
    randomVolumeParams: randomVolumeParams,
    randomCurveParams: randomCurveParams,
    randomStopwatchParams: randomStopwatchParams,
    PITCH_MIN: PITCH_MIN,
    PITCH_MAX: PITCH_MAX,
    TEMPO_MIN: TEMPO_MIN,
    TEMPO_MAX: TEMPO_MAX,
    LENGTH_MIN_PCT: LENGTH_MIN_PCT,
    LENGTH_MAX_PCT: LENGTH_MAX_PCT,
    AREA_MIN_PCT: AREA_MIN_PCT,
    AREA_MAX_PCT: AREA_MAX_PCT,
    AREA_SHAPES: AREA_SHAPES,
    PROP_MIN_PCT: PROP_MIN_PCT,
    PROP_MAX_PCT: PROP_MAX_PCT,
    PROP_WHOLE_MIN: PROP_WHOLE_MIN,
    PROP_WHOLE_MAX: PROP_WHOLE_MAX,
    SPEED_MIN_PCT: SPEED_MIN_PCT,
    SPEED_MAX_PCT: SPEED_MAX_PCT,
    SPEED_MIN_TRAVEL_MS: SPEED_MIN_TRAVEL_MS,
    SPEED_MAX_TRAVEL_MS: SPEED_MAX_TRAVEL_MS,
    SPEED_MIN_DIST_PCT: SPEED_MIN_DIST_PCT,
    SPEED_MAX_DIST_PCT: SPEED_MAX_DIST_PCT,
    SPACE_RANDOM: SPACE_RANDOM,
    SPACE_KEYS: SPACE_KEYS,
    GAME_KEYS: GAME_KEYS,
    randomDotPositions: randomDotPositions,
    randomSpeedParams: randomSpeedParams,
    generateParams: generateParams,
    cleanGuess: cleanGuess,
    clampScore: clampScore,
    scoreGuess: scoreGuess
  };
});
