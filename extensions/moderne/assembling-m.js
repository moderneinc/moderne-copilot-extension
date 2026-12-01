// The Moderne M as a field of turning tiles that lock into the M's cells as progress grows, then the
// line M wipes in. A plain-script port of moderne-ui's components/welcome/assembling-m.drawing.ts
// and assembling-m.component.tsx (Kyle Scully, moderne-ui #9475 and #9483), which came from
// moderne-copilot-extension#4. It defines window.AssemblingM.
//
//   const m = AssemblingM.create(canvas);
//   m.set({ phase: "building", progress: 0.4 });   // discovering | building | finished | stopped
//
// The M fills the canvas's shorter side, centred, so the canvas can take any shape. The tiles are
// drawn in the canvas element's CSS colour. The six cell colours come from the CSS variables
// --m-lower-left, --m-wedge, --m-arc, --m-bottom-bar, --m-middle-bar and --m-top-right on the canvas.
// Call m.refreshTheme() when they change. The loop stops once the picture stops changing and starts
// again on the next change.
"use strict";
(function () {
    // From Moderne_M_Logo.pdf, in logo units (about 19 by 18).
    const OUTLINE = "M10.320312 13.535156 L17.851562 13.535156 L17.851562 16.851562 L10.320312 16.851562 Z M5.976562 13.40625 L9.425781 9.957031 L9.425781 16.851562 L2.53125 16.851562 Z M1.894531 0.910156 C5.945312 1.144531 9.179688 4.375 9.410156 8.425781 L1.894531 8.425781 Z M1.894531 16.21875 L1.894531 9.324219 L8.789062 9.324219 Z M17.851562 12.640625 L10.320312 12.640625 L10.320312 9.324219 L17.851562 9.324219 Z M17.851562 1.53125 L17.851562 8.425781 L10.957031 8.425781 Z M18.472656 0.0351562 C18.304688 -0.0351562 18.109375 0.00390625 17.980469 0.132812 L10.257812 7.855469 C9.75 3.441406 5.996094 0 1.449219 0 C1.199219 0 1 0.199219 0.996094 0.449219 L0.996094 17.300781 C0.996094 17.34375 1.007812 17.386719 1.027344 17.453125 L1.089844 17.566406 C1.132812 17.613281 1.179688 17.660156 1.238281 17.695312 C1.339844 17.738281 1.394531 17.75 1.449219 17.75 L18.300781 17.75 C18.546875 17.75 18.746094 17.546875 18.75 17.300781 L18.75 0.449219 C18.746094 0.269531 18.640625 0.105469 18.472656 0.0351562 Z";
    const CELLS = [
        ["M1.894531 16.21875 L1.894531 9.324219 L8.789062 9.324219 Z", "--m-lower-left"],
        ["M5.976562 13.40625 L9.425781 9.957031 L9.425781 16.851562 L2.53125 16.851562 Z", "--m-wedge"],
        ["M1.894531 0.910156 C5.945312 1.144531 9.179688 4.375 9.410156 8.425781 L1.894531 8.425781 Z", "--m-arc"],
        ["M10.320312 13.535156 L17.851562 13.535156 L17.851562 16.851562 L10.320312 16.851562 Z", "--m-bottom-bar"],
        ["M17.851562 12.640625 L10.320312 12.640625 L10.320312 9.324219 L17.851562 9.324219 Z", "--m-middle-bar"],
        ["M17.851562 1.53125 L17.851562 8.425781 L10.957031 8.425781 Z", "--m-top-right"],
    ];
    const CENTRE = { x: 9.873, y: 8.875 };
    // The M sits on a 21-tile grid of its own: a stroke is one tile and one gap wide, so tiles fill each
    // cell to its straight edges. Tiles that the arc or a diagonal cuts are clipped to their cell.
    const PITCH = 0.8427;
    // Texture and timing as set in the copilot-extension design review. The field is the M's grid and one ring.
    const LOOK = { grid: 23, gap: 0.06, fieldOpacity: 0.9, turnsPerSecond: 0.42, snap: 3, radius: 0.1, stoppedOpacity: 0.35 };
    const SIDE = PITCH * (1 - LOOK.gap);
    // Logo units across the canvas's shorter side: the field, and room for the corners of turning tiles.
    const VIEW = LOOK.grid * PITCH + 0.5;
    const INTRO_SECONDS = 1;
    const BURST_SECONDS = 1.6;
    const LOCK_SECONDS = 0.8;
    const FRAME_SECONDS = 1 / 31;
    const QUARTER_TURN = Math.PI / 2;
    const FULL_TURN = Math.PI * 2;

    const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
    const lerp = (a, b, t) => a + (b - a) * t;
    const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

    // A path's bounds, from its points. The cells use only absolute M, L and C, whose points enclose them.
    function boundsOf(d) {
        const n = d.match(/-?[\d.]+/g).map(Number);
        const xs = n.filter((_, i) => i % 2 === 0);
        const ys = n.filter((_, i) => i % 2 === 1);
        return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    }

    // How much of a tile's square lies in a cell. The cells are convex, so four corners inside mean all of it.
    function coverage(probe, path, box, x, y) {
        const half = SIDE / 2;
        if (x + half <= box[0] || x - half >= box[2] || y + half <= box[1] || y - half >= box[3]) {
            return 0;
        }
        const inset = half * 0.98;
        const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].filter(([dx, dy]) => probe.isPointInPath(path, x + dx * inset, y + dy * inset)).length;
        if (corners === 4) {
            return 1;
        }
        let hits = 0;
        for (let i = 0; i < 8; i++) {
            for (let j = 0; j < 8; j++) {
                hits += probe.isPointInPath(path, x + ((i + 0.5) / 4 - 1) * half, y + ((j + 0.5) / 4 - 1) * half) ? 1 : 0;
            }
        }
        return hits ? Math.min(hits / 64, 0.99) : corners ? 0.01 : 0;
    }

    // Path2D and canvas exist only in the browser, so the field is built on first use.
    let field = null;
    function getField() {
        if (field) {
            return field;
        }
        const probe = document.createElement("canvas").getContext("2d");
        const cells = CELLS.map(([d]) => new Path2D(d));
        const boxes = CELLS.map(([d]) => boundsOf(d));
        const tiles = [];
        // Seeded, so every page draws the same field.
        let seed = 11;
        const rnd = () => {
            seed = (seed * 16807) % 2147483647;
            return (seed - 1) / 2147483646;
        };
        const middle = (LOOK.grid - 1) / 2;
        for (let gy = 0; gy < LOOK.grid; gy++) {
            for (let gx = 0; gx < LOOK.grid; gx++) {
                const x = CENTRE.x + (gx - middle) * PITCH;
                const y = CENTRE.y + (gy - middle) * PITCH;
                const cover = cells.map((path, c) => coverage(probe, path, boxes[c], x, y));
                const parts = cover.flatMap((share, c) => (share > 0 ? [c] : []));
                tiles.push({
                    x,
                    y,
                    // The cell whose colour the tile takes, and every cell it lands in. A whole tile needs no clip.
                    cell: parts.length ? parts.reduce((a, b) => (cover[b] > cover[a] ? b : a)) : -1,
                    parts,
                    whole: parts.length === 1 && cover[parts[0]] === 1,
                    turn: Math.floor(rnd() * 4),
                    phase: rnd() * 3,
                    rank: rnd() * 0.92,
                    shape: Math.floor(rnd() * 3),
                    pop: rnd(),
                });
            }
        }
        // A tile's shapes in a unit square about its centre: the three it turns as, and the square it locks as.
        const shapes = [0, 1, 2].map((shape) => {
            const path = new Path2D();
            path.moveTo(-0.5, -0.5);
            if (shape === 0) {
                path.lineTo(0.5, -0.5);
                path.arc(-0.5, -0.5, 1, 0, Math.PI / 2);
            } else if (shape === 1) {
                path.arc(0, -0.5, 0.5, 0, Math.PI);
            } else {
                path.lineTo(0.5, -0.5);
                path.lineTo(-0.5, 0.5);
            }
            path.closePath();
            return path;
        });
        const square = new Path2D();
        roundRect(square, -0.5, -0.5, 1, 1, LOOK.radius);
        field = { outline: new Path2D(OUTLINE), cells, tiles, shapes, square, probe };
        return field;
    }

    const lockTarget = (target) => (target.phase === "discovering" ? 0 : target.phase === "finished" ? 1 : clamp(target.progress));
    // The line M waits for the last tiles to lock, so the finish reads as two beats.
    const wipeTarget = (target, view) => (target.phase === "finished" && view.locked > 0.97 ? 1 : 0);
    const isStill = (target, view) => target.phase === "stopped" || (target.phase === "finished" && view.wipe > 0.999);

    // A view that opens on a finished run shows the finished M. Any other plays the intro first.
    function createView(target, now, reducedMotion) {
        if (target.phase === "finished") {
            return { started: now - INTRO_SECONDS - BURST_SECONDS, locked: 1, wipe: 1, turning: 0, spin: 0, flips: [], reducedMotion };
        }
        return { started: reducedMotion ? now - INTRO_SECONDS - BURST_SECONDS : now, locked: 0, wipe: 0, turning: 1, spin: 0, flips: [], reducedMotion };
    }

    function spinAngle(tile, view) {
        if (view.reducedMotion) {
            return tile.turn * QUARTER_TURN;
        }
        const s = view.spin + tile.phase;
        return (tile.turn + Math.floor(s) + ease(clamp((s % 1) * LOOK.snap))) * QUARTER_TURN;
    }

    const nearestQuarter = (angle) => Math.round(angle / QUARTER_TURN) * QUARTER_TURN;

    function step(view, target, now, dt) {
        if (now - view.started >= INTRO_SECONDS + BURST_SECONDS) {
            view.locked += (lockTarget(target) - view.locked) * Math.min(1, dt * 3);
            view.wipe += (wipeTarget(target, view) - view.wipe) * Math.min(1, dt * 1.5);
        }
        view.turning += ((isStill(target, view) ? 0 : 1) - view.turning) * Math.min(1, dt * 1.5);
        view.spin += dt * LOOK.turnsPerSecond * view.turning;
        // A tile runs its whole lock once `locked` passes its rank, so it never rests half-locked between reads.
        getField().tiles.forEach((tile, i) => {
            const on = view.locked > tile.rank ? 1 : 0;
            const flip = view.flips[i];
            if (!flip) {
                view.flips.push({ progress: on, rest: nearestQuarter(spinAngle(tile, view)) });
                return;
            }
            if (flip.progress === on) {
                return;
            }
            // Moved only while the tile rests fully in or out, where the move can't show.
            if (flip.progress === 0) {
                flip.rest = nearestQuarter(spinAngle(tile, view));
            } else if (flip.progress === 1) {
                flip.rest -= Math.round((flip.rest - spinAngle(tile, view)) / FULL_TURN) * FULL_TURN;
            }
            flip.progress = clamp(flip.progress + (on ? dt : -dt) / LOCK_SECONDS);
        });
    }

    // Settled once nothing can move: every tile locked with the line M where it belongs, or every tile at rest
    // where none turns, in a stopped M or with reduced motion.
    function isSettled(view, target, now) {
        if (now - view.started < INTRO_SECONDS + BURST_SECONDS ||
            Math.abs(view.locked - lockTarget(target)) >= 0.001 ||
            Math.abs(view.wipe - wipeTarget(target, view)) >= 0.001 ||
            view.flips.length === 0) {
            return false;
        }
        if (view.reducedMotion || (target.phase === "stopped" && view.turning < 0.001)) {
            return view.flips.every((flip) => flip.progress === 0 || flip.progress === 1);
        }
        return view.flips.every((flip) => flip.progress === 1);
    }

    // Colours as sRGB numbers. The probe canvas normalises any CSS colour it can draw to #rrggbb or rgb().
    const rgbCache = new Map();
    function rgbOf(probe, colour) {
        if (!rgbCache.has(colour)) {
            probe.fillStyle = "#000000";
            probe.fillStyle = colour;
            const normalized = String(probe.fillStyle);
            rgbCache.set(colour, normalized.startsWith("#")
                ? [1, 3, 5].map((i) => Number.parseInt(normalized.slice(i, i + 2), 16))
                : (normalized.match(/[\d.]+/g) ?? ["0", "0", "0"]).slice(0, 3).map(Number));
        }
        return rgbCache.get(colour);
    }
    // The colour a locking tile passes through, from the field's toward its cell's, in 32 steps.
    const tints = new Map();
    function tint(probe, from, to, t) {
        const steps = Math.round(t * 32);
        const key = `${from}|${to}|${steps}`;
        if (!tints.has(key)) {
            const x = rgbOf(probe, from);
            const y = rgbOf(probe, to);
            tints.set(key, `rgb(${x.map((v, i) => Math.round(lerp(v, y[i] ?? v, steps / 32))).join(",")})`);
        }
        return tints.get(key);
    }

    // On a context or a Path2D.
    function roundRect(path, x, y, w, h, r) {
        if (typeof path.roundRect === "function") {
            path.roundRect(x, y, w, h, r);
        } else {
            path.rect(x, y, w, h);
        }
    }

    function draw(ctx, width, height, view, target, colours, now) {
        const { outline, cells, tiles, shapes, square, probe } = getField();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, width, height);
        const t = now - view.started;
        // Canvas pixels per logo unit, and where the logo's origin falls.
        const s = Math.min(width, height) / VIEW;
        const ox = width / 2 - s * CENTRE.x;
        const oy = height / 2 - s * CENTRE.y;
        const k = s * SIDE;
        const burst = clamp((t - INTRO_SECONDS) / BURST_SECONDS);
        const bursting = t < INTRO_SECONDS + BURST_SECONDS;
        const dim = target.phase === "stopped" ? LOOK.stoppedOpacity : 1;
        // As the line M wipes in, colour drains from left of `drained`, fully so by `kept`, in logo units.
        const draining = !bursting && view.wipe > 0;
        const drained = draining ? 1 + 18 * (1.3 * ease(view.wipe) - 0.24) : -Infinity;
        const kept = drained + 18 * 0.22;
        if (t >= INTRO_SECONDS && drained < CENTRE.x + VIEW / 2) {
            // One fill per tile, which WebKit draws far faster than one path holding them all.
            const locked = cells.map(() => []);
            const cut = cells.map(() => []);
            const locking = [];
            ctx.globalAlpha = LOOK.fieldOpacity * dim;
            ctx.fillStyle = colours.text;
            tiles.forEach((tile, i) => {
                const flip = view.flips[i];
                const e = bursting ? 0 : ease(flip?.progress ?? 0);
                const size = bursting ? ease(clamp(burst * 1.6 - tile.pop * 0.6)) : tile.cell < 0 ? 1 - e : 1;
                if (size <= 0.01 || tile.x + SIDE / 2 < drained) {
                    return;
                }
                if (tile.cell >= 0 && e >= 1) {
                    tile.parts.forEach((c) => (tile.whole ? locked : cut)[c].push(tile));
                    return;
                }
                const spin = spinAngle(tile, view);
                if (tile.cell >= 0 && e > 0) {
                    locking.push([tile, lerp(spin, flip.rest, e), e]);
                    return;
                }
                const ks = k * size;
                ctx.setTransform(ks * Math.cos(spin), ks * Math.sin(spin), -ks * Math.sin(spin), ks * Math.cos(spin), ox + s * tile.x, oy + s * tile.y);
                ctx.fill(shapes[tile.shape]);
            });

            // Locked tiles at rest are squares again, whatever quarter turn they rest at. Those the arc or a diagonal
            // cuts share one path per cell, clipped to it.
            ctx.globalAlpha = dim;
            cells.forEach((cell, c) => {
                ctx.fillStyle = colours.cells[c];
                locked[c].forEach((tile) => {
                    ctx.setTransform(k, 0, 0, k, ox + s * tile.x, oy + s * tile.y);
                    ctx.fill(square);
                });
                if (cut[c].length) {
                    ctx.setTransform(s, 0, 0, s, ox, oy);
                    ctx.save();
                    ctx.clip(cell);
                    ctx.beginPath();
                    cut[c].forEach((tile) => roundRect(ctx, tile.x - SIDE / 2, tile.y - SIDE / 2, SIDE, SIDE, SIDE * LOOK.radius));
                    ctx.fill();
                    ctx.restore();
                }
            });

            // A locking tile turns to rest as its field shape takes the cell's colour and fades, and its square fades in.
            locking.forEach(([tile, angle, lock]) => {
                const a = k * Math.cos(angle);
                const b = k * Math.sin(angle);
                const ex = ox + s * tile.x;
                const ey = oy + s * tile.y;
                ctx.setTransform(a, b, -b, a, ex, ey);
                ctx.globalAlpha = (1 - lock) * LOOK.fieldOpacity * dim;
                ctx.fillStyle = tint(probe, colours.text, colours.cells[tile.cell], lock);
                ctx.fill(shapes[tile.shape]);
                ctx.globalAlpha = lock * dim;
                tile.parts.forEach((c) => {
                    ctx.fillStyle = colours.cells[c];
                    if (tile.whole) {
                        ctx.fill(square);
                        return;
                    }
                    ctx.save();
                    ctx.setTransform(s, 0, 0, s, ox, oy);
                    ctx.clip(cells[c]);
                    ctx.setTransform(a, b, -b, a, ex, ey);
                    ctx.fill(square);
                    ctx.restore();
                });
            });

            // Colour drains out of the tiles behind the line M as it wipes in.
            if (draining) {
                ctx.setTransform(s, 0, 0, s, ox, oy);
                const drain = ctx.createLinearGradient(drained, 0, kept, 0);
                drain.addColorStop(0, "rgba(0, 0, 0, 1)");
                drain.addColorStop(1, "rgba(0, 0, 0, 0)");
                ctx.globalCompositeOperation = "destination-out";
                ctx.globalAlpha = 1;
                ctx.fillStyle = drain;
                ctx.fillRect(CENTRE.x - VIEW, CENTRE.y - VIEW, kept - CENTRE.x + VIEW, VIEW * 2);
                ctx.globalCompositeOperation = "source-over";
            }
        }
        // The line M: whole at the start, gone with the burst, wiped back in at the finish.
        let opacity = 0;
        let wipe = 1;
        if (t < INTRO_SECONDS) {
            opacity = 1;
        } else if (bursting) {
            opacity = 1 - clamp(burst * 2);
        } else if (view.wipe > 0) {
            opacity = 1;
            wipe = view.wipe;
        }
        if (opacity > 0) {
            ctx.setTransform(s, 0, 0, s, ox, oy);
            ctx.save();
            ctx.beginPath();
            ctx.rect(0.9, -1, 18 * ease(wipe), 20);
            ctx.clip();
            ctx.globalAlpha = opacity;
            ctx.fillStyle = colours.text;
            ctx.fill(outline, "nonzero");
            ctx.restore();
        }
        ctx.globalAlpha = 1;
    }

    function fitCanvas(canvas) {
        const ratio = window.devicePixelRatio || 1;
        const w = Math.round(canvas.clientWidth * ratio);
        const h = Math.round(canvas.clientHeight * ratio);
        if (w > 0 && h > 0 && (canvas.width !== w || canvas.height !== h)) {
            canvas.width = w;
            canvas.height = h;
        }
    }

    // The canvas's colours, read off the element, since canvas can't read a CSS variable.
    function coloursOf(canvas) {
        const style = getComputedStyle(canvas);
        return {
            text: style.color,
            cells: CELLS.map(([, token]) => style.getPropertyValue(token).trim() || style.color),
        };
    }

    function create(canvas, { target = { phase: "discovering", progress: 0 } } = {}) {
        const ctx = canvas.getContext("2d");
        const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
        let current = { ...target };
        const view = createView(current, performance.now() / 1000, reducedMotion);
        let colours = null;
        let raf = 0;
        let looping = false;
        let last = null;
        let frameAt = 0;

        const frame = (ms) => {
            const now = ms / 1000;
            // About 30 frames a second is enough for turning tiles.
            if (now - frameAt < FRAME_SECONDS) {
                raf = requestAnimationFrame(frame);
                return;
            }
            const dt = last === null ? 0 : Math.min(0.1, now - last);
            last = now;
            frameAt = now;
            step(view, current, now, dt);
            fitCanvas(canvas);
            colours ??= coloursOf(canvas);
            draw(ctx, canvas.width, canvas.height, view, current, colours, now);
            if (isSettled(view, current, now)) {
                looping = false;
                last = null;
                return;
            }
            raf = requestAnimationFrame(frame);
        };
        const wake = () => {
            if (!looping) {
                looping = true;
                raf = requestAnimationFrame(frame);
            }
        };
        const resize = new ResizeObserver(wake);
        resize.observe(canvas);
        wake();

        return {
            set(next) {
                const phase = next.phase ?? current.phase;
                const progress = next.progress ?? current.progress;
                if (phase !== current.phase || progress !== current.progress) {
                    current = { phase, progress };
                    wake();
                }
            },
            get() {
                return { ...current, locked: view.locked };
            },
            refreshTheme() {
                colours = null;
                rgbCache.clear();
                tints.clear();
                wake();
            },
            destroy() {
                cancelAnimationFrame(raf);
                resize.disconnect();
            },
        };
    }

    window.AssemblingM = { create };
})();
