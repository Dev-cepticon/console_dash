//msedge.exe --user-data-dir="C:\TVProfiles\netflix" https://www.netflix.com

//msedge.exe --app=https://www.netflix.com --start-fullscreen --user-data-dir="C:\TVProfiles\netflix"

// Everything lives inside one wrapper function so our variables never leak
// into Netflix's page. Content scripts already run in an isolated world, but
// the wrapper keeps our own helpers from colliding with each other.
(() => {
    // ------------------------------------------------------------------
    // Step 1: on-screen debug box + logging
    // ------------------------------------------------------------------
    // A small dark box fixed to the top-left corner. It's our "console" while
    // we're on a TV with no DevTools. pointer-events:none means it never blocks
    // clicks, and the huge z-index keeps it above Netflix's own layers.
    const hud = document.createElement('div');
    hud.style.cssText =
        'position:fixed;top:12px;left:12px;z-index:2147483647;font:14px monospace;' +
        'color:#fff;background:rgba(0,0,0,.78);padding:8px 12px;border-radius:8px;' +
        'pointer-events:none;white-space:pre-wrap';
    document.documentElement.append(hud);


    // log() writes to the real Console (filter on "[tvnav]") and to the box,
    // keeping only the 7 most recent lines so the box never grows.
    const lines = [];
    const log = (msg) => {
        console.log('[tvnav]', msg);
        lines.push(msg);
        if (lines.length > 7) lines.shift();
        hud.textContent = lines.join('\n');
    };
    // ------------------------------------------------------------------
    // Step 3: input settings and hold-to-repeat
    // ------------------------------------------------------------------
    // deadzone:    stick values drift near 0, so only push beyond this counts
    // repeatDelay: ms a direction must be held before it starts repeating
    // repeatRate:  ms between repeats once repeating (TV-menu feel)
    const CFG = { deadzone: 0.5, repeatDelay: 350, repeatRate: 130 };

    // held[id] remembers when a control last fired: { t: timestamp, n: repeats }.
    // If an id is missing, it was not pressed last frame, so a press is new.
    const held = {};

    // Run fn() for a control. A brand-new press fires immediately. If repeat is
    // true, a held press fires again after repeatDelay, then every repeatRate.
    function fire(id, fn, now, repeat) {
        const h = held[id];
        if (!h) { held[id] = { t: now, n: 0 }; fn(); return; }
        if (!repeat) return;
        if (now - h.t >= (h.n === 0 ? CFG.repeatDelay : CFG.repeatRate)) {
            h.t = now;
            h.n++;
            fn();
        }
    }

    // What each direction does. For now it only logs. Step 5 will swap these
    // for real navigation without touching the polling loop below.
    const dirAction = {
        up: () => (onPlayer() ? playerNav('up') : move('up')),
        down: () => (onPlayer() ? playerNav('down') : move('down')),
        left: () => (onPlayer() ? playerNav('left') : move('left')),
        right: () => (onPlayer() ? playerNav('right') : move('right')),
    };

    // ------------------------------------------------------------------
    // Step 4: find what's clickable on the page
    // ------------------------------------------------------------------
    // CSS selector for anything a mouse user could click: links, buttons, ARIA
    // roles, anything keyboard-focusable, and inputs. .profile-link is Netflix's
    // profile screen. Expect to tune this as you inspect Netflix's real markup.
    const SEL =
        'a[href],button,[role="button"],[role="link"],[role="option"],' +
        '[tabindex]:not([tabindex="-1"]),input,.profile-link';

    // Centre point of an element. Step 5 uses this to measure direction/distance.
    const ctr = (el) => {
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    };

    // Is this element something the user can actually see and reach right now?
    function visible(el) {
        const r = el.getBoundingClientRect();
        // 1. Big enough, and at least partly inside the window
        if (r.width < 8 || r.height < 8 || r.bottom < 0 || r.right < 0 ||
            r.top > innerHeight || r.left > innerWidth) return false;
        // 2. Not hidden with CSS
        const cs = getComputedStyle(el);
        if (cs.visibility === 'hidden' || cs.display === 'none' || +cs.opacity === 0) return false;
        // 3. Not covered by something else. Ask the browser what is on top at the
        //    element's centre (clamped to the window); it should be the element or
        //    one of its children. This is what excludes tiles hidden behind a popup.
        const x = Math.min(Math.max(r.left + r.width / 2, 0), innerWidth - 1);
        const y = Math.min(Math.max(r.top + r.height / 2, 0), innerHeight - 1);
        const top = document.elementFromPoint(x, y);
        return !!top && (el === top || el.contains(top));
    }

    // All visible clickable elements. The second filter drops any element that
    // contains another candidate, so a link wrapping a button counts once, as
    // the innermost one.
    function candidates() {
        const all = [...document.querySelectorAll(SEL)].filter(visible);
        return all.filter((a) => !all.some((b) => b !== a && a.contains(b)));
    }

    // Debug helper (press Y): report the count, print a table to the Console,
    // and outline every candidate in green for 2 seconds so you can see exactly
    // what the code sees. (Note: this overwrites any outline style Netflix set.)
    function debugCandidates() {
        const c = candidates();
        log(`${c.length} candidates`);
        console.table(c.slice(0, 30).map((el) => ({
            tag: el.tagName,
            text: (el.getAttribute('aria-label') || el.textContent).trim().slice(0, 30),
            href: el.getAttribute('href') || '',
        })));
        c.forEach((el) => { el.style.outline = '2px solid lime'; });
        setTimeout(() => c.forEach((el) => { el.style.outline = ''; }), 2000);
    }

    // --- Step 5a: selection ---
    let cur = null; // the currently selected element
    let scrolling = false; // true while we wait for a scroll to land

    // Short readable name for logging
    const label = (el) =>
        (el.getAttribute('aria-label') || el.textContent).trim().replace(/\s+/g, ' ').slice(0, 30);

    function setCur(el, why) {
        cur = el;
        console.log('[tvnav] select', why, el ? label(el) : 'null', location.pathname + location.search.slice(0, 14));
    }

    // With nothing selected yet, start with whatever is closest to screen centre
    function firstCandidate() {
        const all = candidates();
        const menu = all.filter((el) => ctr(el).x > 100);  // skip the top bar
        const pool = menu.length ? menu : all;             // fall back if nothing is below it
        // top-left-most: smaller score = higher and further left
        const score = (el) => { const p = ctr(el); return p.y + p.x * 0.25; };
        return pool.sort((a, b) => score(a) - score(b))[0] || null;
    }

    // Best candidate in the pressed direction, or null if there isn't one
    const CONE = 1; // 1 = 45 degrees either side. Smaller is stricter.
    function pick(dir) {
        const c = ctr(cur);
        let best = null, bestScore = Infinity;
        for (const el of candidates()) {
            if (el === cur) continue;
            const p = ctr(el);
            const dx = p.x - c.x, dy = p.y - c.y;
            // "along": distance in the pressed direction (negative = wrong way)
            const along = dir === 'left' ? -dx : dir === 'right' ? dx : dir === 'up' ? -dy : dy;
            if (along <= 4) continue;
            // "across": how far off the straight line
            const across = Math.abs(dir === 'left' || dir === 'right' ? dy : dx);
            if (across > along * CONE) continue;   // outside the cone: not "that way"
            const score = along + across * 2.5; // lower is better
            if (score < bestScore) { bestScore = score; best = el; }
        }
        return best;
    }



    function move(dir, retried) {
        // On the retry we've just scrolled, so the selection may now be off screen.
        // Only check that it still exists, not that it's visible.
        if (retried) scrolling = false;
        if (scrolling) return;
        const stale = retried ? !cur || !document.contains(cur)
            : !cur || !document.contains(cur) || !visible(cur);
        if (stale) {
            cur = preferred();
        } else {
            // Lists (episodes, subtitle options): step through the items in DOM order and
            // scroll the list so the new item is in view. Items clipped off screen can't be
            // found by position, so pick() never sees them.
            if (cur.getAttribute('role') === 'option' && (dir === 'up' || dir === 'down')) {
                const sib = dir === 'down' ? cur.nextElementSibling : cur.previousElementSibling;
                if (sib && sib.getAttribute('role') === 'option') {
                    cur = sib;
                    cur.scrollIntoView({ block: 'nearest' });   // scrolls the panel, only as far as needed
                    log(`${dir} -> ${label(cur)}`);
                }
                return;   // stay inside the list, even at its ends
            }
            const next = pick(dir);
            if (next) {
                cur = next;
            } else if (!retried && !onPlayer() && (dir === 'down' || dir === 'up')) {
                // Nothing that way on screen: scroll, give Netflix a moment to
                // render new rows, then try once more.
                scrolling = true;
                window.scrollBy({ top: (dir === 'down' ? 1 : -1) * innerHeight * 0.6 });
                setTimeout(() => move(dir, true), 200);
                return;
            } else if (!retried && !onPlayer() && (dir === 'left' || dir === 'right')) {
                // End of the row: click its paging button, wait for the row to slide, retry.
                const btn = rowButton(dir);
                log(`row button ${dir}: ${btn ? 'found' : 'none'}`);
                if (btn) {
                    scrolling = true;   // hide the ring until the retry lands
                    btn.click();
                    setTimeout(() => move(dir, true), 500);
                    return;
                }
            }
        }
        if (!cur) return;
        log(`${dir}${retried ? ' (retry)' : ''} y=${Math.round(scrollY)} sel=${Math.round(ctr(cur).y)} -> ${label(cur)}`);
    }

    // --- Step 6: focus ring ---
    // A separate div drawn on top of the selected element. It follows the
    // element's position every frame and never modifies Netflix's own elements.
    const ring = document.createElement('div');
    ring.style.cssText =
        'position:fixed;z-index:2147483646;pointer-events:none;display:none;' +
        'border:4px solid #fff;border-radius:10px;' +
        'box-shadow:0 0 0 3px rgba(229,9,20,.9),0 0 28px 8px rgba(255,255,255,.45);' +
        'transition:left .12s,top .12s,width .12s,height .12s';
    document.documentElement.append(ring);

    function updateRing() {
        if (!cur || !document.contains(cur) || !visible(cur) || scrolling) { ring.style.display = 'none'; return; }
        const r = cur.getBoundingClientRect();
        if (r.width < 1) { ring.style.display = 'none'; return; }
        ring.style.display = 'block';
        ring.style.left = r.left - 6 + 'px';
        ring.style.top = r.top - 6 + 'px';
        ring.style.width = r.width + 12 + 'px';
        ring.style.height = r.height + 12 + 'px';
    }
    // --- Step 12: menu mode in the player ---
    let lastPoke = 0;
    function keepControlsAwake(now) {
        if (now - lastPoke < 1000 || !onPlayer()) return;   // cheap checks first
        lastPoke = now;
        if (hasSel()) pokeControls();                       // only while in menu mode
    }



    const hasSel = () => cur && document.contains(cur) && visible(cur);

    let navWaiting = false;
    function playerNav(dir) {
        if (hasSel()) return move(dir);          // already in menu mode
        if (navWaiting) return;
        navWaiting = true;
        pokeControls();                          // wake the control bar
        let tries = 0;
        const timer = setInterval(() => {
            tries++;
            // Start on the play/pause control if the bar is showing, otherwise on
            // the top-left-most button (on the end screen that is Watch Credits)
            const start = [controlButton('Pause'), controlButton('Play')].find((b) => b && visible(b))
                || (tries >= 4 ? firstCandidate() : null);
            if (start) { cur = start; }
            if (start || tries >= 8) { clearInterval(timer); navWaiting = false; }
        }, 120);
    }



    function pointerSequence(el) {
        const r = el.getBoundingClientRect();
        const o = {
            bubbles: true, cancelable: true, view: window, button: 0,
            clientX: r.left + r.width / 2, clientY: r.top + r.height / 2
        };
        const t = document.elementFromPoint(o.clientX, o.clientY) || el;   // what a real click would hit
        for (const [type, Ctor] of [
            ['pointerover', PointerEvent], ['mouseover', MouseEvent],
            ['pointermove', PointerEvent], ['mousemove', MouseEvent],
            ['pointerdown', PointerEvent], ['mousedown', MouseEvent],
            ['pointerup', PointerEvent], ['mouseup', MouseEvent],
            ['click', MouseEvent],
        ]) t.dispatchEvent(new Ctor(type, o));
    }

    function keyTo(t, key) {
        const kc = { ArrowUp: 38, ArrowDown: 40, Enter: 13 }[key];
        for (const type of ['keydown', 'keyup']) {
            const e = new KeyboardEvent(type, { key, code: key, bubbles: true, cancelable: true });
            Object.defineProperty(e, 'keyCode', { get: () => kc });
            Object.defineProperty(e, 'which', { get: () => kc });
            t.dispatchEvent(e);
        }
    }

    // Move the list's active item to `el` with arrow keys, then press Enter
    function listKeys(el) {
        const box = el.closest('[role="listbox"]');
        if (!box) return log('no listbox found');
        const opts = [...box.querySelectorAll('[role="option"]')];
        const active = opts.findIndex((o) => o.id === box.getAttribute('aria-activedescendant'));
        const target = opts.indexOf(el);
        box.focus();
        for (let i = 0; i < Math.abs(target - active); i++) keyTo(box, target > active ? 'ArrowDown' : 'ArrowUp');
        keyTo(box, 'Enter');
    }

    // --- Step 13: activate an item in a list (episodes, seasons) ---
    // Netflix's list ignores scripted clicks but accepts keys: move the list's
    // active item to `el` with arrow keys, then press Enter.
    function activateOption(el) {
        if (el.getAttribute('aria-selected') === 'true') return;   // already the current one
        const expanded = !!el.querySelector('[data-uia="episode-pane-item-preview-open"]');
        if (!expanded) {
            log(`preview: ${label(el)}`);
            pointerSequence(el);
        } else {
            log(`play: ${label(el)}`);
            listKeys(el);
        }
    }

    // --- Step 7a: A clicks the selected element ---
    function onA() {
        if (onPlayer()) {
            if (hasSel()) {
                if (cur.getAttribute('role') === 'option') return activateOption(cur);
                log(`A click: ${label(cur)}`);
                cur.click();
                return;
            }
            return playPause();   // nothing selected: A pauses and resumes
        }
        // Nothing selected yet (or the selection went stale): select something first
        if (!cur || !document.contains(cur) || !visible(cur)) {
            cur = preferred();
            return;
        }
        log(`A click: ${label(cur)}`);
        const inPopup = location.search.includes('jbv=');
        const inPlayer = location.pathname.startsWith('/watch');
        if (!inPopup && !inPlayer) {
            returnTo = cur;
            returnHref = cur.getAttribute('href');   // remember tiles, not popup buttons
            returnPos = { x: ctr(cur).x, y: ctr(cur).y + scrollY };
        }
        cur.click();
        settle();

    }
    // --- Step 7b: B goes back ---
    let returnTo = null; // the element we were on before an action changed the page
    let returnHref = null;   // the tile's link: survives Netflix re-rendering the row
    let returnPos = null;   // where the tile was, in page coordinates

    // The tile to return to: the saved element if it's still there, otherwise
    // find the new element Netflix rendered with the same link.
    function findReturn() {
        if (returnTo && document.contains(returnTo)) return returnTo;
        if (!returnHref) return null;
        const matches = [...document.querySelectorAll('a[href]')]
            .filter((a) => a.getAttribute('href') === returnHref);
        if (!matches.length || !returnPos) return matches[0] || null;
        // The same title can appear in several rows: pick the copy nearest where we were
        const dist = (a) => {
            const p = ctr(a);
            return Math.hypot(p.x - returnPos.x, (p.y + scrollY) - returnPos.y);
        };
        return matches.sort((a, b) => dist(a) - dist(b))[0];
    }

    // After an action that may change the page (popup opens or closes, navigation),
    // wait for it to settle, then make sure the selection is something valid.
    const playButton = () =>
        [...document.querySelectorAll('[data-uia="play-button"]')].find(visible);

    function settle() {
        let tries = 0;
        const timer = setInterval(() => {
            if (location.pathname.startsWith('/watch')) { clearInterval(timer); return; }  // left for the player: stop
            tries++;
            const play = location.search.includes('jbv=') && playButton();
            if (play) { setCur(play, 'settle-play'); clearInterval(timer); return; }
            if (tries < 10) return;                  // keep waiting
            clearInterval(timer);
            if (!cur || !document.contains(cur) || !visible(cur)) {
                const ret = findReturn();
                const back = ret && visible(ret);
                setCur(back ? ret : firstCandidate(), 'settle-fallback');
            }
        }, 150);
    }
    // ---Step 8a
    // Runs about 4 times a second from poll. If the selected element has been
    // removed from the page (a popup closing, Netflix re-rendering), go back to
    // where we were before, or pick a fresh starting point.
    let lastCheck = 0;
    let lost = false;   // the selection disappeared and hasn't been replaced yet
    let lostAt = 0;
    function ensureSelection(now) {
        if (now - lastCheck < 250) return;
        lastCheck = now;
        if (cur && document.contains(cur)) return;      // still fine
        if (!cur && !lost) return;                      // never selected: wait for the first press
        if (!lost) { lost = true; lostAt = now; }
        if (location.pathname.startsWith('/watch')) { cur = null; lost = true; lostAt = now; return; }

        const popup = location.search.includes('jbv=');
        const ret = findReturn();
        const returnable = !!ret;
        const target = popup ? playButton()
            : (returnable && visible(ret) ? ret : null);
        if (target) {
            setCur(target, 'ensure-target');
            if (!popup) { returnTo = null; returnHref = null; returnPos = null; }
            lost = false;
            return;
        }
        // Target not ready: the popup is still loading or still fading out. Wait.
        if ((popup || returnable) && now - lostAt < 1500) { cur = null; return; }
        setCur(firstCandidate(), 'ensure-fallback');
        lost = !cur;    // keep trying if the page has nothing selectable yet
    }

    function onB() {
        const inPopup = location.search.includes('jbv=');
        const inPlayer = location.pathname.startsWith('/watch');
        if (inPlayer && hasSel()) { cur = null; return; }   // first B just dismisses the selection
        if (!inPopup && !inPlayer) return;   // nothing to go back from
        history.back();
        // Closing a popup: point the selection back at the tile now. The tile is still
        // covered by the fading popup, so the ring stays hidden until it's visible.
        const ret = findReturn();
        if (inPopup && !inPlayer && ret) setCur(ret, 'onB-return');
    }

    // --- Step 8b: row paging ---
    // Netflix pages a row with an arrow button at each edge. These selectors come
    // from the markup you sent. The LEFT one is a guess (the mirror of the right).
    const PAGE_BTN = {
        right: '[data-uia="carousel-hawkins-right-button"]',
        left: '[data-uia="carousel-hawkins-left-button"]',
    };

    // The paging button belonging to the row the selection is in: the one whose
    // vertical extent contains the selected tile's centre.
    function rowButton(dir) {
        const c = ctr(cur);
        return [...document.querySelectorAll(PAGE_BTN[dir])].find((btn) => {
            const r = btn.getBoundingClientRect();
            return r.height > 0 && c.y >= r.top && c.y <= r.bottom;
        }) || null;
    }
    // --- Step 9: where the selection starts ---
    // In a title popup, start on the main action (Play / Resume / Next Episode).
    // All of them share data-uia="play-button"; only the label differs.
    // Anywhere else, fall back to the top-left start.
    function preferred() {
        if (location.search.includes('jbv=')) {
            const play = [...document.querySelectorAll('[data-uia="play-button"]')].find(visible);
            if (play) return play;
        }
        return firstCandidate();
    }

    // --- Step 10: player controls ---
    const onPlayer = () => location.pathname.startsWith('/watch');
    const vid = () => document.querySelector('video');

    // Run an action, wait a moment, then report whether a measured value changed.
    // This is how we find out whether Netflix accepts what the script does.
    function probe(label, act, measure) {
        const before = measure();
        act();
        setTimeout(() => {
            const after = measure();
            log(`${label}: ${before === after ? 'NO EFFECT' : 'worked'} (${before} -> ${after})`);
        }, 450);
    }

    function playPause() {
        const v = vid();
        if (!v) return log('no <video> found');
        probe('play/pause (video API)',
            () => (v.paused ? v.play().catch(() => { }) : v.pause()),
            () => v.paused);
    }

    //Seeking 
    // Like probe, but for seeking. While the video plays, its time advances by
    // itself (about 0.45 s during our wait), so we judge by the size of the jump.
    function probeSeek(label, act) {
        const v = vid();
        if (!v) return log('no <video> found');
        const before = v.currentTime;
        act();
        setTimeout(() => {
            const d = v.currentTime - before;
            const ok = Math.abs(d) > 5 && Math.abs(d) < 20;  // a real skip is ~10 s; playback alone adds ~0.5
            log(`${label}: ${ok ? 'worked' : 'NO EFFECT'} (${d.toFixed(1)}s)`);
        }, 800);
    }

    // Nudge Netflix into showing its control bar. We don't know which event it
    // listens for, so send several kinds to several elements.
    function pokeControls() {
        const targets = [vid(), document.querySelector('.watch-video--player-view'), document.body]
            .filter(Boolean);
        const x = innerWidth / 2 + Math.random() * 4;   // always a slightly different position
        const y = innerHeight / 2;
        for (const t of targets) {
            for (const type of ['pointermove', 'mousemove', 'mouseover']) {
                const Ctor = type.startsWith('pointer') ? PointerEvent : MouseEvent;
                t.dispatchEvent(new Ctor(type, { bubbles: true, clientX: x, clientY: y, view: window }));
            }
        }
    }

    // Find a player button by its label, e.g. "Seek Back"
    const controlButton = (name) =>
        [...document.querySelectorAll('button')].find(
            (b) => (b.getAttribute('aria-label') || b.textContent).trim() === name) || null;

    let waitingControls = false;   // stops a held button from stacking waits

    function seekBy(name) {
        const tryClick = () => {
            const btn = controlButton(name);
            if (!btn) return false;
            probeSeek(`${name} (click)`, () => btn.click());
            return true;
        };
        if (tryClick()) return;              // controls already showing: go straight away
        if (waitingControls) return;
        waitingControls = true;
        pokeControls();
        let tries = 0;
        const timer = setInterval(() => {
            tries++;
            if (tryClick()) { clearInterval(timer); waitingControls = false; return; }
            if (tries >= 8) {
                clearInterval(timer);
                waitingControls = false;
                log(`${name}: controls did not appear`);
            }
        }, 120);
    }



    // ------------------------------------------------------------------
    // Step 2 + 3: the controller polling loop
    // ------------------------------------------------------------------
    // The Gamepad API has no button events, so we check controller state once
    // per frame. requestAnimationFrame calls poll() right before each screen
    // repaint (about 60 times a second) and passes in a timestamp.
    let prev = []; // which buttons were down last frame, for "just pressed"


    function poll(now) {
        // getGamepads() returns an array with empty (null) slots. find(Boolean)
        // grabs the first real controller, or undefined if none is visible yet.
        // (The browser only reports it after the first button press, and only
        // while the page has focus.)
        const pad = [...navigator.getGamepads()].find(Boolean);

        // Everything that touches `pad` must stay inside this block. Reading
        // pad.axes when pad is undefined throws, and since the last line of
        // poll() schedules the next frame, an error here would stop polling.
        if (pad) {
            const b = (i) => !!(pad.buttons[i] && pad.buttons[i].pressed);
            const ax = pad.axes, dz = CFG.deadzone;

            // Face buttons, bumpers, triggers, etc. Compare with last frame so a
            // held button logs once. Skip 12-15: the D-pad is handled below.
            pad.buttons.forEach((btn, i) => {
                if (i >= 12 && i <= 15) return;
                if (btn.pressed && !prev[i]) {
                    log(`button ${i} down`);
                    if (i === 0) onA();             // A button: click
                    if (i === 1) onB();
                    if (i === 3) debugCandidates(); // Y button: show what we can see
                    if (i === 4 && onPlayer()) seekBy('Seek Back');      // LB
                    if (i === 5 && onPlayer()) seekBy('Seek Forward');   // RB
                }
            });
            prev = pad.buttons.map((btn) => btn.pressed);

            // D-pad (buttons 12-15) and left stick (axes 0 and 1) feed one object,
            // so either input works. Up is a negative stick value.
            const dirs = {
                up: b(12) || ax[1] < -dz,
                down: b(13) || ax[1] > dz,
                left: b(14) || ax[0] < -dz,
                right: b(15) || ax[0] > dz,
            };
            for (const d in dirs) {
                // Pressed: fire (with repeat). Released: forget it so the next press
                // fires instantly.
                dirs[d] ? fire(d, dirAction[d], now, true) : delete held[d];
            }

            // Right stick (axes 2 and 3) scrolls the page. Runs every frame while
            // pushed, scaled by how far you push, with a smaller dead zone than
            // navigation because scrolling should respond to gentle pushes.
            if (Math.abs(ax[3]) > 0.2) window.scrollBy(0, ax[3] * 18);
        }
        ensureSelection(now);
        keepControlsAwake(now);
        updateRing();
        // Always schedule the next frame, outside the `if (pad)` block.
        requestAnimationFrame(poll);
    }
    requestAnimationFrame(poll);

    log('ready');



})();