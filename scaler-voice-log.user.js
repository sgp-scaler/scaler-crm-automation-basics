// ==UserScript==
// @name         Scaler CRM - Voice Log (pilot)
// @namespace    http://tampermonkey.net/
// @version      0.6
// @description  Speak your call summary (live text you can edit) → Log → AI fills the Call Attempted form in front of you → you press Submit
// @match        https://sales.crm.scaler.com/*
// @updateURL    https://raw.githubusercontent.com/sgp-scaler/crm-assistant/main/scaler-voice-log.user.js
// @downloadURL  https://raw.githubusercontent.com/sgp-scaler/crm-assistant/main/scaler-voice-log.user.js
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    if (window.__SCALER_VOICE_LOG__) return;
    window.__SCALER_VOICE_LOG__ = true;

    // ---------------- Settings ----------------
    const SCRIPT_VERSION = 'voice-0.6';
    const VOICE_LOG_URL = 'https://zisxaykwhdfxvitbgsjq.supabase.co/functions/v1/voice-log';
    const PILOT_KEY_STORE = 'svl.pilotKey';   // team password, typed once per browser (never stored in this file)
    const MAX_SECONDS = 180;         // mic pauses itself after 3 minutes of listening
    const SAMPLE_RATE = 16000;
    const CLIP_MIN = 2.5;            // a clip is sent at the first pause after this many seconds…
    const CLIP_MAX = 20;             // …or at this length even without a pause
    const PAUSE_SECONDS = 0.6;       // this much quiet counts as a pause
    const STEP_DELAY = 90;           // pause between form steps (so you can follow along)
    const LOG = '[Voice Log]';

    // ---------------- Small helpers ----------------
    const sleep = ms => new Promise(r => setTimeout(r, ms));

    function isVisible(el) {
        if (!el || !el.isConnected || el.getClientRects().length === 0) return false;
        const s = getComputedStyle(el);
        return s.visibility !== 'hidden' && s.display !== 'none';
    }

    function waitFor(fn, description, timeout = 8000) {
        return new Promise((resolve, reject) => {
            let done = false;
            const check = () => {
                if (done) return;
                let v = null;
                try { v = fn(); } catch (e) { v = null; }
                if (v) { done = true; cleanup(); resolve(v); }
            };
            const observer = new MutationObserver(() => requestAnimationFrame(check));
            const poll = setInterval(check, 100);
            const timer = setTimeout(() => {
                if (done) return;
                done = true; cleanup();
                reject(new Error(`Timed out waiting for ${description}`));
            }, timeout);
            function cleanup() { observer.disconnect(); clearInterval(poll); clearTimeout(timer); }
            observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
            check();
        });
    }

    function setNativeValue(el, value) {
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        el._valueTracker?.setValue('');
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
    }

    const mouse = (el, type) => el.dispatchEvent(new MouseEvent(type, {
        bubbles: true, cancelable: true, view: window, button: 0, buttons: type === 'mousedown' ? 1 : 0
    }));

    // Scroll a form field into view and outline it while it is being filled.
    let lit = null;
    function spotlight(item) {
        if (lit && lit !== item) lit.classList.remove('svl-lit');
        lit = item;
        if (!item) return;
        item.scrollIntoView({ block: 'center', behavior: 'smooth' });
        item.classList.add('svl-lit');
    }

    // Who is using it: name + email from the CRM's avatar menu (top right), saved for later page loads.
    // Same storage key as the main CRM script, so either script keeps it fresh.
    const IDENTITY_KEY = 'scalerCrm.identity';
    const USER_INFO_SELECTOR = '[class*="_userInfoContent_"]';
    function readIdentityFromMenu() {
        const box = document.querySelector(USER_INFO_SELECTOR);
        if (!box) return null;
        const name = box.querySelector('[class*="_nameTitle_"]')?.textContent.trim() || '';
        const email = [...box.querySelectorAll('span')].map(s => s.textContent.trim())
            .find(t => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t)) || '';
        return name || email ? { name, email: email.toLowerCase() } : null;
    }
    function identity() {
        const fromPage = readIdentityFromMenu();
        if (fromPage) return fromPage;
        try {
            const saved = JSON.parse(localStorage.getItem(IDENTITY_KEY) || 'null');
            if (saved && (saved.name || saved.email)) return saved;
        } catch (e) { /* ignore */ }
        return { name: '', email: '' };
    }
    // Once per page load: open the avatar menu invisibly, read name + email, close it.
    async function probeIdentity() {
        let info = readIdentityFromMenu();
        if (!info) {
            const findAvatar = () => [...document.querySelectorAll('button.ant-dropdown-trigger')]
                .find(b => isVisible(b) && b.querySelector('.ant-avatar')) || null;
            const avatar = await waitFor(findAvatar, 'CRM avatar button', 20000).catch(() => null);
            if (!avatar) return;
            const isOpen = () => {
                const d = document.querySelector(USER_INFO_SELECTOR)?.closest('.ant-dropdown');
                return !!d && !d.classList.contains('ant-dropdown-hidden') && isVisible(d);
            };
            const hide = document.createElement('style');
            hide.textContent = `.ant-dropdown:has(${USER_INFO_SELECTOR}) { opacity: 0 !important; pointer-events: none !important; transition: none !important; }`;
            document.head.appendChild(hide);
            try {
                avatar.click();
                info = await waitFor(readIdentityFromMenu, 'user info', 3000).catch(() => null);
            } finally {
                if (isOpen()) avatar.click();
                await waitFor(() => !isOpen(), 'menu to close', 1500).catch(() => {
                    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
                    document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
                });
                await sleep(400);
                hide.remove();
            }
        }
        if (info) {
            try { localStorage.setItem(IDENTITY_KEY, JSON.stringify(info)); } catch (e) { /* ignore */ }
            console.log(LOG, 'using as', info.name, info.email);
        }
    }

    // Team password: asked once, remembered in this browser. Cleared when the server says it is wrong.
    function pilotKey() { try { return localStorage.getItem(PILOT_KEY_STORE) || ''; } catch (e) { return ''; } }
    function askPilotKey(again) {
        const typed = window.prompt(again
            ? 'Voice Log: that team password did not work (it may have changed). Enter the current one:'
            : 'Voice Log: enter the team password (ask your manager). You only need to do this once.');
        const key = (typed || '').trim();
        try { if (key) localStorage.setItem(PILOT_KEY_STORE, key); } catch (e) { /* ignore */ }
        return key;
    }
    let pilotKeyWasWrong = false;
    function forgetPilotKey() { pilotKeyWasWrong = true; try { localStorage.removeItem(PILOT_KEY_STORE); } catch (e) { /* ignore */ } }

    // ---------------- CRM form helpers ----------------
    function findButton(text, root = document) {
        return [...root.querySelectorAll('button')].find(b =>
            isVisible(b) && !b.disabled && !b.closest('#svl-card') && !b.classList.contains('svl-btn') &&
            b.textContent.trim().includes(text)) || null;
    }

    function getDrawer(title = 'Call Attempted') {
        return [...document.querySelectorAll('.ant-drawer-content')].find(el =>
            isVisible(el) && el.querySelector('.ant-drawer-title')?.textContent.trim() === title) || null;
    }

    const norm = t => (t || '').replace(/[*:]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

    // First visible form item whose label passes `test` (a label string, list or function).
    function formItem(root, test) {
        const ok = typeof test === 'function' ? test
            : Array.isArray(test) ? l => test.map(norm).includes(l) : l => l === norm(test);
        return [...root.querySelectorAll('.ant-form-item')].find(item =>
            isVisible(item) && ok(norm(item.querySelector('.ant-form-item-label label')?.textContent))) || null;
    }

    // First visible form item whose dropdown placeholder matches (when the label is unknown).
    function formItemByPlaceholder(root, pattern) {
        return [...root.querySelectorAll('.ant-form-item')].find(item => isVisible(item) &&
            pattern.test(item.querySelector('.ant-select-selection-placeholder')?.textContent || '')) || null;
    }

    // The form item that has a radio with this value (used when we don't know the label).
    function itemWithRadio(root, value) {
        return [...root.querySelectorAll('.ant-form-item')].find(item =>
            isVisible(item) && item.querySelector(`input[type="radio"][value="${CSS.escape(value)}"]`)) || null;
    }

    async function openCallAttemptedDrawer() {
        if (getDrawer()) return getDrawer();
        const processes = await waitFor(() => findButton('Processes'), 'Processes button');
        processes.click();
        const option = await waitFor(() => [...document.querySelectorAll('.ant-dropdown-menu-item, [role="menuitem"]')]
            .find(el => isVisible(el) && el.textContent.includes('Call Attempted')), 'Call Attempted option');
        option.click();
        const root = await waitFor(() => getDrawer(), 'Call Attempted form');
        await waitFor(() => !root.querySelector('.ant-spin-spinning'), 'form to load', 5000).catch(() => {});
        await sleep(STEP_DELAY);
        return root;
    }

    async function chooseRadio(root, findItem, value, name) {
        const input = () => findItem()?.querySelector(`input[type="radio"][value="${CSS.escape(value)}"]`);
        await waitFor(input, `${name} option "${value}"`);
        spotlight(findItem());
        await sleep(STEP_DELAY);
        if (!input().checked) {
            (input().closest('label') || input()).click();
            await sleep(STEP_DELAY);
        }
        await waitFor(() => input()?.checked, `${name} = ${value}`, 4000);
    }

    async function typeText(root, label, value) {
        const item = await waitFor(() => formItem(root, label), label);
        const el = item.querySelector('textarea, input:not([type="radio"])');
        if (!el) throw new Error(`${label} box not found`);
        spotlight(item);
        await sleep(STEP_DELAY);
        setNativeValue(el, value);
        await sleep(STEP_DELAY);
        await waitFor(() => el.value === value, `${label} text`, 3000);
    }

    const openDropdowns = () => [...document.querySelectorAll('.ant-select-dropdown')]
        .filter(d => !d.classList.contains('ant-select-dropdown-hidden') && isVisible(d));

    async function openSelect(select, name) {
        const selector = select.querySelector('.ant-select-selector') || select;
        select.querySelector('input.ant-select-selection-search-input')?.focus();
        mouse(selector, 'mousedown');
        await sleep(STEP_DELAY);
        mouse(selector, 'mouseup');
        mouse(selector, 'click');
        await waitFor(() => openDropdowns().length > 0, `${name} list to open`, 6000);
        return openDropdowns().at(-1);
    }

    // Finds an option (scrolling the virtual list if needed) and clicks it.
    async function clickOption(dropdown, accept, name) {
        const holder = dropdown.querySelector('.rc-virtual-list-holder');
        for (let i = 0; i < 40; i++) {
            const options = [...dropdown.querySelectorAll('.ant-select-item-option')].filter(isVisible);
            const titles = options.map(o => o.getAttribute('title') || o.textContent.trim());
            const index = accept(titles);
            if (index >= 0) {
                options[index].click();
                await sleep(STEP_DELAY);
                return titles[index];
            }
            if (!holder || holder.scrollTop + holder.clientHeight >= holder.scrollHeight - 2) break;
            holder.scrollTop += Math.max(64, holder.clientHeight - 32);
            holder.dispatchEvent(new Event('scroll'));
            await sleep(120);
        }
        throw new Error(`${name}: option not found`);
    }

    async function chooseSelect(root, findItem, accept, name, search, fallback) {
        const item = await waitFor(findItem, name);
        const select = item.querySelector('.ant-select');
        if (!select) throw new Error(`${name} dropdown not found`);
        spotlight(item);
        await sleep(STEP_DELAY);
        const dropdown = await openSelect(select, name);
        const input = select.querySelector('input.ant-select-selection-search-input');
        const canSearch = input && !input.readOnly;
        if (search != null && canSearch) {
            setNativeValue(input, search);
            await sleep(450); // the company list is searched as you type
        }
        let chosen;
        try {
            chosen = await clickOption(dropdown, accept, name);
        } catch (err) {
            if (!fallback) throw err;
            // Keep the list open, search for the fallback instead.
            if (canSearch) {
                setNativeValue(input, fallback.search);
                await sleep(450);
            }
            chosen = await clickOption(openDropdowns().at(-1) || dropdown, fallback.accept, name);
            chosen = { fallback: chosen };
        }
        await waitFor(() => select.querySelector('.ant-select-selection-item')?.textContent.trim(), `${name} selected`, 4000);
        return chosen;
    }

    const exactly = value => titles => titles.findIndex(t => t.toLowerCase() === value.toLowerCase());

    // Date ("2026-12-19") and time ("06:30:00 PM") pickers: type, Enter, and check.
    async function setPicker(input, value, kind) {
        if (input.value === value) return;
        input.focus();
        mouse(input, 'mousedown');
        input.click();
        await sleep(150);
        setNativeValue(input, value);
        await sleep(200);
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
        await sleep(250);
        if (input.value !== value) await pickFromPanel(input, value, kind);
        input.blur();
        document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        await sleep(150);
        if (input.value !== value) throw new Error(`could not set ${kind} to ${value}`);
    }

    // Fallback: click the day / the hour-minute-second-AM/PM cells in the open panel.
    async function pickFromPanel(input, value, kind) {
        const panel = () => [...document.querySelectorAll('.ant-picker-dropdown')]
            .filter(d => !d.classList.contains('ant-picker-dropdown-hidden') && isVisible(d)).at(-1);
        if (!panel()) { mouse(input, 'mousedown'); input.click(); }
        await waitFor(panel, `${kind} panel`, 3000);
        if (kind === 'date') {
            for (let i = 0; i < 13; i++) {
                const cell = panel().querySelector(`td[title="${value}"]:not(.ant-picker-cell-disabled)`);
                if (cell) { cell.querySelector('.ant-picker-cell-inner')?.click() ?? cell.click(); await sleep(200); return; }
                const next = panel().querySelector('.ant-picker-header-next-btn');
                if (!next) break;
                next.click();
                await sleep(150);
            }
            return;
        }
        const [hh, mm, ss, ap] = value.replace(' ', ':').split(':');
        const columns = [...panel().querySelectorAll('.ant-picker-time-panel-column')];
        const wanted = [hh, mm, ss, ap];
        for (let i = 0; i < columns.length && i < wanted.length; i++) {
            const cell = [...columns[i].querySelectorAll('.ant-picker-time-panel-cell')]
                .find(li => li.textContent.trim() === wanted[i]);
            cell?.querySelector('.ant-picker-time-panel-cell-inner')?.click();
            await sleep(80);
        }
        panel().querySelector('.ant-picker-ok button')?.click();
        await sleep(200);
    }

    async function setDateTime(root, label, date, time) {
        const item = await waitFor(() => formItem(root, label), label);
        const inputs = [...item.querySelectorAll('.ant-picker input')];
        if (inputs.length < 2) throw new Error(`${label} pickers not found`);
        spotlight(item);
        await setPicker(inputs[0], date, 'date');
        await sleep(STEP_DELAY);
        await setPicker(inputs[1], time, 'time');
    }

    // ---- Profile fields (Current Role, CTC, Years of Experience) ----
    // Option text → numeric range: "3-6 LPA" → [3,6], "10+ LPA" / "Above 10" → [10,∞), "< 3" / "Below 3" → [0,3), "Fresher" → [0,0].
    function optionRange(t) {
        const s = t.toLowerCase().replace(/,/g, '');
        if (/fresher|no experience/.test(s)) return [0, 0.99];
        const nums = (s.match(/\d+(\.\d+)?/g) || []).map(Number);
        if (nums.length >= 2) return [nums[0], nums[1]];
        if (nums.length === 1) {
            if (/\+|above|more|greater|>|over/.test(s)) return [nums[0], Infinity];
            if (/below|less|under|<|upto|up to|within/.test(s)) return [0, nums[0]];
            return [nums[0], nums[0]];
        }
        return null;
    }
    const pickRange = value => titles => {
        const ranges = titles.map(optionRange);
        // Exact single value first, then the range that holds the value (lower bound inclusive).
        let i = ranges.findIndex(r => r && r[0] === value && r[1] === value);
        if (i < 0) i = ranges.findIndex(r => r && value >= r[0] && value < r[1]);
        if (i < 0) i = ranges.findIndex(r => r && value >= r[0] && value <= r[1]);
        return i;
    };

    async function fillProfileField(root, step, problems, labelTest, name, value, kind) {
        const find = () => formItem(root, labelTest);
        const item = await waitFor(find, name, 900).catch(() => null);
        if (!item) return;                                  // field not on this form: nothing to do
        const select = item.querySelector('.ant-select');
        const box = item.querySelector('input:not([type="radio"]):not([type="search"]), textarea');
        const hasValue = select ? !!item.querySelector('.ant-select-selection-item') : !!box?.value.trim();
        if (value == null || value === '') return;          // not said: the empty-field check flags it if required
        if (kind === 'text' && hasValue && box.value.trim().toLowerCase() === String(value).toLowerCase()) return;
        await step(name, async () => {
            if (select) {
                const accept = kind === 'range' ? pickRange(Number(value)) : exactly(String(value));
                return chooseSelect(root, find, accept, name);
            }
            if (!box) throw new Error(`${name} box not found`);
            spotlight(item);
            box.focus();
            setNativeValue(box, String(value));
            box.dispatchEvent(new Event('blur', { bubbles: true }));
            box.blur();
            await sleep(STEP_DELAY);
            return String(value);
        });
    }

    // Required fields we could not fill: highlight them and wait (up to 3 min) until the BDA fills them.
    async function waitForBda(root, step) {
        // Only the profile fields (Organisation, Role, CTC, Experience); the script fills the rest itself.
        const missing = () => emptyRequired(root).filter(n => /organi[sz]ation|company|role|designation|ctc|salary|experience/i.test(n) && !/test/i.test(n));
        if (!missing().length) return;
        await step(`Waiting for you: ${missing().join(', ')}`, async () => {
            const item = [...root.querySelectorAll('.ant-form-item')].find(i =>
                isVisible(i) && missing().includes(i.querySelector('.ant-form-item-label label')?.textContent.replace(/[*:]/g, '').trim()));
            spotlight(item || null);
            item?.querySelector('input:not([type="radio"]), textarea')?.focus();
            onWaiting?.(missing());
            await waitFor(() => !missing().length, 'you to fill ' + missing().join(', '), 180000);
            onWaiting?.([]);
            await sleep(350);   // let the CRM show the next questions
            return 'thanks';
        });
    }
    let onWaiting = null;

    // ---------------- Fill the Call Attempted form from the AI plan ----------------
    async function fillForm(plan, onStep = () => {}) {
        const done = [];
        const problems = [...(plan.check || [])];
        const step = async (name, fn) => {
            const row = onStep(name, 'doing');
            try { const r = await fn(); done.push(r ? `${name}: ${r}` : name); onStep(name, 'done', r, row); }
            catch (err) { console.warn(LOG, name, err); problems.push(`${name} (${err.message})`); onStep(name, 'fail', err.message, row); }
        };

        const opening = onStep('Open Processes → Call Attempted', 'doing');
        const root = await openCallAttemptedDrawer();
        onStep('Open Processes → Call Attempted', 'done', '', opening);

        await step('Call Connected', async () => {
            await chooseRadio(root, () => formItem(root, 'Call Connected'), plan.call_connected, 'Call Connected');
            return plan.call_connected;
        });
        if (plan.call_connected !== 'Yes') return finish(root, done, problems);

        if (plan.lead_vertical) {
            await step('Lead Vertical', async () => {
                await chooseRadio(root, () => formItem(root, 'Lead Vertical'), plan.lead_vertical, 'Lead Vertical');
                return plan.lead_vertical;
            });
        }
        await step('Conversation Details', async () => {
            await typeText(root, 'Conversation Details', plan.conversation_details);
            return `${plan.conversation_details.length} chars`;
        });
        if (!plan.target_group) return finish(root, done, problems);

        await step('Target Group', async () => {
            await chooseRadio(root, () => formItem(root, 'Target Group'), plan.target_group, 'Target Group');
            return plan.target_group;
        });

        if (plan.target_group === 'No') {
            if (plan.junk_reason) {
                await step('Reason for Junk', () => chooseSelect(root, () => formItem(root, 'Reason for Junk'),
                    exactly(plan.junk_reason), 'Reason for Junk'));
            }
            return finish(root, done, problems);
        }

        if (!plan.interested) return finish(root, done, problems);
        await step('Interested in post-call conversation', async () => {
            await chooseRadio(root, () => itemWithRadio(root, 'Callback Required'), plan.interested, 'Interested');
            return plan.interested;
        });

        // "Current Organisation" only exists when Interested = Yes. Search it; fall back to "Not Applicable Account".
        if (plan.interested === 'Yes') {
            const companyItem = () => formItem(root, l => /company|organi[sz]ation|employer/.test(l))
                || formItemByPlaceholder(root, /company|organi[sz]ation|employer/i);
            const field = await waitFor(companyItem, 'Current Organisation', 1500).catch(() => null);
            const saidCompany = !/not applicable/i.test(plan.company);
            if (field) {
                await step('Current Organisation', async () => {
                    const notApplicable = titles => titles.findIndex(t => /^not applicable/i.test(t));
                    const want = plan.company.toLowerCase();
                    const chosen = await chooseSelect(root, companyItem, titles => {
                        const i = titles.findIndex(t => t.toLowerCase() === want);
                        return i >= 0 ? i : titles.findIndex(t => t.toLowerCase().includes(want));
                    }, 'Current Organisation', plan.company,
                    saidCompany ? { search: 'Not Applicable', accept: notApplicable } : null);
                    if (chosen && chosen.fallback) {
                        problems.push(`Company "${plan.company}" not in the list, set to ${chosen.fallback}`);
                        return chosen.fallback;
                    }
                    return chosen;
                });
            }
        }

        // Role / CTC / Years of Experience: only shown (and required) when Interested = Yes.
        if (plan.interested === 'Yes') {
            await fillProfileField(root, step, problems, l => /current role|designation|job title/.test(l),
                'Current Role', plan.current_role, 'text');
            await fillProfileField(root, step, problems, l => /\bctc\b|salary|package/.test(l),
                'CTC', plan.ctc_lpa, 'range');
            await fillProfileField(root, step, problems, l => /experience/.test(l) && !/test/.test(l),
                'Years of Experience', plan.years_experience, 'range');
            // The test questions only appear once these are filled. If one wasn't said, wait for the BDA to type it.
            await waitForBda(root, step);
        }

        if (plan.interested === 'No') {
            await step('Not interested reason', () => chooseSelect(root,
                () => formItemByPlaceholder(root, /not interested/i) ||
                    [...root.querySelectorAll('.ant-form-item')].find(i => isVisible(i) && i.querySelector('.ant-select') &&
                        /reason/.test(norm(i.querySelector('.ant-form-item-label label')?.textContent)) &&
                        !/junk/.test(norm(i.querySelector('.ant-form-item-label label')?.textContent))),
                exactly(plan.not_interested_reason), 'Not interested reason'));
            // "Reason for NI Description": a simple "NI" (the full note is already in Conversation Details).
            const niItem = () => formItem(root, l => /ni description|not interested description/.test(l));
            const niField = await waitFor(niItem, 'NI description', 1500).catch(() => null);
            const niBox = niField?.querySelector('input, textarea');
            if (niBox && !niBox.value.trim()) {
                await step('Reason for NI Description', async () => { await typeText(root, l => /ni description|not interested description/.test(l), 'NI'); return 'NI'; });
            }
            return finish(root, done, problems);
        }

        if (plan.interested === 'Yes' && plan.test_roll_out) {
            await step('Test Roll Out', async () => {
                await chooseRadio(root, () => formItem(root, 'Test Roll Out'), plan.test_roll_out, 'Test Roll Out');
                return plan.test_roll_out;
            });
        }

        if (plan.test_roll_out === 'Yes') {
            if (plan.test_vertical) {
                await step('Test Vertical', () => chooseSelect(root, () => formItem(root, 'Test Vertical'),
                    exactly(plan.test_vertical), 'Test Vertical'));
            }
            await step('Test Expiry', async () => {
                // Options are 0.5 .. 24 h; the list only shows a few at a time, so search for the exact value.
                const want = plan.test_expiry_hours;
                const chosen = await chooseSelect(root,
                    () => formItem(root, l => l.startsWith('test expiry'))
                        || formItemByPlaceholder(root, /how long do you want the test/i),
                    titles => titles.findIndex(t => parseFloat((t.match(/\d+(\.\d+)?/) || [])[0]) === want),
                    'Test Expiry');
                return chosen;
            });
            return finish(root, done, problems);
        }

        if (plan.followup) {
            await step('Subject', async () => { await typeText(root, 'Subject', plan.followup.subject); return plan.followup.subject; });
            if (plan.followup.date) {
                await step('Start Time', async () => {
                    await setDateTime(root, 'Start Time', plan.followup.date, plan.followup.time);
                    return `${plan.followup.date} ${plan.followup.time}`;
                });
            }
        }
        return finish(root, done, problems);
    }

    // Required fields (red *) that are still empty, e.g. CTC or Years of Experience.
    function emptyRequired(root) {
        return [...root.querySelectorAll('.ant-form-item')].filter(item => {
            const required = item.querySelector('.ant-form-item-required, .ant-form-item-label [class*="_required_"]');
            if (!isVisible(item) || !required) return false;
            if (item.querySelector('input[type="radio"]')) return !item.querySelector('input[type="radio"]:checked');
            if (item.querySelector('.ant-select')) return !item.querySelector('.ant-select-selection-item');
            const boxes = [...item.querySelectorAll('input:not([type="radio"]):not([type="search"]), textarea')].filter(i => !i.disabled);
            return boxes.length > 0 && boxes.some(i => !i.value.trim());
        }).map(item => item.querySelector('.ant-form-item-label label')?.textContent.replace(/[*:]/g, '').trim()).filter(Boolean);
    }

    function finish(root, done, problems) {
        spotlight(null);
        for (const name of emptyRequired(root)) {
            if (!problems.some(p => p.toLowerCase().startsWith(name.toLowerCase()))) problems.push(`${name}: still empty, fill it in`);
        }
        const submit = findButton('Submit', root);
        if (submit) {
            submit.scrollIntoView({ block: 'center' });
            submit.style.boxShadow = '0 0 0 3px #22c55e, 0 0 18px rgba(34,197,94,.6)';
            setTimeout(() => { submit.style.boxShadow = ''; }, 6000);
        }
        return { done, problems };
    }


    // ---------------- Live listening: split speech at pauses, send each clip for text ----------------
    let rec = null;

    async function startMic(onClip) {
        const stream = await navigator.mediaDevices.getUserMedia({
            audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
        });
        let ctx;
        try { ctx = new AudioContext({ sampleRate: SAMPLE_RATE }); } catch (e) { ctx = new AudioContext(); }
        const source = ctx.createMediaStreamSource(stream);
        const proc = ctx.createScriptProcessor(4096, 1, 1);
        const r = rec = {
            stream, ctx, source, proc, rate: ctx.sampleRate, onClip,
            frames: [], segSeconds: 0, voicedSeconds: 0, quietRun: 0, floor: 0.01,
            paused: false, listenedSeconds: 0, level: 0
        };
        proc.onaudioprocess = e => {
            if (r.paused) return;
            const frame = new Float32Array(e.inputBuffer.getChannelData(0));
            const secs = frame.length / r.rate;
            let sum = 0;
            for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
            const rms = Math.sqrt(sum / frame.length);
            // Background-noise level follows the quietest moments; speech is well above it.
            r.floor = rms < r.floor ? rms : Math.min(r.floor * 1.02, 0.05);
            const quiet = rms < Math.max(0.006, r.floor * 3);
            r.level = Math.min(1, rms * 12);
            r.frames.push(frame);
            r.segSeconds += secs;
            r.listenedSeconds += secs;
            if (quiet) r.quietRun += secs; else { r.quietRun = 0; r.voicedSeconds += secs; }
            if ((r.segSeconds >= CLIP_MIN && r.quietRun >= PAUSE_SECONDS) || r.segSeconds >= CLIP_MAX) flushClip();
        };
        source.connect(proc);
        proc.connect(ctx.destination);
    }

    // Send what was heard since the last clip (skipped if it was only silence).
    function flushClip() {
        const r = rec;
        if (!r || !r.frames.length) return;
        const frames = r.frames, voiced = r.voicedSeconds;
        r.frames = []; r.segSeconds = 0; r.voicedSeconds = 0; r.quietRun = 0;
        if (voiced < 0.8) return;   // mostly background noise: don't pay to transcribe it
        const total = frames.reduce((n, f) => n + f.length, 0);
        const all = new Float32Array(total);
        let o = 0;
        for (const f of frames) { all.set(f, o); o += f.length; }
        r.onClip(toWav(r.rate === SAMPLE_RATE ? all : downsample(all, r.rate, SAMPLE_RATE)));
    }

    async function stopMic() {
        if (!rec) return;
        flushClip();
        const { stream, ctx, source, proc } = rec;
        rec = null;
        proc.disconnect(); source.disconnect();
        stream.getTracks().forEach(t => t.stop());
        await ctx.close().catch(() => {});
    }

    function downsample(data, from, to) {
        const ratio = from / to;
        const out = new Float32Array(Math.floor(data.length / ratio));
        for (let i = 0; i < out.length; i++) {
            const start = Math.floor(i * ratio), end = Math.min(data.length, Math.floor((i + 1) * ratio));
            let sum = 0;
            for (let j = start; j < end; j++) sum += data[j];
            out[i] = sum / Math.max(1, end - start);
        }
        return out;
    }

    function toWav(samples) {
        const buffer = new ArrayBuffer(44 + samples.length * 2);
        const v = new DataView(buffer);
        const str = (off, s) => [...s].forEach((c, i) => v.setUint8(off + i, c.charCodeAt(0)));
        str(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); str(8, 'WAVE');
        str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
        v.setUint32(24, SAMPLE_RATE, true); v.setUint32(28, SAMPLE_RATE * 2, true);
        v.setUint16(32, 2, true); v.setUint16(34, 16, true);
        str(36, 'data'); v.setUint32(40, samples.length * 2, true);
        for (let i = 0; i < samples.length; i++) {
            const s = Math.max(-1, Math.min(1, samples[i]));
            v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
        }
        return new Blob([buffer], { type: 'audio/wav' });
    }

    // ---------------- Server calls ----------------
    async function callVoiceLog(fields, timeoutMs) {
        const me = identity();
        const form = new FormData();
        form.append('bda_name', me.name || 'unknown');
        form.append('bda_email', me.email || '');
        form.append('script_version', SCRIPT_VERSION);
        for (const [k, v] of Object.entries(fields)) {
            if (v instanceof Blob) form.append(k, v, `${k}.wav`); else form.append(k, v);
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await fetch(VOICE_LOG_URL, {
                method: 'POST', body: form, signal: controller.signal,
                headers: pilotKey() ? { 'x-pilot-key': pilotKey() } : {}
            });
            const body = await res.json().catch(() => ({}));
            if (res.status === 401 && body.code === 'bad_pilot_key') {
                forgetPilotKey();
                throw new Error('Team password missing or wrong. Close this and press Log call again to enter it.');
            }
            if (!res.ok) throw new Error(body.error || `Server error ${res.status}`);
            return body;
        } catch (err) {
            if (err.name === 'AbortError') throw new Error(`No answer after ${timeoutMs / 1000} s. Try again.`);
            throw err;
        } finally {
            clearTimeout(timer);
        }
    }

    // ---------------- UI ----------------
    const OUTCOME_LABELS = {
        TRO: 'Test roll out', FOLLOW_UP: 'Interested · follow up', CALLBACK: 'Call back later',
        NOT_INTERESTED: 'Not interested', JUNK: 'Junk'
    };

    function injectStyles() {
        if (document.getElementById('svl-styles')) return;
        const style = document.createElement('style');
        style.id = 'svl-styles';
        style.textContent = `
            #svl-dock { position: fixed; top: 120px; right: 350px; z-index: 2147483646; display: flex; gap: 4px;
                transition: transform .2s ease, opacity .2s ease; }
            #svl-dock.is-away { transform: translateY(-16px); opacity: 0; pointer-events: none; }
            #svl-dock.is-mini { top: auto; bottom: 20px; right: 20px; }
            .svl-btn { width: 296px; height: 40px;
                display: inline-flex; align-items: center; justify-content: center; gap: 8px;
                border-radius: 10px; border: 1px solid rgba(255,255,255,.08); cursor: pointer;
                background: linear-gradient(180deg, #1f2937 0%, #111827 100%); color: #f9fafb;
                font: 600 13px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
                box-shadow: 0 1px 2px rgba(0,0,0,.25), 0 8px 20px -6px rgba(17,24,39,.45); }
            .svl-btn:hover { background: linear-gradient(180deg, #273244 0%, #161e2e 100%); }
            .svl-min { width: 28px; height: 40px; border-radius: 10px; border: 1px solid rgba(255,255,255,.08); cursor: pointer;
                background: #1f2937; color: #cbd5e1; font: 700 16px/1 sans-serif; }
            .svl-min:hover { color: #fff; }
            #svl-dock.is-mini .svl-btn { width: 44px; height: 44px; border-radius: 50%; padding: 0; font-size: 18px; }
            #svl-dock.is-mini .svl-min { display: none; }
            .ant-form-item.svl-lit { outline: 2px solid #6366f1; outline-offset: 4px; border-radius: 6px;
                background: rgba(99,102,241,.06); transition: background .2s; }
            #svl-card { position: fixed; top: 96px; left: 24px; width: 380px; max-height: calc(100vh - 120px); overflow: auto;
                z-index: 2147483647; background: #fff; color: #111827; border: 1px solid #e5e7eb; border-radius: 14px;
                box-shadow: 0 20px 50px -10px rgba(17,24,39,.35); padding: 14px 16px;
                font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif; }
            #svl-card * { box-sizing: border-box; }
            #svl-card .svl-head { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; }
            #svl-card .svl-title { font-size: 11px; font-weight: 700; letter-spacing: .6px; text-transform: uppercase; color: #6b7280; }
            #svl-card .svl-pill { font-size: 11px; font-weight: 700; padding: 2px 8px; border-radius: 999px; background: #f3f4f6; color: #4b5563; }
            #svl-card .svl-pill.is-live { background: #fee2e2; color: #b91c1c; }
            #svl-card .svl-pill.is-live::before { content: '● '; animation: svl-pulse 1s ease-in-out infinite; }
            @keyframes svl-pulse { 50% { opacity: .3; } }
            #svl-card .svl-x { margin-left: auto; border: 0; background: none; font-size: 18px; line-height: 1; cursor: pointer; color: #6b7280; }
            #svl-card textarea { width: 100%; min-height: 170px; resize: vertical; border: 1px solid #d1d5db; border-radius: 10px;
                padding: 10px 12px; font: 14px/1.5 inherit; font-family: inherit; color: #111827; outline: none; }
            #svl-card textarea:focus { border-color: #6366f1; box-shadow: 0 0 0 3px rgba(99,102,241,.15); }
            #svl-card .svl-meter { height: 4px; border-radius: 4px; background: #f3f4f6; margin: 8px 0 4px; overflow: hidden; }
            #svl-card .svl-meter > i { display: block; height: 100%; width: 0; background: #ef4444; transition: width .1s; }
            #svl-card .svl-sub { display: flex; justify-content: space-between; color: #6b7280; font-size: 12px; min-height: 18px; }
            #svl-card .svl-actions { display: flex; gap: 8px; margin-top: 10px; }
            #svl-card .svl-actions button { flex: 1; height: 34px; border-radius: 9px; border: 1px solid #d1d5db;
                background: #f9fafb; color: #111827; font: inherit; font-weight: 600; cursor: pointer; }
            #svl-card .svl-actions button.svl-primary { flex: 1.4; background: #111827; border-color: #111827; color: #fff; }
            #svl-card .svl-actions button:disabled { opacity: .5; cursor: default; }
            #svl-card .svl-outcome { display: inline-block; padding: 3px 10px; border-radius: 999px; font-weight: 700;
                background: #eef2ff; color: #4338ca; margin-bottom: 8px; }
            #svl-card ul { margin: 4px 0 8px; padding-left: 18px; }
            #svl-card .svl-steps { list-style: none; padding: 0; margin: 6px 0 10px; }
            #svl-card .svl-steps li { display: flex; gap: 8px; padding: 3px 0; }
            #svl-card .svl-steps li .svl-ic { width: 16px; flex: none; text-align: center; }
            #svl-card .svl-steps li.doing { color: #4338ca; font-weight: 600; }
            #svl-card .svl-steps li.done .svl-ic { color: #16a34a; }
            #svl-card .svl-steps li.fail { color: #b45309; }
            #svl-card .svl-steps li .svl-val { color: #6b7280; font-weight: 400; }
            #svl-card .svl-warn { background: #fff7ed; color: #9a3412; border-radius: 8px; padding: 8px 10px; margin: 8px 0; }
            #svl-card .svl-ok { color: #15803d; font-weight: 600; margin: 6px 0; }
            #svl-card details { color: #4b5563; margin-top: 4px; }
            #svl-card .svl-progress { height: 8px; border-radius: 8px; background: #eef2ff; margin: 10px 0 4px; overflow: hidden; }
            #svl-card .svl-progress > i { display: block; height: 100%; width: 0; border-radius: 8px;
                background: linear-gradient(90deg, #6366f1, #8b5cf6); transition: width .12s linear; }
            #svl-card .svl-pct { font-size: 12px; font-weight: 700; color: #4338ca; }
        `;
        document.head.appendChild(style);
    }

    function el(tag, props = {}, ...kids) {
        const e = document.createElement(tag);
        Object.assign(e, props);
        kids.flat().forEach(k => k != null && e.append(k));
        return e;
    }

    // One session = one open panel: listening → Log → filling → result.
    let session = null;

    function closePanel() {
        if (session) { session.closed = true; clearInterval(session.tick); }
        if (rec) rec.frames = [];   // closing throws away unsent audio (no charge)
        stopMic();
        session = null;
        spotlight(null);
        document.getElementById('svl-card')?.remove();
    }

    function shell(pillText, pillLive) {
        document.getElementById('svl-card')?.remove();
        const pill = el('span', { className: 'svl-pill' + (pillLive ? ' is-live' : ''), textContent: pillText });
        const body = el('div');
        const card = el('div', { id: 'svl-card' },
            el('div', { className: 'svl-head' },
                el('span', { className: 'svl-title', textContent: 'Voice log' }), pill,
                el('button', { className: 'svl-x', textContent: '×', title: 'Close', onclick: closePanel })),
            body);
        document.body.appendChild(card);
        return { card, pill, body };
    }

    // Panel 1: speak (or type); text appears as you go; you can edit it.
    async function openListening(initialText = '') {
        if (!pilotKey()) {
            if (!askPilotKey(pilotKeyWasWrong)) return;   // cancelled: nothing opens
            pilotKeyWasWrong = false;
        }
        closePanel();
        const s = session = { pending: [], seq: 0, nextToShow: 0, results: {}, failed: 0, closed: false };
        const ui = shell('Starting mic…', false);
        const box = el('textarea', {
            placeholder: 'Speak about the call. Your words appear here, and you can edit or type too.\n\n' +
                'e.g. "Spoke to Rahul, 5 years Java at Infosys, wants DSML, will take the test tonight at 9."',
            value: initialText
        });
        const meter = el('i');
        const left = el('span'), right = el('span');
        const micBtn = el('button', { type: 'button', textContent: 'Pause mic' });
        const logBtn = el('button', { type: 'button', className: 'svl-primary', textContent: 'Log ▶' });
        ui.body.append(box, el('div', { className: 'svl-meter' }, meter), el('div', { className: 'svl-sub' }, left, right),
            el('div', { className: 'svl-actions' }, micBtn, logBtn));
        s.box = box; s.ui = ui;

        const showResults = () => {
            while (s.nextToShow in s.results) {
                const t = s.results[s.nextToShow];
                delete s.results[s.nextToShow];
                s.nextToShow++;
                if (t) box.value = (box.value.trimEnd() + ' ' + t).trimStart();
                box.scrollTop = box.scrollHeight;
            }
        };
        const onClip = wav => {
            const n = s.seq++;
            const job = callVoiceLog({ mode: 'transcribe', audio: wav }, 30000)
                .then(r => { s.results[n] = (r.text || '').trim(); })
                .catch(err => { s.results[n] = ''; s.failed++; s.lastError = err.message; console.warn(LOG, err); })
                .finally(() => { s.pending = s.pending.filter(p => p !== job); if (!s.closed) showResults(); });
            s.pending.push(job);
        };

        const setLive = live => {
            ui.pill.className = 'svl-pill' + (live ? ' is-live' : '');
            ui.pill.textContent = live ? 'Listening' : rec ? 'Paused' : 'Mic off';
            micBtn.textContent = live ? 'Pause mic' : 'Resume mic';
        };
        micBtn.onclick = async () => {
            if (!rec) {
                try { await startMic(onClip); setLive(true); } catch (e) { left.textContent = 'Microphone blocked. Type instead.'; }
                return;
            }
            rec.paused = !rec.paused;
            if (rec.paused) flushClip();
            setLive(!rec.paused);
        };
        logBtn.onclick = () => runLog(s);

        s.tick = setInterval(() => {
            if (s.closed) return;
            meter.style.width = rec && !rec.paused ? `${Math.round(rec.level * 100)}%` : '0';
            const secs = Math.floor(rec?.listenedSeconds || 0);
            right.textContent = rec ? `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}` : '';
            left.textContent = s.pending.length ? 'Writing what you said…'
                : s.failed ? `A part could not be heard (${s.lastError || 'error'}). Repeat or type it.` : '';
            if (rec && !rec.paused && rec.listenedSeconds >= MAX_SECONDS) { rec.paused = true; flushClip(); setLive(false); }
            maybePrepare(s);
        }, 120);

        try {
            await startMic(onClip);
            if (!s.closed) setLive(true);
        } catch (err) {
            setLive(false);
            micBtn.textContent = 'Try mic again';
            left.textContent = 'Microphone blocked. Allow it from the address bar, or just type.';
        }
        box.focus();
    }

    // ---- Prepare the answer early: once the BDA has stopped talking and the text has settled ----
    const PREPARE_AFTER_MS = 900;     // text unchanged (and no speech) for this long
    function maybePrepare(s) {
        if (s.logging || s.closed) return;
        const text = s.box.value.replace(/\s+/g, ' ').trim();
        if (text !== s.lastText) { s.lastText = text; s.changedAt = Date.now(); return; }
        const quiet = !rec || rec.paused || rec.quietRun >= 0.9;
        if (text.length < 20 || s.pending.length || !quiet || Date.now() - s.changedAt < PREPARE_AFTER_MS) return;
        if (s.prep && (s.prep.text === text || s.prep.busy)) return;   // already prepared / one at a time
        const prep = s.prep = { text, busy: true, id: null };
        prep.promise = callVoiceLog({ mode: 'prepare', text }, 60000)
            .then(r => { prep.id = r.prep_id || null; })
            .catch(err => console.warn(LOG, 'prepare', err.message))
            .finally(() => { prep.busy = false; });
    }

    // Panel 2: wait for the last words, ask the AI, then fill the form step by step.
    async function runLog(s) {
        if (s.logging) return;
        s.logging = true;
        await stopMic();
        const ui = shell('Writing log…', false);
        const status = el('div', { textContent: s.pending.length ? 'Finishing what you said…' : 'Reading your summary…' });
        ui.body.append(status);
        await Promise.allSettled(s.pending);
        if (s.closed) return;
        // Any text that arrived after the box was hidden still belongs at the end.
        while (s.nextToShow < s.seq) {
            const t = s.results[s.nextToShow++];
            if (t) s.box.value = (s.box.value.trimEnd() + ' ' + t).trimStart();
        }
        const text = s.box.value.trim();
        if (text.length < 5) { openListening(text); return; }
        status.textContent = 'Reading your summary…';
        const progress = startProgress(ui.body, status);
        let data;
        try {
            // Same text as the prepared one? Wait for it (if still running) and reuse it.
            const prep = s.prep && s.prep.text === text.replace(/\s+/g, ' ').trim() ? s.prep : null;
            if (prep?.busy) await prep.promise;
            data = await callVoiceLog(prep?.id ? { mode: 'log', text, prep_id: String(prep.id) } : { mode: 'log', text }, 90000);
            await progress.done(data.timings?.prepared ? null : data.timings?.llm_ms);
        } catch (err) {
            progress.stop();
            if (s.closed) return;
            ui.body.replaceChildren(
                el('div', { className: 'svl-warn', textContent: `Could not log: ${err.message}` }),
                el('div', { className: 'svl-actions' },
                    el('button', { type: 'button', textContent: 'Edit text', onclick: () => openListening(text) }),
                    el('button', { type: 'button', className: 'svl-primary', textContent: 'Try again',
                        onclick: () => { s.logging = false; runLog(s); } })));
            return;
        }
        if (s.closed) return;
        console.log(LOG, data);
        await runFill(data, text);
    }

    // Progress bar while the AI works. It is paced on how long the last few logs took
    // (remembered in this browser), runs to ~90% by then, and creeps on until the answer arrives.
    function startProgress(body, status) {
        let typical = 1500;
        try { typical = Number(localStorage.getItem('svl.aiMs2')) || 1500; } catch (e) { /* ignore */ }
        const bar = el('i');
        const pct = el('span', { className: 'svl-pct', textContent: '0%' });
        body.append(el('div', { className: 'svl-progress' }, bar), pct);
        const started = Date.now();
        let shown = 0, stopped = false;
        const phases = [[0, 'Reading your summary…'], [30, 'Picking the outcome…'], [60, 'Working out the fields and times…'], [85, 'Almost there…']];
        const draw = p => {
            shown = p;
            bar.style.width = `${p}%`;
            pct.textContent = `${Math.floor(p)}%`;
            status.textContent = phases.filter(([at]) => p >= at).pop()[1];
        };
        const timer = setInterval(() => {
            if (stopped) return;
            const t = (Date.now() - started) / typical;
            draw(t < 1 ? 90 * t : Math.min(99, 90 + 9 * (1 - Math.exp(-(t - 1) * 1.5))));
        }, 80);
        return {
            stop() { stopped = true; clearInterval(timer); },
            async done(ms) {
                stopped = true; clearInterval(timer);
                if (ms) try { localStorage.setItem('svl.aiMs2', String(Math.round(typical * 0.6 + ms * 0.4))); } catch (e) { /* ignore */ }
                draw(100);
                status.textContent = 'Got it. Filling the form…';
                await sleep(120);
            }
        };
    }

    async function runFill(data, text) {
        const ui = shell('Filling the form', true);
        const steps = el('ul', { className: 'svl-steps' });
        const took = data.timings?.prepared ? ' · ready instantly'
            : data.timings?.llm_ms ? ` · AI ${(data.timings.llm_ms / 1000).toFixed(1)} s` : '';
        ui.body.append(el('div', { className: 'svl-outcome', textContent: outcomeLabel(data.plan) + took }), steps);
        const onStep = (name, state, value, row) => {
            const li = row || el('li');
            li.className = state;
            li.replaceChildren(
                el('span', { className: 'svl-ic', textContent: state === 'doing' ? '…' : state === 'done' ? '✓' : '!' }),
                el('span', {}, name, value ? el('span', { className: 'svl-val', textContent: ` · ${value}` }) : null));
            if (!row) steps.append(li);
            return li;
        };
        const ask = el('div', { className: 'svl-warn', style: 'display:none' });
        ui.body.append(ask);
        onWaiting = names => {
            ask.style.display = names.length ? '' : 'none';
            ask.textContent = names.length ? `✍️ Type ${names.join(' and ')} in the form to continue. I'll carry on by myself.` : '';
        };
        let fill;
        try {
            fill = await fillForm(data.plan, onStep);
        } catch (err) {
            fill = { problems: [`Could not open the form: ${err.message}`] };
        }
        onWaiting = null;
        ask.remove();
        ui.pill.className = 'svl-pill';
        ui.pill.textContent = 'Waiting for Submit';
        const problems = fill.problems || [];
        ui.body.append(
            problems.length
                ? el('div', { className: 'svl-warn' }, el('b', { textContent: 'Check before Submit:' }),
                    el('ul', {}, problems.map(t => el('li', { textContent: t }))))
                : el('div', { className: 'svl-ok', textContent: '✓ Done. Check the form and press Submit.' }),
            el('details', {}, el('summary', { textContent: 'Note written' }), el('p', { textContent: data.plan.conversation_details })),
            el('details', {}, el('summary', { textContent: 'What you said' }), el('p', { textContent: text })),
            el('div', { className: 'svl-actions' },
                el('button', { type: 'button', textContent: 'Edit & log again', onclick: () => openListening(text) }),
                el('button', { type: 'button', textContent: 'Fill again', onclick: () => runFill(data, text) }),
                el('button', { type: 'button', textContent: 'Copy note',
                    onclick: () => navigator.clipboard?.writeText(data.plan.conversation_details) })));

        // When the BDA submits (or closes) the form, this panel goes away too.
        const me = session;
        const watch = setInterval(() => {
            if (session !== me || !document.body.contains(ui.card)) return clearInterval(watch);
            if (!getDrawer()) { clearInterval(watch); setTimeout(() => { if (session === me) closePanel(); }, 400); }
        }, 500);
    }

    function outcomeLabel(p) {
        if (p.call_connected && p.call_connected !== 'Yes') return `Call connected: ${p.call_connected}`;
        return OUTCOME_LABELS[p.outcome] || 'Outcome not clear: fill the rest yourself';
    }

    function init() {
        if (document.getElementById('svl-dock')) return;
        injectStyles();
        const btn = el('button', { id: 'svl-log-btn', type: 'button', className: 'svl-btn', title: 'Log call (Alt+L)' });
        const min = el('button', { type: 'button', className: 'svl-min', textContent: '–', title: 'Minimise' });
        const dock = el('div', { id: 'svl-dock' }, btn, min);
        let mini = false;
        try { mini = localStorage.getItem('svl.mini') === '1'; } catch (e) { /* ignore */ }
        const setMini = on => {
            mini = on;
            dock.classList.toggle('is-mini', on);
            btn.textContent = on ? '🎙' : '🎙  Log call';
            btn.title = on ? 'Log call (Alt+L) · right-click to bring the full button back' : 'Log call (Alt+L)';
            try { localStorage.setItem('svl.mini', on ? '1' : '0'); } catch (e) { /* ignore */ }
        };
        setMini(mini);
        btn.addEventListener('click', () => openListening());
        btn.addEventListener('contextmenu', e => { if (mini) { e.preventDefault(); setMini(false); } });
        min.addEventListener('click', () => setMini(true));
        document.body.appendChild(dock);

        // Full button: hide when the page is scrolled down, show again at the very top.
        // (Scrolling inside drawers, dropdowns or the voice panel is ignored.)
        const onScroll = e => {
            const t = e.target === document ? document.scrollingElement : e.target;
            if (!t || !t.closest || t.closest('.ant-drawer, .ant-select-dropdown, .ant-picker-dropdown, .ant-modal, #svl-card')) return;
            if (mini) return dock.classList.remove('is-away');
            if (t.scrollTop > 40) dock.classList.add('is-away');
            else if (t.scrollTop <= 4) dock.classList.remove('is-away');
        };
        document.addEventListener('scroll', onScroll, true);

        // Keep the dock last in <body> so nothing the CRM adds later sits on top of it.
        new MutationObserver(() => {
            if (document.body.lastElementChild !== dock && !document.getElementById('svl-card')) document.body.appendChild(dock);
        }).observe(document.body, { childList: true });

        document.addEventListener('keydown', e => {
            if (!(e.altKey && (e.key === 'l' || e.key === 'L'))) return;
            e.preventDefault();
            if (session && !session.logging) runLog(session); else if (!session) openListening();
        });
        setTimeout(() => probeIdentity().catch(() => {}), 2500);   // read the BDA's name after the CRM has loaded
        console.log(LOG, `ready (${SCRIPT_VERSION})`);
    }


    if (document.body) init();
    else window.addEventListener('DOMContentLoaded', init);
})();
